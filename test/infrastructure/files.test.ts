import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FilesystemReportWriter } from '../../src/infrastructure/files/filesystem-report-writer';
import { StoredEvent } from '../../src/domain/reporting/events';
import { JsonReportEventRepository } from '../../src/infrastructure/files/json-report-event.repository';
import { CanvasPdfRenderer, paginate, PrintDocument } from '../../src/infrastructure/files/canvas-pdf.renderer';
import { parseHtml } from '../../src/infrastructure/files/html-print/dom';
import { PrintLayouter } from '../../src/infrastructure/files/html-print/layout';
import { ReportDocument } from '../../src/application/ports';
import { blueprintFileSchema, parseWithSchema, reportEventsFileSchema, reportFileSchema } from '../../src/infrastructure/files/file-schemas';
import { renderSchema, SCHEMAS } from '../../tools/generate-schemas';

test('Zapis raportu: samodzielny HTML z osadzonymi wykresami, PDF - wydruk HTML', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'report-writer-'));
    const chart = path.join(dir, 'chart.svg');
    await fs.writeFile(chart, '<svg xmlns="http://www.w3.org/2000/svg"/>');

    const rendered: { doc: PrintDocument; out: string }[] = [];
    const pdf = { render: async (doc: PrintDocument, out: string) => { rendered.push({ doc, out }); } } as unknown as CanvasPdfRenderer;
    const document: ReportDocument = { title: 'T', description: '', period: 'p', generatedAt: 'g', attention: [], sections: [] };
    const print = { html: '<p>wydruk</p>', charts: new Map() };
    const files = await new FilesystemReportWriter(pdf).write({
        directory: path.join(dir, 'wynik'), fileName: 'raport-2026-10-13', title: 'T',
        html: `<img src="${pathToFileURL(chart).href}"><img src="${pathToFileURL(chart).href}">`,
        document, print,
        formats: ['html', 'pdf'], pdf: { format: 'A4', landscape: false },
    });

    const html = await fs.readFile(files.html!, 'utf-8');
    assert.equal((html.match(/src="data:image\/svg\+xml;base64,/g) ?? []).length, 2);
    assert.ok(!html.includes('file://'));
    assert.equal(files.pdf, path.join(dir, 'wynik', 'raport-2026-10-13.pdf'));
    assert.deepEqual(rendered[0].doc, { ...print, title: 'T' });
});

test('Zapis raportu: paczka do edycji - index.html z klasami i <link> do kopii CSS, wykresy w img/', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'report-package-'));
    const chart = path.join(dir, 'chart-123-abc.png');
    await fs.writeFile(chart, 'png');
    const baseCss = path.join(dir, 'report.css');
    const ownCss = path.join(dir, 'szablon', 'report.css'); // ta sama nazwa co bazowy - nie nadpisuje go
    await fs.mkdir(path.dirname(ownCss));
    await fs.writeFile(baseCss, '.ga-header { color: red; }');
    await fs.writeFile(ownCss, '.ga-header { color: blue; }');
    const out = path.join(dir, 'wynik');
    const pkgDir = path.join(out, 'raport');
    await fs.mkdir(path.join(pkgDir, 'img'), { recursive: true });
    await fs.writeFile(path.join(pkgDir, 'img', 'stary.png'), 'x');

    const pdf = { render: async () => undefined } as unknown as CanvasPdfRenderer;
    const document: ReportDocument = { title: 'T', description: '', period: 'p', generatedAt: 'g', attention: [], sections: [] };
    const src = pathToFileURL(chart).href;
    const html = `<html><head><title>T</title></head><body><div class="ga-header">T</div><img src="${src}"><img src="${src}"></body></html>`;
    const files = await new FilesystemReportWriter(pdf).write({
        directory: out, fileName: 'raport', title: 'T', html, document, formats: ['package'],
        package: { html, stylesheets: [baseCss, ownCss], templatePath: '/r/template.html' },
        pdf: { format: 'A4', landscape: false },
    });

    assert.equal(files.package, path.join(pkgDir, 'index.html'));
    assert.equal(files.html, undefined);
    const index = await fs.readFile(files.package!, 'utf-8');
    assert.match(index, /<link rel="stylesheet" href="css\/report.css">\n<link rel="stylesheet" href="css\/2-report.css">\n<\/head>/);
    assert.match(index, /class="ga-header"/);
    assert.equal((index.match(/src="img\/wykres-01.png"/g) ?? []).length, 2);
    assert.ok(!index.includes('file://'));
    assert.match(index, /szablon: \/r\/template.html/);
    assert.equal(await fs.readFile(path.join(pkgDir, 'css', '2-report.css'), 'utf-8'), '.ga-header { color: blue; }');
    assert.deepEqual(await fs.readdir(path.join(pkgDir, 'img')), ['wykres-01.png']);
});

