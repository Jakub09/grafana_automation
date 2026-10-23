import { DataPoint } from '../metrics/time-series';
import { detectTrendChanges, TrendChange } from './changepoint';
import { gpdQuantile, peaksOverThreshold, PotResult, returnLevel, sampleGpd, thresholdDiagnostics, ThresholdDiagnostic } from './evt';
import { findPeaks, Peak } from './peaks';
import { blockBootstrap, createRandom, defaultBlockLength, Random } from './random';
import { acf, describe, Description, histogram, Histogram, median, quantileSorted, robustSd } from './stats';
import { fitErrors, fitTrend, TrendModel, TrendModelName } from './trend';

export const DAY_MS = 86_400_000;

/**
 * Prognoza największej zajętości w horyzoncie (np. 5 lat) na podstawie historii pomiarów dziennych.
 * Łączy: trend długoterminowy (z niepewnością), zależne odchylenia od trendu (AR(1)), ekstremalne skoki
 * (POT + GPD) i symulację Monte Carlo - wynikiem jest ROZKŁAD maksimum w całym horyzoncie,
 * a nie tylko wartość na ostatni dzień.
 */
export interface ForecastOptions {
    horizonDays: number;
    simulations: number;
    seed: number;
    /** auto - model z najmniejszym błędem backtestu (liniowa / Theil-Sen / LOESS) */
    trendModel: TrendModelName | 'auto';
    loessSpan: number;
    quantileTau: number;
    /** Trend liczony tylko od ostatniego punktu zmiany tempa (gdy segment ma co najmniej minTrendDays) */
    trendFromLastChange: boolean;
    minTrendDays: number;
    /**
     * thresholdQuantile - próg POT jako kwantyl innowacji, ale nie niżej niż mediana + minSigmas · odporne sd;
     * maxJumpFactor - skok w symulacji co najwyżej tyle razy większy od największego zaobserwowanego (ogranicza ekstrapolację GPD)
     */
    evt: { thresholdQuantile: number; runLength: number; minSigmas: number; maxJumpFactor: number };
    /** Luki do tylu dni są uzupełniane interpolacją liniową; dłuższe - zostają przerwą */
    maxGapDays: number;
    /** Pojemność - prawdopodobieństwo i czas jej przekroczenia */
    capacity?: number;
    backtest: { enabled: boolean; origins: number; horizonDays?: number; simulations: number };
    /** Liczba prób bootstrapu blokowego nachylenia trendu */
    bootstrapSamples: number;
    /**
     * Zmiany reżimu w symulacji: tempo wzrostu może się zmienić z częstością i o wielkość wziętą z historycznych
     * punktów zmiany (w obie strony) - niepewność "trend nie zawsze będzie taki jak dziś"
     */
    regimeChanges: boolean;
}

export const DEFAULT_FORECAST_OPTIONS: ForecastOptions = {
    horizonDays: Math.round(5 * 365.25),
    simulations: 2000,
    seed: 20261020,
    trendModel: 'auto',
    loessSpan: 0.3,
    quantileTau: 0.95,
    trendFromLastChange: false,
    minTrendDays: 365,
    evt: { thresholdQuantile: 0.95, runLength: 3, minSigmas: 3, maxJumpFactor: 3 },
    maxGapDays: 7,
    backtest: { enabled: true, origins: 5, simulations: 300 },
    bootstrapSamples: 200,
    regimeChanges: true,
};

// --- Wyniki ---

export interface DailySeries {
    /** Dzień od początku historii (0, 1, 2...) */
    t: number[];
    y: number[];
    startMs: number;
    /** Dni uzupełnione interpolacją */
    interpolated: number;
}

