import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Chart } from '../../domain/charting/chart';
import { baseUnitsFromGrafana, formatValue } from '../../domain/charting/units';
import { Panel } from '../../domain/dashboard/panel';
import { MetricsRepository } from '../../domain/metrics/metrics.repository';
import { QueryTemplate } from '../../domain/metrics/query-template';
import { applyThreshold, MathExpression, ThresholdCondition } from '../../domain/metrics/expression';
import { computeStats, DataPoint, SeriesStats, TimeSeries } from '../../domain/metrics/time-series';
import { TimeRange } from '../../domain/shared/time-range';
import { NoDataError, ValidationError } from '../../shared/errors';
import { elapsedMs, logger } from '../../shared/logger';
import { metrics } from '../../shared/metrics';
import { formatDisplayDate } from '../../shared/time-format';
import { ChartRenderer, DatabaseResolver } from '../ports';
import { ChartAnalysis } from './analysis';
import { AnalysisConfig, createAnalysis } from './analyses';
import { CLASSIC_PALETTE, resolveColor, YEAR_PALETTE } from '../../domain/charting/palette';
import { lighten } from '../../domain/charting/series-math';

export interface SeriesSpec {
    /** Identyfikator zapytania - wyrażenia "math" odwołują się do niego ($A) */
    refId?: string;
    /** InfluxQL albo, przy type "math", wyrażenie Grafany, np. "$A / $B" */
    query: string;
    /**
     * math - wyrażenie z innych zapytań; threshold - 1/0 wg warunku na zapytaniu "query" (refId wejścia);
     * analysis - analiza (trend, średnia krocząca, prognoza...) serii zapytania "query" (refId wejścia)
     */
    type?: 'math' | 'threshold' | 'analysis';
    condition?: ThresholdCondition;
    analysis?: AnalysisConfig;
    /** Jednostka serii, gdy inna niż wykresu - prawa oś Y */
    unit?: string;
    /** Pobierane / liczone, ale nierysowane (np. składniki wyrażenia) */
    hidden?: boolean;
    alias?: string;
    color?: string | null;
    /** Linia przerywana bez wypełnienia (np. próg z zapytania) */
    dashed?: boolean;
}

export interface ChartSpec {
    title: string;
    range: TimeRange;
    series: SeriesSpec[];
    /** Baza InfluxDB; bez niej - baza źródła danych Grafany (datasourceUid) albo domyślna */
    database?: string;
    datasourceUid?: string;
    /** Stały interwał agregacji ($__interval), np. "1h" */
    interval?: string;
    /** Najmniejszy interwał agregacji (Grafana "Min interval" panelu), np. "1d" */
    minInterval?: string;
    /** Analizy nakładane na serie (trend, średnia krocząca...) */
    analyses?: ChartAnalysis[];
    /** Stały zakres osi Y (jednostki danych) */
    yMin?: number;
    yMax?: number;
    yLabel?: string;
    grafanaUnit?: string;
    fixedColor?: string | null; // stały kolor (używany, gdy wykres ma jedną serię)
    width?: number;
    height?: number;
    /** Porównanie z innymi okresami: te same zapytania dla każdego `range`, nałożone przerywaną linią (overlay) */
    comparison?: ChartComparison;
}

export interface ChartComparison {
    overlay: boolean;
    /** Od najnowszego; yearsBack - ten sam okres tyle lat wcześniej (punkty przesuwane kalendarzowo) */
    periods: { range: TimeRange; label: string; yearsBack?: number }[];
    /** Opis bieżącego okresu przy porównaniu z poprzednimi latami, np. "2026" */
    currentLabel?: string;
}

/** Statystyki serii w jednym okresie porównawczym (te same etykiety co statystyki bieżące) */
export interface ComparedPeriod {
    label: string;
    periodLabel: string;
    stats: { label: string; stats: SeriesStats | null }[];
}

/** Seria z bazy z etykietą (jak na wykresie) */
export interface LabeledSeries {
    label: string;
    points: readonly DataPoint[];
    color: string | null;
    dashed?: boolean;
    unit?: string;
    /** refId zapytania, z którego pochodzi (wejście analiz) */
    refId?: string;
    hidden?: boolean;
}