test('Pliki konfiguracyjne: literówka w kluczu i błędne wyrażenie czasu są zgłaszane', () => {
    assert.throws(() => parseWithSchema(reportFileSchema, { title: 'R', titel: 'x', charts: [{ id: 'a', queries: [{ alias: 'a', query: 'q' }] }] }, 'r.json'),
        /titel/);
    assert.throws(() => parseWithSchema(reportFileSchema, { title: 'R', timeRange: { from: 'wczoraj' }, charts: [{ id: 'a', queries: [{ alias: 'a', query: 'q' }] }] }, 'r.json'),
        /Niepoprawne wyrażenie czasu/);
    assert.throws(() => parseWithSchema(blueprintFileSchema, { measurement: 'M', grouping: { panelTag: 'P' } }, 'b.json'),
        /field.*fields/);
});

test('Schematy JSON (schemas/*.json) są aktualne - po zmianie walidatorów uruchom "npm run schemas"', async () => {
    for (const name of Object.keys(SCHEMAS) as (keyof typeof SCHEMAS)[]) {
        const committed = await fs.readFile(path.resolve('schemas', name), 'utf-8');
        assert.equal(committed, renderSchema(name), name);
    }
});

/** Pliki z katalogu (jeśli istnieje - dev/ nie ma w archiwum jednoplikowym) */
async function configFiles(dir: string, match: (name: string) => string | null): Promise<string[]> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    return entries.map(e => match(e.name)).filter((f): f is string => f !== null).map(f => path.join(dir, f));
}

test('Przykładowe pliki konfiguracyjne są poprawne', async () => {
    const reports = [...await configFiles('reports', n => `${n}/report.json`), ...await configFiles('dev/reports', n => `${n}/report.json`)];
    const blueprints = [...await configFiles('blueprints', n => (n.endsWith('.json') ? n : null)),
        ...await configFiles('dev/blueprints', n => (n.endsWith('.json') ? n : null))];
    assert.ok(reports.length >= 2 && blueprints.length >= 1);
    for (const file of reports) parseWithSchema(reportFileSchema, JSON.parse(await fs.readFile(file, 'utf-8')), file);
    for (const file of blueprints) parseWithSchema(blueprintFileSchema, JSON.parse(await fs.readFile(file, 'utf-8')), file);
});

test('Raport: PDF domyślnie dołączany do maila (email.attachPdf = true), można wyłączyć', () => {
    const minimal = { title: 'R', charts: [{ id: 'a', queries: [{ alias: 'a', query: 'q' }] }] };
    assert.equal(parseWithSchema(reportFileSchema, minimal, 'r.json').email.attachPdf, true);
    assert.equal(parseWithSchema(reportFileSchema, { ...minimal, email: { attachPdf: false } }, 'r.json').email.attachPdf, false);
});

test('Blueprint: connectNulls - true / false / próg czasu ("1h")', () => {
    const base = { measurement: 'M', field: 'VAL', grouping: { panelTag: 'P' } };
    assert.equal(parseWithSchema(blueprintFileSchema, { ...base, connectNulls: true }, 'b.json').connectNulls, true);
    assert.equal(parseWithSchema(blueprintFileSchema, { ...base, connectNulls: '1h' }, 'b.json').connectNulls, '1h');
    assert.throws(() => parseWithSchema(blueprintFileSchema, { ...base, connectNulls: 'zawsze' }, 'b.json'), /connectNulls/);
});

