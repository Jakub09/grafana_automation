import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectChangePoints } from '../../src/domain/forecasting/changepoint';
import { declusterRuns, fitGpd, gpdPwm, gpdQuantile, nelderMead, peaksOverThreshold, returnLevel } from '../../src/domain/forecasting/evt';
import { DAY_MS, forecast, normalQuantile, toDailySeries } from '../../src/domain/forecasting/forecast';
import { findPeaks } from '../../src/domain/forecasting/peaks';
import { blockBootstrap, createRandom } from '../../src/domain/forecasting/random';
import { acf, describe, histogram, mad, quantile, robustSd } from '../../src/domain/forecasting/stats';
import { fitLinear, fitLoess, fitQuantile, fitTheilSen } from '../../src/domain/forecasting/trend';

const near = (actual: number, expected: number, tolerance: number, what = '') =>
    assert.ok(Math.abs(actual - expected) <= tolerance, `${what} ${actual} != ${expected} ± ${tolerance}`);

test('Statystyki: kwantyle R-7, MAD, odporne sd, histogram, ACF procesu AR(1)', () => {
    assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
    assert.equal(quantile([1, 2, 3, 4], 0.25), 1.75);
    assert.equal(mad([1, 2, 3, 4, 100]), 1);
    const rng = createRandom(1);
    const normal = Array.from({ length: 20000 }, () => rng.normal() * 3 + 10);
    near(robustSd(normal), 3, 0.1, 'odporne sd');
    const d = describe(normal);
    near(d.mean, 10, 0.1, 'średnia');
    near(d.p95, 10 + 3 * 1.645, 0.15, 'P95');
    const h = histogram(normal);
    assert.equal(h.counts.reduce((a, b) => a + b, 0), 20000);
    // AR(1) z phi = 0,7: autokorelacja opóźnienia 1 ~ 0,7, opóźnienia 2 ~ 0,49
    const ar: number[] = [0];
    for (let i = 1; i < 20000; i++) ar.push(0.7 * ar[i - 1] + rng.normal());
    const [r1, r2] = acf(ar, 2);
    near(r1, 0.7, 0.03, 'ACF(1)');
    near(r2, 0.49, 0.04, 'ACF(2)');
});

test('Generator z ziarnem: powtarzalność; bootstrap blokowy zachowuje kolejne obserwacje w blokach', () => {
    const a = createRandom(42), b = createRandom(42);
    assert.deepEqual(Array.from({ length: 5 }, () => a.next()), Array.from({ length: 5 }, () => b.next()));
    const xs = Array.from({ length: 100 }, (_, i) => i);
    const boot = blockBootstrap(xs, 50, 5, createRandom(3));
    for (let i = 0; i < 50; i += 5) for (let j = 1; j < 5; j++) assert.equal(boot[i + j], boot[i] + j);
});

test('Trend: liniowy i Theil-Sen odtwarzają nachylenie; Theil-Sen odporny na 20% wartości odstających; LOESS śledzi zmianę tempa', () => {
    const rng = createRandom(7);
    const t = Array.from({ length: 1000 }, (_, i) => i);
    const y = t.map(x => 100 + 2 * x + rng.normal() * 5);
    near(fitLinear(t, y).slopeAt(0), 2, 0.01, 'OLS');
    near(fitTheilSen(t, y).slopeAt(0), 2, 0.01, 'Theil-Sen');

    const dirty = y.map((v, i) => (i % 5 === 0 ? v + 3000 : v)); // co piąty punkt zepsuty
    near(fitTheilSen(t, dirty).predict(500), 1100, 15, 'Theil-Sen z odstającymi');
    assert.ok(Math.abs(fitLinear(t, dirty).predict(500) - 1100) > 400, 'OLS jest zniekształcony');

    // tempo 1/dzień, od dnia 500 - 4/dzień: LOESS na końcu ~4, prosta średnio ~2,5
    const bend = t.map(x => (x < 500 ? x : 500 + 4 * (x - 500)) + rng.normal());
    near(fitLoess(t, bend, 0.2).slopeAt(999), 4, 0.15, 'LOESS nachylenie końcowe');
    near(fitLoess(t, bend, 0.2).predict(1100), 2500 + 400, 30, 'LOESS przedłużenie');
    assert.ok(fitLinear(t, bend).slopeAt(999) < 3.2);
});

