import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { ChartService } from '../../src/application/charting/chart.service';
import { ReportService } from '../../src/application/reporting/report.service';
import { notesHtml, statsTable, TOC_MARKER, valueTone, withTableOfContents } from '../../src/application/reporting/report-html';
import { pdfTextBlocks } from '../../src/application/reporting/pdf-text';
import { TimeRange } from '../../src/domain/shared/time-range';
import { MeasurementSchema, MetricsRepository } from '../../src/domain/metrics/metrics.repository';
import { TimeSeries } from '../../src/domain/metrics/time-series';
import { createRandom } from '../../src/domain/forecasting/random';
import { PlannedDashboard } from '../../src/domain/provisioning/provisioning-planner';
import { ReportDefinition, ReportDefinitionProps } from '../../src/domain/reporting/report-definition';
import { logger } from '../../src/shared/logger';
import { ReportEventRepository } from '../../src/application/ports';
import { StoredEvent } from '../../src/domain/reporting/events';
import { FakeMail, FakeRenderer, FakeReportWriter, InMemoryDashboards, StaticTemplates } from './fakes';

logger.initialize({ consoleLevel: 'error' });

const DAY = 86_400_000;
const EPOCH = Date.UTC(2026, 0, 1);

/**
 * InfluxDB na niby: dzienne punkty w zakresie z $timeFilter, wartość = base + rate * dni od 1.01.2026
 * (rośnie w czasie, więc poprzedni okres ma mniejsze wartości).
 * "groups=SG1:40,SG2:5" - kilka serii z tagiem SGN (jak GROUP BY "SGN").
 */
class LinearMetrics implements MetricsRepository {
    readonly queries: string[] = [];
    async listMeasurements() { return []; }
    async describeMeasurement(measurement: string): Promise<MeasurementSchema> { return { measurement, tags: [], fields: [] }; }
    async listSeriesKeys() { return []; }
    async listActiveSeries() { return []; }
    async query(q: string) {
        this.queries.push(q);
        const [, from, to] = q.match(/time >= (\d+)ms AND time <= (\d+)ms/)!.map(Number);
        const base = Number(q.match(/base=(\d+)/)?.[1] ?? 1000);
        const points = (rate: number) => {
            const result = [];
            for (let t = Math.ceil(from / DAY) * DAY; t <= to; t += DAY) result.push({ timestamp: t, value: base + rate * ((t - EPOCH) / DAY) });
            return result;
        };
        const groups = q.match(/groups=([\w:,-]+)/)?.[1];
        if (groups) {
            return groups.split(',').map(g => g.split(':')).map(([name, rate]) => new TimeSeries('m', { SGN: name }, points(Number(rate))));
        }
        return [new TimeSeries('m', {}, points(Number(q.match(/rate=(-?\d+)/)?.[1] ?? 0)))];
    }
}

function setup(definition: ReportDefinition, template: string, dashboards: PlannedDashboard[] = []) {
    const mail = new FakeMail();
    const writer = new FakeReportWriter();
    const metrics = new LinearMetrics();
    const planned: string[] = [];
    const service = new ReportService(
        { list: async () => [definition], findById: async () => definition },
        new InMemoryDashboards(),
        new ChartService(metrics, new FakeRenderer(), path.join(os.tmpdir(), 'grafana-automation-test')),
        new StaticTemplates(template),
        mail,
        writer,
        { outputPath: '/out' },
        {
            plan: async name => { planned.push(name); return { database: 'bp_db', dashboards }; },
            has: async name => name === 'storage',
        },
    );
    return { service, mail, writer, metrics, planned };
}

const definition = (overrides: Partial<ReportDefinitionProps>) => new ReportDefinition({
    id: 'r', title: 'Raport', templatePath: 't.html', timeRange: '7d', charts: [], rankings: [], forecasts: [],
    output: { formats: ['html', 'pdf'], fileName: '{id}', pdf: { format: 'A4', landscape: false } },
    email: { enabled: true, recipients: ['a@x.pl'], subject: '{title}{attention}', attachPdf: false, onlyIfAttention: false },
    ...overrides,
});

const TEMPLATE = '{{#IF ATTENTION}}<div id="uwaga">{{ATTENTION}}</div>{{#ELSE}}<p>Bez uwag</p>{{/IF}}{{CHARTS}}{{RANKINGS}}';