export interface Exploration {
    days: number;
    from: number;
    to: number;
    values: Description;
    increments: Description;
    valueHistogram: Histogram;
    incrementHistogram: Histogram;
    missingDays: number;
    interpolatedDays: number;
    longestGap: { from: number; to: number; days: number } | null;
    /** Dni z kilkoma pomiarami (agregowane do jednej wartości dziennej) */
    duplicateDays: number;
    negativeValues: number;
    /** Nietypowe przyrosty dzień do dnia (|z| > 6 wg MAD) - możliwe błędy lub zmiany sposobu pomiaru */
    outliers: { at: number; increment: number; z: number }[];
    /** Najdłuższy przebieg identycznych wartości (możliwy zamrożony pomiar) */
    longestFlatRun: number;
}

export interface ModelEvaluation {
    name: TrendModelName;
    label: string;
    slopePerDay: number;
    mae: number;
    rmse: number;
    /** Średni błąd bezwzględny prognozy trendu w backteście (null - za mało danych) */
    backtestMae: number | null;
    selected: boolean;
}

export interface DeviationAnalysis {
    residuals: Description;
    robustSd: number;
    acf: { lag: number; value: number }[];
    /** Współczynnik AR(1) reszt (pamięć odchyleń dzień do dnia) */
    phi: number;
    innovations: Description;
    increments: Description;
}

export interface ExtremeEvent {
    at: number;
    value: number;
    /** Odchylenie od trendu w szczycie */
    deviation: number;
    prominence: number;
}

export interface EvtAnalysis {
    pot: PotResult | null;
    diagnostics: ThresholdDiagnostic[];
    /** Poziom zwrotu skoku (innowacji) raz na rok / raz na horyzont */
    returnLevels: { periodDays: number; level: number }[];
    /** Dla porównania: rozkład normalny przewidziałby taki skok (kwantyl o tym samym prawdopodobieństwie) */
    normalComparison: number | null;
}

export interface Simulation {
    paths: number;
    /** Rozkład maksimum zajętości w całym horyzoncie */
    max: { mean: number; p50: number; p75: number; p90: number; p95: number; p99: number; min: number; maxObserved: number };
    /** Maksima w kolejnych latach horyzontu */
    yearly: { year: number; p50: number; p90: number; p95: number; p99: number }[];
    /** Wachlarz prognozy co tydzień: kwantyle poziomu */
    fan: { t: number; p05: number; p50: number; p95: number; p99: number }[];
    /** Trend (bez losowości) na koniec horyzontu */
    trendAtHorizon: number;
    /** Zmiany reżimu w symulacji: historyczna częstość na rok i wielkości zmian tempa (null - wyłączone / brak zmian) */
    regime: { perYear: number; deltas: number[] } | null;
    capacity: null | {
        value: number;
        /** P(maksimum w horyzoncie > pojemność) */
        probability: number;
        /** P(przekroczenie do końca roku k) */
        byYear: { year: number; probability: number }[];
        /** Mediana dnia pierwszego przekroczenia (wśród ścieżek, które przekroczyły) */
        medianDaysToCapacity: number | null;
        /** Dzień, w którym sam trend osiąga pojemność (null - nie w horyzoncie) */
        trendDaysToCapacity: number | null;
    };
    /** Rozkład nachylenia trendu (bootstrap blokowy) - niepewność tempa wzrostu */
    slope: { p05: number; p50: number; p95: number };
}

export interface BacktestOrigin {
    origin: number;
    horizonDays: number;
    actualMax: number;
    p50: number;
    p95: number;
    covered: boolean;
    errorPercent: number;
    slope: number;
    xi: number | null;
}

export interface Validation {
    horizonDays: number;
    origins: BacktestOrigin[];
    /** Odsetek okien, w których rzeczywiste maksimum <= P95 prognozy (oczekiwane ok. 95%) */
    coverage95: number | null;
    /** Mediana błędu względnego P50 */
    medianErrorPercent: number | null;
    /** Rozrzut nachylenia między oknami (stabilność) */
    slopeRange: { min: number; max: number } | null;
}

