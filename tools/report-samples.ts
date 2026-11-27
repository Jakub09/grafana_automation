/**
 * Próbki HTML elementów raportu - do ręcznej pracy nad wyglądem (templates/report/report.css).
 *   npm run samples                  -> templates/report/samples/
 *
 * Każdy element raportu (nagłówek, wykres, tabele, ramka...) to osobny plik HTML zbudowany tym samym kodem co raporty,
 * na przykładowych danych (bez Grafany i InfluxDB). Próbki wczytują ../report.css, więc zmiana w CSS jest widoczna
 * po odświeżeniu strony i od razu obowiązuje w raportach. Samych próbek nie ma sensu zmieniać - są nadpisywane.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRandom } from '../src/domain/forecasting/random';
import { DAY_MS, forecast } from '../src/domain/forecasting/forecast';
import { Chart } from '../src/domain/charting/chart';
import { formatValue } from '../src/domain/charting/units';
import { computeStats, DataPoint } from '../src/domain/metrics/time-series';
import { escapeHtml, RawHtml, renderTemplate } from '../src/domain/notification/html-template';
import { AttentionItem } from '../src/domain/reporting/attention';
import { computeRanking } from '../src/domain/reporting/ranking';
import { ComparedPeriod, RenderedChart } from '../src/application/charting/chart.service';
import { conclusions, detailTables, ForecastFormatter, forecastChart, SeriesForecast, sortByRisk, summaryTable } from '../src/application/reporting/forecast-report';
import {
    attentionHtml, chartImageHtml, ChartEventRow, eventsTable, eventSummary, forecastSeriesHtml, noDataHtml, notesHtml, TOC_MARKER, withTableOfContents, rankingTable, sectionHeadingHtml, statsTableHtml, tableHtml, titledTableHtml,
} from '../src/application/reporting/report-html';
import { CanvasChartRenderer } from '../src/infrastructure/charting/canvas.renderer';

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'templates/report/samples');
const FULL_TEMPLATE = path.join(ROOT, 'reports/monthly-storage/template.html');

// --- Przykładowe dane (stałe daty i ziarno - powtarzalny wynik) ---

const NOW = Date.UTC(2026, 10, 24);
const PERIOD = '25.10.2026 00:00 – 24.11.2026 00:00';
const TITLE = 'Zajętość storage groups';
const DESCRIPTION = 'Opis raportu: zajętość storage groups na LPAR1 i LPAR2, porównanie z poprzednim okresem i prognoza.';

/** Dzienne pomiary [GB]: start + tempo · dzień + szum, z chwilowymi skokami co spikeEvery dni */
function daily(days: number, start: number, rate: number, noise: number, seed: number, spikeEvery = 0): DataPoint[] {
    const rng = createRandom(seed);
    return Array.from({ length: days }, (_, i) => {
        const spike = spikeEvery && i % spikeEvery < 3 ? noise * (6 + 8 * rng.next()) : 0;
        return { timestamp: NOW - (days - 1 - i) * DAY_MS, value: start + rate * i + rng.normal() * noise + spike };
    });
}

const SERIES = [
    { label: 'LPAR1 / SG1', points: daily(30, 1760, 8.4, 12, 1) },
    { label: 'LPAR1 / SG2', points: daily(30, 2010, -5.1, 10, 2) },
    { label: 'LPAR2 / SG1', points: daily(30, 972, 2.6, 8, 3) },
    { label: 'LPAR2 / SG2', points: daily(30, 720, 1.1, 6, 4) },
];
const THRESHOLD = 2048;
const gb = (v: number) => formatValue(v, 'decgbytes');

/** Okres porównawczy: wartości bieżące przemnożone; serie bez mnożnika nie mają danych */
const scaled = (label: string, factors: number[]): ComparedPeriod => ({
    label, periodLabel: '',
    stats: SERIES.map((s, i) => ({ label: s.label, stats: factors[i] ? computeStats(s.points.map(p => ({ ...p, value: p.value * factors[i] }))) : null })),
});

