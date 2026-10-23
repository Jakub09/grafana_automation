import { Chart } from '../../domain/charting/chart';
import { baseUnitsFromGrafana, formatValue } from '../../domain/charting/units';
import { DAY_MS, ForecastResult } from '../../domain/forecasting/forecast';
import { DataPoint } from '../../domain/metrics/time-series';
import { formatDisplayDay } from '../../shared/time-format';

/** Wynik prognozy jednej serii (np. jednego SG) */
export interface SeriesForecast {
    label: string;
    result: ForecastResult | null;
    error?: string;
    capacity?: number;
    /** Ostatnia wartość historii */
    last: number | null;
}

export interface Table {
    title: string;
    headers: string[];
    rows: string[][];
}

const pct = (v: number) => `${(v * 100).toLocaleString('pl-PL', { maximumFractionDigits: 1 })}%`;
const num = (v: number, digits = 2) => (Number.isFinite(v) ? v.toLocaleString('pl-PL', { maximumFractionDigits: digits }) : '–');

export class ForecastFormatter {
    constructor(readonly unit: string | undefined, readonly horizonDays: number) {}

    value = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '–' : formatValue(v, this.unit));
    rate = (v: number) => `${v >= 0 ? '+' : '−'}${formatValue(Math.abs(v), this.unit)}/dobę`;
    day = (result: ForecastResult, t: number) => formatDisplayDay(new Date(result.series.startMs + t * DAY_MS));
    get horizonLabel(): string {
        const years = this.horizonDays / 365.25;
        return years >= 1 && Math.abs(years - Math.round(years)) < 0.05 ? `${Math.round(years)} ${Math.round(years) === 1 ? 'rok' : Math.round(years) < 5 ? 'lata' : 'lat'}` : `${this.horizonDays} dni`;
    }
}

/** Kolejność: najpierw największe prawdopodobieństwo przekroczenia pojemności, potem największe P95 maksimum */
export function sortByRisk(items: SeriesForecast[]): SeriesForecast[] {
    return [...items].sort((a, b) => {
        if (!a.result || !b.result) return a.result ? -1 : b.result ? 1 : 0;
        const pa = a.result.simulation.capacity?.probability ?? -1;
        const pb = b.result.simulation.capacity?.probability ?? -1;
        return pb - pa || b.result.simulation.max.p95 - a.result.simulation.max.p95;
    });
}

export function summaryTable(items: SeriesForecast[], f: ForecastFormatter): Table {
    const withCapacity = items.some(i => i.capacity !== undefined);
    const headers = ['Seria', 'Ostatnia', 'Tempo trendu', 'Model', `Maks. ${f.horizonLabel} P50`, 'P95', 'P99'];
    if (withCapacity) headers.push('Pojemność', 'P(przekroczenia)', 'Trend osiągnie');
    const rows = items.map(i => {
        if (!i.result) return [i.label, f.value(i.last), i.error ?? 'błąd', ...headers.slice(3).map(() => '')];
        const r = i.result, sim = r.simulation;
        const model = r.models.find(m => m.selected)!;
        const row = [i.label, f.value(i.last), f.rate(model.slopePerDay), model.label, f.value(sim.max.p50), f.value(sim.max.p95), f.value(sim.max.p99)];
        if (withCapacity) {
            const c = sim.capacity;
            row.push(f.value(i.capacity), c ? pct(c.probability) : '–',
                c?.trendDaysToCapacity !== null && c?.trendDaysToCapacity !== undefined ? f.day(r, r.series.t[r.series.t.length - 1] + c.trendDaysToCapacity) : 'nie w horyzoncie');
        }
        return row;
    });
    return { title: `Prognoza maksymalnej zajętości w ciągu ${f.horizonLabel}`, headers, rows };
}

