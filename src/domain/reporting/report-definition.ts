import { ValidationError } from '../../shared/errors';
import { formatFileStamp, formatIsoDay } from '../../shared/time-format';
import { parseDurationMs, TimeRange, TimeRangeSpec, validateTimeRangeSpec } from '../shared/time-range';
import { AttentionRules } from './attention';
import { ReportEventRules } from './events';
import { MathExpression, ThresholdCondition } from '../metrics/expression';
import { RankingMetric } from './ranking';

/**
 * Zapytanie wykresu - jak w panelu Grafany: refId, alias, zapytanie, jednostka; zamiast zapytania InfluxDB
 * może to być wyrażenie liczone z innych zapytań (math, threshold) albo analiza serii (trend, prognoza...).
 */
export interface ReportQuery {
    /** Identyfikator - wyrażenia i analizy odwołują się do niego ($A, "input": "A") */
    refId?: string;
    alias?: string;
    /** InfluxQL z makrami $timeFilter / $__interval; math - wyrażenie "$A / $B"; threshold / analysis - refId wejścia */
    query: string;
    type?: 'math' | 'threshold' | 'analysis';
    condition?: ThresholdCondition;
    /** Analiza (wtyczka): { type: "trend" | "moving-average" | "forecast" | ..., ...opcje } */
    analysis?: { type: string; [option: string]: unknown };
    /** Jednostka serii, gdy inna niż wykresu - prawa oś Y */
    unit?: string;
    color?: string;
    dashed?: boolean;
    hidden?: boolean;
}

/**
 * Wykresy ze schematu danych (blueprintu) - bez pisania zapytań:
 *   panel - wykres na każdy panel (jak w Grafanie), dashboard - jeden wykres na dashboard ze wszystkimi seriami,
 *   summary - panel podsumowania każdego dashboardu (np. % zajętości wszystkich SG).
 */
export interface BlueprintChartSource {
    type: 'blueprint';
    blueprint: string;
    layout: 'panel' | 'dashboard' | 'summary';
    /** Tylko te dashboardy / panele (wartości tagów, wzorce z *) */
    dashboards?: string[];
    panels?: string[];
    /** Także panele bez danych w okresie aktywności (domyślnie pomijane) */
    includeInactive?: boolean;
}

/** Źródło danych wykresu: własne zapytania, istniejący panel Grafany albo blueprint */
export type ReportChartSource =
    | { type: 'queries'; queries: ReportQuery[] }
    | { type: 'panel'; dashboardUid: string; panelId: number }
    | BlueprintChartSource;

/** Porównanie z innym okresem: "previous" - tej samej długości tuż przed, albo np. "1M", "7d", "1y" wstecz */
export interface ReportPeriodComparison {
    period: string;
    /** Rysować serie z okresu porównawczego (przerywane) - domyślnie tak */
    overlay: boolean;
    label: string;
}

/** Porównanie z tym samym okresem (te same daty) w poprzednich latach */
export interface ReportYearsComparison {
    /** Ile poprzednich lat */
    years: number;
    overlay: boolean;
    /** Opis okresu w legendzie i tabeli; {year} - rok, np. "wrzesień {year}", {period} - okres, np. "Q3 2025" */
    label: string;
}

export type ReportComparison = ReportPeriodComparison | ReportYearsComparison;

export const MAX_COMPARISON_YEARS = 10;

export interface ReportChartDefinition {
    id: string; // używane w szablonie: {{CHART:id}}, {{TABLE:id}}
    title?: string;
    yLabel?: string;
    unit?: string; // jednostka Grafany, np. "decgbytes"
    timeRange?: TimeRangeSpec; // nadpisuje zakres raportu
    interval?: string; // stały interwał agregacji, np. "1h"
    database?: string; // baza InfluxDB zapytań (domyślnie INFLUXDB_DATABASE)
    /** Analizy nakładane na wykres, np. { type: "trend", forecast: "30d" } - wtyczki w application/charting/analyses */
    analyses?: { type: string; [option: string]: unknown }[];
    width?: number;
    height?: number;
    compare?: ReportComparison;
    /** Wykrywanie nagłych wzrostów i spadków (events.json) */
    events?: ReportEventRules;
    attention?: AttentionRules;
    source: ReportChartSource;
}

/**
 * Prognoza maksymalnej zajętości (np. na 5 lat) z historii pomiarów dziennych: {{FORECAST:id}}.
 * Zapytanie może zwracać wiele serii (GROUP BY tag) - każda jest analizowana osobno.
 */