export interface ForecastResult {
    series: DailySeries;
    exploration: Exploration;
    changePoints: { changes: TrendChange[]; segments: { from: number; to: number; ratePerDay: number }[] };
    trainingFrom: number;
    models: ModelEvaluation[];
    model: TrendModel;
    deviations: DeviationAnalysis;
    extremes: ExtremeEvent[];
    largestJumps: { at: number; increment: number }[];
    evt: EvtAnalysis;
    simulation: Simulation;
    validation: Validation | null;
    warnings: string[];
}

// --- Przygotowanie danych ---

/** Pomiary -> szereg dzienny (maksimum dnia), luki do maxGapDays uzupełnione interpolacją */
export function toDailySeries(points: readonly DataPoint[], maxGapDays: number): DailySeries & { duplicateDays: number } {
    const byDay = new Map<number, number>();
    let duplicateDays = 0;
    for (const p of points) {
        if (!Number.isFinite(p.value)) continue;
        const day = Math.floor(p.timestamp / DAY_MS);
        if (byDay.has(day)) {
            duplicateDays++;
            byDay.set(day, Math.max(byDay.get(day)!, p.value));
        } else {
            byDay.set(day, p.value);
        }
    }
    const days = [...byDay.keys()].sort((a, b) => a - b);
    if (days.length === 0) return { t: [], y: [], startMs: 0, interpolated: 0, duplicateDays };
    const start = days[0];
    const t: number[] = [], y: number[] = [];
    let interpolated = 0;
    for (let i = 0; i < days.length; i++) {
        if (i > 0) {
            const gap = days[i] - days[i - 1];
            if (gap > 1 && gap - 1 <= maxGapDays) {
                const a = byDay.get(days[i - 1])!, b = byDay.get(days[i])!;
                for (let d = 1; d < gap; d++) {
                    t.push(days[i - 1] - start + d);
                    y.push(a + ((b - a) * d) / gap);
                    interpolated++;
                }
            }
        }
        t.push(days[i] - start);
        y.push(byDay.get(days[i])!);
    }
    return { t, y, startMs: start * DAY_MS, interpolated, duplicateDays };
}

/** Przyrosty tylko między kolejnymi dniami (przez dłuższą lukę - pomijane) */
function consecutiveIncrements(series: DailySeries): { increments: number[]; at: number[] } {
    const increments: number[] = [], at: number[] = [];
    for (let i = 1; i < series.t.length; i++) {
        if (series.t[i] - series.t[i - 1] === 1) {
            increments.push(series.y[i] - series.y[i - 1]);
            at.push(series.t[i]);
        }
    }
    return { increments, at };
}

function explore(series: DailySeries, duplicateDays: number): Exploration {
    const { t, y } = series;
    const { increments, at } = consecutiveIncrements(series);
    let missing = 0;
    let longest: Exploration['longestGap'] = null;
    for (let i = 1; i < t.length; i++) {
        const gap = t[i] - t[i - 1] - 1;
        if (gap > 0) {
            missing += gap;
            if (!longest || gap > longest.days) longest = { from: t[i - 1] + 1, to: t[i] - 1, days: gap };
        }
    }
    const med = median(increments);
    const s = robustSd(increments) || 1e-12;
    const outliers = increments
        .map((v, i) => ({ at: at[i], increment: v, z: (v - med) / s }))
        .filter(o => Math.abs(o.z) > 6)
        .sort((a, b) => Math.abs(b.z) - Math.abs(a.z))
        .slice(0, 10);
    let flat = 1, longestFlat = 1;
    for (let i = 1; i < y.length; i++) {
        flat = y[i] === y[i - 1] && t[i] - t[i - 1] === 1 ? flat + 1 : 1;
        longestFlat = Math.max(longestFlat, flat);
    }
    return {
        days: t.length,
        from: t[0],
        to: t[t.length - 1],
        values: describe(y),
        increments: describe(increments),
        valueHistogram: histogram(y),
        incrementHistogram: histogram(increments),
        missingDays: missing,
        interpolatedDays: series.interpolated,
        longestGap: longest,
        duplicateDays,
        negativeValues: y.filter(v => v < 0).length,
        outliers,
        longestFlatRun: longestFlat,
    };
}

