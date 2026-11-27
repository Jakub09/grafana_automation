import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DashboardRepository } from '../../domain/dashboard/dashboard.repository';
import { Attachment, createEmailMessage, InlineImage, parseRecipients } from '../../domain/notification/email-message';
import { NewPanel } from '../../domain/dashboard/dashboard';
import { conditionalErrors, findPlaceholders, RawHtml, renderTemplate, TemplateValue } from '../../domain/notification/html-template';
import { AttentionItem, evaluateAttention, hasAttentionRules } from '../../domain/reporting/attention';
import { computeRanking, RankingRow } from '../../domain/reporting/ranking';
import {
    BlueprintChartSource, ReportChartDefinition, ReportComparison, ReportDefinition, ReportForecastDefinition, ReportFormat, ReportRankingDefinition,
} from '../../domain/reporting/report-definition';
import { DAY_MS, forecast } from '../../domain/forecasting/forecast';
import { parseDurationMs } from '../../domain/shared/time-range';
import { conclusions, detailTables, ForecastFormatter, forecastChart, SeriesForecast, sortByRisk, summaryTable, Table } from './forecast-report';
import { formatValue } from '../../domain/charting/units';
import { ReportDefinitionRepository } from '../../domain/reporting/report-definition.repository';
import { TimeRange, TimeRangeSpec } from '../../domain/shared/time-range';
import { NoDataError, NotFoundError, ValidationError } from '../../shared/errors';
import { elapsedMs, logger } from '../../shared/logger';
import { metrics } from '../../shared/metrics';
import { CpuPacer, RateLimiter } from '../../shared/pacing';
import { formatDisplayDate, formatDisplayDay, formatQuarter } from '../../shared/time-format';
import { ChartComparison, ChartService, ChartSpec, RenderedChart, SeriesSpec } from '../charting/chart.service';
import { BlueprintPlans, MailSender, ReportDocument, ReportEventRepository, ReportFiles, ReportWriter, TemplateRepository } from '../ports';
import { createAnalysis, globToRegExp } from '../charting/analyses';
import { Chart } from '../../domain/charting/chart';
import { detectEvents, EventScan, eventStatus, mergeEvents, StoredEvent, typicalStep, visibleEvents } from '../../domain/reporting/events';
import { CachedSeries, loadHistory, SeriesHistoryCache } from './series-history';
import { Stylesheets } from '../stylesheets';
import {
    attentionHtml, chartImageHtml, TOC_MARKER, withTableOfContents, ChartEventRow, eventsTable, eventSummary, forecastSeriesHtml, noDataHtml, notesHtml, rankingTable, sectionHeadingHtml, statsTable, statsTableHtml, tableHtml,
    titledTableHtml,
} from './report-html';

export interface ReportServiceOptions {
    outputPath: string;
    /** Udział CPU (% jednego rdzenia) dla obliczeń raportu */
    cpuLimitPercent?: number;
    /** Najwięcej raportów jednocześnie */
    maxConcurrent?: number;
    /** Pamięć podręczna historii prognoz */
    history?: { cache: SeriesHistoryCache; refreshDays: number; fullRefreshDays: number };
    /** Zapis zdarzeń (nagłych wzrostów i spadków) z wyjaśnieniami; bez niego zdarzenia są tylko oznaczane */
    events?: ReportEventRepository;
    /** Style z plików CSS (REPORT_CSS_PATH, <link> w szablonie) wpisywane w style="..." */
    stylesheets?: Stylesheets;
}

export interface RunReportOptions {
    /** Wyślij e-mail (domyślnie wg "email.enabled" w definicji) */
    email?: boolean;
    /** Nadpisuje odbiorców z definicji */
    recipients?: string[];
    /** Formaty plików (domyślnie wg "output.formats"); [] - bez zapisu */
    formats?: ReportFormat[];
    /** Katalog wyników (domyślnie wg "output.directory") */
    outputDirectory?: string;
    /** Nadpisuje zakres wszystkich wykresów, np. raport za wrzesień: { from: "2026-09-01", to: "2026-09-30" } */
    timeRange?: TimeRangeSpec;
    /** Raport za kwartał "2026Q3"; wykresy z własnym zakresem (np. trend roczny) - jak przy uruchomieniu zaraz po kwartale */
    quarter?: string;
    /** Zapisz wykryte zdarzenia do events.json (domyślnie tak) */
    saveEvents?: boolean;
}

export interface DetectEventsOptions {
    timeRange?: TimeRangeSpec;
    quarter?: string;
    /** Zapisz do events.json (domyślnie tak) */
    save?: boolean;
}

/** Zdarzenia pokazywane w raporcie; undescribed - bez wyjaśnienia i bez wykluczenia */
export interface ReportEventsResult {
    items: StoredEvent[];
    added: StoredEvent[];
    undescribed: number;
    /** Plik ze zdarzeniami (gdy zapis się powiódł) */
    file?: string;
    error?: string;
}

export interface ReportRunResult {
    reportId: string;
    subject: string;
    /** label - okres raportu: "Q3 2026", "09.2026", "2026" albo daty */
    period: { from: string; to: string; label: string };
    emailed: boolean;
    recipients: string[];
    /** Powód niewysłania maila mimo włączonej wysyłki (np. email.onlyIfAttention bez pozycji) */
    emailSkipped?: string;
    charts: { id: string; title: string; from: string; to: string; filePath: string | null; error?: string }[];
    rankings: { id: string; title: string; from: string; to: string; rows: RankingRow[]; error?: string }[];
    forecasts: {
        id: string;
        title: string;
        horizonDays: number;
        series: {
            label: string; error?: string; model?: string; slopePerDay?: number;
            max?: { p50: number; p95: number; p99: number }; capacity?: number; capacityProbability?: number;
            validationCoverage95?: number | null; warnings?: string[];
        }[];
    }[];
    attention: AttentionItem[];
    /** Tylko gdy raport ma włączone wykrywanie ("events") */
    events?: ReportEventsResult;
    files: ReportFiles;
}

export interface ReportValidation {
    reportId: string;
    valid: boolean;
    errors: string[];
}