export interface ReportForecastDefinition {
    id: string;
    title?: string;
    unit?: string;
    database?: string;
    /** Historia (domyślnie 5 lat) */
    timeRange: TimeRangeSpec;
    /** Horyzont prognozy, np. "5y", "18M" */
    horizon: string;
    simulations: number;
    seed: number;
    trendModel: 'auto' | 'linear' | 'theil-sen' | 'loess' | 'quantile';
    loessSpan: number;
    quantileTau: number;
    trendFromLastChange: boolean;
    evt: { thresholdQuantile: number; runLength: number; minSigmas: number; maxJumpFactor: number };
    backtest: { enabled: boolean; origins: number; simulations: number };
    maxGapDays: number;
    /** Historia z pamięci podręcznej - z InfluxDB pobierane są tylko ostatnie dni (REPORT_CACHE_PATH) */
    cache: boolean;
    /** Pojemność: liczba albo zapytanie (z tym samym aliasem - dopasowanie do serii) */
    capacity?: number | { query: string };
    /** "Wymaga uwagi", gdy P(przekroczenia pojemności w horyzoncie) >= probability */
    attentionProbability?: number;
    /** Ile serii (najbardziej zagrożonych) ma pełną analizę; pozostałe - tylko w tabeli zbiorczej */
    details: number;
    queries: ReportQuery[];
}

/** Ranking serii, np. najszybciej rosnące storage groupy: {{RANKING:id}} */
export interface ReportRankingDefinition {
    id: string;
    title?: string;
    unit?: string;
    timeRange?: TimeRangeSpec;
    interval?: string;
    database?: string;
    metric: RankingMetric;
    order: 'desc' | 'asc';
    limit: number;
    /** Próg w jednostkach danych - kolumna "osiągnie próg" wg trendu */
    threshold?: number;
    attention?: AttentionRules;
    source: { type: 'queries'; queries: ReportQuery[] } | Omit<BlueprintChartSource, 'layout'>;
}

/** html - jeden plik (style inline, wykresy osadzone); pdf; package - katalog index.html + pliki CSS + obrazy do edycji */
export type ReportFormat = 'html' | 'pdf' | 'package';
export const REPORT_FORMATS: readonly ReportFormat[] = ['html', 'pdf', 'package'];

export interface PdfOptions {
    format: 'A4' | 'A3' | 'Letter';
    landscape: boolean;
}

export interface ReportOutput {
    formats: ReportFormat[];
    directory?: string; // domyślnie REPORTS_OUTPUT_PATH/<id>; wzorzec: {id}
    fileName: string; // wzorzec: {id} {date} {datetime}
    pdf: PdfOptions;
}

export interface ReportEmail {
    enabled: boolean;
    recipients: string[];
    subject: string; // wzorzec: {title} {date} {attention}
    attachPdf: boolean;
    /** Wyślij tylko, gdy są pozycje "wymaga uwagi" (raport alarmowy z crona) */
    onlyIfAttention: boolean;
}

export interface ReportDefinitionProps {
    id: string;
    title: string;
    description?: string;
    templatePath: string;
    timeRange: TimeRangeSpec;
    charts: ReportChartDefinition[];
    rankings: ReportRankingDefinition[];
    forecasts: ReportForecastDefinition[];
    output: ReportOutput;
    email: ReportEmail;
}

const ID = /^[\w.-]+$/;

export class ReportDefinition {
    constructor(readonly props: Readonly<ReportDefinitionProps>) {
        const fail = (message: string) => { throw new ValidationError(`Raport ${props.id}: ${message}`); };
        if (!ID.test(props.id)) throw new ValidationError(`Niepoprawny identyfikator raportu: ${props.id}`);
        if (!props.title?.trim()) fail('brak tytułu');
        if (props.charts.length + props.rankings.length + props.forecasts.length === 0) fail('nie definiuje żadnego wykresu, rankingu ani prognozy');
        try {
            validateTimeRangeSpec(props.timeRange);
        } catch (error) {
            fail(`timeRange - ${(error as Error).message}`);
        }

        const ids = new Set<string>();
        for (const item of [...props.charts, ...props.rankings, ...props.forecasts.map(f => ({ ...f, source: { type: 'queries' as const, queries: f.queries } }))]) {
            const kind = 'horizon' in item ? 'prognozy' : 'metric' in item ? 'rankingu' : 'wykresu';
            if (!ID.test(item.id)) fail(`niepoprawne id ${kind} "${item.id}"`);
            if (ids.has(item.id)) fail(`zduplikowane id "${item.id}" (wykresy i rankingi mają wspólną przestrzeń nazw)`);
            ids.add(item.id);
            if (item.source.type === 'queries' && item.source.queries.length === 0) fail(`"${item.id}" nie ma zapytań`);
            if (item.timeRange) {
                try {
                    validateTimeRangeSpec(item.timeRange);
                } catch (error) {
                    fail(`"${item.id}", timeRange - ${(error as Error).message}`);
                }
            }
        }
        for (const chart of props.charts) {
            if (chart.source.type === 'queries') checkQueryReferences(chart.id, chart.source.queries, fail);
        }
        for (const { id, events } of props.charts) {
            if (!events) continue;
            if (!events.rise && !events.fall) fail(`wykres "${id}", events - podaj "rise" lub "fall"`);
            for (const t of [events.rise, events.fall]) {
                if (t && t.percent === undefined && t.value === undefined && t.sigmas === undefined) {
                    fail(`wykres "${id}", events - "rise" / "fall" wymaga "percent", "value" lub "sigmas"`);
                }
            }
            try {
                parseDurationMs(events.window);
            } catch (error) {
                fail(`wykres "${id}", events.window - ${(error as Error).message}`);
            }
        }
        for (const chart of props.charts) {
            if (!chart.compare) continue;
            if ('years' in chart.compare) {
                const { years, label } = chart.compare;
                if (!Number.isInteger(years) || years < 1 || years > MAX_COMPARISON_YEARS) {
                    fail(`wykres "${chart.id}", compare - "years" musi być liczbą całkowitą 1-${MAX_COMPARISON_YEARS}`);
                }
                if (!/\{(year|period)\}/.test(label)) fail(`wykres "${chart.id}", compare - "label" musi zawierać {year} albo {period}`);
                continue;
            }
            try {
                TimeRange.lastHours(1).shiftedBack(chart.compare.period);
            } catch (error) {
                fail(`wykres "${chart.id}", compare - ${(error as Error).message}`);
            }
        }
    }