// --- Analiza ---

interface CoreModel {
    model: TrendModel;
    residuals: Float64Array;
    phi: number;
    innovations: number[];
    pot: PotResult | null;
    slopeDeltas: number[];
    lastResidual: number;
    tEnd: number;
    /** Historyczne zmiany tempa: częstość na dobę i wielkości (przyrost na dobę) */
    regime: { rate: number; deltas: number[] };
}

/** Częstość i wielkość zmian tempa w historii (do symulacji zmian reżimu) */
function regimeOf(t: number[], y: number[]): CoreModel['regime'] {
    const days = t.length ? t[t.length - 1] - t[0] + 1 : 0;
    if (days < 365) return { rate: 0, deltas: [] };
    const { changes } = detectTrendChanges(t, y);
    return { rate: changes.length / days, deltas: changes.map(c => c.after - c.before) };
}

/** Trend, reszty, AR(1), innowacje, POT i bootstrap nachylenia na danym fragmencie historii */
function buildCore(t: number[], y: number[], modelName: TrendModelName, options: ForecastOptions, rng: Random, regime: CoreModel['regime']): CoreModel {
    const model = fitTrend(modelName, t, y, { span: options.loessSpan, tau: options.quantileTau });
    const residuals = Float64Array.from(y, (v, i) => v - model.predict(t[i]));
    const rho = acf(residuals, 1)[0];
    const phi = Number.isFinite(rho) ? Math.max(0, Math.min(0.98, rho)) : 0;
    const innovations: number[] = [];
    for (let i = 1; i < t.length; i++) {
        if (t[i] - t[i - 1] === 1) innovations.push(residuals[i] - phi * residuals[i - 1]);
    }
    const pot = innovations.length >= 200
        ? peaksOverThreshold(innovations, options.evt.thresholdQuantile, options.evt.runLength, options.evt.minSigmas)
        : null;

    // niepewność nachylenia: bootstrap blokowy reszt i ponowne dopasowanie (OLS - szybkie; liczy się różnica nachyleń)
    const L = defaultBlockLength(residuals.length);
    const baseSlope = olsSlope(t, y);
    const slopeDeltas: number[] = [];
    const yStar = new Float64Array(y.length);
    for (let b = 0; b < options.bootstrapSamples; b++) {
        const r = blockBootstrap(residuals, residuals.length, L, rng);
        for (let i = 0; i < y.length; i++) yStar[i] = model.predict(t[i]) + r[i];
        slopeDeltas.push(olsSlope(t, yStar) - baseSlope);
    }
    return { model, residuals, phi, innovations, pot, slopeDeltas, lastResidual: residuals[residuals.length - 1], tEnd: t[t.length - 1], regime };
}

function olsSlope(t: ArrayLike<number>, y: ArrayLike<number>): number {
    const n = t.length;
    let st = 0, sy = 0, stt = 0, sty = 0;
    for (let i = 0; i < n; i++) { st += t[i]; sy += y[i]; stt += t[i] * t[i]; sty += t[i] * y[i]; }
    const d = n * stt - st * st;
    return d ? (n * sty - st * sy) / d : 0;
}

/**
 * Monte Carlo: każda ścieżka = trend (nachylenie z rozkładu bootstrapowego) + odchylenie AR(1),
 * innowacje: rdzeń z bootstrapu blokowego empirycznych innowacji, ogon (powyżej progu POT) z GPD.
 */