function statsSample(): RenderedChart {
    const chart = new Chart({ title: 'LPAR1 / LPAR2 - zajętość', yLabel: 'Zajętość', baseUnits: 'GB', xRange: { from: NOW - 29 * DAY_MS, to: NOW }, yMin: 0 });
    for (const s of SERIES) chart.addSeries(s.label, s.points);
    chart.addSeries('Limit 2 TB', [{ timestamp: NOW - 29 * DAY_MS, value: THRESHOLD }, { timestamp: NOW, value: THRESHOLD }], 'red', { derived: true, style: { dashed: true } });
    return {
        chart, filePath: '',
        stats: [...SERIES.map(s => ({ label: s.label, stats: computeStats(s.points) })), { label: 'LPAR3 / SG1', stats: null }],
        notes: ['LPAR1 / SG1: trend +8,4 GB/dobę, osiągnie 2 TB ok. 29.11.2026', 'LPAR1 / SG2: trend −5,1 GB/dobę, nie osiągnie 2 TB',
            'LPAR1 / SG1: szczyty (2), od najistotniejszego:\n03.11.2026: 1,92 TB (+410 GB ponad tło)\n21.10.2026: 1,74 TB (+188 GB ponad tło)'],
    };
}

/** Nagłe zmiany: opisana, bez wyjaśnienia i wykluczona (tylko na wykresie) */
function eventsSample(): { rendered: RenderedChart; rows: ChartEventRow[] } {
    const rendered = statsSample();
    const chart = new Chart({ title: 'Nagłe wzrosty i spadki', yLabel: 'Zajętość', baseUnits: 'GB', xRange: { from: NOW - 29 * DAY_MS, to: NOW }, yMin: 0 });
    const jumps = [[8, 420], [20, -380]];
    const points = SERIES[0].points.map((p, i) => ({ ...p, value: p.value + jumps.reduce((sum, [at, by]) => sum + (i >= at ? by : 0), 0) }));
    const other = SERIES[2].points.map((p, i) => ({ ...p, value: p.value + (i >= 14 && i < 17 ? 300 : 0) }));
    chart.addSeries(SERIES[0].label, points);
    chart.addSeries(SERIES[2].label, other);
    const row = (label: string, source: DataPoint[], at: number, number: number | null, description: string): ChartEventRow => {
        const from = source[at - 1].value, to = source[at].value;
        const direction = to > from ? 'rise' as const : 'fall' as const;
        chart.addEvent({ timestamp: source[at].timestamp, value: to, axis: 'left', direction, number });
        return {
            direction, timestamp: source[at].timestamp, value: to, number, unit: 'decgbytes',
            event: {
                id: `probka-${label}-${at}`, chart: 'sg', series: label, type: direction === 'rise' ? 'wzrost' : 'spadek', time: '2026-11-01 00:00',
                from, to, summary: eventSummary(from, to, 'decgbytes'), description, exclude: number === null,
            },
        };
    };
    const rows = [
        row(SERIES[0].label, points, 8, 1, 'Migracja danych z LPAR3 (zmiana CHG-000123). Stare kopie zostaną usunięte po odbiorze przez zespół aplikacyjny.'),
        row(SERIES[2].label, other, 14, null, ''),
        row(SERIES[2].label, other, 17, null, ''),
        row(SERIES[0].label, points, 20, 2, ''),
    ];
    return { rendered: { ...rendered, chart }, rows };
}

const ATTENTION: AttentionItem[] = [
    { source: 'LPAR1 / LPAR2 - zajętość', series: 'LPAR1 / SG2', message: 'ostatnia wartość 1,82 TB powyżej 1,76 TB' },
    { source: 'Najszybciej rosnące storage groupy', series: 'LPAR1 / SG1', message: 'wg trendu osiągnie 2 TB ok. 29.11.2026 (za 5 dni)' },
];

