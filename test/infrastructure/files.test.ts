import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FilesystemReportWriter } from '../../src/infrastructure/files/filesystem-report-writer';
import { StoredEvent } from '../../src/domain/reporting/events';
import { JsonReportEventRepository } from '../../src/infrastructure/files/json-report-event.repository';
import { CanvasPdfRenderer } from '../../src/infrastructure/files/canvas-pdf.renderer';
import { DEFAULT_PDF_THEME, pdfThemeFromCss } from '../../src/infrastructure/files/pdf-theme';
import { ReportDocument } from '../../src/application/ports';
import { blueprintFileSchema, parseWithSchema, reportEventsFileSchema, reportFileSchema } from '../../src/infrastructure/files/file-schemas';
import { renderSchema, SCHEMAS } from '../../tools/generate-schemas';

test('Zapis raportu: samodzielny HTML z osadzonymi wykresami, PDF z treści dokumentu', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'report-writer-'));
    const chart = path.join(dir, 'chart.svg');
    await fs.writeFile(chart, '<svg xmlns="http://www.w3.org/2000/svg"/>');

    const rendered: { doc: ReportDocument; out: string }[] = [];
    const pdf = { render: async (doc: ReportDocument, out: string) => { rendered.push({ doc, out }); } } as unknown as CanvasPdfRenderer;
    const document: ReportDocument = { title: 'T', description: '', period: 'p', generatedAt: 'g', attention: [], sections: [] };
    const files = await new FilesystemReportWriter(pdf).write({
        directory: path.join(dir, 'wynik'), fileName: 'raport-2026-10-13', title: 'T',
        html: `<img src="${pathToFileURL(chart).href}"><img src="${pathToFileURL(chart).href}">`,
        document,
        formats: ['html', 'pdf'], pdf: { format: 'A4', landscape: false },
    });

    const html = await fs.readFile(files.html!, 'utf-8');
    assert.equal((html.match(/src="data:image\/svg\+xml;base64,/g) ?? []).length, 2);
    assert.ok(!html.includes('file://'));
    assert.equal(files.pdf, path.join(dir, 'wynik', 'raport-2026-10-13.pdf'));
    assert.equal(rendered[0].doc, document);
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

test('PDF: tekst z osadzoną czcionką (mały plik, wyszukiwanie), długa tabela dzielona na strony bez utraty wierszy', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-'));
    const file = path.join(dir, 'r.pdf');
    const rows = Array.from({ length: 30 }, (_, i) => i).flatMap(i => ['2026', '2025', '2024'].map((y, k) => [k ? '' : `SG${i}`, y, '1,00 TB', '+0,10 (+5%)']));
    await new CanvasPdfRenderer().render({
        title: 'Zajętość ąęśź', description: 'Opis', period: 'p', generatedAt: 'g', attention: [],
        sections: [{ kind: 'chart', title: 'S', period: 'p', chart: null, notes: [], table: { headers: ['Seria', 'Okres', 'Średnia', 'Zmiana r/r'], rows, grouped: true, textColumns: 2 } }],
    }, file, { format: 'A4', landscape: false });
    const pdf = await fs.readFile(file);
    assert.match(pdf.toString('latin1'), /\/FontFile\d?/, 'czcionka osadzona');
    assert.ok(pdf.length < 100_000, `rozmiar ${pdf.length} B`);
    assert.equal(pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g)!.length, 3, '90 wierszy na 3 stronach');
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

test('PDF: tabela wyjaśnień - długi opis zawijany, wiersze przechodzą na kolejne strony', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-'));
    const render = async (rows: string[][]) => {
        const file = path.join(dir, `${rows.length}.pdf`);
        await new CanvasPdfRenderer().render({
            title: 'T', description: '', period: 'p', generatedAt: 'g', attention: [],
            sections: [{
                kind: 'chart', title: 'S', period: 'p', chart: null, notes: [], table: null,
                events: { title: 'Duże zmiany', headers: ['Nr', 'Data', 'Seria', 'Zmiana', 'Wyjaśnienie'], rows, textColumns: 3, descriptionColumn: 4 },
            }],
        }, file, { format: 'A4', landscape: false });
        return (await fs.readFile(file)).toString('latin1').match(/\/Type \/Page\b(?!s)/g)!.length;
    };
    const row = ['1', '03.11.2026', 'LPAR1 / SG2', '+501 GB (+5,1%)', 'Migracja danych z LPAR3 '.repeat(30)];
    assert.equal(await render([row]), 1);
    assert.ok(await render(Array(12).fill(row)) >= 2);
});

test('PDF: kolory i szerokość tabel z report.css; brak pliku stylów - kolory domyślne', async () => {
    const theme = pdfThemeFromCss(`
        /* komentarz { .ga-th { color: red } } */
        .ga-header { background-color: #102030; border-bottom: 4px solid #aa0000; }
        .ga-table { width: 70%; border: none; }
        .ga-th, .ga-other { background-color: rgb(1, 2, 3); border-top: 3px solid #00aa00 !important; }
        .ga-tr-alt   .ga-td { background-color: #eeeeee; }
        .ga-td.ga-up { color: #123456; }
        .ga-td.ga-text { color: navy; font-weight: normal; }
        @media (max-width: 600px) { .ga-th { background-color: #ffffff; } }
    `);
    assert.deepEqual(theme.header, { ...DEFAULT_PDF_THEME.header, background: '#102030', accent: '#aa0000' });
    assert.deepEqual([theme.table.width, theme.table.border, theme.table.headBackground, theme.table.headAccent, theme.table.altBackground],
        [0.7, null, 'rgb(1, 2, 3)', '#00aa00', '#eeeeee']);
    assert.deepEqual([theme.values.up, theme.values.down, theme.table.textColumn, theme.table.textColumnBold], ['#123456', DEFAULT_PDF_THEME.values.down, 'navy', false]);
    assert.equal(pdfThemeFromCss('.ga-table { width: 910px; }').table.width, DEFAULT_PDF_THEME.table.width);

    const project = pdfThemeFromCss(await fs.readFile('templates/report/report.css', 'utf-8'));
    assert.ok(project.table.width > 0 && project.table.width <= 1);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-'));
    const doc: ReportDocument = {
        title: 'T', description: 'Opis', period: 'p', generatedAt: 'g', attention: ['coś'],
        sections: [{ kind: 'chart', title: 'S', period: 'p', chart: null, notes: ['SG1: szczyty (2):\n01.01.2026: 1 TB\n02.02.2026: 2 TB'],
            table: { headers: ['Seria', 'Zmiana'], rows: [['A', '+5 GB'], ['B', '−3 GB'], ['C', 'NIE']] } }],
    };
    for (const css of [path.join(dir, 'brak.css'), 'templates/report/report.css']) {
        const file = path.join(dir, `${path.basename(css)}.pdf`);
        await new CanvasPdfRenderer(css).render(doc, file, { format: 'A4', landscape: false });
        assert.match((await fs.readFile(file)).toString('latin1'), /^%PDF/);
    }
});

test('PDF: spis treści (toc) - pozycje z tocTitle z numerami stron, sekcje bez tocTitle pominięte', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-'));
    const table = { headers: ['Seria', 'Wartość'], rows: Array.from({ length: 40 }, (_, i) => [`S${i}`, `${i}`]) };
    const doc = (toc: boolean): ReportDocument => ({
        title: 'T', description: '', period: 'p', generatedAt: 'g', attention: [], toc,
        sections: [
            { kind: 'table', title: 'Pierwsza', tocTitle: 'Pierwsza sekcja', period: 'p', chart: null, notes: [], table },
            { kind: 'table', title: 'Szczegóły', period: 'p', chart: null, notes: [], table },
            { kind: 'table', title: 'Druga', tocTitle: 'Druga sekcja', period: 'p', chart: null, notes: [], table },
        ],
    });
    const text = async (toc: boolean) => {
        const file = path.join(dir, `${toc}.pdf`);
        await new CanvasPdfRenderer().render(doc(toc), file, { format: 'A4', landscape: false });
        return (await fs.readFile(file)).toString('latin1');
    };
    const pages = (pdf: string) => pdf.match(/\/Type \/Page\b(?!s)/g)!.length;
    const [withToc, without] = [await text(true), await text(false)];
    assert.ok(pages(withToc) >= pages(without) && pages(without) >= 3, `${pages(withToc)} / ${pages(without)} stron`);
    assert.ok(withToc.length > without.length, 'spis treści dodaje treść');
});

test('PDF: teksty z szablonu (texts) przed sekcjami, nagłówek w spisie treści; długi tekst przechodzi na kolejne strony', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-'));
    const item = { kind: 'item' as const, runs: [{ text: 'Metody:', bold: true }, { text: ' średnia krocząca i trend '.repeat(20) }] };
    const doc = (texts: ReportDocument['texts']): ReportDocument => ({
        title: 'T', description: '', period: 'p', generatedAt: 'g', attention: [], toc: true, texts,
        sections: [{ kind: 'chart', title: 'S', tocTitle: 'S', period: 'p', chart: null, notes: [], table: null }],
    });
    const render = async (name: string, texts: ReportDocument['texts']) => {
        const file = path.join(dir, `${name}.pdf`);
        await new CanvasPdfRenderer().render(doc(texts), file, { format: 'A4', landscape: false });
        return (await fs.readFile(file)).toString('latin1').match(/\/Type \/Page\b(?!s)/g)!.length;
    };
    assert.equal(await render('bez', []), 1);
    assert.equal(await render('krotki', [{ kind: 'heading', runs: [{ text: 'Jak czytać' }] }, { kind: 'subheading', runs: [{ text: '1. Część' }] }, item]), 1);
    assert.ok(await render('dlugi', [{ kind: 'heading', runs: [{ text: 'Jak czytać' }] }, ...Array(12).fill(item)]) >= 2);
});