export interface RenderedChart {
    chart: Chart;
    filePath: string;
    /** Statystyki serii źródłowych (z bazy), także ukrytych przez analizy */
    stats: { label: string; stats: SeriesStats | null }[];
    /** Notatki analiz, np. tempo trendu */
    notes: readonly string[];
    /** Okresy porównawcze, od najnowszego; currentLabel - porównanie z poprzednimi latami */
    comparison?: { periods: ComparedPeriod[]; currentLabel?: string };
}

/** Równoległość zapytań do InfluxDB (ranking z blueprintu może mieć setki zapytań) */
const QUERY_CONCURRENCY = 8;

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

/**
 * Kolor serii okresu porównawczego: barwa serii bieżącej. Poprzednie lata: im dawniej, tym jaśniejsza barwa serii,
 * a przy jednej serii na wykresie - osobny kolor z palety na każdy rok.
 */
function comparisonColor(color: string, sourceCount: number, yearsBack?: number): string {
    if (!yearsBack) return color;
    if (sourceCount > 1) return lighten(color, Math.min(0.7, 0.1 + 0.2 * yearsBack));
    const palette = YEAR_PALETTE.filter(c => c.toLowerCase() !== color.toLowerCase());
    return palette[(yearsBack - 1) % palette.length];
}

/** Zakres osi X wykresu w tej chwili - po przedłużeniu przez trend / prognozę dłuższy niż zakres danych (dla linii progu) */
function currentRange(chart: Chart, fallback: TimeRange): TimeRange {
    const x = chart.xRange;
    return x ? TimeRange.of(new Date(x.from), new Date(x.to)) : fallback;
}

/**
 * Pobiera dane serii z repozytorium metryk, składa Chart i renderuje go do pliku.
 * Wspólne dla alertów, raportów i podglądu paneli.
 */
export class ChartService {
    constructor(
        private readonly metrics: MetricsRepository,
        private readonly renderer: ChartRenderer,
        private readonly outputDir: string,
        private readonly databases?: DatabaseResolver,
    ) {}

    public static specFromPanel(panel: Panel, range: TimeRange, title?: string): ChartSpec {
        return {
            title: title || panel.title || `Panel ${panel.id}`,
            range,
            yLabel: panel.axisLabel,
            grafanaUnit: panel.unit,
            fixedColor: panel.fixedColor,
            // źródło danych ze zmiennej dashboardu (np. "${ds}" w szablonie) - wybrany UID
            datasourceUid: panel.datasourceUid && QueryTemplate.substitute(panel.datasourceUid, panel.variables),
            // także ukryte - mogą być składnikami wyrażeń; rysowane są tylko widoczne
            // zmienne dashboardu ($sysname, $host_id...) podstawione jak w Grafanie (wyrażenia math - bez zmian)
            series: panel.queries.map(q => ({
                refId: q.refId, query: q.type ? q.query : QueryTemplate.substitute(q.query, panel.variables), type: q.type, condition: q.condition, alias: q.alias, color: q.color, dashed: q.dashed, unit: q.unit, hidden: q.hidden,
            })),
            yMin: panel.min,
            yMax: panel.max,
            minInterval: panel.minInterval,
            // progi panelu (jak w Grafanie) jako linie na wykresie
            analyses: panel.thresholds?.map(t => createAnalysis({ type: 'threshold', value: t.value, color: t.color, label: `Próg ${t.value}` })),
        };
    }

    public async build(spec: ChartSpec): Promise<Chart> {
        return (await this.buildWithComparison(spec)).chart;
    }

    /** Serie z bazy z etykietami jak na wykresie - bez rysowania (rankingi, ocena "wymaga uwagi") */
    public async fetchSeries(spec: Pick<ChartSpec, 'series' | 'range' | 'database' | 'datasourceUid' | 'interval' | 'minInterval' | 'fixedColor'>): Promise<LabeledSeries[]> {
        const database = spec.database ?? await this.databases?.databaseFor(spec.datasourceUid);
        return (await this.querySeries(spec, spec.range, database)).filter(s => !s.hidden);
    }