test('Blueprint: próg w panelQueries - "threshold": { input, evaluator, value | range }', () => {
    const base = { measurement: 'M', field: 'VAL', grouping: { panelTag: 'P' } };
    const queries = (threshold: Record<string, unknown>) => ({ ...base, panelQueries: [{ refId: 'B', query: 'SELECT 1' }, { refId: 'C', threshold }] });
    assert.ok(parseWithSchema(blueprintFileSchema, queries({ input: 'B', evaluator: 'gt', value: 90 }), 'b.json'));
    assert.ok(parseWithSchema(blueprintFileSchema, queries({ input: 'B', evaluator: 'within_range', range: [10, 90] }), 'b.json'));
    assert.throws(() => parseWithSchema(blueprintFileSchema, queries({ input: 'B', evaluator: 'gt' }), 'b.json'), /value/);
    assert.throws(() => parseWithSchema(blueprintFileSchema, { ...base, panelQueries: [{ refId: 'C', query: 'q', threshold: { input: 'B', value: 1 } }] }, 'b.json'), /dokładnie jedno/);
});

test('Zdarzenia raportu (events.json): zapis, brak zapisu bez zmian, najnowsze na górze, wpis ręczny bez id, uszkodzony plik nietknięty', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'events-'));
    await fs.mkdir(path.join(dir, 'r'));
    const file = path.join(dir, 'r', 'events.json');
    const repo = new JsonReportEventRepository(dir, path.join(dir, 'schemas'));
    assert.deepEqual(await repo.load('r'), []);
    await repo.update('r', current => current);
    await assert.rejects(fs.access(file), 'nic się nie zmieniło - pliku nie ma');

    const event = (id: string, time: string): StoredEvent => ({ id, chart: 'a', series: 'S', type: 'wzrost', time, description: '', exclude: false });
    assert.equal(await repo.update('r', () => [event('1', '2026-01-01 10:00'), event('2', '2026-03-01 10:00')]), file);
    assert.deepEqual((await repo.load('r')).map(e => e.id), ['2', '1']);
    assert.match(await fs.readFile(file, 'utf-8'), /"\$schema": "..\/schemas\/report-events.schema.json"/);
    assert.deepEqual(await fs.readdir(path.join(dir, 'r')), ['events.json'], 'bez pliku tymczasowego');

    const before = (await fs.stat(file)).mtimeMs;
    await repo.update('r', current => [...current]);
    assert.equal((await fs.stat(file)).mtimeMs, before);

    await fs.writeFile(file, JSON.stringify({ events: [{ chart: 'a', series: 'S', type: 'spadek', time: '2026-02-01 08:00', description: 'ręczny' }] }));
    assert.deepEqual((await repo.load('r')).map(e => [e.id, e.description, e.exclude]), [['a-20260201-spadek-recznie1', 'ręczny', false]]);

    for (const broken of ['{ "events": [', '{ "events": [{ "chart": "a", "series": "S", "type": "wzrost", "time": "2026-13-01 08:00" }] }',
        '{ "events": [{ "chart": "a", "series": "S", "type": "wzrost", "time": "2026-01-01 08:00", "opis": "literówka" }] }']) {
        await fs.writeFile(file, broken);
        await assert.rejects(repo.update('r', () => []), /events\.json/);
        assert.equal(await fs.readFile(file, 'utf-8'), broken);
    }
    await assert.rejects(repo.load('../x'), /identyfikator/);
});

test('Przykładowa konfiguracja zdarzeń (config/report-events.example) jest poprawna', async () => {
    const read = async (name: string) => JSON.parse(await fs.readFile(path.join('config/report-events.example', name), 'utf-8'));
    const report = parseWithSchema(reportFileSchema, await read('report.json'), 'report.json');
    const { events } = parseWithSchema(reportEventsFileSchema, await read('events.json'), 'events.json');
    const charts = new Set(report.charts.map(c => c.id));
    assert.ok(report.events && events.length >= 3 && events.every(e => charts.has(e.chart)));
    assert.ok(events.some(e => e.description) && events.some(e => e.exclude));
    for (const bad of [{}, { rise: {} }, { rise: { percent: -1 } }, { rise: { percent: 5 }, window: 'doba' }]) {
        assert.throws(() => parseWithSchema(reportFileSchema, { ...report, events: bad }, 'r.json'), /events/, JSON.stringify(bad));
    }
});