    public get id(): string { return this.props.id; }
    public get title(): string { return this.props.title; }
    public get charts(): readonly ReportChartDefinition[] { return this.props.charts; }
    public get rankings(): readonly ReportRankingDefinition[] { return this.props.rankings; }
    public get output(): ReportOutput { return this.props.output; }
    public get email(): ReportEmail { return this.props.email; }

    public hasChart(id: string): boolean {
        return this.props.charts.some(c => c.id === id);
    }

    public get forecasts(): readonly ReportForecastDefinition[] { return this.props.forecasts; }

    public hasForecast(id: string): boolean {
        return this.props.forecasts.some(f => f.id === id);
    }

    public hasRanking(id: string): boolean {
        return this.props.rankings.some(r => r.id === id);
    }

    /** {attention} - " – wymaga uwagi: N" albo pusty tekst */
    public subjectFor(generatedAt: Date, period: TimeRange, attentionCount = 0): string {
        return this.props.email.subject
            .replace(/{title}/g, this.props.title)
            .replace(/{date}/g, formatIsoDay(generatedAt))
            .replace(/{period}/g, period.periodLabel)
            .replace(/{attention}/g, attentionCount > 0 ? ` – wymaga uwagi: ${attentionCount}` : '');
    }

    /** Nazwa pliku wyniku (bez rozszerzenia) */
    public fileNameFor(generatedAt: Date, period: TimeRange): string {
        return this.props.output.fileName
            .replace(/{id}/g, this.props.id)
            .replace(/{date}/g, formatIsoDay(generatedAt))
            .replace(/{period}/g, period.periodSlug)
            .replace(/{datetime}/g, formatFileStamp(generatedAt))
            .replace(/[^\w.-]+/g, '_');
    }
}

/** refId unikalne; wyrażenia i analizy wskazują istniejące zapytania */
function checkQueryReferences(chartId: string, queries: readonly ReportQuery[], fail: (message: string) => never): void {
    const refs = new Set<string>();
    for (const q of queries) {
        if (!q.refId) continue;
        if (refs.has(q.refId)) fail(`wykres "${chartId}": zduplikowany refId ${q.refId}`);
        refs.add(q.refId);
    }
    const analyses = new Set(queries.filter(q => q.type === 'analysis' && q.refId).map(q => q.refId!));
    const inputsOf = (q: ReportQuery) => (q.type === 'math' ? new MathExpression(q.query).refs : q.type ? [q.query] : []);
    for (const q of queries) {
        const name = q.refId ?? q.alias ?? 'zapytanie';
        for (const ref of inputsOf(q)) {
            if (!refs.has(ref) || ref === q.refId) fail(`wykres "${chartId}": ${name} odwołuje się do nieistniejącego zapytania ${ref}`);
            // wynik analizy (linie trendu, prognozy) nie jest serią danych - nie może być wejściem
            if (analyses.has(ref)) fail(`wykres "${chartId}": ${name} odwołuje się do analizy ${ref} - wejściem może być zapytanie albo wyrażenie`);
        }
    }
    // cykle między wyrażeniami (C = $D, D = $C)
    const byRef = new Map(queries.filter(q => q.refId).map(q => [q.refId!, q]));
    const state = new Map<string, 'visiting' | 'done'>();
    const visit = (ref: string, path: string[]): void => {
        if (state.get(ref) === 'done') return;
        if (state.get(ref) === 'visiting') fail(`wykres "${chartId}": odwołanie cykliczne ${[...path, ref].join(' -> ')}`);
        state.set(ref, 'visiting');
        const q = byRef.get(ref);
        if (q) for (const input of inputsOf(q)) visit(input, [...path, ref]);
        state.set(ref, 'done');
    };
    for (const ref of byRef.keys()) visit(ref, []);
}