test('Regresja kwantylowa: linia P90 ma ~90% punktów pod sobą', () => {
    const rng = createRandom(9);
    const t = Array.from({ length: 2000 }, (_, i) => i);
    const y = t.map(x => 10 + 0.5 * x + rng.normal() * 4);
    const m = fitQuantile(t, y, 0.9);
    const below = y.filter((v, i) => v <= m.predict(t[i])).length / y.length;
    near(below, 0.9, 0.02, 'udział pod linią');
    near(m.slopeAt(0), 0.5, 0.01, 'nachylenie');
    near(m.predict(0), 10 + 4 * 1.2816, 0.8, 'wyraz wolny ~ kwantyl 0,9');
});

test('EVT: dopasowanie GPD odtwarza ξ i σ (MLE, PWM), deklasteryzacja, poziomy zwrotu', () => {
    const rng = createRandom(11);
    const sample = Array.from({ length: 6000 }, () => gpdQuantile(rng.next(), 0.25, 2));
    const fit = fitGpd(sample);
    assert.equal(fit.method, 'mle');
    near(fit.xi, 0.25, 0.05, 'ξ');
    near(fit.sigma, 2, 0.1, 'σ');
    const pwm = gpdPwm(sample);
    near(pwm.xi, 0.25, 0.08, 'ξ PWM');
    // ogon ograniczony (ξ < 0)
    const bounded = Array.from({ length: 6000 }, () => gpdQuantile(rng.next(), -0.2, 1));
    near(fitGpd(bounded).xi, -0.2, 0.05, 'ξ ujemne');

    // przebieg kończą dopiero 3 dni bez przekroczenia: 5, 6, (0, 0), 7 to jedno zdarzenie; przy 2 dniach - dwa
    assert.deepEqual(declusterRuns([0, 5, 6, 0, 0, 7, 0, 0, 0, 0, 8], 4, 3), [5, 10]);
    assert.deepEqual(declusterRuns([0, 5, 6, 0, 0, 7, 0, 0, 0, 0, 8], 4, 2), [2, 5, 10]);

    const pot = { threshold: 10, rate: 0.05, fit: { xi: 0.1, sigma: 2, method: 'mle' as const, n: 100, negLogLikelihood: 0 } };
    assert.ok(returnLevel(pot, 365) < returnLevel(pot, 1826));
    const potFromData = peaksOverThreshold(sample, 0.9, 1);
    assert.ok(potFromData && potFromData.events.length > 400);

    const rosen = nelderMead(([x, y]) => (1 - x) ** 2 + 100 * (y - x * x) ** 2, [-1, 2], { iterations: 5000, tolerance: 1e-14 });
    near(rosen.x[0], 1, 0.01, 'Rosenbrock x');
    near(normalQuantile(0.975), 1.959964, 1e-5, 'kwantyl normalny');
});

test('Szczyty: istotność (prominence), minimalny odstęp, limit', () => {
    const v = [0, 1, 5, 1, 0, 2, 1, 9, 1, 0, 3, 3, 3, 0];
    const peaks = findPeaks(v);
    // podstawy: szczyt 5 - minimum 0 po lewej (do początku) i po prawej (do wyższego 9); plateau 3,3,3 -> środek
    assert.deepEqual(peaks.map(p => [p.index, p.prominence]), [[2, 5], [5, 1], [7, 9], [11, 3]]);
    assert.deepEqual(findPeaks(v, { prominence: 3 }).map(p => p.index), [2, 7, 11]);
    assert.deepEqual(findPeaks(v, { distance: 4 }).map(p => p.index), [2, 7, 11]);
    assert.deepEqual(findPeaks(v, { limit: 1 }).map(p => p.index), [7]);
});