test('Raport: porównanie z poprzednim okresem (seria nałożona, kolumny w tabeli), ranking, "wymaga uwagi" w temacie i treści', async () => {
    const def = definition({
        timeRange: { from: '2026-10-07 12:00', to: '2026-10-14 12:00' }, // stałe daty - wartości rosną z czasem
        charts: [{
            id: 'sg1', title: 'SG1', unit: 'decgbytes',
            compare: { period: 'previous', overlay: true, label: 'poprzedni tydzień' },
            attention: { above: 1000 },
            source: { type: 'queries', queries: [{ alias: 'SG1', query: 'SELECT base=1000 rate=10 WHERE $timeFilter' }] },
        }],
        rankings: [{
            id: 'top', title: 'Najszybciej rosnące SG', unit: 'decgbytes', metric: 'rate', order: 'desc', limit: 2, threshold: 14_000,
            attention: { forecast: { threshold: 14_000, within: '60d' } },
            source: { type: 'queries', queries: [{ alias: '$tag_SGN', query: 'SELECT groups=SG1:40,SG2:5,SG3:20 base=1000 WHERE $timeFilter' }] },
        }],
    });
    const { service, mail, writer, metrics } = setup(def, TEMPLATE);
    const result = await service.run('r');

    // porównanie: drugie zapytanie o zakres sprzed 7 dni, seria przerywana w legendzie, kolumny w tabeli
    assert.equal(metrics.queries.filter(q => q.includes('rate=10')).length, 2);
    const doc = writer.requests[0].document;
    const chart = doc.sections[0].chart!;
    assert.deepEqual(chart.series.map(s => [s.label, s.derived, s.style.dashed]), [['SG1', false, false], ['SG1 (poprzedni tydzień)', true, true]]);
    const table = doc.sections[0].table!;
    assert.deepEqual(table.headers.slice(-2), ['Średnia (poprzedni tydzień) [TB]', 'Zmiana średniej']);
    assert.match(table.rows[0].at(-1)!, /^\+0,07 \(\+\d/); // +70 GB = +0,07 TB

    // ranking: tempo z trendu, 2 pierwsze, kolumna progu
    assert.deepEqual(result.rankings[0].rows.map(r => r.label), ['SG1', 'SG3']);
    assert.deepEqual(doc.sections[1].kind, 'table');
    assert.ok(doc.sections[1].table!.headers.includes('Tempo / dobę ▼'));
    assert.ok(doc.sections[1].table!.headers.includes('Osiągnie 13,67 TB'));
    assert.match(doc.sections[1].table!.rows[0].at(-1)!, /^\d{2}\.\d{2}\.\d{4}$/); // SG1 dojdzie do progu
    assert.match(doc.sections[1].table!.rows[1].at(-1)!, /\.2027$/); // SG3 dużo później (poza horyzontem uwagi)

    // wymaga uwagi: wykres (powyżej 1000 GB) + prognoza dla SG1 z rankingu (~12,4 TB, +40 GB/dobę -> 14000 GB w ~40 dni)
    assert.deepEqual(result.attention.map(a => [a.source, a.series]), [['SG1', 'SG1'], ['Najszybciej rosnące SG', 'SG1']]);
    assert.equal(mail.sent[0].subject, 'Raport – wymaga uwagi: 2');
    assert.match(mail.sent[0].html, /<div id="uwaga">.*Wymaga uwagi \(2\)/s);
    assert.match(mail.sent[0].html, /Najszybciej rosnące SG<\/h3>/);
    assert.deepEqual(doc.attention.length, 2);
});

test('Porównanie z poprzednimi latami: zapytania o te same daty, serie na bieżącej osi, wiersz tabeli na rok, zmiana r/r, grupy w HTML', async () => {
    const def = definition({
        timeRange: { from: '2026-09-01', to: '2026-09-30' },
        charts: [{
            id: 'sg', title: 'SG', unit: 'decgbytes', interval: '1d', compare: { years: 2, overlay: true, label: 'wrzesień {year}' },
            source: { type: 'queries', queries: [{ alias: '$tag_SGN', query: 'SELECT groups=SG1:2,SG2:-1 base=5000 WHERE $timeFilter' }] },
        }],
    });
    const { service, writer, metrics } = setup(def, '{{CHARTS}}');
    await service.run('r');

    const ranges = metrics.queries.map(q => q.match(/time >= (\d+)ms AND time <= (\d+)ms/)!.slice(1).map(Number));
    assert.deepEqual(ranges, [2026, 2025, 2024].map(y => [new Date(y, 8, 1).getTime(), new Date(y, 9, 1).getTime() - 1]));

    const { chart, table } = writer.requests[0].document.sections[0];
    assert.deepEqual(chart!.series.map(s => s.label), ['SG1', 'SG2', ...['2025', '2024'].flatMap(y => [`SG1 (wrzesień ${y})`, `SG2 (wrzesień ${y})`])]);
    // te same daty na osi (2024 jest przestępny: stałe przesunięcie w ms dałoby inny dzień niż kalendarzowe)
    assert.deepEqual(chart!.series[4].points.map(p => p.timestamp), chart!.series[0].points.map(p => p.timestamp));
    const [sg1, , sg1y1, , sg1y2] = chart!.series;
    assert.ok(new Set([sg1.color, sg1y1.color, sg1y2.color]).size === 3 && sg1y2.style.dashed, 'każdy rok w innym odcieniu');

    assert.deepEqual(table!.headers.slice(0, 2), ['Seria', 'Okres']);
    assert.deepEqual(table!.headers.slice(-2), ['Zmiana średniej r/r', 'Zmiana średniej do: wrzesień 2026']);
    assert.deepEqual(table!.rows.map(r => r.slice(0, 2)), [
        ['SG1', 'wrzesień 2026'], ['', 'wrzesień 2025'], ['', 'wrzesień 2024'], ['SG2', 'wrzesień 2026'], ['', 'wrzesień 2025'], ['', 'wrzesień 2024']]);
    // SG1 +2 GB/dobę: 365 dni = +730 GB r/r, do 2 lat wstecz 2 · 730 = 1460 GB (1.09.2024 -> 1.09.2026 to 730 dni)
    assert.match(table!.rows[0].at(-2)!, /^\+0,71 \(\+\d/);
    assert.deepEqual([table!.rows[0].at(-1), table!.rows[2].at(-2)], ['', '']);
    assert.match(table!.rows[2].at(-1)!, /^\+1,43 \(/);
    assert.match(table!.rows[4].at(-1)!, /^−0,36 \(/);

    const { html } = writer.requests[0];
    assert.equal(html.match(/<tr class="ga-group">/g)!.length, 2);
    assert.ok(!html.includes('ga-tr-alt'));

    assert.throws(() => definition({ charts: [{ ...def.charts[0], compare: { years: 0, overlay: true, label: '{year}' } }] }), /"years"/);
    assert.throws(() => definition({ charts: [{ ...def.charts[0], compare: { years: 2, overlay: true, label: 'lata' } }] }), /\{year\}/);
});

test('Porównanie z poprzednimi latami: brak historii - "brak danych" w tabeli, bez serii; overlay: false - tylko tabela', async () => {
    const run = async (overlay: boolean, years: number) => {
        const def = definition({
            timeRange: { from: '2026-09-01', to: '2026-09-30' },
            charts: [{ id: 'sg', title: 'SG', compare: { years, overlay, label: '{year}' }, source: { type: 'queries', queries: [{ alias: 'SG1', query: 'SELECT rate=1 WHERE $timeFilter' }] } }],
        });
        const { service, writer, metrics } = setup(def, '{{CHARTS}}');
        const query = metrics.query.bind(metrics);
        metrics.query = async q => (Number(q.match(/time >= (\d+)/)![1]) < Date.UTC(2025, 0, 1) ? [] : query(q)); // retencja: od 2025
        await service.run('r');
        return writer.requests[0].document.sections[0];
    };
    const withOverlay = await run(true, 2);
    assert.deepEqual(withOverlay.chart!.series.map(s => s.label), ['SG1', 'SG1 (2025)']);
    assert.deepEqual(withOverlay.table!.rows[2].slice(1, 3), ['2024', 'brak danych']);
    assert.deepEqual([withOverlay.table!.rows[1].at(-2), withOverlay.table!.rows[2].at(-1)], ['–', '–']);
    const tableOnly = await run(false, 1);
    assert.deepEqual(tableOnly.chart!.series.map(s => s.label), ['SG1']);
    assert.equal(tableOnly.table!.headers.at(-1), 'Zmiana średniej r/r', 'jeden rok - bez kolumny "do bieżącego"');
});

test('Raport z email.onlyIfAttention: bez pozycji "wymaga uwagi" pliki powstają, e-mail nie wychodzi', async () => {
    const def = definition({
        email: { enabled: true, recipients: ['a@x.pl'], subject: '{title}{attention}', attachPdf: false, onlyIfAttention: true },
        charts: [{ id: 'c', attention: { above: 1_000_000 }, source: { type: 'queries', queries: [{ alias: 'S', query: 'SELECT rate=1 WHERE $timeFilter' }] } }],
    });
    const { service, mail, writer } = setup(def, TEMPLATE);
    const result = await service.run('r');
    assert.equal(mail.sent.length, 0);
    assert.equal(result.emailed, false);
    assert.match(result.emailSkipped!, /onlyIfAttention/);
    assert.equal(result.subject, 'Raport');
    assert.equal(writer.requests.length, 1);
    assert.match(writer.requests[0].html, /<p>Bez uwag<\/p>/);
});

const planned = (name: string, active: boolean, panels: [string, boolean, string[]][]): PlannedDashboard => ({
    name,
    title: `${name} - storage`,
    tags: [],
    active,
    summary: { height: 9, panel: { title: `${name} - zajętość [%]`, unit: 'percent', min: 0, max: 100, thresholds: [{ value: 90, color: 'red' }],
        queries: [{ refId: 'A', alias: '$tag_SGN', query: `SELECT groups=SG1:1,SG2:1 base=50 ${name} WHERE $timeFilter` }] } },
    panels: panels.map(([panel, panelActive, series]) => ({
        name: panel,
        active: panelActive,
        inactiveSeries: [],
        inactiveQueries: [],
        panel: {
            title: `${name} / ${panel}`, unit: 'decgbytes', axisLabel: 'Zajętość',
            queries: series.map((s, i) => ({ refId: String.fromCharCode(65 + i), alias: `${panel} typ ${s}`, query: `SELECT rate=${i + 1} ${name}-${panel}-${s} WHERE $timeFilter` })),
        },
    })),
});

test('Raport z blueprintu: wykres na panel / dashboard / podsumowanie, filtry, nieaktywne pominięte, ranking ze wszystkich serii', async () => {
    const dashboards = [
        planned('LPAR1', true, [['SG1', true, ['1', '2']], ['SG2', true, ['1']], ['SG9', false, ['1']]]),
        planned('LPAR2', true, [['SG1', true, ['1']]]),
        planned('LPAR3', false, [['SG1', false, ['1']]]),
    ];
    const blueprint = { type: 'blueprint' as const, blueprint: 'storage' };
    const def = definition({
        charts: [
            { id: 'per-panel', title: 'Storage', source: { ...blueprint, layout: 'panel', panels: ['SG1'] } },
            { id: 'per-dashboard', source: { ...blueprint, layout: 'dashboard', dashboards: ['LPAR1'] } },
            { id: 'summary', source: { ...blueprint, layout: 'summary' } },
        ],
        rankings: [{ id: 'top', metric: 'rate', order: 'desc', limit: 3, source: { ...blueprint, dashboards: ['LPAR*'] } }],
    });
    const { service, writer, metrics, planned: plannedCalls } = setup(def, `${TEMPLATE}{{CHART:per-panel}}`, dashboards);
    const result = await service.run('r');

    assert.deepEqual(result.charts.map(c => [c.id, c.title]), [
        ['per-panel', 'Storage: LPAR1 / SG1'], ['per-panel', 'Storage: LPAR2 / SG1'],
        ['per-dashboard', 'LPAR1 - storage'],
        ['summary', 'LPAR1 - zajętość [%]'], ['summary', 'LPAR2 - zajętość [%]'],
    ]);
    const sections = writer.requests[0].document.sections;
    assert.deepEqual(sections[2].chart!.sourceSeries.map(s => s.label), ['SG1 typ 1', 'SG1 typ 2', 'SG2 typ 1']); // SG9 nieaktywny
    assert.deepEqual(sections[3].chart!.sourceSeries.map(s => s.label), ['SG1', 'SG2']);
    assert.equal(sections[3].chart!.yMax, 100);
    assert.ok(sections[3].chart!.series.some(s => s.label === 'Próg 90'));
    assert.equal(sections[0].chart!.baseUnits, 'GB');

    // ranking: etykiety "dashboard / seria" (panel z kilkoma seriami) albo tytuł panelu (jedna seria)
    assert.deepEqual(result.rankings[0].rows.map(r => r.label), ['LPAR1 / SG1 typ 2', 'LPAR1 / SG1 typ 1', 'LPAR1 / SG2']);
    assert.ok(metrics.queries.every(q => !q.includes('LPAR3')));
    assert.deepEqual(plannedCalls, ['storage']); // plan blueprintu pobrany raz na cały raport
    // {{CHART:id}} dla źródła blueprint: pełne sekcje wszystkich wygenerowanych wykresów
    assert.equal((writer.requests[0].html.match(/Storage: LPAR\d \/ SG1<\/h3>/g) ?? []).length, 4);

    const validation = await service.validate('r');
    assert.deepEqual(validation.errors, []);
});

test('Walidacja raportu: nieistniejący blueprint, ranking bez miejsca w szablonie, niedomknięty blok', async () => {
    const def = definition({
        charts: [{ id: 'c', source: { type: 'blueprint', blueprint: 'nie-ma', layout: 'panel' } }],
        rankings: [{ id: 'top', metric: 'rate', order: 'desc', limit: 5, source: { type: 'queries', queries: [{ alias: 'a', query: 'q' }] } }],
    });
    const { service } = setup(def, '{{#IF ATTENTION}}{{CHARTS}}{{RANKING:inny}}');
    assert.deepEqual((await service.validate('r')).errors, [
        'Niedomknięty blok {{#IF ...}} (brak {{/IF}})',
        'Szablon odwołuje się do nieistniejącego rankingu: {{RANKING:inny}}',
        '"c": blueprint nie-ma nie istnieje',
    ]);
});

test('Wykres z wyrażeniem: składniki ukryte, C = $A / $B liczone lokalnie, inna jednostka na prawej osi', async () => {
    const def = definition({
        charts: [{ id: 'expr', title: 'Zajętość', unit: 'decgbytes', source: { type: 'queries', queries: [{ alias: 'x', query: 'SELECT rate=1 WHERE $timeFilter' }] } }],
    });
    const { service, writer } = setup(def, TEMPLATE);
    // wykres z panelu: A (GB), B (GB, ukryte), C = A / B (percentunit)
    const charts = (service as unknown as { charts: ChartService }).charts;
    const range = TimeRange.lastHours(72);
    const rendered = await charts.render({
        title: 'P', range, grafanaUnit: 'decgbytes',
        series: [
            { refId: 'A', query: 'SELECT base=500 rate=0 WHERE $timeFilter', alias: 'USED.GB' },
            { refId: 'B', query: 'SELECT base=2000 rate=0 WHERE $timeFilter', alias: 'TOTAL.GB', hidden: true },
            { refId: 'C', query: '$A / $B', type: 'math', alias: 'Zajętość', unit: 'percentunit' },
        ],
    });
    assert.deepEqual(rendered.chart.series.map(s => [s.label, s.axis]), [['USED.GB', 'left'], ['Zajętość', 'right']]);
    assert.ok(rendered.chart.series[1].points.every(p => Math.abs(p.value - 0.25) < 1e-9));
    assert.equal(rendered.chart.rightUnit, 'percentunit');
    assert.deepEqual(statsTable(rendered).rows[1].slice(0, 2), ['Zajętość', '25%']);
    void writer;
});

/** InfluxDB na niby: dzienne pomiary z szumem i skokami; "sg=SG1:2:0.01" - tempo 2/dobę, skoki z prawd. 1% dziennie */
class NoisyDailyMetrics extends LinearMetrics {
    async query(q: string) {
        this.queries.push(q);
        const [, from, to] = q.match(/time >= (\d+)ms AND time <= (\d+)ms/)!.map(Number);
        if (q.includes('capacity')) {
            return [new TimeSeries('m', { SGN: 'SG1' }, [{ timestamp: to - DAY, value: 9000 }]), new TimeSeries('m', { SGN: 'SG2' }, [{ timestamp: to - DAY, value: 50000 }])];
        }
        return [...q.matchAll(/(SG\d):([\d.]+):([\d.]+)/g)].map(([, sg, rate, jumpProb], k) => {
            const rng = createRandom(k + 1);
            const points = [];
            let r = 0;
            for (let t = Math.ceil(from / DAY) * DAY, d = 0; t <= to; t += DAY, d++) {
                r = 0.7 * r + (rng.next() < Number(jumpProb) ? 200 + rng.next() * 200 : rng.normal() * 8);
                points.push({ timestamp: t, value: 4000 + Number(rate) * d + r });
            }
            return new TimeSeries('m', { SGN: sg }, points);
        });
    }
}

test('Raport z prognozą 5 lat: tabela zbiorcza wg ryzyka, wykres z wachlarzem, wnioski, tabele EDA/EVT/backtest, pojemność z zapytania, "wymaga uwagi"', async () => {
    const forecastDef = {
        id: 'cap', title: 'Prognoza zajętości SG', unit: 'decgbytes', timeRange: '5y', horizon: '5y', simulations: 400, seed: 7,
        trendModel: 'auto' as const, loessSpan: 0.3, quantileTau: 0.95, trendFromLastChange: false,
        evt: { thresholdQuantile: 0.95, runLength: 3, minSigmas: 3, maxJumpFactor: 3 }, backtest: { enabled: true, origins: 3, simulations: 100 }, maxGapDays: 7, cache: false,
        capacity: { query: 'SELECT capacity WHERE $timeFilter' }, attentionProbability: 0.5, details: 1,
        queries: [{ alias: '$tag_SGN', query: 'SELECT SG1:2:0.01 SG2:0.5:0.005 WHERE $timeFilter GROUP BY time($__interval), "SGN"' }],
    };
    const def = definition({ forecasts: [forecastDef] });
    const mail = new FakeMail();
    const writer = new FakeReportWriter();
    const metrics = new NoisyDailyMetrics();
    const service = new ReportService(
        { list: async () => [def], findById: async () => def }, new InMemoryDashboards(),
        new ChartService(metrics, new FakeRenderer(), path.join(os.tmpdir(), 'grafana-automation-test')),
        new StaticTemplates('{{#IF ATTENTION}}{{ATTENTION}}{{/IF}}{{FORECASTS}}'), mail, writer, { outputPath: '/out' },
    );
    const result = await service.run('r');

    assert.ok(metrics.queries.every(q => q.includes('time >= ')));
    assert.ok(metrics.queries[0].includes('GROUP BY time(86400s)'), 'historia z interwałem 1 dzień');
    const [sg1, sg2] = result.forecasts[0].series;
    assert.deepEqual([sg1.label, sg2.label], ['SG1', 'SG2']); // SG1 (pojemność 9000 przy ~7650 i +2/dobę) - najbardziej zagrożony
    assert.equal(sg1.capacity, 9000);
    assert.ok(sg1.capacityProbability! > 0.95 && sg2.capacityProbability! < 0.05);
    assert.ok(sg1.max!.p50 > 7650 + 2 * 1800 && sg1.max!.p95 > sg1.max!.p50);
    assert.deepEqual(result.attention.map(a => a.series), ['SG1']);

    const html = mail.sent[0].html;
    assert.match(html, /Prognoza maksymalnej zajętości w ciągu 5 lat/);
    assert.match(html, /Z prawdopodobieństwem 95% największa zajętość w ciągu 5 lat nie przekroczy/);
    for (const title of ['Rozkład maksimum', 'Maksima w kolejnych latach', 'Modele trendu', 'Analiza danych (EDA)', 'Odchylenia od trendu', 'Walidacja historyczna']) {
        assert.ok(html.includes(title), `brak sekcji: ${title}`);
    }
    assert.equal(mail.sent[0].inlineImages.length, 1, 'wykres tylko dla 1 serii (details: 1)');
    const chart = writer.requests[0].document.sections.find(s => s.kind === 'chart')!.chart!;
    assert.deepEqual(chart.series.map(s => s.label).slice(0, 5),
        ['Historia (dzienne maksimum)', chart.series[1].label, 'Prognoza P50', 'Prognoza P95', 'Prognoza P99']);
    assert.ok(chart.series.some(s => s.label.startsWith('Pojemność')));
    assert.deepEqual(await service.validate('r'), { reportId: 'r', valid: true, errors: [] });
});

test('Prognoza odporna na dane bez szumu (stała, idealnie liniowa) - wynik bez wyjątków, maksimum = trend', async () => {
    const { forecast } = await import('../../src/domain/forecasting/forecast.js');
    const start = Date.UTC(2022, 0, 1);
    const flat = Array.from({ length: 900 }, (_, d) => ({ timestamp: start + d * DAY, value: 500 }));
    const linear = flat.map((p, d) => ({ ...p, value: 500 + d }));
    const a = forecast(flat, { simulations: 100, horizonDays: 365 });
    assert.equal(a.simulation.max.p99, 500);
    const b = forecast(linear, { simulations: 100, horizonDays: 365, capacity: 1500 });
    assert.ok(Math.abs(b.simulation.max.p50 - (500 + 899 + 365)) < 2);
    assert.ok(b.simulation.capacity!.probability === 1 && b.simulation.capacity!.trendDaysToCapacity === 102);
});

test('Zapytania wykresu jak w Grafanie: refId/alias/query/unit + wyrażenia (math, threshold) i analizy (trend, średnia, prognoza) z wejściem', async () => {
    const def = definition({
        timeRange: '2y',
        charts: [{
            id: 'g', title: 'SG1', unit: 'decgbytes',
            source: {
                type: 'queries', queries: [
                    { refId: 'A', alias: 'USED.GB', query: 'SELECT SG1:2:0.01 WHERE $timeFilter' },
                    { refId: 'B', alias: 'TOTAL.GB', query: 'SELECT capacity WHERE $timeFilter', hidden: true },
                    { refId: 'C', alias: 'Zajętość', query: '$A / $B', type: 'math', unit: 'percentunit' },
                    { refId: 'D', alias: 'Trend', query: 'A', type: 'analysis', analysis: { type: 'trend', forecast: '30d' } },
                    { refId: 'E', alias: 'Średnia 30 dni', query: 'A', type: 'analysis', analysis: { type: 'moving-average', window: '30d' } },
                    { refId: 'F', alias: 'Prognoza {quantile}', query: 'A', type: 'analysis', analysis: { type: 'forecast', horizon: '90d', quantiles: ['p50', 'p95'], simulations: 300 } },
                    { refId: 'G', alias: 'Prognoza zajętości', query: 'C', type: 'analysis', analysis: { type: 'trend' } },
                ],
            },
        }],
    });
    const metrics = new NoisyDailyMetrics();
    // pojemność jako stała seria dzienna (zamiast jednego punktu z NoisyDailyMetrics)
    metrics.query = (async (q: string) => {
        const [, from, to] = q.match(/time >= (\d+)ms AND time <= (\d+)ms/)!.map(Number);
        if (q.includes('capacity')) {
            const points = [];
            for (let t = Math.ceil(from / DAY) * DAY; t <= to; t += DAY) points.push({ timestamp: t, value: 10000 });
            return [new TimeSeries('m', {}, points)];
        }
        return NoisyDailyMetrics.prototype.query.call(metrics, q);
    }) as typeof metrics.query;
    const writer = new FakeReportWriter();
    const service = new ReportService({ list: async () => [def], findById: async () => def }, new InMemoryDashboards(),
        new ChartService(metrics, new FakeRenderer(), path.join(os.tmpdir(), 'grafana-automation-test')),
        new StaticTemplates('{{CHARTS}}'), new FakeMail(), writer, { outputPath: '/out' });
    await service.run('r');

    const chart = writer.requests[0].document.sections[0].chart!;
    const series = chart.series.map(s => [s.label, s.axis, s.derived] as const);
    assert.deepEqual(series.filter(([, , derived]) => !derived).map(([l, a]) => [l, a]), [['USED.GB', 'left'], ['Zajętość', 'right']]); // B ukryte
    const derived = series.filter(([, , d]) => d).map(([l, a]) => `${l}|${a}`);
    assert.deepEqual(derived, ['Trend|left', 'Średnia 30 dni|left', 'Prognoza P50|left', 'Prognoza P95|left', 'Prognoza zajętości|right']);
    const zaj = chart.series.find(s => s.label === 'Zajętość')!;
    assert.ok(zaj.points.every(p => p.value > 0.3 && p.value < 0.8), 'C = A / B jako ułamek');
    assert.ok(chart.notes.some(n => /USED\.GB: maksimum w 90d - P50 .*, P95/.test(n)), chart.notes.join(' | '));
    assert.ok(chart.xRange!.to > Date.now() + 80 * DAY, 'oś czasu poszerzona o horyzont prognozy');
});

test('Plik raportu: zapytania wykresu jak w Grafanie - domyślne refId, źródła, odwołania', async () => {
    const { parseWithSchema, reportFileSchema } = await import('../../src/infrastructure/files/file-schemas.js');
    const base = (queries: unknown[]) => ({ title: 'R', charts: [{ id: 'c', queries }] });
    const ok = parseWithSchema(reportFileSchema, base([
        { alias: 'A1', query: 'SELECT 1' },
        { refId: 'X', expression: '$A * 2' },
        { threshold: { input: 'X', evaluator: 'gt', value: 5 } },
        { alias: 'Trend', analysis: { type: 'trend', input: 'A', forecast: '30d' } },
    ]), 'r.json');
    assert.ok(ok);
    assert.throws(() => parseWithSchema(reportFileSchema, base([{ query: 'SELECT 1' }]), 'r.json'), /wymaga "alias"/);
    assert.throws(() => parseWithSchema(reportFileSchema, base([{ alias: 'a', query: 'q', expression: '$A' }]), 'r.json'), /dokładnie jedno/);
    assert.throws(() => parseWithSchema(reportFileSchema, base([{ analysis: { type: 'trend', input: 'A', bogus: 1 } }]), 'r.json'), /bogus/);

    const { JsonReportDefinitionRepository } = await import('../../src/infrastructure/files/json-report-definition.repository.js');
    const fsp = await import('node:fs/promises');
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reports-q-'));
    await fsp.mkdir(path.join(dir, 'r'));
    await fsp.writeFile(path.join(dir, 'r', 'report.json'), JSON.stringify(base([
        { alias: 'A1', query: 'SELECT 1' }, { refId: 'X', expression: '$A * 2' }, { alias: 'Trend', analysis: { type: 'trend', input: 'X' } },
    ])));
    const loaded = (await new JsonReportDefinitionRepository(dir).findById('r'))!;
    const source = loaded.charts[0].source as { queries: { refId?: string; type?: string; query: string }[] };
    assert.deepEqual(source.queries.map(q => [q.refId, q.type ?? 'influx', q.query]), [['A', 'influx', 'SELECT 1'], ['X', 'math', '$A * 2'], ['B', 'analysis', 'X']]);

    await fsp.writeFile(path.join(dir, 'r', 'report.json'), JSON.stringify(base([{ alias: 'A1', query: 'SELECT 1' }, { expression: '$Z + 1' }])));
    await assert.rejects(new JsonReportDefinitionRepository(dir).findById('r'), /nieistniejącego zapytania Z/);
});

test('Plik raportu: "compare" raportu jest domyślne dla wykresów, wykres je nadpisuje albo wyłącza (false); label bez {year} to błąd', async () => {
    const { JsonReportDefinitionRepository } = await import('../../src/infrastructure/files/json-report-definition.repository.js');
    const fs = await import('node:fs/promises');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'compare-'));
    await fs.mkdir(path.join(dir, 'r'));
    const write = (compare: unknown, charts: object[]) => fs.writeFile(path.join(dir, 'r', 'report.json'), JSON.stringify({
        title: 'R', compare, charts: charts.map((c, i) => ({ id: `c${i}`, queries: [{ alias: 'A', query: 'SELECT 1 WHERE $timeFilter' }], ...c })),
    }));
    await write({ years: 3 }, [{}, { compare: 'previous' }, { compare: false }, { compare: { years: 1, overlay: false, label: 'rok {year}' } }]);
    const loaded = (await new JsonReportDefinitionRepository(dir).findById('r'))!;
    assert.deepEqual(loaded.charts.map(c => c.compare), [
        { years: 3, overlay: true, label: '{year}' }, { period: 'previous', overlay: true, label: 'poprzedni okres' }, undefined,
        { years: 1, overlay: false, label: 'rok {year}' },
    ]);
    await write({ years: 3, label: 'lata' }, [{}]);
    await assert.rejects(new JsonReportDefinitionRepository(dir).findById('r'), /compare/);
});

/** Repozytorium zdarzeń w pamięci */
class MemoryEvents implements ReportEventRepository {
    updates = 0;
    constructor(public events: StoredEvent[] = [], public failure?: string) {}
    async load() {
        if (this.failure) throw new Error(this.failure);
        return this.events;
    }
    async update(_id: string, change: (current: StoredEvent[]) => StoredEvent[]) {
        this.updates++;
        this.events = change(await this.load());
        return '/r/events.json';
    }
}

/** Skok o `jump` od 15.09.2026 (InfluxDB na niby z wartością stałą) */
function setupEvents(def: ReportDefinition, events: MemoryEvents, template = '{{CHARTS}}') {
    const { mail, writer } = setup(def, template);
    const jumpAt = Date.UTC(2026, 8, 15);
    const metrics = new LinearMetrics();
    const base = metrics.query.bind(metrics);
    metrics.query = async q => (await base(q)).map(s => new TimeSeries('m', s.tags, s.points.map(p => ({ ...p, value: p.value + (p.timestamp >= jumpAt ? Number(q.match(/jump=(\d+)/)?.[1] ?? 0) : 0) }))));
    const renderer = new FakeRenderer();
    const service = new ReportService({ list: async () => [def], findById: async () => def }, new InMemoryDashboards(),
        new ChartService(metrics, renderer, path.join(os.tmpdir(), 'grafana-automation-test')), new StaticTemplates(template), mail, writer, { outputPath: '/out', events });
    return { service, writer, mail, metrics, renderer };
}
const eventsDefinition = (chart: Partial<ReportDefinitionProps['charts'][number]> = {}) => definition({
    timeRange: { from: '2026-09-01', to: '2026-09-30' },
    charts: [{
        id: 'sg', title: 'SG', unit: 'decgbytes', interval: '1d', events: { rise: { percent: 10 }, window: '1d' },
        source: { type: 'queries', queries: [{ alias: '$tag_SGN', query: 'SELECT groups=SG1:0,SG2:0 base=1000 jump=300 WHERE $timeFilter' }] }, ...chart,
    }],
});

test('Zdarzenia w raporcie: zapis nowych, oznaczenia na wykresie, "–" bez wyjaśnienia; opis i wykluczenie przy kolejnym raporcie', async () => {
    const events = new MemoryEvents();
    const first = setupEvents(eventsDefinition(), events);
    const result = await first.service.run('r');
    assert.deepEqual([result.events!.added.length, result.events!.undescribed, result.events!.file], [2, 2, '/r/events.json']);
    assert.deepEqual(events.events.map(e => [e.chart, e.series, e.type, e.summary, e.description, e.exclude]), [
        ['sg', 'SG1', 'wzrost', '1 000 GB → 1,27 TB (+30%)', '', false], ['sg', 'SG2', 'wzrost', '1 000 GB → 1,27 TB (+30%)', '', false]]
        .map(r => r.map(v => (typeof v === 'string' ? v.replace('1 000', (1000).toLocaleString('pl-PL')) : v))));
    assert.deepEqual(first.renderer.charts[0].events.map(e => [e.number, e.direction, e.value]), [[1, 'rise', 1300], [2, 'rise', 1300]]);
    const [section] = first.writer.requests[0].document.sections;
    assert.deepEqual(section.events!.rows.map(r => [r[0], r[2], r[3], r[4]]), [['1', 'SG1', '+300 GB (+30%)', '–'], ['2', 'SG2', '+300 GB (+30%)', '–']]);
    assert.match(section.events!.rows[0][1], /^15\.09\.2026$/, 'dane dzienne - sama data');

    events.events = events.events.map(e => (e.series === 'SG1' ? { ...e, exclude: true, description: 'nieważne' } : { ...e, description: 'Migracja <CHG-1>\ndruga linia' }));
    const second = setupEvents(eventsDefinition(), events);
    const again = await second.service.run('r');
    assert.deepEqual([again.events!.added.length, again.events!.undescribed, again.events!.items.length], [0, 0, 2]);
    assert.deepEqual(second.renderer.charts[0].events.map(e => e.number), [null, 1]);
    const html = second.writer.requests[0].html;
    assert.match(html, /<td class="ga-td ga-desc">Migracja &lt;CHG-1&gt;<br>druga linia<\/td>/);
    assert.match(html, /class="ga-table ga-events"/);
    assert.ok(!html.includes('nieważne'), 'wykluczone - bez opisu');
    assert.ok(html.indexOf('ga-events') > html.indexOf('Średnia [TB]'), 'pod tabelą statystyk');
});

test('Zdarzenia: edycja w trakcie raportu nie ginie, uszkodzony plik nie zatrzymuje raportu, saveEvents: false, events wyłączone', async () => {
    const events = new MemoryEvents();
    const a = setupEvents(eventsDefinition(), events);
    await a.service.run('r');
    const render = a.renderer.render.bind(a.renderer);
    a.renderer.render = async (chart, out) => { // użytkownik dopisuje opis, gdy raport już trwa
        events.events = events.events.map(e => ({ ...e, description: 'dopisane w trakcie' }));
        await render(chart, out);
    };
    await a.service.run('r');
    assert.ok(events.events.every(e => e.description === 'dopisane w trakcie'));

    const broken = new MemoryEvents([], 'Niepoprawny JSON w events.json');
    const b = setupEvents(eventsDefinition(), broken);
    const result = await b.service.run('r');
    assert.match(result.events!.error!, /Niepoprawny JSON/);
    assert.deepEqual([broken.updates, b.renderer.charts[0].events.length], [0, 2], 'oznaczenia są, plik bez zmian');
    assert.match((await b.service.validate('r')).errors.join(), /Niepoprawny JSON/);

    const readOnly = new MemoryEvents();
    readOnly.update = async () => { throw new Error('EACCES'); };
    const d = await setupEvents(eventsDefinition(), readOnly).service.run('r');
    assert.deepEqual([d.events!.error, d.files.html], ['EACCES', '/out/r/r.html'], 'brak prawa zapisu - raport powstaje');

    const unsaved = new MemoryEvents();
    await setupEvents(eventsDefinition(), unsaved).service.run('r', { saveEvents: false });
    assert.equal(unsaved.updates, 0);

    const off = new MemoryEvents();
    const c = setupEvents(eventsDefinition({ events: undefined }), off);
    assert.equal((await c.service.run('r')).events, undefined);
    assert.equal(c.renderer.charts[0].events.length, 0);
    await assert.rejects(c.service.detectEvents('r'), /"events"/);
});

test('report events: wykrycie bez rysowania, maila i zapytań o okresy porównawcze; filtr serii; podgląd bez zapisu', async () => {
    const events = new MemoryEvents();
    const def = eventsDefinition({ events: { rise: { percent: 10 }, window: '1d', series: ['SG2'] }, compare: { years: 2, overlay: true, label: '{year}' } });
    const { service, writer, mail, metrics, renderer } = setupEvents(def, events);
    const preview = await service.detectEvents('r', { save: false });
    assert.deepEqual([preview.items.map(e => e.series), preview.file, events.updates], [['SG2'], undefined, 0]);
    assert.equal((await service.detectEvents('r')).file, '/r/events.json');
    assert.deepEqual([renderer.charts.length, writer.requests.length, mail.sent.length, metrics.queries.length], [0, 0, 0, 2]);
    // spoza okresu nic nie wykryto, a zapisane zostaje
    assert.equal((await service.detectEvents('r', { timeRange: { from: '2026-07-01', to: '2026-07-31' } })).items.length, 0);
    assert.equal(events.events.length, 1);
});

test('Szablon: {{EVENTS:id}} osobno, a bez niego zdarzenia pod {{TABLE:id}}; brak zdarzeń = pusto', async () => {
    const html = async (template: string, chart = {}) => {
        const { service, writer } = setupEvents(eventsDefinition(chart), new MemoryEvents(), template);
        assert.deepEqual((await service.validate('r')).errors, []);
        await service.run('r');
        return writer.requests[0].html;
    };
    assert.match(await html('{{TABLE:sg}}'), /Średnia.*ga-events/s);
    assert.match(await html('{{EVENTS:sg}}<hr>{{TABLE:sg}}'), /ga-events.*<hr>(?!.*ga-events)/s);
    assert.ok(!(await html('{{TABLE:sg}}', { events: { rise: { percent: 99 }, window: '1d' } })).includes('ga-events'));
});

test('Raport kwartalny: --quarter zmienia zakres raportu, a wykres z własnym zakresem liczy względem końca kwartału; {period} w nazwie, temacie, porównaniach', async () => {
    const queries = { type: 'queries' as const, queries: [{ alias: 'SG1', query: 'SELECT base=1000 rate=1 WHERE $timeFilter' }] };
    const def = definition({
        title: 'Kwartalny', timeRange: { from: 'now-1Q/Q', to: 'now-1Q/Q' },
        charts: [
            { id: 'q', title: 'Q', interval: '1d', compare: { period: '1Q', overlay: true, label: '{period}' }, source: queries },
            { id: 'y', title: 'Y', interval: '1d', timeRange: { from: 'now-4Q/Q', to: 'now-1Q/Q' }, compare: { years: 1, overlay: false, label: '{period}' }, source: queries },
        ],
        output: { formats: ['html'], fileName: '{id}-{period}', pdf: { format: 'A4', landscape: false } },
        email: { enabled: true, recipients: ['a@x.pl'], subject: '{title} - {period}', attachPdf: false, onlyIfAttention: false },
    });
    const { service, writer, mail } = setup(def, '<h1>{{PERIOD}}</h1>{{CHARTS}}');
    const result = await service.run('r', { quarter: '2026Q2' });
    assert.equal(result.period.label, 'Q2 2026');
    const day = (d: string) => { const x = new Date(d); return `${x.getFullYear()}-${x.getMonth() + 1}-${x.getDate()}`; };
    assert.deepEqual(result.charts.map(c => [day(c.from), day(c.to)]), [['2026-4-1', '2026-6-30'], ['2025-7-1', '2026-6-30']]);
    assert.equal(writer.requests[0].fileName, 'r-2026-Q2');
    assert.equal(mail.sent[0].subject, 'Kwartalny - Q2 2026');
    assert.match(writer.requests[0].html, /<h1>Q2 2026<\/h1>/);
    assert.match(writer.requests[0].document.period, /^Q2 2026 \(01\.04\.2026 00:00 – 30\.06\.2026 23:59\)$/);
    const [q, y] = writer.requests[0].document.sections;
    assert.ok(q.chart!.series.some(s => s.label === 'SG1 (Q1 2026)'));
    assert.ok(q.table!.headers.some(h => h.startsWith('Średnia (Q1 2026)')));
    assert.deepEqual(y.table!.rows.map(r => r[1]), ['01.07.2025–30.06.2026', '01.07.2024–30.06.2025']);

    // --from/--to nadal nadpisuje wszystkie wykresy; oba naraz to błąd
    const all = await service.run('r', { email: false, timeRange: { from: '2026-04-01', to: '2026-06-30' } });
    assert.deepEqual(all.charts.map(c => day(c.from)), ['2026-4-1', '2026-4-1']);
    await assert.rejects(service.run('r', { quarter: '2026Q2', timeRange: { from: '2026-04-01' } }), /nie oba/);
    await assert.rejects(service.run('r', { quarter: '2026Q9' }), /kwartał/);
});

test('Notatki: kolejne wiersze notatki jako podpunkty (escapowane); rodzaj wartości komórki', () => {
    assert.equal(notesHtml(['Trend +1 GB/dobę', 'SG1: szczyty (2):\n01.01.2026: <1 TB>\n\n02.02.2026: 2 TB']),
        '<ul class="ga-notes"><li class="ga-note">Trend +1 GB/dobę</li>'
        + '<li class="ga-note">SG1: szczyty (2):<ul class="ga-subnotes"><li class="ga-subnote">01.01.2026: &lt;1 TB&gt;</li><li class="ga-subnote">02.02.2026: 2 TB</li></ul></li></ul>');
    assert.deepEqual(['+5 GB', '−3 GB (−2%)', '+0 GB', 'tak', 'NIE', '–', '1,2 TB'].map(valueTone), ['up', 'down', null, 'good', 'bad', 'muted', null]);
});

test('Spis treści ({{TOC}}): sekcje h2.ga-heading z podpozycjami h3.ga-section-title, kotwice, istniejące id; bez znacznika - bez zmian', () => {
    const body = '<h2 class="ga-heading">SG1 &amp; SG2</h2><h3 class="ga-section-title">Wykres <b>A</b></h3>'
        + '<h3 class="ga-section-title" id="moj">Wykres B</h3><h2 class="ga-heading">SG3</h2><h3 class="inny">pominięty</h3>';
    const html = withTableOfContents(`<h3 class="ga-section-title">przed spisem</h3>${TOC_MARKER}${body}`);
    assert.match(html, /^<h3 class="ga-section-title">przed spisem<\/h3><table [^>]*class="ga-toc">/);
    assert.match(html, /<ol class="ga-toc-list"><li class="ga-toc-item"><a class="ga-toc-link" href="#ga-toc-1">SG1 &amp; SG2<\/a><ol class="ga-toc-sublist">/);
    assert.match(html, /href="#ga-toc-2">Wykres A<\/a>.*href="#moj">Wykres B<\/a><\/li><\/ol><\/li><li class="ga-toc-item"><a class="ga-toc-link" href="#ga-toc-3">SG3<\/a><\/li><\/ol>/);
    assert.match(html, /<h2 id="ga-toc-1" class="ga-heading">SG1 &amp; SG2<\/h2><h3 id="ga-toc-2" class="ga-section-title">/);
    assert.ok(!html.includes('pominięty</a>') && html.includes('<h3 class="ga-section-title" id="moj">'));

    // bez h2 - same pozycje główne; bez nagłówków - znacznik znika; bez znacznika - bez zmian
    assert.match(withTableOfContents(`${TOC_MARKER}<h3 class="ga-section-title">X</h3><h3 class="ga-section-title">Y</h3>`),
        /<li class="ga-toc-item"><a class="ga-toc-link" href="#ga-toc-1">X<\/a><\/li><li class="ga-toc-item"><a class="ga-toc-link" href="#ga-toc-2">Y<\/a><\/li>/);
    assert.equal(withTableOfContents(`a${TOC_MARKER}b`), 'ab');
    assert.equal(withTableOfContents(body), body);
});

test('Teksty szablonu do PDF (<!-- PDF -->): nagłówki, akapity, punkty z pogrubieniem; poza znacznikami i bez nich - nic', () => {
    const html = '<h2 class="ga-heading">Poza PDF</h2>'
        + '<!-- PDF --><h2 class="ga-heading" id="x">Jak czytać</h2><!-- komentarz --><p>Wartości to <strong>dzienne&nbsp;maksima</strong>,\n  nie &quot;średnie&quot;.</p>'
        + '<h4 class="ga-table-title">1. Część</h4><ul><li><strong>Metody:</strong> <em>średnia</em> 30 dni<br>i trend</li><li>  </li></ul><img src="a.png"><!-- /PDF -->'
        + '<p>po</p><!--pdf--><p>Drugi &amp; blok</p><!--/pdf-->';
    assert.deepEqual(pdfTextBlocks(html), [
        { kind: 'heading', runs: [{ text: 'Jak czytać' }] },
        { kind: 'paragraph', runs: [{ text: 'Wartości to ' }, { text: 'dzienne maksima', bold: true }, { text: ', nie "średnie".' }] },
        { kind: 'subheading', runs: [{ text: '1. Część' }] },
        { kind: 'item', runs: [{ text: 'Metody:', bold: true }, { text: ' ' }, { text: 'średnia', italic: true }, { text: ' 30 dni i trend' }] },
        { kind: 'paragraph', runs: [{ text: 'Drugi & blok' }] },
    ]);
    assert.deepEqual(pdfTextBlocks('<h2>Bez znaczników</h2><p>tekst</p>'), []);
});