function simulate(core: CoreModel, options: ForecastOptions, paths: number, horizonDays: number, rng: Random, withFan: boolean): Simulation {
    const { model, phi, pot, tEnd } = core;
    const baseSlope = model.slopeAt(tEnd);
    const level0 = model.predict(tEnd);
    const tailProb = pot ? pot.events.length / core.innovations.length : 0;
    const maxExcess = pot ? pot.maxExcess * options.evt.maxJumpFactor : Infinity;
    const body = pot ? core.innovations.filter(v => v <= pot.threshold) : core.innovations;
    const L = defaultBlockLength(body.length);
    const step = 7;
    const fanPoints = Math.floor(horizonDays / step); // tylko pełne tygodnie - każdy punkt wachlarza wypełniony
    const fan = withFan ? new Float32Array(paths * fanPoints) : null;
    const years = Math.ceil(horizonDays / 365.25);
    const yearly = Array.from({ length: years }, () => new Float64Array(paths));
    const maxima = new Float64Array(paths);
    const capacity = options.capacity;
    const firstPassage: number[] = [];
    const slopes = new Float64Array(paths);

    const regime = options.regimeChanges && core.regime.deltas.length ? core.regime : null;
    // trend i rok horyzontu dla każdego dnia - wspólne dla wszystkich ścieżek, liczone raz
    const trendBase = new Float64Array(horizonDays + 1);
    const yearOf = new Int32Array(horizonDays + 1);
    for (let d = 1; d <= horizonDays; d++) {
        trendBase[d] = model.name === 'loess' ? level0 : model.predict(tEnd + d);
        yearOf[d] = Math.min(years - 1, Math.floor((d - 1) / 365.25));
    }
    for (let p = 0; p < paths; p++) {
        const slope = baseSlope + core.slopeDeltas[rng.int(core.slopeDeltas.length)];
        slopes[p] = slope;
        // zmiany reżimu: dodatkowe nachylenie od dnia zmiany (wielkość z historii, kierunek losowy)
        let extraSlope = 0, extraLevel = 0;
        let r = core.lastResidual;
        let max = -Infinity;
        let blockStart = 0, blockPos = L;
        let passed = false;
        for (let d = 1; d <= horizonDays; d++) {
            let e: number;
            if (pot && rng.next() < tailProb) {
                e = pot.threshold + Math.min(maxExcess, sampleGpd(rng, pot.fit.xi, pot.fit.sigma));
            } else {
                if (blockPos >= L) { blockStart = rng.int(Math.max(1, body.length - L + 1)); blockPos = 0; }
                e = body[blockStart + blockPos++] ?? 0;
            }
            r = phi * r + e;
            if (regime && rng.next() < regime.rate) {
                extraSlope += regime.deltas[rng.int(regime.deltas.length)] * (rng.next() < 0.5 ? -1 : 1);
            }
            extraLevel += extraSlope;
            const trend = trendBase[d] + (model.name === 'loess' ? slope : slope - baseSlope) * d;
            const value = Math.max(0, trend + extraLevel + r);
            if (value > max) max = value;
            const year = yearOf[d];
            if (value > yearly[year][p]) yearly[year][p] = value;
            if (fan && d % step === 0) fan[p * fanPoints + d / step - 1] = value;
            if (capacity !== undefined && !passed && value > capacity) {
                passed = true;
                firstPassage.push(d);
            }
        }
        maxima[p] = max;
    }

    maxima.sort();
    const q = (arr: Float64Array, p: number) => quantileSorted(arr, p);
    const fanResult: Simulation['fan'] = [];
    if (fan) {
        const column = new Float64Array(paths);
        for (let k = 0; k < fanPoints; k++) {
            for (let p = 0; p < paths; p++) column[p] = fan[p * fanPoints + k];
            column.sort();
            fanResult.push({ t: tEnd + (k + 1) * step, p05: q(column, 0.05), p50: q(column, 0.5), p95: q(column, 0.95), p99: q(column, 0.99) });
        }
    }
    slopes.sort();
    const trendAt = (d: number) => (model.name === 'loess' ? level0 + baseSlope * d : model.predict(tEnd + d));
    let trendDays: number | null = null;
    if (capacity !== undefined) {
        for (let d = 0; d <= horizonDays; d++) if (trendAt(d) > capacity) { trendDays = d; break; }
    }
    firstPassage.sort((a, b) => a - b);
    return {
        paths,
        max: {
            mean: maxima.reduce((a, b) => a + b, 0) / paths,
            p50: q(maxima, 0.5), p75: q(maxima, 0.75), p90: q(maxima, 0.9), p95: q(maxima, 0.95), p99: q(maxima, 0.99),
            min: maxima[0], maxObserved: maxima[paths - 1],
        },
        yearly: yearly.map((arr, i) => {
            arr.sort();
            return { year: i + 1, p50: q(arr, 0.5), p90: q(arr, 0.9), p95: q(arr, 0.95), p99: q(arr, 0.99) };
        }),
        fan: fanResult,
        trendAtHorizon: trendAt(horizonDays),
        regime: regime ? { perYear: regime.rate * 365.25, deltas: regime.deltas } : null,
        capacity: capacity === undefined ? null : {
            value: capacity,
            probability: firstPassage.length / paths,
            byYear: Array.from({ length: years }, (_, i) => ({
                year: i + 1,
                probability: firstPassage.filter(d => d <= (i + 1) * 365.25).length / paths,
            })),
            medianDaysToCapacity: firstPassage.length ? firstPassage[Math.floor(firstPassage.length / 2)] : null,
            trendDaysToCapacity: trendDays,
        },
        slope: { p05: q(slopes, 0.05), p50: q(slopes, 0.5), p95: q(slopes, 0.95) },
    };
}