/** Układ wydruku z przewidywalnym pomiarem tekstu (szerokość znaku = połowa wielkości czcionki) */
const printLayout = (html: string, width = 600) => new PrintLayouter({
    width: (text, font) => text.length * Number(/([\d.]+)px/.exec(font)![1]) * 0.5,
}, new Map()).layout(parseHtml(html), width);
const texts = (layout: ReturnType<typeof printLayout>) => layout.ops.flatMap(op => (op.kind === 'text' ? [op] : []));
const pdfPages = async (file: string) => (await fs.readFile(file)).toString('latin1').match(/\/Type \/Page\b(?!s)/g)!.length;

test('PDF = wydruk HTML: style inline (kolory, tło, obramowania, wyrównanie), komentarze i display:none pominięte', () => {
    const layout = printLayout(`<!DOCTYPE html><html><head><title>Tytuł &amp; raport</title><style>.x { color: red }</style></head>
        <body style="margin: 0; background-color: #F5F8FB">
        <!-- <p>zakomentowany akapit</p> -->
        <div style="background-color:#244c80; color:#ffffff; padding:10px; border-bottom:4px solid #cf6e6e; font-size:20px; font-weight:bold">Nagłówek</div>
        <p style="display:none">ukryty</p>
        <p style="text-align:right; font-size:10px; margin:0">prawy</p>
        <table width="100%" cellspacing="0"><tr><td align="center"><table width="200"><tr><td>w tabeli</td></tr></table></td></tr></table>
        </body></html>`);
    assert.deepEqual(texts(layout).map(t => t.text), ['Nagłówek', 'prawy', 'w tabeli']);
    const [header, right, inTable] = texts(layout);
    assert.deepEqual([header.color, header.font, header.x], ['#ffffff', 'bold 20px serif', 10]);
    assert.equal(right.x + right.width, 600, 'text-align: right');
    assert.ok(Math.abs(inTable.x - 200) < 3, `tabela 200 px wyśrodkowana przez align="center", tekst w niej do lewej (x=${inTable.x})`);
    const box = layout.ops.find(op => op.kind === 'box' && op.background === '#244c80')!;
    assert.ok(box.kind === 'box' && box.border[2]?.color === '#cf6e6e' && box.border[2].width === 4);
    assert.deepEqual([layout.title, layout.background], ['Tytuł & raport', '#F5F8FB']);
});

test('PDF = wydruk HTML: łamanie wierszy, zwijanie marginesów, listy i automatyczne szerokości kolumn tabeli', () => {
    const layout = printLayout(`<div style="font-size:10px; line-height:2">
        <p style="margin:10px 0">${'słowo '.repeat(40)}</p><p style="margin:20px 0"><b>gruby</b> tekst</p>
        <ul style="margin:0"><li>punkt</li></ul>
        <table cellspacing="0" style="border-collapse:collapse"><tr><td>a</td><td>dłuższa kolumna</td></tr></table></div>`);
    const words = texts(layout).filter(t => t.text.includes('słowo'));
    assert.ok(words.length >= 2 && words.every(t => t.x + t.width <= 600.5), 'zawijanie do szerokości');
    assert.equal(words[1].y - words[0].y, 20, 'line-height: 2');
    const bold = texts(layout).find(t => t.text === 'gruby')!;
    assert.equal(bold.font, 'bold 10px serif', 'bez font-family - jak w przeglądarce');
    assert.equal(bold.y - words.at(-1)!.y, 20 + 20, 'marginesy 10px i 20px między akapitami zwinięte do 20px');
    assert.ok(layout.ops.some(op => op.kind === 'marker' && op.text === '•'));
    const [a, longer] = texts(layout).filter(t => t.text === 'a' || t.text === 'dłuższa kolumna');
    assert.equal(longer.x - a.x, 5, 'kolumna tabeli tak szeroka jak jej treść');
});