const HORIZON = Math.round(5 * 365.25);
function forecastItems(): SeriesForecast[] {
    const of = (label: string, points: DataPoint[], capacity: number): SeriesForecast => ({
        label, capacity, last: points[points.length - 1].value,
        result: forecast(points, { horizonDays: HORIZON, simulations: 1000, capacity, backtest: { enabled: true, origins: 4, horizonDays: 365, simulations: 200 } }),
    });
    const bend = daily(1826, 3000, 2.9, 14, 11, 120).map((p, i) => ({ ...p, value: p.value + Math.max(0, i - 1280) * 3.3 }));
    return sortByRisk([
        of('LPAR1 / SG2', bend, 15_000),
        of('LPAR1 / SG1', daily(1826, 1800, 1.5, 12, 12, 150), 8_000),
        of('LPAR2 / SG1', daily(1826, 5100, -0.4, 15, 13, 200), 9_000),
    ]);
}

// --- Próbki ---

interface Sample {
    file: string;
    name: string;
    /** Zawartość komórki .ga-content (zwykły element) albo cały kontener (nagłówek) */
    html: string;
    /** header - element leży bezpośrednio w kontenerze, poza .ga-content */
    place?: 'header';
}

async function buildSamples(): Promise<Sample[]> {
    const renderer = new CanvasChartRenderer();
    await fs.mkdir(path.join(OUT, 'img'), { recursive: true });

    const stats = statsSample();
    await renderer.render(stats.chart, path.join(OUT, 'img/wykres.png'));
    const compared: RenderedChart = {
        ...stats,
        comparison: { periods: [scaled('poprzedni miesiąc', [0.91, 1.06, 0.95, 1])] },
    };
    const years: RenderedChart = {
        ...stats,
        comparison: { currentLabel: '2026', periods: [scaled('2025', [0.84, 1.09, 0.9, 1]), scaled('2024', [0.7, 1.02, 0.86]), scaled('2023', [0.61, 0.97])] },
    };
    const ranking = (metric: 'rate' | 'last', threshold?: number) => tableHtml(
        rankingTable(computeRanking(SERIES, { metric, order: 'desc', limit: 10, threshold, now: NOW }), metric, gb, threshold), 2);

    const events = eventsSample();
    await renderer.render(events.rendered.chart, path.join(OUT, 'img/zdarzenia.png'));
    const eventsImg = chartImageHtml('img/zdarzenia.png', events.rendered.chart.title);
    const eventsHtml = titledTableHtml(eventsTable(events.rows, events.rendered)!);

    const f = new ForecastFormatter('decgbytes', HORIZON);
    const items = forecastItems();
    const top = items[0];
    await renderer.render(forecastChart(top, f, `Prognoza 5 lat: ${top.label}`), path.join(OUT, 'img/prognoza.png'));
    const details = detailTables(top, f);
    const summary = titledTableHtml(summaryTable(items, f), true);
    const chartImg = chartImageHtml('img/wykres.png', stats.chart.title);
    const forecastImg = chartImageHtml('img/prognoza.png', `Prognoza: ${top.label}`);
    const notes = notesHtml(stats.notes);

    const single: Omit<Sample, 'file'>[] = [
        {
            name: 'Nagłówek raportu', place: 'header',
            html: `<td class="ga-header"><div class="ga-header-title">${TITLE}</div><div class="ga-header-subtitle">Okres: ${PERIOD} · wygenerowano 24.11.2026 07:00</div></td>`,
        },
        { name: 'Opis raportu', html: `<p class="ga-description">${DESCRIPTION}</p>` },
        { name: 'Ramka „Wymaga uwagi”', html: attentionHtml(ATTENTION) },
        {
            name: 'Spis treści',
            html: withTableOfContents(`${TOC_MARKER}<h2 class="ga-heading">LPAR1 / SG1</h2>${sectionHeadingHtml(stats.chart.title, PERIOD)}`
                + `${sectionHeadingHtml('LPAR1 / SG1 - prognoza 5 lat', PERIOD)}<h2 class="ga-heading">LPAR1 / SG2</h2>${sectionHeadingHtml('LPAR1 / SG2 - zajętość [GB]', PERIOD)}`)
                .replace(/<h[23][\s\S]*$/, ''),
        },
        { name: 'Nagłówek w szablonie (h2)', html: '<h2 class="ga-heading">Szczegóły</h2>' },
        { name: 'Tytuł sekcji i zakres dat', html: sectionHeadingHtml(stats.chart.title, PERIOD) },
        { name: 'Wykres', html: chartImg },
        { name: 'Brak danych', html: noDataHtml('Seria bez danych') },
        { name: 'Notatki pod wykresem', html: notes },
        { name: 'Tabela statystyk', html: statsTableHtml(stats) },
        { name: 'Tabela statystyk z porównaniem okresów', html: statsTableHtml(compared) },
        { name: 'Tabela porównania z poprzednimi latami', html: statsTableHtml(years) },
        { name: 'Wykres z nagłymi wzrostami i spadkami', html: eventsImg },
        { name: 'Tabela wyjaśnień wzrostów i spadków', html: eventsHtml },
        { name: 'Ranking', html: ranking('last') },
        { name: 'Ranking z progiem', html: ranking('rate', THRESHOLD) },
        { name: 'Prognoza - tabela zbiorcza', html: summary },
        { name: 'Prognoza - nagłówek serii', html: forecastSeriesHtml(top.label) },
        { name: 'Prognoza - wykres', html: forecastImg },
        { name: 'Prognoza - wnioski', html: notesHtml(conclusions(top, f)) },
        ...details.map(t => ({ name: `Prognoza - ${t.title.replace(/ (?:w ciągu|\(|-).*$/, '')}`, html: titledTableHtml(t) })),
    ];
    const samples = single.map((s, i) => ({ ...s, file: `${String(i + 1).padStart(2, '0')}-${slug(s.name)}.html` }));

    // cały raport z prawdziwego szablonu
    const full = renderTemplate(await fs.readFile(FULL_TEMPLATE, 'utf-8'), {
        REPORT_TITLE: TITLE, REPORT_DESCRIPTION: DESCRIPTION, GENERATED_AT: '24.11.2026 07:00',
        PERIOD_FROM: '25.10.2026 00:00', PERIOD_TO: '24.11.2026 00:00', QUARTER: 'Q4 2026',
        ATTENTION: new RawHtml(attentionHtml(ATTENTION)),
        TOC: new RawHtml(TOC_MARKER),
        CHARTS: new RawHtml([
            sectionHeadingHtml(stats.chart.title, PERIOD), chartImg, notes, statsTableHtml(compared),
            sectionHeadingHtml(events.rendered.chart.title, PERIOD), eventsImg, eventsHtml,
            sectionHeadingHtml('Seria bez danych', PERIOD), noDataHtml('Seria bez danych'),
        ].join('')),
        RANKINGS: new RawHtml([
            sectionHeadingHtml('Najszybciej rosnące storage groupy', PERIOD), ranking('rate', THRESHOLD),
            sectionHeadingHtml('Zajętość SG - prognoza 5 lat', '24.11.2021 00:00 – 24.11.2026 00:00'), summary, forecastSeriesHtml(top.label), forecastImg,
            notesHtml(conclusions(top, f)), ...details.map(t => titledTableHtml(t)),
        ].join('')),
    });
    await fs.writeFile(path.join(OUT, 'raport-caly.html'), withTableOfContents(full).replace(/<\/head>/i, '  <link rel="stylesheet" href="../report.css">\n</head>'), 'utf-8');
    return samples;
}