/** Porównanie z definicji raportu -> okresy wykresu (poprzednie lata od najnowszego) */
function comparisonSpec(compare: ReportComparison, range: TimeRange): ChartComparison {
    const label = (r: TimeRange) => compare.label.replaceAll('{year}', r.yearLabel).replaceAll('{period}', r.periodLabel);
    if ('years' in compare) {
        return {
            overlay: compare.overlay,
            currentLabel: label(range),
            periods: Array.from({ length: compare.years }, (_, i) => range.yearsBack(i + 1))
                .map((r, i) => ({ range: r, label: label(r), yearsBack: i + 1 })),
        };
    }
    const previous = range.shiftedBack(compare.period);
    return { overlay: compare.overlay, periods: [{ range: previous, label: label(previous) }] };
}

interface GeneratedChart {
    definition: ReportChartDefinition;
    title: string;
    range: TimeRange;
    rendered: RenderedChart | null; // null = brak danych
    events?: ChartEventRow[];
}

/** Zdarzenia zbierane w trakcie raportu: plik wczytany raz na początku, zapisany raz na końcu */
interface EventSession {
    stored: StoredEvent[];
    scans: EventScan[];
    added: StoredEvent[];
    shown: StoredEvent[];
    /** Plik niepoprawny / nieczytelny - raport bez opisów, plik nie jest zmieniany */
    error?: string;
}

interface GeneratedForecast {
    definition: ReportForecastDefinition;
    title: string;
    range: TimeRange;
    formatter: ForecastFormatter;
    /** Wszystkie serie, od najbardziej zagrożonej */
    items: SeriesForecast[];
    /** Serie z pełną analizą i wykresem */
    details: { item: SeriesForecast; chartPath: string; chart: import('../../domain/charting/chart').Chart }[];
}

interface GeneratedRanking {
    definition: ReportRankingDefinition;
    title: string;
    range: TimeRange;
    rows: RankingRow[];
    table: { headers: string[]; rows: string[][] } | null; // null = brak danych
}