test('PDF: podział na strony - wiersze tabeli i tekstu nie są cięte, nagłówek tabeli powtarzany, nagłówek sekcji z treścią', () => {
    const rows = Array.from({ length: 90 }, (_, i) => `<tr><td>SG${i}</td><td>1,00 TB</td></tr>`).join('');
    const layout = printLayout(`<h2 style="margin:0">Tabela</h2><table cellspacing="0"><thead><tr><th>Seria</th><th>Wartość</th></tr></thead><tbody>${rows}</tbody></table>`
        + `<h3 style="margin:0; font-size:20px">Ostatnia sekcja</h3><p style="margin:0">treść sekcji</p>`);
    const pages = paginate(layout, 500);
    assert.ok(pages.length >= 3, `${pages.length} stron`);
    for (const r of layout.ranges) assert.ok(pages.some(p => r.top >= p.start - 0.01 && r.bottom <= p.end + 0.01), `zakres ${r.top}-${r.bottom} przecięty`);
    assert.equal(pages[0].head, null);
    assert.ok(pages.slice(1).some(p => p.head), 'thead na kolejnych stronach');
    const heading = texts(layout).find(t => t.text === 'Ostatnia sekcja')!;
    const content = texts(layout).find(t => t.text === 'treść sekcji')!;
    const pageOf = (y: number) => pages.findIndex(p => y >= p.start && y < p.end);
    assert.equal(pageOf(heading.y), pageOf(content.y));
});

test('PDF: spis treści - numery stron celów odnośników (klasy ga-toc*), page-break-before wymusza nową stronę', () => {
    const layout = printLayout(`<ol class="ga-toc-list"><li><a class="ga-toc-link" href="#a">Pierwsza</a></li><li><a href="#b">Druga</a></li></ol>`
        + `<a href="#a">zwykły odnośnik</a><h2 id="a">Pierwsza</h2><h2 id="b" style="page-break-before: always">Druga</h2>`);
    assert.deepEqual(layout.links.map(l => l.target), ['a', 'b']);
    const pages = paginate(layout, 1000);
    assert.equal(pages.length, 2);
    assert.equal(pages[1].start, layout.anchors.get('b'));
});

test('PDF: plik z osadzoną czcionką (mały, z wyszukiwaniem tekstu), wykres wektorowo, długa tabela na kilku stronach', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-'));
    const file = path.join(dir, 'r.pdf');
    const rows = Array.from({ length: 90 }, (_, i) => `<tr><td>SG${i}</td><td>${'opis zdarzenia '.repeat(i % 3 ? 1 : 12)}</td></tr>`).join('');
    const { Chart } = await import('../../src/domain/charting/chart.js');
    const chart = new Chart({ title: 'Wykres', width: 1200, height: 500 });
    await new CanvasPdfRenderer().render({
        html: `<html><head><title>Zajętość ąęśź</title></head><body><h1>Raport</h1><img src="ga-chart:0" width="910" style="max-width:100%">`
            + `<img src="brak.png" alt="obraz spoza raportu" width="200" height="50"><table><thead><tr><th>Seria</th><th>Opis</th></tr></thead>${rows}</table></body></html>`,
        charts: new Map([['ga-chart:0', chart]]),
    }, file, { format: 'A4', landscape: false });
    const pdf = await fs.readFile(file);
    assert.match(pdf.toString('latin1'), /\/FontFile\d?/, 'czcionka osadzona');
    assert.ok(pdf.length < 150_000, `rozmiar ${pdf.length} B`);
    assert.ok(await pdfPages(file) >= 2);
});

test('PDF = wydruk HTML: rowspan - komórka na kilka wierszy, kolejne komórki przesunięte do właściwych kolumn', () => {
    const layout = printLayout(`<table cellspacing="0" width="300"><tr><th>A</th><th>B</th><th>C</th></tr>
        <tr><td rowspan="2" style="vertical-align:middle">scalona</td><td>1<br>2<br>3</td><td>OsobaA</td></tr>
        <tr><td>4<br>5<br>6</td><td>OsobaB</td></tr></table>`);
    const at = (text: string) => texts(layout).find(t => t.text === text)!;
    assert.equal(at('OsobaB').x, at('OsobaA').x, 'druga osoba w tej samej kolumnie mimo rowspan');
    assert.equal(at('4').x, at('1').x);
    const middle = (at('1').y + at('6').y) / 2;
    assert.ok(Math.abs(at('scalona').y - middle) < 12, 'wyśrodkowana w pionie na oba wiersze');
});
