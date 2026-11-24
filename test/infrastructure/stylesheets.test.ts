import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Stylesheets } from '../../src/application/stylesheets';
import { tableHtml } from '../../src/application/reporting/report-html';
import { sectionHtml } from '../../src/application/alerting/alert-email-html';
import { JuiceHtmlStyler } from '../../src/infrastructure/files/juice-html-styler';
import { FileTemplateRepository } from '../../src/infrastructure/files/file-template.repository';

const styler = new JuiceHtmlStyler();
const templates = new FileTemplateRepository();

test('CSS z plików wpisywany w style="..." (Outlook): klasy, bgcolor komórek, polskie znaki, cid, komentarz warunkowy MSO', async () => {
    const styles = new Stylesheets(templates, styler, 'templates/email/alert.css');
    const raw = await fs.readFile('templates/email/alert.html', 'utf-8');
    const prepared = await styles.prepare('templates/email/alert.html', raw);
    const section = sectionHtml({
        title: 'Zajętość ąęśź', instances: [], imageSrc: 'cid:chart-1@grafana.alert',
        links: { panel: 'http://g/d/x?a=1&b=2', rule: 'http://g/r' },
    });
    const html = prepared.style(prepared.template
        .replace('{{SECTIONS}}', section).replace(/{{HEADER_COLOR}}/g, '#C4162A').replace(/{{\w+}}/g, 'x'));

    // przycisk: tło z klasy -> style i bgcolor (Outlook), link w style
    assert.match(html, /<td class="ga-btn-cell ga-btn-primary" style="[^"]*background-color: #1F60C4[^"]*" bgcolor="#1F60C4"/);
    assert.match(html, /<a href="http:\/\/g\/d\/x\?a=1&amp;b=2" target="_blank" class="ga-btn" style="display: inline-block; padding: 9px 16px;[^"]*color: #ffffff/);
    assert.match(html, /<img src="cid:chart-1@grafana.alert" width="632"[^>]*style="display: block; width: 632px;/);
    assert.ok(html.includes('Zajętość ąęśź'), 'polskie znaki bez encji');
    assert.match(html, /<td bgcolor="#C4162A" class="ga-header" style="[^"]*background-color: #C4162A/, 'dynamiczny kolor nagłówka zostaje');
    assert.ok(html.includes('<!--[if mso]>'), 'komentarz warunkowy Outlooka zostaje');
    assert.match(html, /<body style="margin: 0; padding: 0; background-color: #f3f4f6;"/);
});

test('Własny CSS szablonu: <link rel="stylesheet"> względem szablonu - nadpisuje bazowy; zdalny link zostaje; brak pliku = błąd', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'css-'));
    await fs.writeFile(path.join(dir, 'base.css'), '.ga-th { color: #111111; text-align: right; } .x { color: red; }');
    await fs.writeFile(path.join(dir, 'own.css'), '.ga-th { color: #222222; } @media (max-width: 600px) { .x { color: blue; } }');
    const template = '<!-- przykład: <link rel="stylesheet" href="w-komentarzu.css"> --><html><head><link rel="stylesheet" href="own.css"><link rel="stylesheet" href="https://cdn.example/x.css"></head>'
        + '<body><table><tr><th class="ga-th">A</th><td class="x">B</td></tr></table></body></html>';
    const styles = new Stylesheets(templates, styler, path.join(dir, 'base.css'));
    const prepared = await styles.prepare(path.join(dir, 'template.html'), template);
    assert.deepEqual(prepared.stylesheets, [path.join(dir, 'base.css'), path.join(dir, 'own.css')]);
    assert.ok(!prepared.template.includes('own.css') && prepared.template.includes('https://cdn.example/x.css'));
    const html = prepared.style(prepared.template);
    assert.match(html, /<th class="ga-th" style="text-align: right; color: #222222;" align="right">/, 'reguła z own.css wygrywa z bazową');
    assert.match(html, /@media \(max-width: 600px\)/, '@media zostaje w <style>');

    await assert.rejects(styles.prepare(path.join(dir, 't.html'), '<link rel="stylesheet" href="brak.css">'), /brak\.css/);
});

test('Brak pliku CSS przy wysyłce: szablon bez stylów i błąd do logu - alert nie jest blokowany', async () => {
    const errors: string[] = [];
    const styles = new Stylesheets(templates, styler, 'templates/email/brak.css');
    const prepared = await styles.prepareOrPlain('t.html', '<link rel="stylesheet" href="x.css"><p class="ga-td">A</p>', e => errors.push(e.message));
    assert.equal(prepared.style(prepared.template), '<p class="ga-td">A</p>');
    assert.match(errors[0], /brak\.css/);
});

test('Tabela raportu: cała szerokość i środek (Outlook), kolory nagłówka, co drugiego wiersza, kolumny sortowania i wartości', async () => {
    // własny CSS (selektory jak w report.css) - wygląd report.css wolno zmieniać bez poprawiania testu
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'css-'));
    const css = path.join(dir, 'report.css');
    await fs.writeFile(css, `.ga-table { width: 100%; } .ga-th { background-color: #0B2545; text-align: right; } .ga-td { text-align: right; }
        .ga-tr-alt .ga-td { background-color: #F3F6FA; } .ga-table .ga-text { text-align: left; } .ga-th.ga-sorted { background-color: #1D3F72; }
        .ga-table .ga-td.ga-sorted { background-color: #E4ECF6; } .ga-td.ga-up { color: #9A5B00; }`);
    const prepared = await new Stylesheets(templates, styler, css).prepare(path.join(dir, 't.html'), '');
    const table = {
        headers: ['#', 'Seria', 'Koniec', 'Zmiana', 'Tempo ▼', 'Próg'],
        rows: [['1', '+5 nazwa', '2 TB', '+252 GB', '+8 GB', '18.09.2027'], ['2', 'SG2', 'brak danych', '−1,5 (−2%)', '+0 GB', '–']],
    };
    const raw = tableHtml(table, 2);
    assert.match(raw, /<td class="ga-td ga-num ga-up">\+252 GB</);
    assert.match(raw, /<td class="ga-td ga-num ga-down">−1,5 \(−2%\)</);
    assert.match(raw, /<td class="ga-td ga-text">\+5 nazwa</, 'kolumna tekstowa bez koloru wartości');
    assert.match(raw, /<td class="ga-td ga-num ga-sorted">\+0 GB</, 'zmiana zerowa bez koloru');
    assert.match(raw, /<td class="ga-td ga-muted">brak danych</);
    assert.ok(!raw.includes('ga-table-wide'));
    assert.match(tableHtml({ headers: Array(8).fill('H'), rows: [] }), /class="ga-table ga-table-wide"/);

    const html = prepared.style(raw);
    assert.match(html, /<table align="center"[^>]*class="ga-table"[^>]*width="100%"/);
    assert.match(html, /<th class="ga-th"[^>]*bgcolor="#0B2545"/);
    assert.match(html, /<th class="ga-th ga-sorted"[^>]*bgcolor="#1D3F72"/);
    const alt = html.slice(html.indexOf('ga-tr-alt'));
    assert.match(alt, /<td class="ga-td ga-text"[^>]*bgcolor="#F3F6FA"/);
    assert.match(alt, /<td class="ga-td ga-num ga-sorted"[^>]*bgcolor="#E4ECF6"/, 'kolumna sortowania nad kolorem wiersza');
    assert.match(html, /<td class="ga-td ga-text"[^>]*align="left"/);
    assert.match(html, /<td class="ga-td ga-num ga-up"[^>]*color: #9A5B00/);
});