// --- Strony ---

const PL: Record<string, string> = { ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z' };
const slug = (s: string) => s.toLowerCase().replace(/[ąćęłńóśźż]/g, c => PL[c]).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** Wcięcia w HTML wygenerowanym w jednej linii - żeby próbkę dało się czytać */
const pretty = (html: string) => html
    .replace(/<(table|div|h\d|ul|img|p)\b/g, '\n<$1')
    .replace(/<(\/?(?:thead|tbody)|\/table|\/ul)\b/g, '\n  <$1')
    .replace(/<(tr|li)\b/g, '\n    <$1').replace(/<\/tr>/g, '\n    </tr>')
    .replace(/<(th|td)\b/g, '\n      <$1')
    .replace(/\n\s*\n/g, '\n').trim();

const classesOf = (html: string) => [...new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap(m => m[1].split(/\s+/)))].sort();

/** Element w takim otoczeniu jak w raporcie (szerokość i tło z szablonu) */
function framed(s: Sample): string {
    const cell = s.place === 'header' ? pretty(s.html) : `<td class="ga-content">\n${pretty(s.html)}\n</td>`;
    return '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="ga-bg"><tr><td align="center" class="ga-outer">\n'
        + '<table role="presentation" width="960" cellspacing="0" cellpadding="0" border="0" class="ga-container"><tr>\n\n'
        + `<!-- ELEMENT: ${s.name.replace(/--/g, '-')} -->\n${cell}\n<!-- /ELEMENT -->\n\n</tr></table>\n</td></tr></table>`;
}