/** Okna backtestu: początki rozłożone równo po co najmniej roku (albo 40%) historii */
function backtestOrigins(series: DailySeries, horizon: number, count: number): number[] {
    const n = series.t.length;
    const minTrain = Math.max(365, Math.floor(n * 0.4));
    const last = n - 1 - horizon;
    if (last <= minTrain) return [];
    const k = Math.max(1, count);
    return Array.from({ length: k }, (_, i) => Math.round(minTrain + ((last - minTrain) * (k === 1 ? 1 : i / (k - 1)))))
        .filter((v, i, arr) => arr.indexOf(v) === i);
}

const MODELS_FOR_SELECTION: TrendModelName[] = ['linear', 'theil-sen', 'loess'];

export function forecast(points: readonly DataPoint[], userOptions: Partial<ForecastOptions> = {}): ForecastResult {
    const options: ForecastOptions = {
        ...DEFAULT_FORECAST_OPTIONS,
        ...userOptions,
        evt: { ...DEFAULT_FORECAST_OPTIONS.evt, ...userOptions.evt },
        backtest: { ...DEFAULT_FORECAST_OPTIONS.backtest, ...userOptions.backtest },
    };
    const warnings: string[] = [];
    const daily = toDailySeries(points, options.maxGapDays);
    if (daily.t.length < 90) throw new Error(`Za mało danych do prognozy: ${daily.t.length} dni (potrzeba co najmniej 90, zalecane kilka lat)`);
    if (daily.t.length < 730) warnings.push(`Historia ma tylko ${daily.t.length} dni - prognoza na ${Math.round(options.horizonDays / 365)} lat jest bardzo niepewna`);
    const series: DailySeries = { t: daily.t, y: daily.y, startMs: daily.startMs, interpolated: daily.interpolated };
    const exploration = explore(series, daily.duplicateDays);
    if (exploration.negativeValues > 0) warnings.push(`Ujemne wartości: ${exploration.negativeValues} - sprawdź dane`);
    if (exploration.longestFlatRun >= 14) warnings.push(`Wartość nie zmieniała się przez ${exploration.longestFlatRun} dni z rzędu - możliwy zamrożony pomiar`);

    // punkty zmiany tempa wzrostu (na tygodniowych medianach - odporne na chwilowe skoki)
    const { increments, at } = consecutiveIncrements(series);
    const changePoints = detectTrendChanges(series.t, series.y);
    let startIndex = 0;
    if (options.trendFromLastChange && changePoints.changes.length) {
        const lastChange = changePoints.changes[changePoints.changes.length - 1].at;
        const candidate = series.t.findIndex(x => x >= lastChange);
        if (series.t.length - candidate >= options.minTrendDays) startIndex = candidate;
        else warnings.push(`Ostatni segment po zmianie tempa jest krótszy niż ${options.minTrendDays} dni - trend z całej historii`);
    }
    const t = series.t.slice(startIndex);
    const y = series.y.slice(startIndex);

    // modele trendu: dopasowanie w próbie i błąd prognozy trendu w backteście
    const btHorizon = Math.min(options.backtest.horizonDays ?? 365, options.horizonDays, Math.floor(t.length / 3));
    const origins = options.backtest.enabled ? backtestOrigins({ ...series, t, y }, btHorizon, options.backtest.origins) : [];
    const names: TrendModelName[] = [...MODELS_FOR_SELECTION, 'quantile'];
    const evaluations = names.map(name => {
        const m = fitTrend(name, t, y, { span: options.loessSpan, tau: options.quantileTau });
        const errors = fitErrors(m, t, y);
        let backtestMae: number | null = null;
        if (origins.length && name !== 'quantile') {
            const errs = origins.map(o => {
                const mo = fitTrend(name, t.slice(0, o + 1), y.slice(0, o + 1), { span: options.loessSpan, tau: options.quantileTau });
                let s = 0, c = 0;
                for (let i = o + 1; i <= o + btHorizon && i < t.length; i++) { s += Math.abs(y[i] - mo.predict(t[i])); c++; }
                return c ? s / c : 0;
            });
            backtestMae = errs.reduce((a, b) => a + b, 0) / errs.length;
        }
        return { name, label: m.label, slopePerDay: m.slopeAt(t[t.length - 1]), ...errors, backtestMae, selected: false };
    });
    let chosen: TrendModelName = options.trendModel === 'auto' ? 'theil-sen' : options.trendModel;
    if (options.trendModel === 'auto') {
        const candidates = evaluations.filter(e => e.backtestMae !== null && MODELS_FOR_SELECTION.includes(e.name));
        if (candidates.length) chosen = candidates.sort((a, b) => a.backtestMae! - b.backtestMae!)[0].name;
        else warnings.push('Za mało historii na backtest - model trendu: Theil-Sen (odporny)');
    }
    evaluations.forEach(e => { e.selected = e.name === chosen; });

    const rng = createRandom(options.seed);
    const core = buildCore(t, y, chosen, options, rng, regimeOf(series.t, series.y));
    if (!core.pot) warnings.push('Za mało zdarzeń ekstremalnych do dopasowania GPD - skoki modelowane tylko empirycznie (bootstrap)');

    // odchylenia od trendu
    const acfValues = acf(core.residuals, 30);
    const deviations: DeviationAnalysis = {
        residuals: describe(core.residuals),
        robustSd: robustSd(core.residuals),
        acf: [1, 7, 30].filter(l => l <= acfValues.length).map(lag => ({ lag, value: acfValues[lag - 1] })),
        phi: core.phi,
        innovations: describe(core.innovations),
        increments: describe(increments),
    };

    // ekstrema: szczyty odchyleń od trendu i największe skoki dzień do dnia
    const peaks: Peak[] = findPeaks(core.residuals, { prominence: 3 * (deviations.robustSd || 1e-9), distance: 7, limit: 10 });
    const extremes = peaks.map(p => ({ at: t[p.index], value: y[p.index], deviation: p.value, prominence: p.prominence }));
    const largestJumps = increments.map((v, i) => ({ at: at[i], increment: v }))
        .sort((a, b) => b.increment - a.increment).slice(0, 10);

    // EVT
    const diagnostics = core.innovations.length >= 200
        ? thresholdDiagnostics(core.innovations, [0.9, 0.925, 0.95, 0.975, 0.99], options.evt.runLength)
        : [];
    const evt: EvtAnalysis = {
        pot: core.pot,
        diagnostics,
        returnLevels: core.pot ? [365.25, options.horizonDays].map(periodDays => ({ periodDays, level: returnLevel(core.pot!, periodDays) })) : [],
        // rozkład normalny (mediana, odporne sd innowacji): skok przekraczany średnio raz w horyzoncie
        normalComparison: core.pot
            ? median(core.innovations) + robustSd(core.innovations) * normalQuantile(1 - 1 / options.horizonDays)
            : null,
    };
    if (core.pot && core.pot.fit.xi > 0.5) warnings.push(`Bardzo ciężki ogon skoków (ξ = ${core.pot.fit.xi.toFixed(2)}) - wyniki dla ekstremów są niepewne`);

    const simulation = simulate(core, options, options.simulations, options.horizonDays, rng, true);

    // walidacja historyczna: prognoza maksimum w oknie vs rzeczywiste maksimum
    let validation: Validation | null = null;
    if (origins.length) {
        const results: BacktestOrigin[] = origins.map(o => {
            const tt = t.slice(0, o + 1), yy = y.slice(0, o + 1);
            const originIndex = series.t.indexOf(tt[tt.length - 1]);
            const c = buildCore(tt, yy, chosen, { ...options, bootstrapSamples: 100 }, rng, regimeOf(series.t.slice(0, originIndex + 1), series.y.slice(0, originIndex + 1)));
            const sim = simulate(c, { ...options, capacity: undefined }, options.backtest.simulations, btHorizon, rng, false);
            let actualMax = -Infinity;
            for (let i = o + 1; i <= o + btHorizon && i < y.length; i++) actualMax = Math.max(actualMax, y[i]);
            return {
                origin: t[o], horizonDays: btHorizon, actualMax, p50: sim.max.p50, p95: sim.max.p95,
                covered: actualMax <= sim.max.p95,
                errorPercent: ((sim.max.p50 - actualMax) / Math.abs(actualMax || 1)) * 100,
                slope: c.model.slopeAt(tt[tt.length - 1]),
                xi: c.pot?.fit.xi ?? null,
            };
        });
        const slopes = results.map(r => r.slope);
        validation = {
            horizonDays: btHorizon,
            origins: results,
            coverage95: results.filter(r => r.covered).length / results.length,
            medianErrorPercent: median(results.map(r => r.errorPercent)),
            slopeRange: { min: Math.min(...slopes), max: Math.max(...slopes) },
        };
        if (validation.coverage95! < 0.6) warnings.push(`Backtest: rzeczywiste maksimum przekroczyło P95 prognozy w ${results.filter(r => !r.covered).length} z ${results.length} okien - model może zaniżać ryzyko`);
    } else if (options.backtest.enabled) {
        warnings.push('Za mało historii na backtest (potrzeba co najmniej roku danych treningowych + okna testowego)');
    }

    return {
        series, exploration, changePoints, trainingFrom: t[0], models: evaluations, model: core.model,
        deviations, extremes, largestJumps, evt, simulation, validation, warnings,
    };
}

/** Kwantyl rozkładu normalnego (aproksymacja Acklama) */
export function normalQuantile(p: number): number {
    const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
    const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
    const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
    const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
    const pl = 0.02425;
    if (p <= 0) return -Infinity;
    if (p >= 1) return Infinity;
    if (p < pl) {
        const q = Math.sqrt(-2 * Math.log(p));
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
    }
    if (p > 1 - pl) return -normalQuantile(1 - p);
    const q = p - 0.5;
    const r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

export { gpdQuantile };