/** Najważniejsze wnioski w zwykłym języku */
export function conclusions(item: SeriesForecast, f: ForecastFormatter): string[] {
    const r = item.result!;
    const sim = r.simulation;
    const model = r.models.find(m => m.selected)!;
    const notes = [
        `Z prawdopodobieństwem 95% największa zajętość w ciągu ${f.horizonLabel} nie przekroczy ${f.value(sim.max.p95)} `
            + `(mediana scenariuszy: ${f.value(sim.max.p50)}, 1 na 100 scenariuszy: powyżej ${f.value(sim.max.p99)}).`,
        `Trend (${model.label}): ${f.rate(model.slopePerDay)}; przedział 90% tempa wg bootstrapu: ${f.rate(sim.slope.p05)} … ${f.rate(sim.slope.p95)}. `
            + `Sam trend na koniec horyzontu: ${f.value(sim.trendAtHorizon)}.`,
    ];
    if (sim.capacity) {
        const c = sim.capacity;
        notes.push(`Pojemność ${f.value(c.value)}: prawdopodobieństwo przekroczenia w ${f.horizonLabel} - ${pct(c.probability)}`
            + (c.trendDaysToCapacity !== null ? `; sam trend osiągnie ją ok. ${f.day(r, r.series.t[r.series.t.length - 1] + c.trendDaysToCapacity)}` : '; sam trend jej nie osiągnie')
            + (c.medianDaysToCapacity !== null ? `; w scenariuszach z przekroczeniem - mediana ${Math.round(c.medianDaysToCapacity)} dni od dziś.` : '.'));
    }
    const pot = r.evt.pot;
    if (pot) {
        const five = r.evt.returnLevels.find(l => l.periodDays === f.horizonDays);
        notes.push(`Skoki ponad typową zmienność (EVT, ${pot.events.length} zdarzeń, ξ = ${num(pot.fit.xi)}): `
            + `skok przekraczany średnio raz na ${f.horizonLabel} ≈ ${f.value(five?.level)}`
            + (r.evt.normalComparison !== null ? ` (rozkład normalny przewidziałby tylko ${f.value(r.evt.normalComparison)})` : '') + '.');
    }
    if (r.validation?.coverage95 !== null && r.validation) {
        notes.push(`Walidacja historyczna (${r.validation.origins.length} okien po ${r.validation.horizonDays} dni): rzeczywiste maksimum `
            + `mieściło się poniżej P95 prognozy w ${pct(r.validation.coverage95!)} okien, mediana błędu P50: ${num(r.validation.medianErrorPercent!, 1)}%.`);
    }
    if (r.changePoints.changes.length) {
        const last = r.changePoints.changes[r.changePoints.changes.length - 1];
        notes.push(`Zmiana tempa wzrostu: ${f.day(r, last.at)} (${f.rate(last.before)} → ${f.rate(last.after)})`
            + (r.trainingFrom > r.series.t[0] ? '; trend liczony od tej zmiany.' : '.'));
    }
    return [...notes, ...r.warnings.map(w => `Uwaga: ${w}`)];
}

export function detailTables(item: SeriesForecast, f: ForecastFormatter): Table[] {
    const r = item.result!;
    const sim = r.simulation, e = r.exploration, d = r.deviations;
    const tables: Table[] = [
        {
            title: `Rozkład maksimum w ciągu ${f.horizonLabel} (${sim.paths} scenariuszy Monte Carlo)`,
            headers: ['Średnia', 'P50', 'P75', 'P90', 'P95', 'P99'],
            rows: [[sim.max.mean, sim.max.p50, sim.max.p75, sim.max.p90, sim.max.p95, sim.max.p99].map(f.value)],
        },
        {
            title: 'Maksima w kolejnych latach',
            headers: ['Rok', 'P50', 'P90', 'P95', 'P99', ...(sim.capacity ? ['P(przekroczenia do końca roku)'] : [])],
            rows: sim.yearly.map((y, i) => [String(y.year), f.value(y.p50), f.value(y.p90), f.value(y.p95), f.value(y.p99),
                ...(sim.capacity ? [pct(sim.capacity.byYear[i].probability)] : [])]),
        },
        {
            title: 'Modele trendu',
            headers: ['Model', 'Tempo', 'MAE', 'RMSE', 'MAE backtestu', 'Wybrany'],
            rows: r.models.map(m => [m.label, f.rate(m.slopePerDay), f.value(m.mae), f.value(m.rmse),
                m.backtestMae === null ? '–' : f.value(m.backtestMae), m.selected ? 'tak' : '']),
        },
        {
            title: 'Analiza danych (EDA)',
            headers: ['Miara', 'Wartość'],
            rows: [
                ['Okres', `${f.day(r, e.from)} – ${f.day(r, e.to)} (${e.days} dni)`],
                ['Braki (dni) / uzupełnione interpolacją', `${e.missingDays} / ${e.interpolatedDays}`],
                ['Najdłuższa luka', e.longestGap ? `${e.longestGap.days} dni od ${f.day(r, e.longestGap.from)}` : 'brak'],
                ['Dni z kilkoma pomiarami (wzięte maksimum)', String(e.duplicateDays)],
                ['Wartości: min / mediana / P95 / max', [e.values.min, e.values.median, e.values.p95, e.values.max].map(f.value).join(' / ')],
                ['Przyrost dzienny: mediana / MAD', `${f.value(e.increments.median)} / ${f.value(e.increments.mad)}`],
                ['Przyrost dzienny: P1 / P99', `${f.value(e.increments.p01)} / ${f.value(e.increments.p99)}`],
                ['Nietypowe przyrosty (|z| > 6)', e.outliers.length ? e.outliers.slice(0, 5).map(o => `${f.day(r, o.at)}: ${f.value(o.increment)}`).join('; ') : 'brak'],
                ['Najdłuższy okres bez zmiany wartości', `${e.longestFlatRun} dni`],
                ['Wartości ujemne', String(e.negativeValues)],
            ],
        },
        {
            title: 'Odchylenia od trendu',
            headers: ['Miara', 'Wartość'],
            rows: [
                ['Odporne odchylenie standardowe reszt (1,4826·MAD)', f.value(d.robustSd)],
                ['Reszty: P5 / P95 / max', [d.residuals.p05, d.residuals.p95, d.residuals.max].map(f.value).join(' / ')],
                ['Autokorelacja reszt (ACF) dla 1 / 7 / 30 dni', d.acf.map(a => num(a.value)).join(' / ')],
                ['Pamięć odchyleń AR(1) φ', num(d.phi)],
                ['Skośność przyrostów', num(d.increments.skewness)],
            ],
        },
    ];
    if (r.evt.pot) {
        tables.push({
            title: 'Ekstrema - Peaks Over Threshold (GPD), dobór progu',
            headers: ['Kwantyl progu', 'Próg', 'Zdarzenia', 'Średnia nadwyżka', 'ξ', 'σ'],
            rows: r.evt.diagnostics.map(x => [pct(x.quantile), f.value(x.threshold), String(x.events), f.value(x.meanExcess),
                x.xi === null ? '–' : num(x.xi), x.sigma === null ? '–' : f.value(x.sigma)]),
        });
    }
    if (r.changePoints.changes.length) {
        tables.push({
            title: 'Punkty zmiany tempa wzrostu',
            headers: ['Data', 'Tempo przed', 'Tempo po'],
            rows: r.changePoints.changes.map(c => [f.day(r, c.at), f.rate(c.before), f.rate(c.after)]),
        });
    }
    if (r.extremes.length) {
        tables.push({
            title: 'Największe zdarzenia (szczyty odchyleń od trendu)',
            headers: ['Data', 'Wartość', 'Odchylenie od trendu', 'Istotność (prominence)'],
            rows: r.extremes.map(x => [f.day(r, x.at), f.value(x.value), f.value(x.deviation), f.value(x.prominence)]),
        });
    }
    if (r.validation) {
        tables.push({
            title: `Walidacja historyczna (backtest, okna po ${r.validation.horizonDays} dni)`,
            headers: ['Początek okna', 'Rzeczywiste maksimum', 'Prognoza P50', 'Prognoza P95', 'Poniżej P95', 'Błąd P50'],
            rows: r.validation.origins.map(o => [f.day(r, o.origin), f.value(o.actualMax), f.value(o.p50), f.value(o.p95),
                o.covered ? 'tak' : 'NIE', `${num(o.errorPercent, 1)}%`]),
        });
    }
    return tables;
}

