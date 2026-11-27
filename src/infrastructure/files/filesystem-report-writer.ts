import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReportFiles, ReportPackage, ReportWriter, ReportWriteRequest } from '../../application/ports';
import { logger } from '../../shared/logger';
import { CanvasPdfRenderer } from './canvas-pdf.renderer';

const MIME: Record<string, string> = {
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
};

const FILE_SRC = /src="(file:\/\/[^"]+)"/g;
const fileOf = (src: string) => fileURLToPath(src.replace(/&amp;/g, '&'));
const escapeAttr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/**
 * Zapisuje raport jako samodzielny plik HTML (z szablonu; wykresy osadzone jako data URI - jeden plik
 * do archiwum lub wysłania), PDF (wydruk tego HTML na stronach A4, rysowany przez canvas bez przeglądarki) i/lub paczkę
 * do edycji w przeglądarce (katalog: index.html, css/, img/).
 */
export class FilesystemReportWriter implements ReportWriter {
    constructor(private readonly pdf: CanvasPdfRenderer) {}

    public async write(request: ReportWriteRequest): Promise<ReportFiles> {
        await fs.mkdir(request.directory, { recursive: true });
        const base = path.join(request.directory, request.fileName);
        const files: ReportFiles = {};

        if (request.formats.includes('html')) {
            files.html = `${base}.html`;
            await fs.writeFile(files.html, await this.inlineImages(request.html), 'utf-8');
        }
        if (request.formats.includes('pdf')) {
            files.pdf = `${base}.pdf`;
            if (!request.print) throw new Error('Format "pdf" wymaga HTML do wydruku (ReportWriteRequest.print)');
            await this.pdf.render({ ...request.print, title: request.title }, files.pdf, request.pdf);
        }
        if (request.formats.includes('package')) {
            if (!request.package) throw new Error('Format "package" wymaga treści paczki (ReportWriteRequest.package)');
            files.package = await this.writePackage(base, request.package);
        }
        return files;
    }

    /**
     * Katalog <plik>/ z index.html (klasy jak w szablonie, <link> do plików CSS), css/ (kopie arkuszy) i img/
     * (wykresy) - do otwarcia w przeglądarce i poprawiania HTML / CSS. Ponowne uruchomienie nadpisuje paczkę.
     */
    private async writePackage(dir: string, pkg: ReportPackage): Promise<string> {
        const cssDir = path.join(dir, 'css');
        const imgDir = path.join(dir, 'img');
        // img/ zawiera tylko wykresy z poprzedniego zapisu tej paczki - czyścimy, by nie zostawały stare pliki
        await fs.rm(imgDir, { recursive: true, force: true });
        await fs.mkdir(cssDir, { recursive: true });
        await fs.mkdir(imgDir, { recursive: true });

        const cssNames: string[] = [];
        for (const file of pkg.stylesheets) {
            const stem = path.basename(file);
            const name = cssNames.includes(stem) ? `${cssNames.length + 1}-${stem}` : stem;
            cssNames.push(name);
            await fs.copyFile(file, path.join(cssDir, name));
        }

        const sources = [...new Set([...pkg.html.matchAll(FILE_SRC)].map(m => m[1]))];
        let html = pkg.html;
        for (const [i, src] of sources.entries()) {
            const name = `wykres-${String(i + 1).padStart(2, '0')}${path.extname(fileOf(src)).toLowerCase()}`;
            await fs.copyFile(fileOf(src), path.join(imgDir, name));
            html = html.split(`src="${src}"`).join(`src="img/${name}"`);
        }

        const origin = [`szablon: ${pkg.templatePath}`, ...pkg.stylesheets.map((file, i) => `css/${cssNames[i]}: ${file}`)];
        const head = [
            `<!-- Paczka raportu do edycji w przeglądarce. Zmiany przenieś do plików źródłowych:\n     ${origin.join('\n     ')} -->`,
            ...cssNames.map(name => `<link rel="stylesheet" href="css/${escapeAttr(name)}">`),
        ].join('\n');
        html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${head}\n</head>`) : `${head}\n${html}`;

        const index = path.join(dir, 'index.html');
        await fs.writeFile(index, html, 'utf-8');
        logger.info(`Paczka raportu: ${index} (CSS: ${cssNames.length}, obrazy: ${sources.length})`);
        return index;
    }

    /** src="file://..." -> data URI */
    private async inlineImages(html: string): Promise<string> {
        const sources = [...new Set([...html.matchAll(FILE_SRC)].map(m => m[1]))];
        let result = html;
        for (const src of sources) {
            const file = fileOf(src);
            const mime = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
            const data = (await fs.readFile(file)).toString('base64');
            result = result.split(`src="${src}"`).join(`src="data:${mime};base64,${data}"`);
        }
        return result;
    }
}