// wygląd samej strony z próbkami (nie raportu): klasy "probka-*", poza report.css
const PAGE_STYLE = `<style>
  .probka-opis { max-width: 960px; margin: 0 auto; padding: 20px 8px 0; font: 13px/1.6 Arial, Helvetica, sans-serif; color: #444; }
  .probka-opis code { font-family: Consolas, monospace; background: #fff; border: 1px solid #ccc; padding: 0 4px; }
  .probka-opis h1 { font-size: 18px; margin: 0 0 4px; color: #111; }
  .probka-opis h2 { font-size: 15px; margin: 0; color: #111; }
</style>`;

const page = (title: string, body: string) => `<!DOCTYPE html>
<html lang="pl">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(title)}</title>
  <!-- Próbka z "npm run samples" (tools/report-samples.ts) - plik jest nadpisywany. Wygląd zmieniaj w templates/report/report.css. -->
  <link rel="stylesheet" href="../report.css">
  ${PAGE_STYLE}
</head>
<body>
${body}
</body>
</html>
`;

const classList = (s: Sample) => classesOf(s.html).map(c => `<code>.${c}</code>`).join(' ');

/** Klasy z report.css bez próbki - żeby nowy element nie został pominięty */
async function uncovered(samples: Sample[], full: string): Promise<string[]> {
    const css = (await fs.readFile(path.join(OUT, '../report.css'), 'utf-8')).replace(/\/\*[\s\S]*?\*\//g, '');
    const used = new Set([...samples.flatMap(s => classesOf(s.html)), ...classesOf(full)]);
    return [...new Set([...css.matchAll(/\.(ga-[\w-]+)/g)].map(m => m[1]))].filter(c => !used.has(c));
}

async function main(): Promise<void> {
    await fs.mkdir(OUT, { recursive: true });
    // numery plików zależą od listy próbek - stare usuwamy
    for (const file of await fs.readdir(OUT)) if (/^\d{2}-.*\.html$/.test(file)) await fs.rm(path.join(OUT, file));
    const samples = await buildSamples();
    for (const s of samples) {
        await fs.writeFile(path.join(OUT, s.file), page(s.name,
            `<div class="probka-opis"><h1>${escapeHtml(s.name)}</h1>Klasy: ${classList(s)}<br><a href="index.html">wszystkie próbki</a></div>\n${framed(s)}`), 'utf-8');
    }
    const intro = '<div class="probka-opis"><h1>Próbki elementów raportu</h1>Zmień <code>templates/report/report.css</code> i odśwież stronę (F5). '
        + '<a href="raport-caly.html">Cały raport</a></div>';
    await fs.writeFile(path.join(OUT, 'index.html'), page('Próbki elementów raportu', [intro, ...samples.map(s =>
        `<div class="probka-opis" id="${s.file.slice(0, 2)}"><h2><a href="${s.file}">${escapeHtml(s.name)}</a></h2>${classList(s)}</div>\n${framed(s)}`)].join('\n\n')), 'utf-8');

    const missing = await uncovered(samples, await fs.readFile(path.join(OUT, 'raport-caly.html'), 'utf-8'));
    console.log(`Próbki: ${samples.length} + index.html + raport-caly.html w ${path.relative(ROOT, OUT)}/`);
    if (missing.length) console.warn(`Klasy z report.css bez próbki: ${missing.join(', ')}`);
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