/** Wykres: historia, trend z przedłużeniem, wachlarz prognozy (P50 / P95 / P99), pojemność, punkty zmiany */
export function forecastChart(item: SeriesForecast, f: ForecastFormatter, title: string): Chart {
    const r = item.result!;
    const ms = (t: number) => r.series.startMs + t * DAY_MS;
    const tEnd = r.series.t[r.series.t.length - 1];
    const chart = new Chart({
        title,
        baseUnits: baseUnitsFromGrafana(f.unit),
        xRange: { from: ms(r.series.t[0]), to: ms(tEnd + f.horizonDays) },
        yMin: 0,
    });
    const history: DataPoint[] = r.series.t.map((t, i) => ({ timestamp: ms(t), value: r.series.y[i] }));
    chart.addSeries('Historia (dzienne maksimum)', history, 'blue', { style: { fill: true } });
    const trendPoints: DataPoint[] = [];
    for (let t = r.trainingFrom; t <= tEnd + f.horizonDays; t += 7) trendPoints.push({ timestamp: ms(t), value: r.model.predict(Math.min(t, tEnd)) + (t > tEnd ? r.model.slopeAt(tEnd) * (t - tEnd) : 0) });
    chart.addSeries(`Trend: ${r.model.label}`, trendPoints, 'dark-green', { derived: true, style: { dashed: true, width: 2 } });
    const fan = r.simulation.fan;
    chart.addSeries('Prognoza P50', fan.map(p => ({ timestamp: ms(p.t), value: p.p50 })), 'orange', { derived: true, style: { dashed: true, width: 2 } });
    chart.addSeries('Prognoza P95', fan.map(p => ({ timestamp: ms(p.t), value: p.p95 })), 'red', { derived: true, style: { width: 1.5 } });
    chart.addSeries('Prognoza P99', fan.map(p => ({ timestamp: ms(p.t), value: p.p99 })), 'dark-red', { derived: true, style: { dashed: true, width: 1 } });
    if (item.capacity !== undefined) {
        chart.addSeries(`Pojemność ${f.value(item.capacity)}`, [{ timestamp: ms(r.series.t[0]), value: item.capacity }, { timestamp: ms(tEnd + f.horizonDays), value: item.capacity }],
            'purple', { derived: true, style: { dashed: true, width: 1.5 } });
    }
    for (const c of r.changePoints.changes) chart.addMarker(ms(c.at), 'zmiana tempa', 'orange');
    chart.addMarker(ms(tEnd), 'dziś', '#6B7280');
    return chart;
}