test('Punkty zmiany: zmiana tempa wzrostu wykryta mimo pojedynczych skoków', () => {
    const rng = createRandom(5);
    const inc = Array.from({ length: 1000 }, (_, i) => (i < 600 ? 1 : 3) + rng.normal() * 0.8 + (i === 200 ? 80 : 0));
    const { changes, segments } = detectChangePoints(inc);
    assert.equal(changes.length, 1);
    near(changes[0].index, 600, 15, 'miejsce zmiany');
    near(segments[1].meanIncrement, 3, 0.15, 'tempo po zmianie');
    assert.deepEqual(detectChangePoints(Array.from({ length: 800 }, () => 2 + rng.normal())).changes, []);
});

test('Szereg dzienny: maksimum dnia, interpolacja krótkich luk, długie luki zostają', () => {
    const p = (day: number, value: number, hour = 0) => ({ timestamp: day * DAY_MS + hour * 3_600_000, value });
    const s = toDailySeries([p(0, 1), p(0, 3, 5), p(1, 2), p(4, 5), p(20, 9)], 3);
    assert.deepEqual(s.t, [0, 1, 2, 3, 4, 20]);
    assert.deepEqual(s.y, [3, 2, 3, 4, 5, 9]);
    assert.equal(s.interpolated, 2);
    assert.equal(s.duplicateDays, 1);
});

/** 5 lat dziennych pomiarów: trend 2 GB/dobę, odchylenia AR(1), rzadkie duże skoki chwilowe (wracają w kilka dni) */
function syntheticHistory(seed = 99, days = 1826) {
    const rng = createRandom(seed);
    const start = Date.UTC(2021, 0, 1);
    let r = 0;
    return Array.from({ length: days }, (_, d) => {
        const shock = rng.next() < 0.01 ? 150 + rng.next() * 300 : rng.normal() * 10;
        r = 0.8 * r + shock;
        return { timestamp: start + d * DAY_MS, value: 5000 + 2 * d + r };
    });
}