    private async querySeries(
        spec: Pick<ChartSpec, 'series' | 'interval' | 'minInterval' | 'fixedColor'>, range: TimeRange, database: string | undefined,
    ): Promise<LabeledSeries[]> {
        // 1. Zapytania InfluxDB; 2. wyrażenia "math" liczone z ich wyników (kolejno - mogą korzystać z wcześniejszych)
        const results = new Array<TimeSeries[]>(spec.series.length);
        const influx = spec.series.map((s, i) => ({ s, i })).filter(({ s }) => !s.type);
        await mapLimit(influx, QUERY_CONCURRENCY, async ({ s, i }) => {
            results[i] = await this.metrics.query(new QueryTemplate(s.query).render(range, spec.interval, spec.minInterval), database);
        });
        const byRef = new Map<string, TimeSeries[]>();
        spec.series.forEach((s, i) => { if (s.refId && results[i]) byRef.set(s.refId, results[i]); });
        // wyrażenia w kolejności zależności (jak w Grafanie: C = $A / $D może stać przed D)
        let pending = spec.series.map((s, i) => ({ s, i })).filter(({ s }) => s.type === 'math' || s.type === 'threshold');
        while (pending.length) {
            const ready = pending.filter(({ s }) => (s.type === 'math' ? new MathExpression(s.query).refs : [s.query]).every(r => byRef.has(r)));
            if (!ready.length) {
                const { s } = pending[0];
                throw new ValidationError(`Wyrażenie ${s.refId ?? s.query}: brak zapytania wejściowego albo odwołanie cykliczne (${s.query})`);
            }
            for (const { s, i } of ready) {
                results[i] = s.type === 'math' ? new MathExpression(s.query).apply(byRef) : applyThreshold(byRef.get(s.query)!, s.condition!);
                if (s.refId) byRef.set(s.refId, results[i]);
            }
            pending = pending.filter(p => !ready.includes(p));
        }

        const visible = spec.series.filter(s => !s.hidden && s.type !== 'analysis');
        const labeled: LabeledSeries[] = [];
        results.forEach((seriesList, i) => {
            const s = spec.series[i];
            if (!seriesList) return; // analizy liczone osobno (po zbudowaniu wykresu)
            const multi = seriesList.length > 1;
            const alias = s.alias ?? (s.type ? s.refId : undefined);
            const aliasHasTags = /\$tag_|\[\[tag_/.test(alias ?? '');

            for (const ts of seriesList) {
                if (ts.isEmpty) continue;
                let label = ts.label(alias);
                // Zapytanie z GROUP BY tag zwraca kilka serii - rozróżniamy je wartościami tagów
                if (multi && alias && !aliasHasTags) {
                    label = `${label} (${Object.values(ts.tags).join(', ')})`;
                }
                const single = visible.length === 1 && !multi;
                labeled.push({
                    label, points: ts.points, color: s.color ?? (single ? spec.fixedColor ?? null : null), dashed: s.dashed, unit: s.unit,
                    refId: s.refId, hidden: s.hidden,
                });
            }
        });
        return labeled;
    }

    private async buildWithComparison(spec: ChartSpec): Promise<{ chart: Chart; comparison?: RenderedChart['comparison'] }> {
        const analysisInputs = new Set(spec.series.filter(s => s.type === 'analysis').map(s => s.query));
        const chart = new Chart({
            title: spec.title,
            yLabel: spec.yLabel,
            baseUnits: baseUnitsFromGrafana(spec.grafanaUnit),
            width: spec.width,
            height: spec.height,
            xRange: { from: spec.range.from.getTime(), to: spec.range.to.getTime() },
            yMin: spec.yMin,
            yMax: spec.yMax,
            // prawa oś: widoczna seria w innej jednostce albo ukryte wejście analizy (np. ukryte $A / $B z trendem)
            rightUnit: spec.series.find(s => (!s.hidden || (s.refId && analysisInputs.has(s.refId))) && s.unit && s.unit !== spec.grafanaUnit)?.unit,
            unit: spec.grafanaUnit,
        });

        const database = spec.database ?? await this.databases?.databaseFor(spec.datasourceUid);
        const all = await this.querySeries(spec, spec.range, database);
        for (const s of all.filter(x => !x.hidden)) {
            chart.addSeries(s.label, s.points, s.color, {
                ...(s.dashed ? { style: { dashed: true, fill: false } } : {}),
                axis: s.unit && s.unit !== spec.grafanaUnit ? 'right' : 'left',
            });
        }
        // brak danych: żadne zapytanie nic nie zwróciło (ukryte wejście analiz to nie brak danych)
        if (!all.some(s => s.points.length)) return { chart };
        this.applyQueryAnalyses(chart, spec, all);

        let comparison: RenderedChart['comparison'];
        if (spec.comparison) {
            comparison = { periods: [], currentLabel: spec.comparison.currentLabel };
            const sources = [...chart.sourceSeries];
            for (const { range, label, yearsBack } of spec.comparison.periods) {
                const previous = await this.querySeries(spec, range, database);
                if (!previous.some(p => p.points.length)) {
                    logger.info(`Wykres "${spec.title}": brak danych w okresie porównawczym "${label}"`, { chart: { title: spec.title, from: range.from, to: range.to } });
                }
                const byLabel = new Map(previous.map(p => [p.label, p]));
                comparison.periods.push({
                    label,
                    periodLabel: `${formatDisplayDate(range.from)} – ${formatDisplayDate(range.to)}`,
                    stats: sources.map(src => ({ label: src.label, stats: computeStats(byLabel.get(src.label)?.points ?? []) })),
                });
                if (!spec.comparison.overlay) continue;
                const offset = spec.range.from.getTime() - range.from.getTime();
                for (const src of sources) {
                    const prev = byLabel.get(src.label);
                    if (!prev?.points.length) continue;
                    // na osi czasu bieżącego okresu, linia przerywana
                    const points = prev.points.flatMap(p => {
                        const timestamp = yearsBack ? TimeRange.yearsForward(p.timestamp, yearsBack) : p.timestamp + offset;
                        return timestamp === null ? [] : [{ timestamp, value: p.value }];
                    });
                    chart.addSeries(`${src.label} (${label})`, points, comparisonColor(src.color, sources.length, yearsBack),
                        { derived: true, style: { dashed: true, width: 1.5, fill: false }, axis: src.axis });
                }
            }
        }

        this.applyAnalyses(chart, spec);
        return { chart, comparison };
    }

    /** Analizy jako zapytania (refId + input): wynik z serii wejścia, na osi wejścia, etykieta z aliasu */
    private applyQueryAnalyses(chart: Chart, spec: ChartSpec, all: LabeledSeries[]): void {
        // linie progów na końcu: rysowane przez cały zakres osi, także przedłużony przez trend / prognozę
        const analyses = spec.series.filter(x => x.type === 'analysis' && x.analysis);
        for (const s of [...analyses.filter(x => x.analysis!.type !== 'threshold'), ...analyses.filter(x => x.analysis!.type === 'threshold')]) {
            const inputs = all.filter(l => l.refId === s.query && l.points.length);
            if (!inputs.length) continue;
            const unit = inputs[0].unit ?? spec.grafanaUnit;
            const axis = inputs[0].unit && inputs[0].unit !== spec.grafanaUnit ? 'right' as const : 'left' as const;
            const sources = inputs.map(l => ({
                label: l.label,
                // kolor jak na wykresie (ukryte wejście - kolor z aliasu zapytania albo kolejny z palety)
                color: chart.series.find(c => c.label === l.label)?.color ?? resolveColor(l.color) ?? CLASSIC_PALETTE[chart.series.length % CLASSIC_PALETTE.length],
                points: l.points,
            }));
            const analysis = createAnalysis({ ...s.analysis!, ...(s.alias ? { label: s.alias } : {}), ...(s.color ? { color: s.color } : {}) });
            const range = s.analysis!.type === 'threshold' ? currentRange(chart, spec.range) : spec.range;
            const result = analysis.apply(sources, { range, unit, formatValue: (v: number) => formatValue(v, unit) });
            for (const derived of result.series ?? []) {
                chart.addSeries(derived.label, derived.points, derived.color, { style: derived.style, derived: true, axis });
            }
            if (result.hideSources?.length) chart.hideSeries(result.hideSources);
            if (result.extendXRangeTo) chart.extendXRange(result.extendXRangeTo);
            result.notes?.forEach(note => chart.addNote(note));
            result.markers?.forEach(m => chart.addMarker(m.timestamp, m.label, m.color));
        }
    }

    private applyAnalyses(chart: Chart, spec: ChartSpec): void {
        const all = spec.analyses ?? [];
        for (const analysis of [...all.filter(a => a.type !== 'threshold'), ...all.filter(a => a.type === 'threshold')]) {
            // "teraz" analiz (np. trendu) to koniec zakresu danych; tylko linia progu sięga przedłużonej osi
            const range = analysis.type === 'threshold' ? currentRange(chart, spec.range) : spec.range;
            const context = { range, unit: spec.grafanaUnit, formatValue: (v: number) => formatValue(v, spec.grafanaUnit) };
            const sources = chart.sourceSeries
                .filter(s => s.points.length > 0)
                .map(s => ({ label: s.label, color: s.color, points: s.points }));
            const result = analysis.apply(sources, context);
            for (const derived of result.series ?? []) {
                chart.addSeries(derived.label, derived.points, derived.color, { style: derived.style, derived: true });
            }
            if (result.hideSources?.length) chart.hideSeries(result.hideSources);
            if (result.extendXRangeTo) chart.extendXRange(result.extendXRangeTo);
            result.notes?.forEach(note => chart.addNote(note));
            result.markers?.forEach(m => chart.addMarker(m.timestamp, m.label, m.color));
        }
    }

    /** Renderowanie przygotowanego wykresu (np. prognozy) do pliku */
    public async renderChart(chart: Chart, fileStem = 'chart'): Promise<string> {
        const outputDir = path.resolve(this.outputDir);
        await fs.mkdir(outputDir, { recursive: true });
        const filePath = path.join(outputDir, `${fileStem.replace(/[^\w.-]+/g, '_')}-${Date.now()}-${randomUUID().slice(0, 8)}.${this.renderer.fileExtension}`);
        await this.renderer.render(chart, filePath);
        metrics.inc('charts_rendered_total', { engine: this.renderer.fileExtension, result: 'ok' });
        return filePath;
    }

    /**
     * @param prepare wywoływane na gotowym wykresie z danymi przed narysowaniem (np. oznaczenia zdarzeń)
     * @throws NoDataError gdy żadne zapytanie nie zwróciło punktów
     */
    public async render(spec: ChartSpec, fileStem = 'chart', prepare?: (chart: Chart) => void): Promise<RenderedChart> {
        const started = process.hrtime.bigint();
        const { chart, comparison } = await this.buildWithComparison(spec);
        if (chart.isEmpty && chart.visibleSeries.length === 0) {
            logger.info(`Wykres "${spec.title}": brak danych`, { chart: { title: spec.title, from: spec.range.from, to: spec.range.to, queries: spec.series.map(s => s.query) } });
            metrics.inc('charts_rendered_total', { engine: this.renderer.fileExtension, result: 'no_data' });
            throw new NoDataError(`Brak danych dla wykresu "${spec.title}"`);
        }
        prepare?.(chart);

        const outputDir = path.resolve(this.outputDir);
        await fs.mkdir(outputDir, { recursive: true });
        const safeStem = fileStem.replace(/[^\w.-]+/g, '_');
        const filePath = path.join(outputDir, `${safeStem}-${Date.now()}-${randomUUID().slice(0, 8)}.${this.renderer.fileExtension}`);

        try {
            await this.renderer.render(chart, filePath);
        } catch (error) {
            metrics.inc('charts_rendered_total', { engine: this.renderer.fileExtension, result: 'error' });
            throw error;
        }
        const durationMs = elapsedMs(started);
        metrics.inc('charts_rendered_total', { engine: this.renderer.fileExtension, result: 'ok' });
        metrics.observe('chart_render_duration_seconds', { engine: this.renderer.fileExtension }, durationMs / 1000);
        logger.debug(`Wykres "${spec.title}": ${durationMs} ms`, {
            chart: {
                title: spec.title, file: filePath, from: spec.range.from, to: spec.range.to, durationMs,
                series: chart.series.map(s => ({ label: s.label, points: s.points.length, derived: s.derived, hidden: s.hidden })),
                markers: chart.markers.length, notes: chart.notes,
            },
        });
        return {
            chart,
            filePath,
            stats: chart.sourceSeries.map(s => ({ label: s.label, stats: computeStats(s.points) })),
            notes: chart.notes,
            ...(comparison ? { comparison } : {}),
        };
    }
}