/** Dopasowanie nazwy do wzorców (z *); brak wzorców = wszystko */
const matches = (value: string, patterns?: readonly string[]) => !patterns?.length
    || patterns.some(p => new RegExp(`^${p.split('*').map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(value));


export class ReportService {
    constructor(
        private readonly definitions: ReportDefinitionRepository,
        private readonly dashboards: DashboardRepository,
        private readonly charts: ChartService,
        private readonly templates: TemplateRepository,
        private readonly mail: MailSender,
        private readonly writer: ReportWriter,
        private readonly options: ReportServiceOptions,
        private readonly plans?: BlueprintPlans,
    ) {
        this.queue = new RateLimiter(options.maxConcurrent ?? 1);
    }

    /** Raporty generowane po kolei (REPORT_MAX_CONCURRENT) - kolejne wywołania API czekają */
    private readonly queue: RateLimiter;

    public list(): Promise<ReportDefinition[]> {
        return this.definitions.list();
    }

    public async get(id: string): Promise<ReportDefinition> {
        const definition = await this.definitions.findById(id);
        if (!definition) throw new NotFoundError(`Raport ${id} nie istnieje`);
        return definition;
    }

    /** Sprawdza szablon, odwołania {{CHART:id}} oraz panele Grafany - bez pobierania danych */
    public async validate(id: string): Promise<ReportValidation> {
        const errors: string[] = [];
        try {
            const definition = await this.get(id);
            const template = await this.templates.load(definition.props.templatePath);
            // pliki CSS (bazowy i dołączone w szablonie) muszą istnieć
            if (this.options.stylesheets) {
                try {
                    await this.options.stylesheets.prepare(definition.props.templatePath, template);
                } catch (error) {
                    errors.push(`Style CSS: ${(error as Error).message}`);
                }
            }

            errors.push(...conditionalErrors(template));
            for (const placeholder of findPlaceholders(template)) {
                const [key, arg] = placeholder.split(':');
                if (['CHART', 'TABLE', 'NOTES', 'EVENTS'].includes(key) && arg && !definition.hasChart(arg)) {
                    errors.push(`Szablon odwołuje się do nieistniejącego wykresu: {{${placeholder}}}`);
                } else if (key === 'FORECAST' && arg && !definition.hasForecast(arg)) {
                    errors.push(`Szablon odwołuje się do nieistniejącej prognozy: {{${placeholder}}}`);
                } else if (key === 'RANKING' && arg && !definition.hasRanking(arg)) {
                    errors.push(`Szablon odwołuje się do nieistniejącego rankingu: {{${placeholder}}}`);
                } else if (['TITLE', 'PERIOD'].includes(key) && arg && !definition.hasChart(arg) && !definition.hasRanking(arg) && !definition.hasForecast(arg)) {
                    errors.push(`Szablon odwołuje się do nieistniejącego wykresu / rankingu: {{${placeholder}}}`);
                }
            }
            if (definition.forecasts.length > 0 && !/{{\s*FORECAST(S|:)/.test(template)) {
                errors.push('Raport ma prognozy, ale szablon nie zawiera {{FORECASTS}} ani {{FORECAST:id}}');
            }
            if (definition.rankings.length > 0 && !/{{\s*RANKING(S|:)/.test(template)) {
                errors.push('Raport ma rankingi, ale szablon nie zawiera {{RANKINGS}} ani {{RANKING:id}}');
            }
            if (definition.charts.some(c => c.events)) {
                await this.options.events?.load(id).catch(error => errors.push((error as Error).message));
            }
            for (const item of [...definition.charts, ...definition.rankings]) {
                if (item.source.type !== 'blueprint') continue;
                if (!this.plans) {
                    errors.push(`"${item.id}": źródło "blueprint" niedostępne w tej konfiguracji`);
                } else if (!(await this.plans.has(item.source.blueprint))) {
                    errors.push(`"${item.id}": blueprint ${item.source.blueprint} nie istnieje`);
                }
            }
            for (const chart of definition.charts) {
                if (chart.source.type !== 'panel') continue;
                try {
                    await this.panelOf(chart.source.dashboardUid, chart.source.panelId);
                } catch (error) {
                    errors.push(`Wykres "${chart.id}": ${(error as Error).message}`);
                }
            }
        } catch (error) {
            errors.push((error as Error).message);
        }
        return { reportId: id, valid: errors.length === 0, errors };
    }

    public async run(id: string, options: RunReportOptions = {}): Promise<ReportRunResult> {
        const started = process.hrtime.bigint();
        if (this.queue.queued > 0 || this.isBusy) {
            logger.info(`Raport ${id}: czeka w kolejce (inne raporty w toku: ${this.running}, w kolejce: ${this.queue.queued})`);
        }
        return this.queue.run(() => this.runNow(id, options, started));
    }

    private running = 0;

    private get isBusy(): boolean {
        return this.running >= (this.options.maxConcurrent ?? 1);
    }

    private async runNow(id: string, options: RunReportOptions, queuedAt: bigint): Promise<ReportRunResult> {
        const started = process.hrtime.bigint();
        this.running++;
        logger.info(`Raport ${id}: start`, { report: { id, options, queuedMs: Number((started - queuedAt) / 1_000_000n) } });
        try {
            const result = await this.runReport(id, options);
            metrics.inc('reports_total', { report: id, result: 'ok' });
            logger.info(`Raport ${id}: gotowy (${elapsedMs(started)} ms)`, { report: { ...result, durationMs: elapsedMs(started) } });
            return result;
        } catch (error) {
            metrics.inc('reports_total', { report: id, result: 'error' });
            logger.error(`Raport ${id}: błąd`, error);
            throw error;
        } finally {
            this.running--;
        }
    }

    private async runReport(id: string, options: RunReportOptions): Promise<ReportRunResult> {
        const definition = await this.get(id);
        const generatedAt = new Date();
        // limit CPU (REPORT_CPU_LIMIT): przerwy między wykresami i seriami prognozy
        const pacer = new CpuPacer(this.options.cpuLimitPercent ?? 100);
        const cpuStart = process.cpuUsage();
        const sendEmail = options.email ?? definition.email.enabled;
        const recipients = parseRecipients(options.recipients?.length ? options.recipients : definition.email.recipients);
        if (sendEmail && recipients.length === 0) {
            throw new ValidationError(`Raport ${id} nie ma odbiorców - podaj "email.recipients" w definicji albo odbiorców przy uruchomieniu`);
        }

        // Załącznik PDF wymaga wygenerowania PDF, nawet jeśli nie ma go w formatach
        const formats = new Set(options.formats ?? definition.output.formats);
        if (sendEmail && definition.email.attachPdf) formats.add('pdf');

        // 1. Wykresy (brak danych dla jednego wykresu nie przerywa raportu)
        const { reportRange, rangeOf } = this.rangesFor(definition, options, generatedAt);
        const generated: GeneratedChart[] = [];
        const attention: AttentionItem[] = [];
        const session = await this.openEvents(definition);
        for (const chartDef of definition.charts) {
            const range = rangeOf(chartDef.timeRange);
            const specs = await this.specsFor(chartDef, range);
            if (specs.length === 0) {
                logger.warn(`[ReportService] ${definition.id}: wykres "${chartDef.id}" - blueprint nie dał żadnego panelu (filtry / brak aktywnych danych)`);
                generated.push({ definition: chartDef, title: chartDef.title ?? chartDef.id, range, rendered: null });
            }
            for (const spec of specs) {
                await pacer.pace();
                try {
                    let events: ChartEventRow[] | undefined;
                    const rendered = await this.charts.render(spec, `report-${definition.id}-${chartDef.id}`, chart => {
                        if (session && chartDef.events) events = this.markEvents(session, chartDef, spec, chart);
                    });
                    generated.push({ definition: chartDef, title: spec.title, range, rendered, events });
                    if (hasAttentionRules(chartDef.attention)) {
                        for (const series of rendered.chart.sourceSeries) {
                            attention.push(...evaluateAttention(chartDef.attention, series, this.attentionContext(spec.title, range, spec.grafanaUnit)));
                        }
                    }
                } catch (error) {
                    if (!(error instanceof NoDataError)) throw error;
                    logger.warn(`[ReportService] ${definition.id}: ${error.message}`);
                    generated.push({ definition: chartDef, title: spec.title, range, rendered: null });
                }
            }
        }

        const events = session && await this.closeEvents(definition, session, options.saveEvents ?? true);

        // 2. Rankingi (np. najszybciej rosnące serie)
        const rankings: GeneratedRanking[] = [];
        for (const rankingDef of definition.rankings) {
            await pacer.pace();
            const range = rangeOf(rankingDef.timeRange);
            const title = rankingDef.title ?? rankingDef.id;
            const series = await this.charts.fetchSeries({
                series: await this.rankingSeries(rankingDef),
                range,
                interval: rankingDef.interval,
                database: rankingDef.database ?? await this.blueprintDatabase(rankingDef.source),
            });
            const format = (v: number) => formatValue(v, rankingDef.unit);
            const rows = computeRanking(series, { ...rankingDef, now: range.to.getTime() });
            if (hasAttentionRules(rankingDef.attention)) {
                for (const s of series) attention.push(...evaluateAttention(rankingDef.attention, s, this.attentionContext(title, range, rankingDef.unit)));
            }
            if (rows.length === 0) logger.warn(`[ReportService] ${definition.id}: ranking "${rankingDef.id}" - brak danych`);
            rankings.push({
                definition: rankingDef, title, range, rows,
                table: rows.length ? rankingTable(rows, rankingDef.metric, format, rankingDef.threshold) : null,
            });
        }
        // 2b. Prognozy maksymalnej zajętości (trend + EVT + Monte Carlo)
        const forecasts: GeneratedForecast[] = [];
        for (const forecastDef of definition.forecasts) {
            forecasts.push(await this.runForecast(definition, forecastDef, generatedAt, attention, pacer));
        }
        await pacer.pace();
        const cpu = process.cpuUsage(cpuStart);
        logger.info(`Raport ${id}: obliczenia - CPU ${Math.round((cpu.user + cpu.system) / 1000)} ms, przerwy ${Math.round(pacer.pausedMs)} ms`
            + ` (limit CPU ${pacer.limitPercent}%)`, { report: { id, cpuMs: Math.round((cpu.user + cpu.system) / 1000), pausedMs: Math.round(pacer.pausedMs) } });

        if (attention.length) {
            logger.info(`Raport ${definition.id}: wymaga uwagi - ${attention.length} poz.`, { attention });
        }

        // 3. HTML: wersja do zapisu (obrazy osadzane z file://) i do maila (cid:)
        const raw = await this.templates.load(definition.props.templatePath);
        const styled = await this.options.stylesheets?.prepareOrPlain(definition.props.templatePath, raw,
            error => logger.error(`Raport ${definition.id}: style CSS - raport bez stylów: ${error.message}`, error));
        const template = styled?.template ?? raw;
        const placeholders = new Set(findPlaceholders(template));
        const htmlFor = (imageSrc: (g: GeneratedChart) => string, forecastSrc: (filePath: string) => string, inlineStyles = true) => {
            const rendered = renderTemplate(template, this.templateValues(definition, generated, rankings, forecasts, attention, reportRange, generatedAt, imageSrc, forecastSrc, placeholders));
            // {{TOC}}: spis treści z nagłówków gotowego raportu (przed CSS inlining - klasy ga-toc-* dostają style)
            const html = withTableOfContents(rendered);
            return styled && inlineStyles ? styled.style(html) : html;
        };
        const fileSrc = (g: GeneratedChart) => pathToFileURL(g.rendered!.filePath).href;
        const forecastFileSrc = (file: string) => pathToFileURL(file).href;
        // PDF: wydruk tego samego HTML; wykresy rysowane wektorowo z modelu (src = klucz w "charts"), nie z obrazu
        const printFor = () => {
            const charts = new Map<string, Chart>();
            const forecastCharts = new Map(forecasts.flatMap(f => f.details.map(d => [d.chartPath, d.chart] as const)));
            const html = htmlFor(g => {
                const src = `ga-chart:${generated.indexOf(g)}`;
                charts.set(src, g.rendered!.chart);
                return src;
            }, file => {
                const chart = forecastCharts.get(file);
                if (!chart) return forecastFileSrc(file);
                const src = `ga-forecast:${[...forecastCharts.keys()].indexOf(file)}`;
                charts.set(src, chart);
                return src;
            });
            return { html, charts };
        };

        // 4. Pliki HTML / PDF
        let files: ReportFiles = {};
        if (formats.size > 0) {
            const directory = (options.outputDirectory ?? definition.output.directory ?? path.join(this.options.outputPath, '{id}'))
                .replace(/{id}/g, definition.id);
            files = await this.writer.write({
                directory: path.resolve(directory),
                fileName: definition.fileNameFor(generatedAt, reportRange),
                title: definition.title,
                html: htmlFor(fileSrc, forecastFileSrc),
                // paczka do edycji: klasy i osobne pliki CSS zamiast stylów inline
                ...(formats.has('package') ? {
                    package: {
                        html: htmlFor(fileSrc, forecastFileSrc, false),
                        stylesheets: styled?.stylesheets ?? [],
                        templatePath: definition.props.templatePath,
                    },
                } : {}),
                document: this.documentFor(definition, generated, rankings, forecasts, attention, reportRange, generatedAt),
                ...(formats.has('pdf') ? { print: printFor() } : {}),
                formats: [...formats],
                pdf: definition.output.pdf,
            });
        }

        // 5. E-mail (z email.onlyIfAttention - tylko gdy coś wymaga uwagi)
        const subject = definition.subjectFor(generatedAt, reportRange, attention.length);
        let emailSkipped: string | undefined;
        if (sendEmail && definition.email.onlyIfAttention && attention.length === 0) {
            emailSkipped = 'brak pozycji "wymaga uwagi" (email.onlyIfAttention)';
            logger.info(`Raport ${definition.id}: e-mail pominięty - ${emailSkipped}`);
        }
        const emailed = sendEmail && !emailSkipped;
        if (emailed) {
            const contentIdOf = (index: number) => `report-${definition.id}-${index}-${generatedAt.getTime()}@grafana.report`;
            const forecastFiles = forecasts.flatMap(f => f.details.map(d => d.chartPath));
            const forecastIdOf = (file: string) => `report-${definition.id}-f${forecastFiles.indexOf(file)}-${generatedAt.getTime()}@grafana.report`;
            const inlineImages: InlineImage[] = [
                ...generated
                    .map((g, index) => ({ g, index }))
                    .filter(({ g }) => g.rendered)
                    .map(({ g, index }) => ({ contentId: contentIdOf(index), filePath: g.rendered!.filePath })),
                ...forecastFiles.map(file => ({ contentId: forecastIdOf(file), filePath: file })),
            ];
            const attachments: Attachment[] = definition.email.attachPdf && files.pdf
                ? [{ fileName: path.basename(files.pdf), filePath: files.pdf, contentType: 'application/pdf' }]
                : [];
            await this.mail.send(createEmailMessage({
                to: recipients,
                subject,
                html: htmlFor(g => `cid:${contentIdOf(generated.indexOf(g))}`, file => `cid:${forecastIdOf(file)}`),
                inlineImages,
                attachments,
            }));
        }

        return {
            reportId: definition.id,
            subject,
            period: { from: reportRange.from.toISOString(), to: reportRange.to.toISOString(), label: reportRange.periodLabel },
            emailed,
            recipients: emailed ? recipients : [],
            ...(emailSkipped ? { emailSkipped } : {}),
            charts: generated.map(g => ({
                id: g.definition.id,
                title: g.title,
                from: g.range.from.toISOString(),
                to: g.range.to.toISOString(),
                filePath: g.rendered?.filePath ?? null,
                ...(g.rendered ? {} : { error: 'brak danych' }),
            })),
            rankings: rankings.map(r => ({
                id: r.definition.id,
                title: r.title,
                from: r.range.from.toISOString(),
                to: r.range.to.toISOString(),
                rows: r.rows,
                ...(r.rows.length ? {} : { error: 'brak danych' }),
            })),
            forecasts: forecasts.map(f => ({
                id: f.definition.id,
                title: f.title,
                horizonDays: f.formatter.horizonDays,
                series: f.items.map(i => (i.result ? {
                    label: i.label,
                    model: i.result.models.find(m => m.selected)?.name,
                    slopePerDay: i.result.models.find(m => m.selected)?.slopePerDay,
                    max: { p50: i.result.simulation.max.p50, p95: i.result.simulation.max.p95, p99: i.result.simulation.max.p99 },
                    ...(i.capacity !== undefined ? { capacity: i.capacity, capacityProbability: i.result.simulation.capacity?.probability } : {}),
                    validationCoverage95: i.result.validation?.coverage95 ?? null,
                    warnings: i.result.warnings,
                } : { label: i.label, error: i.error })),
            })),
            attention,
            ...(events ? { events } : {}),
            files,
        };
    }

    /** Wykrycie nagłych wzrostów i spadków bez generowania raportu - np. żeby dopisać wyjaśnienia przed wysyłką */
    public async detectEvents(id: string, options: DetectEventsOptions = {}): Promise<ReportEventsResult> {
        const definition = await this.get(id);
        const session = await this.openEvents(definition);
        if (!session) throw new ValidationError(`Raport ${id} nie ma włączonego wykrywania zdarzeń - dodaj "events" w report.json`);
        const { rangeOf } = this.rangesFor(definition, options, new Date());
        for (const chartDef of definition.charts) {
            if (!chartDef.events) continue;
            const range = rangeOf(chartDef.timeRange);
            for (const spec of await this.specsFor(chartDef, range)) {
                // bez zapytań o okresy porównawcze - zdarzenia dotyczą tylko bieżącego
                this.markEvents(session, chartDef, spec, await this.charts.build({ ...spec, comparison: undefined }));
            }
        }
        return this.closeEvents(definition, session, options.save ?? true);
    }

    /**
     * Zakres raportu i zakresy wykresów / rankingów. timeRange (--from/--to) nadpisuje wszystkie, quarter - tylko zakres
     * raportu: elementy z własnym zakresem liczą go względem końca kwartału.
     */
    private rangesFor(definition: ReportDefinition, options: { timeRange?: TimeRangeSpec; quarter?: string }, now: Date) {
        if (options.timeRange && options.quarter) throw new ValidationError('Podaj kwartał albo zakres od-do, nie oba');
        const quarter = options.quarter ? TimeRange.quarter(options.quarter, now) : null;
        const reportRange = quarter?.range ?? TimeRange.fromSpec(options.timeRange ?? definition.props.timeRange, now);
        const rangeOf = (spec?: TimeRangeSpec) => (options.timeRange || !spec ? reportRange : TimeRange.fromSpec(spec, quarter?.asOf ?? now));
        return { reportRange, rangeOf };
    }

    /** null - żaden wykres nie ma włączonego wykrywania */
    private async openEvents(definition: ReportDefinition): Promise<EventSession | null> {
        if (!definition.charts.some(c => c.events)) return null;
        const session: EventSession = { stored: [], scans: [], added: [], shown: [] };
        try {
            session.stored = await this.options.events?.load(definition.id) ?? [];
        } catch (error) {
            session.error = (error as Error).message;
            logger.error(`Raport ${definition.id}: zdarzenia bez opisów, plik nie będzie zmieniany - ${session.error}`, error);
        }
        return session;
    }

    /** Wykrywa zdarzenia na wykresie, łączy z zapisanymi i nanosi oznaczenia */
    private markEvents(session: EventSession, chartDef: ReportChartDefinition, spec: ChartSpec, chart: Chart): ChartEventRow[] {
        const rules = chartDef.events!;
        const patterns = rules.series?.map(globToRegExp);
        const sources = chart.sourceSeries.filter(s => s.points.length > 0);
        const unitOf = new Map(sources.map(s => [s.label, s.axis === 'right' ? chart.rightUnit : spec.grafanaUnit]));
        const scan: EventScan = {
            chart: chartDef.id,
            ...(chartDef.source.type === 'blueprint' ? { panel: spec.title } : {}),
            from: spec.range.from.getTime(),
            to: spec.range.to.getTime(),
            series: sources.map(s => ({
                label: s.label,
                toleranceMs: Math.max(parseDurationMs(rules.window), 2 * typicalStep(s.points)),
                detected: !patterns || patterns.some(p => p.test(s.label))
                    ? detectEvents(s.points, rules).map(d => ({ ...d, summary: eventSummary(d.from, d.to, unitOf.get(s.label)) })) : [],
            })),
        };
        const merged = mergeEvents(session.stored, scan);
        session.stored = merged.events;
        session.added.push(...merged.added);
        session.scans.push(scan);

        const visible = visibleEvents(merged, scan, sources);
        for (const e of visible) {
            session.shown.push(e.event);
            chart.addEvent({
                timestamp: e.timestamp, value: e.value, direction: e.direction, number: e.number,
                axis: sources.find(s => s.label === e.event.series)?.axis ?? 'left',
            });
        }
        return visible.map(e => ({ ...e, unit: unitOf.get(e.event.series) }));
    }

    private async closeEvents(definition: ReportDefinition, session: EventSession, save: boolean): Promise<ReportEventsResult> {
        const { added, shown } = session;
        const result: ReportEventsResult = { items: shown, added, undescribed: shown.filter(e => eventStatus(e) === 'bez wyjaśnienia').length };
        if (session.error) {
            result.error = session.error;
        } else if (save && this.options.events) {
            try {
                // scalenie z aktualną treścią pliku - wyjaśnienie dopisane w trakcie raportu nie ginie
                result.file = await this.options.events.update(definition.id, current =>
                    session.scans.reduce((events, scan) => mergeEvents(events, scan).events, current));
            } catch (error) {
                result.error = (error as Error).message;
                logger.error(`Raport ${definition.id}: nie zapisano zdarzeń - ${result.error}`, error);
            }
        }
        logger.info(`Raport ${definition.id}: zdarzenia ${shown.length} (nowe: ${added.length}, bez wyjaśnienia: ${result.undescribed})`,
            { events: { report: definition.id, file: result.file, error: result.error, added } });
        return result;
    }

    /**
     * Prognoza: historia dzienna (interwał 1 dzień), analiza każdej serii, wykresy dla najbardziej zagrożonych.
     * Obliczenia są synchroniczne - między seriami oddajemy pętlę zdarzeń (serwer obsługuje w tym czasie webhooki).
     */
    private async runForecast(
        definition: ReportDefinition, def: ReportForecastDefinition, generatedAt: Date, attention: AttentionItem[], pacer: CpuPacer,
    ): Promise<GeneratedForecast> {
        const started = process.hrtime.bigint();
        const range = TimeRange.fromSpec(def.timeRange, generatedAt);
        const title = def.title ?? def.id;
        const horizonDays = Math.round(parseDurationMs(def.horizon) / DAY_MS);
        const formatter = new ForecastFormatter(def.unit, horizonDays);
        const series = await this.forecastHistory(definition, def, range);
        // pojemność: stała albo ostatnia wartość serii o tej samej etykiecie (np. TOTAL.GB danego SG)
        const capacityOf = new Map<string, number>();
        if (def.capacity !== undefined && typeof def.capacity !== 'number') {
            const capacitySeries = await this.charts.fetchSeries({
                series: def.queries.map(q => ({ query: (def.capacity as { query: string }).query, alias: q.alias })),
                range: TimeRange.of(new Date(range.to.getTime() - 30 * DAY_MS), range.to), interval: '1d', database: def.database,
            });
            for (const s of capacitySeries) if (s.points.length) capacityOf.set(s.label, s.points[s.points.length - 1].value);
        }

        const items: SeriesForecast[] = [];
        for (const s of series) {
            await pacer.pace();
            const capacity = typeof def.capacity === 'number' ? def.capacity : capacityOf.get(s.label);
            try {
                const result = forecast(s.points, {
                    horizonDays, simulations: def.simulations, seed: def.seed, trendModel: def.trendModel,
                    loessSpan: def.loessSpan, quantileTau: def.quantileTau, trendFromLastChange: def.trendFromLastChange,
                    evt: def.evt, maxGapDays: def.maxGapDays, capacity,
                    backtest: { enabled: def.backtest.enabled, origins: def.backtest.origins, simulations: def.backtest.simulations },
                });
                items.push({ label: s.label, result, capacity, last: s.points[s.points.length - 1]?.value ?? null });
            } catch (error) {
                logger.warn(`[ReportService] ${definition.id}: prognoza "${s.label}" - ${(error as Error).message}`);
                items.push({ label: s.label, result: null, error: (error as Error).message, capacity, last: s.points[s.points.length - 1]?.value ?? null });
            }
        }
        const sorted = sortByRisk(items);
        const details: GeneratedForecast['details'] = [];
        for (const item of sorted.filter(i => i.result).slice(0, def.details)) {
            const chart = forecastChart(item, formatter, `${title}: ${item.label}`);
            details.push({ item, chart, chartPath: await this.charts.renderChart(chart, `forecast-${definition.id}-${def.id}`) });
        }
        if (def.attentionProbability !== undefined) {
            for (const item of sorted) {
                const c = item.result?.simulation.capacity;
                if (c && c.probability >= def.attentionProbability) {
                    attention.push({
                        source: title, series: item.label,
                        message: `prawdopodobieństwo przekroczenia pojemności ${formatter.value(c.value)} w ciągu ${formatter.horizonLabel}: `
                            + `${(c.probability * 100).toLocaleString('pl-PL', { maximumFractionDigits: 1 })}% `
                            + `(P95 maksimum: ${formatter.value(item.result!.simulation.max.p95)})`,
                    });
                }
            }
        }
        logger.info(`Raport ${definition.id}: prognoza "${def.id}" - ${series.length} serii (${elapsedMs(started)} ms)`, {
            forecast: { id: def.id, series: series.length, errors: items.filter(i => !i.result).length, horizonDays },
        });
        return { definition: def, title, range, formatter, items: sorted, details };
    }

    /**
     * Historia dzienna do prognozy. Z pamięcią podręczną (domyślnie): z InfluxDB tylko ostatnie dni,
     * reszta z pliku; całość co REPORT_CACHE_FULL_REFRESH_DAYS albo po zmianie zapytań / dłuższym zakresie.
     */
    private async forecastHistory(definition: ReportDefinition, def: ReportForecastDefinition, range: TimeRange): Promise<CachedSeries[]> {
        const fetch = async (r: TimeRange) => (await this.charts.fetchSeries({
            series: def.queries.map(q => ({ query: q.query, alias: q.alias })), range: r, interval: '1d', database: def.database,
        })).map(s => ({ label: s.label, points: [...s.points] }));
        const history = this.options.history;
        if (!history || !def.cache) return fetch(range);

        // klucz: zapytania i baza - zmiana zapytania = nowy wpis (stary nie jest używany)
        const key = createHash('sha256').update(JSON.stringify({ database: def.database ?? null, queries: def.queries.map(q => [q.query, q.alias]) })).digest('hex');
        // uszkodzony / zablokowany plik pamięci podręcznej nie zatrzymuje raportu - wtedy cała historia z bazy
        const label = `Raport ${definition.id}: prognoza "${def.id}" - pamięć podręczna`;
        const cache: SeriesHistoryCache = {
            get: k => {
                try { return history.cache.get(k); } catch (error) { logger.warn(`${label}: odczyt nieudany`, error); return null; }
            },
            put: (k, entry, description) => {
                try { history.cache.put(k, entry, description); } catch (error) { logger.warn(`${label}: zapis nieudany`, error); }
            },
        };
        const result = await loadHistory(cache, key, `${definition.id}/${def.id}`, range, fetch, history);
        const days = Math.round((result.fetched.to - result.fetched.from) / DAY_MS);
        logger.info(`Raport ${definition.id}: prognoza "${def.id}" - historia ${result.mode === 'full' ? 'pobrana w całości' : 'z pamięci podręcznej'}`
            + `, z InfluxDB ${days} dni (od ${formatDisplayDay(new Date(result.fetched.from))})`,
        { forecast: { id: def.id, cache: result.mode, fetchedDays: days, series: result.series.length } });
        return result.series;
    }

    private attentionContext(source: string, range: TimeRange, unit?: string) {
        return {
            source,
            now: range.to.getTime(),
            formatValue: (v: number) => formatValue(v, unit),
            formatDay: (t: number) => formatDisplayDay(new Date(t)),
        };
    }

    private documentFor(
        definition: ReportDefinition, generated: GeneratedChart[], rankings: GeneratedRanking[], forecasts: GeneratedForecast[],
        attention: AttentionItem[], range: TimeRange, generatedAt: Date,
    ): ReportDocument {
        const period = (r: TimeRange) => `${formatDisplayDate(r.from)} – ${formatDisplayDate(r.to)}`;
        return {
            title: definition.title,
            description: definition.props.description ?? '',
            period: range.calendarLabel ? `${range.calendarLabel} (${period(range)})` : period(range),
            generatedAt: formatDisplayDate(generatedAt),
            attention: attention.map(a => `${a.series} (${a.source}): ${a.message}`),
            sections: [
                ...generated.map(g => ({
                    kind: 'chart' as const,
                    title: g.title,
                    period: period(g.range),
                    chart: g.rendered?.chart ?? null,
                    notes: g.rendered?.notes ?? [],
                    table: g.rendered ? statsTable(g.rendered) : null,
                    events: (g.rendered && g.events && eventsTable(g.events, g.rendered)) ?? undefined,
                })),
                ...rankings.map(r => ({
                    kind: 'table' as const,
                    title: r.title,
                    period: period(r.range),
                    chart: null,
                    notes: r.table ? [] : ['Brak danych'],
                    table: r.table,
                })),
                ...forecasts.flatMap(f => {
                    const summary = summaryTable(f.items, f.formatter);
                    const tableSection = (t: Table, prefix: string) => ({
                        kind: 'table' as const, title: `${prefix}${t.title}`, period: period(f.range), chart: null, notes: [], table: { headers: t.headers, rows: t.rows },
                    });
                    return [
                        tableSection(summary, `${f.title}: `),
                        ...f.details.flatMap(d => {
                            const [first, ...rest] = detailTables(d.item, f.formatter);
                            return [
                                {
                                    kind: 'chart' as const, title: `${f.title}: ${d.item.label}`, period: period(f.range), chart: d.chart,
                                    notes: conclusions(d.item, f.formatter), table: { headers: first.headers, rows: first.rows },
                                },
                                ...rest.map(t => tableSection(t, `${d.item.label}: `)),
                            ];
                        }),
                    ];
                }),
            ],
        };
    }

    /** Specyfikacje wykresów: jedna dla zapytań / panelu, wiele dla źródła "blueprint" */
    private async specsFor(chartDef: ReportChartDefinition, range: TimeRange): Promise<ChartSpec[]> {
        const analyses = chartDef.analyses?.map(createAnalysis) ?? [];
        const common = {
            width: chartDef.width,
            height: chartDef.height,
            interval: chartDef.interval,
            ...(chartDef.compare ? { comparison: comparisonSpec(chartDef.compare, range) } : {}),
        };
        const withOverrides = (spec: ChartSpec, database?: string): ChartSpec => ({
            ...spec,
            ...common,
            analyses: [...(spec.analyses ?? []), ...analyses], // progi panelu + analizy z raportu
            database: chartDef.database ?? database,
            yLabel: chartDef.yLabel ?? spec.yLabel,
            grafanaUnit: chartDef.unit ?? spec.grafanaUnit,
        });

        const source = chartDef.source;
        if (source.type === 'panel') {
            const panel = await this.panelOf(source.dashboardUid, source.panelId);
            return [withOverrides(ChartService.specFromPanel(panel, range, chartDef.title))];
        }
        if (source.type === 'blueprint') {
            const { database, dashboards } = await this.requirePlans().plan(source.blueprint);
            const title = (generatedTitle: string) => (chartDef.title ? `${chartDef.title}: ${generatedTitle}` : generatedTitle);
            const specs: ChartSpec[] = [];
            for (const d of dashboards.filter(d => matches(d.name, source.dashboards) && (source.includeInactive || d.active))) {
                const panels = d.panels.filter(p => matches(p.name, source.panels) && (source.includeInactive || p.active));
                if (source.layout === 'summary') {
                    if (d.summary) specs.push(withOverrides(this.specFromPlanned(d.summary.panel, range, title(d.summary.panel.title)), database));
                } else if (source.layout === 'dashboard') {
                    if (panels.length) {
                        specs.push(withOverrides({
                            ...this.specFromPlanned(panels[0].panel, range, title(d.title)),
                            // refId unikalne w obrębie wykresu (P0_A, P1_A...) - wyrażenia każdego panelu liczone z jego zapytań
                            series: panels.flatMap((p, i) => p.panel.queries.map(q => ({
                                refId: `P${i}_${q.refId}`,
                                query: q.type === 'math' ? q.query.replace(/\$\{?(\w+)\}?/g, `$P${i}_$1`)
                                    : q.type === 'threshold' ? `P${i}_${q.query}` : q.query,
                                type: q.type, condition: q.condition, alias: q.alias, color: q.color, dashed: q.dashed, unit: q.unit, hidden: q.hidden,
                            }))),
                        }, database));
                    }
                } else {
                    for (const p of panels) specs.push(withOverrides(this.specFromPlanned(p.panel, range, title(p.panel.title)), database));
                }
            }
            return specs;
        }
        return [withOverrides({
            title: chartDef.title ?? chartDef.id,
            range,
            series: source.queries.map(q => ({
                refId: q.refId, query: q.query, type: q.type, condition: q.condition, analysis: q.analysis,
                alias: q.alias, color: q.color, dashed: q.dashed, unit: q.unit, hidden: q.hidden,
            })),
        })];
    }

    /** Panel z planu blueprintu -> wykres (jak panel Grafany: jednostka, oś, zakres, progi) */
    private specFromPlanned(panel: Omit<NewPanel, 'gridPos'>, range: TimeRange, title: string): ChartSpec {
        return {
            title,
            range,
            yLabel: panel.axisLabel,
            grafanaUnit: panel.unit,
            datasourceUid: panel.datasourceUid,
            series: panel.queries.map(q => ({
                refId: q.refId, query: q.query, type: q.type, condition: q.condition, alias: q.alias, color: q.color, dashed: q.dashed, unit: q.unit, hidden: q.hidden,
            })),
            yMin: panel.min,
            yMax: panel.max,
            minInterval: panel.minInterval,
            analyses: panel.thresholds?.map(t => createAnalysis({ type: 'threshold', value: t.value, color: t.color, label: `Próg ${t.value}` })),
        };
    }

    /** Serie rankingu: własne zapytania albo wszystkie serie paneli blueprintu (etykieta: panel lub dashboard / seria) */
    private async rankingSeries(def: ReportRankingDefinition): Promise<SeriesSpec[]> {
        const source = def.source;
        if (source.type === 'queries') return source.queries.map(q => ({ query: q.query, alias: q.alias }));
        const { dashboards } = await this.requirePlans().plan(source.blueprint);
        const series: SeriesSpec[] = [];
        for (const d of dashboards.filter(d => matches(d.name, source.dashboards) && (source.includeInactive || d.active))) {
            for (const p of d.panels.filter(p => matches(p.name, source.panels) && (source.includeInactive || p.active))) {
                for (const q of p.panel.queries) {
                    series.push({ query: q.query, alias: p.panel.queries.length === 1 ? p.panel.title : `${d.name} / ${q.alias ?? q.refId}` });
                }
            }
        }
        return series;
    }

    private async blueprintDatabase(source: ReportRankingDefinition['source'] | BlueprintChartSource): Promise<string | undefined> {
        return source.type === 'blueprint' ? (await this.requirePlans().plan(source.blueprint)).database : undefined;
    }

    /** Plan blueprintu zapamiętany na minutę - kilka wykresów / rankingów z jednego schematu = jedno odpytanie InfluxDB */
    private readonly planCache = new Map<string, { at: number; plan: ReturnType<BlueprintPlans['plan']> }>();

    private requirePlans(): Pick<BlueprintPlans, 'plan'> {
        const plans = this.plans;
        if (!plans) throw new ValidationError('Źródło "blueprint" w raporcie wymaga dostępu do blueprintów');
        return {
            plan: name => {
                const cached = this.planCache.get(name);
                if (cached && Date.now() - cached.at < 60_000) return cached.plan;
                const plan = plans.plan(name);
                plan.catch(() => this.planCache.delete(name));
                this.planCache.set(name, { at: Date.now(), plan });
                return plan;
            },
        };
    }

    private async panelOf(dashboardUid: string, panelId: number) {
        const dashboard = await this.dashboards.findByUid(dashboardUid);
        if (!dashboard) throw new NotFoundError(`Dashboard ${dashboardUid} nie istnieje`);
        return dashboard.getPanel(panelId);
    }

    private templateValues(
        definition: ReportDefinition,
        generated: GeneratedChart[],
        rankings: GeneratedRanking[],
        forecasts: GeneratedForecast[],
        attention: AttentionItem[],
        range: TimeRange,
        generatedAt: Date,
        imageSrc: (g: GeneratedChart) => string,
        forecastSrc: (filePath: string) => string,
        placeholders: ReadonlySet<string>,
    ): Record<string, TemplateValue> {
        const values: Record<string, TemplateValue> = {
            REPORT_TITLE: definition.title,
            REPORT_DESCRIPTION: definition.props.description ?? '',
            GENERATED_AT: formatDisplayDate(generatedAt),
            PERIOD: range.periodLabel,
            PERIOD_FROM: formatDisplayDate(range.from),
            PERIOD_TO: formatDisplayDate(range.to),
            // kwartał końca okresu raportu (zwykle bieżący; przy --quarter - ten kwartał), niezależnie od długości zakresu
            QUARTER: formatQuarter(range.to),
            ATTENTION: new RawHtml(attentionHtml(attention)),
            ATTENTION_COUNT: attention.length,
            // spis treści: znacznik zastępowany po wyrenderowaniu szablonu (withTableOfContents)
            TOC: new RawHtml(TOC_MARKER),
        };
        const period = (r: TimeRange) => `${formatDisplayDate(r.from)} – ${formatDisplayDate(r.to)}`;

        // Wykresy: {{CHART:id}} itd.; źródło "blueprint" daje kilka wykresów pod jednym id (pełne sekcje)
        const sections: string[] = [];
        for (const chartDef of definition.charts) {
            const items = generated.filter(g => g.definition === chartDef);
            const parts = items.map(g => {
                const image = g.rendered ? chartImageHtml(imageSrc(g), g.title) : noDataHtml(g.title);
                const eventTable = g.rendered && g.events ? eventsTable(g.events, g.rendered) : null;
                return {
                    g, image, table: g.rendered ? statsTableHtml(g.rendered) : '', notes: g.rendered ? notesHtml(g.rendered.notes) : '',
                    events: eventTable ? titledTableHtml(eventTable) : '',
                };
            });
            const full = parts.map(({ g, image, notes, table, events }) => `${sectionHeadingHtml(g.title, period(g.range))}${image}${notes}${table}${events}`);
            const id = chartDef.id;
            if (chartDef.source.type === 'blueprint') {
                values[`CHART:${id}`] = new RawHtml(full.join('\n'));
                values[`TABLE:${id}`] = '';
                values[`NOTES:${id}`] = '';
                values[`EVENTS:${id}`] = '';
            } else {
                values[`CHART:${id}`] = new RawHtml(parts[0].image);
                // szablon bez {{EVENTS:id}} - zdarzenia od razu pod tabelą
                values[`TABLE:${id}`] = new RawHtml(parts[0].table + (placeholders.has(`EVENTS:${id}`) ? '' : parts[0].events));
                values[`EVENTS:${id}`] = new RawHtml(parts[0].events);
                values[`NOTES:${id}`] = new RawHtml(parts[0].notes);
            }
            values[`TITLE:${id}`] = items.length === 1 ? items[0].title : chartDef.title ?? id;
            values[`PERIOD:${id}`] = period(items[0].range);
            sections.push(...full);
        }
        values.CHARTS = new RawHtml(sections.join('\n'));

        // Rankingi: {{RANKING:id}} (tabela), {{RANKINGS}} (wszystkie z nagłówkami)
        const rankingSections: string[] = [];
        for (const r of rankings) {
            const table = r.table ? tableHtml(r.table, 2) : noDataHtml(r.title);
            values[`RANKING:${r.definition.id}`] = new RawHtml(table);
            values[`TITLE:${r.definition.id}`] = r.title;
            values[`PERIOD:${r.definition.id}`] = period(r.range);
            rankingSections.push(`${sectionHeadingHtml(r.title, period(r.range))}${table}`);
        }
        values.RANKINGS = new RawHtml(rankingSections.join('\n'));

        // Prognozy: {{FORECAST:id}}, {{FORECASTS}} - tabela zbiorcza, potem wykres, wnioski i tabele najbardziej zagrożonych serii
        const forecastSections: string[] = [];
        for (const f of forecasts) {
            const parts = [sectionHeadingHtml(f.title, period(f.range)), titledTableHtml(summaryTable(f.items, f.formatter), true)];
            for (const d of f.details) {
                parts.push(forecastSeriesHtml(d.item.label),
                    chartImageHtml(forecastSrc(d.chartPath), `${f.title}: ${d.item.label}`),
                    notesHtml(conclusions(d.item, f.formatter)),
                    ...detailTables(d.item, f.formatter).map(t => titledTableHtml(t)));
            }
            const html = parts.join('\n');
            values[`FORECAST:${f.definition.id}`] = new RawHtml(html);
            values[`TITLE:${f.definition.id}`] = f.title;
            values[`PERIOD:${f.definition.id}`] = period(f.range);
            forecastSections.push(html);
        }
        values.FORECASTS = new RawHtml(forecastSections.join('\n'));
        return values;
    }
}