test('Prognoza 5 lat: model trendu, reszty AR(1), EVT, rozkład maksimum, pojemność, backtest; powtarzalna przy tym samym ziarnie', () => {
    const points = syntheticHistory();
    const started = Date.now();
    const result = forecast(points, { capacity: 10_000, simulations: 1000 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 20_000, `czas ${elapsed} ms`);

    assert.equal(result.exploration.days, 1826);
    assert.ok(result.models.some(m => m.selected));
    const selected = result.models.find(m => m.selected)!;
    near(selected.slopePerDay, 2, 0.15, 'nachylenie wybranego modelu');
    near(result.deviations.phi, 0.8, 0.12, 'AR(1)');
    assert.ok(result.evt.pot, 'POT dopasowany');
    assert.ok(result.evt.normalComparison! < result.evt.returnLevels[1].level, 'GPD przewiduje większe skoki niż rozkład normalny');
    assert.ok(result.extremes.length > 0 && result.extremes.length <= 10);

    // trend na koniec horyzontu: 5000 + 2 * (1825 + 1826) ~ 12300; maksimum ścieżek co najmniej tyle
    const sim = result.simulation;
    near(sim.trendAtHorizon, 5000 + 2 * (1825 + 1826), 300, 'trend na koniec horyzontu');
    assert.ok(sim.max.p50 > sim.trendAtHorizon, 'maksimum ścieżki > trend końcowy');
    assert.ok(sim.max.p50 < sim.max.p95 && sim.max.p95 < sim.max.p99);
    assert.equal(sim.yearly.length, 5);
    assert.ok(sim.yearly[4].p50 > sim.yearly[0].p50);
    assert.ok(sim.fan.length > 200 && sim.fan.every(f => f.p05 <= f.p50 && f.p50 <= f.p95));
    assert.ok(sim.fan.every(f => f.p05 > 5000), 'każdy punkt wachlarza wypełniony (także ostatni przy horyzoncie niepodzielnym przez 7)');
    // pojemność 10 000: trend osiąga ją ok. dnia (10000-8650)/2 ~ 675, prawdopodobieństwo w 5 lat ~ 1
    assert.ok(sim.capacity!.probability > 0.99);
    near(sim.capacity!.trendDaysToCapacity!, 675, 80, 'dzień osiągnięcia pojemności przez trend');
    assert.ok(sim.capacity!.byYear[0].probability <= sim.capacity!.byYear[4].probability);

    assert.ok(result.validation, 'backtest');
    assert.ok(result.validation!.origins.length >= 3);
    assert.ok(result.validation!.coverage95! >= 0.6, `pokrycie P95: ${result.validation!.coverage95}`);

    const again = forecast(points, { capacity: 10_000, simulations: 1000 });
    assert.equal(again.simulation.max.p95, sim.max.p95, 'powtarzalność');
});

test('Prognoza: trend od ostatniej zmiany tempa; za mało danych - błąd; krótka historia - ostrzeżenie', () => {
    const start = Date.UTC(2021, 0, 1);
    const rng = createRandom(3);
    const points = Array.from({ length: 1500 }, (_, d) => ({
        timestamp: start + d * DAY_MS, value: 1000 + (d < 900 ? d * 0.5 : 450 + (d - 900) * 3) + rng.normal() * 3,
    }));
    const result = forecast(points, { trendFromLastChange: true, simulations: 200, backtest: { enabled: false, origins: 0, simulations: 0 } });
    assert.equal(result.changePoints.changes.length >= 1, true);
    near(result.trainingFrom, 900, 20, 'początek trendu');
    near(result.models.find(m => m.selected)!.slopePerDay, 3, 0.1, 'tempo po zmianie');

    assert.throws(() => forecast(points.slice(0, 30)), /Za mało danych/);
    assert.ok(forecast(points.slice(0, 400), { simulations: 100 }).warnings.some(w => /bardzo niepewna/.test(w)));
});

test('Zmiany reżimu: historia ze zmianą tempa poszerza rozkład maksimum (tempo może się znów zmienić); bez zmian - bez wpływu', () => {
    const start = Date.UTC(2021, 0, 1);
    const rng = createRandom(21);
    let r = 0;
    const bend = Array.from({ length: 1826 }, (_, d) => {
        r = 0.7 * r + rng.normal() * 5;
        return { timestamp: start + d * DAY_MS, value: 3000 + (d < 1000 ? d : 1000 + 4 * (d - 1000)) + r };
    });
    const options = { simulations: 600, trendFromLastChange: true, backtest: { enabled: false, origins: 0, simulations: 0 } };
    const withRegime = forecast(bend, options);
    const without = forecast(bend, { ...options, regimeChanges: false });
    assert.ok(withRegime.simulation.regime && withRegime.simulation.regime.deltas.length >= 1);
    near(withRegime.simulation.regime.deltas[0], 3, 0.6, 'wielkość zmiany tempa');
    const spread = (s: typeof withRegime.simulation) => s.max.p99 - s.max.p50;
    assert.ok(spread(withRegime.simulation) > 3 * spread(without.simulation), 'szerszy rozkład przy możliwych zmianach tempa');
    assert.equal(without.simulation.regime, null);

    const steady = forecast(syntheticHistory(5), { ...options, simulations: 300 });
    assert.equal(steady.simulation.regime, null, 'bez historycznych zmian tempa - bez zmian reżimu');
});

test('Zmiany tempa na tygodniowych medianach: chwilowe skoki (wracające po kilku dniach) nie są zmianą tempa, prawdziwa zmiana - tak', async () => {
    const { detectTrendChanges } = await import('../../src/domain/forecasting/changepoint.js');
    const rng = createRandom(8);
    const t = Array.from({ length: 1500 }, (_, d) => d);
    let r = 0;
    const spikes = t.map(d => { r = 0.7 * r + (rng.next() < 0.03 ? 400 : rng.normal() * 10); return 1000 + 2 * d + r; });
    assert.deepEqual(detectTrendChanges(t, spikes).changes, []);
    // wykrycie zmiany: skoki rzadsze (1% dni, jak w danych dev) - przy 3% po 400 GB zmiana +3/dobę ginie w szumie median
    let r2 = 0;
    const bend = t.map(d => { r2 = 0.7 * r2 + (rng.next() < 0.01 ? 400 : rng.normal() * 10); return 1000 + 2 * d + r2 + (d > 1000 ? 3 * (d - 1000) : 0); });
    const [change] = detectTrendChanges(t, bend).changes;
    near(change.at, 1000, 35, 'dzień zmiany (rozdzielczość tygodniowa)');
    near(change.after - change.before, 3, 0.3, 'zmiana tempa');
});
