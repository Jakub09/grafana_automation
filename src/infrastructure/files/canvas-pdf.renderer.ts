import fs from 'node:fs/promises';
import type { CanvasRenderingContext2D } from 'canvas';
import { ReportDocument, ReportTable, ReportTextBlock, ReportTextRun, TitledTable } from '../../application/ports';
import { noteLines, valueTone } from '../../application/reporting/report-html';
import { ExternalServiceError } from '../../shared/errors';
import { logger } from '../../shared/logger';
import { drawChart } from '../charting/chart-drawing';
import { DEFAULT_PDF_THEME, PdfTheme, pdfThemeFromCss } from './pdf-theme';

export interface PdfOptions {
    format: 'A4' | 'A3' | 'Letter';
    landscape: boolean;
}

// Rozmiary stron w punktach (1/72 cala) - jednostka powierzchni PDF w cairo
const PAGE_SIZES: Record<PdfOptions['format'], [number, number]> = {
    A4: [595, 842],
    A3: [842, 1191],
    Letter: [612, 792],
};

const FONT = 'Arial';
const MARGIN = 40;
const FOOTER = 24;
/** Tyle wierszy mieści się na stronie A4 poziomo z zapasem */
const MAX_TABLE_ROWS = 28;
const TABLE_FONT = 8.5;
const HEAD_ROW = 19;
const BODY_ROW = 16;
const CELL_PADDING = 7;

/** Fragment układu o znanej wysokości, rysowany od współrzędnej y */
interface Block {
    height: number;
    draw(ctx: CanvasRenderingContext2D, y: number): void;
}

/** Położenie tabeli: lewa krawędź i szerokości kolumn */
interface TableLayout {
    x: number;
    width: number;
    cols: number[];
}

/**
 * PDF raportu rysowany bezpośrednio przez node-canvas (cairo), bez przeglądarki.
 * Stały układ: nagłówek, opis, a dla każdego wykresu tytuł, okres, wykres (wektorowo), notatki i tabela.
 * Kolory i szerokość tabel - z report.css (pdf-theme.ts), czytanego przy każdym raporcie.
 */
export class CanvasPdfRenderer {
    private theme: PdfTheme = DEFAULT_PDF_THEME;
    /** Numer strony każdego bloku - znany po podziale na strony, potrzebny spisowi treści */
    private pageOf = new Map<Block, number>();

    /** @param cssPath report.css (REPORT_CSS_PATH); brak - kolory domyślne */
    constructor(private readonly cssPath?: string | null) {}

    public async render(doc: ReportDocument, outputPath: string, options: PdfOptions): Promise<void> {
        let createCanvas: typeof import('canvas').createCanvas;
        try {
            ({ createCanvas } = await import('canvas'));
        } catch (error) {
            throw new ExternalServiceError('PDF', `Moduł "canvas" jest niedostępny: ${(error as Error).message}`, { cause: error });
        }
        this.theme = await this.loadTheme();

        const [w, h] = PAGE_SIZES[options.format];
        const [pageWidth, pageHeight] = options.landscape ? [h, w] : [w, h];
        const canvas = createCanvas(pageWidth, pageHeight, 'pdf');
        const ctx = canvas.getContext('2d');
        // tekst jako znaki z osadzonym podzbiorem czcionki, a nie krzywe: plik kilka-kilkanaście razy mniejszy, tekst można wyszukać i skopiować
        ctx.textDrawingMode = 'glyph';
        const contentWidth = pageWidth - 2 * MARGIN;

        // 1. Układ: bloki o znanej wysokości, podział na strony
        const blocks = this.layout(ctx, doc, contentWidth);
        const pages: Block[][] = [[]];
        let y = MARGIN;
        const bottom = pageHeight - MARGIN - FOOTER;
        for (const block of blocks) {
            if (y + block.height > bottom && pages[pages.length - 1].length > 0) {
                pages.push([]);
                y = MARGIN;
            }
            pages[pages.length - 1].push(block);
            y += block.height;
        }

        this.pageOf = new Map(pages.flatMap((page, index) => page.map(block => [block, index + 1] as const)));

        // 2. Rysowanie stron ze stopką "strona X z Y"
        pages.forEach((page, index) => {
            if (index > 0) ctx.addPage(pageWidth, pageHeight);
            let top = MARGIN;
            for (const block of page) {
                block.draw(ctx, top);
                top += block.height;
            }
            ctx.font = `7.5px ${FONT}`;
            ctx.fillStyle = this.theme.muted;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'alphabetic';
            ctx.fillText(`${doc.title} · strona ${index + 1} z ${pages.length}`, pageWidth / 2, pageHeight - MARGIN / 2);
        });

        await fs.writeFile(outputPath, canvas.toBuffer('application/pdf'));
    }

    private async loadTheme(): Promise<PdfTheme> {
        if (!this.cssPath) return DEFAULT_PDF_THEME;
        try {
            return pdfThemeFromCss(await fs.readFile(this.cssPath, 'utf-8'));
        } catch (error) {
            logger.warn(`[PDF] Nie można odczytać stylów ${this.cssPath} - kolory domyślne: ${(error as Error).message}`);
            return DEFAULT_PDF_THEME;
        }
    }

    private layout(ctx: CanvasRenderingContext2D, doc: ReportDocument, width: number): Block[] {
        const t = this.theme;
        const x = MARGIN;
        const blocks: Block[] = [];

        // Nagłówek z linią akcentu
        blocks.push({
            height: 72,
            draw: (c, y) => {
                c.fillStyle = t.header.background;
                c.fillRect(x, y, width, 56);
                if (t.header.accent) {
                    c.fillStyle = t.header.accent;
                    c.fillRect(x, y + 56, width, 3);
                }
                c.textAlign = 'left';
                c.textBaseline = 'top';
                c.fillStyle = t.header.text;
                c.font = `bold 16px ${FONT}`;
                c.fillText(doc.title, x + 16, y + 12, width - 32);
                c.fillStyle = t.header.subtitle;
                c.font = `9px ${FONT}`;
                c.fillText(`Okres: ${doc.period} · wygenerowano ${doc.generatedAt}`, x + 16, y + 36, width - 32);
            },
        });

        if (doc.description) blocks.push(this.paragraph(ctx, doc.description, x, width, 10, t.text, 12));
        if (doc.attention.length) blocks.push(...this.attention(ctx, doc.attention, x, width));

        // pierwszy blok każdej pozycji spisu treści (nagłówka tekstu, sekcji) - dla numerów stron
        const firstBlock = new Map<object, Block>();
        const texts = doc.texts ?? [];
        if (doc.toc) {
            const entries = [
                ...texts.filter(b => b.kind === 'heading').map(b => ({ title: b.runs.map(r => r.text).join(''), key: b })),
                ...doc.sections.filter(sec => sec.tocTitle).map(sec => ({ title: sec.tocTitle!, key: sec })),
            ];
            blocks.push(...this.tableOfContents(entries, firstBlock, x, width));
        }
        if (texts.length) blocks.push(...this.texts(ctx, texts, firstBlock, x, width));

        for (const section of doc.sections) {
            const start = blocks.length;
            const remember = () => { if (blocks[start]) firstBlock.set(section, blocks[start]); };
            if (section.kind === 'table') {
                blocks.push(this.heading(section.title, section.period, x, width));
                blocks.push(...this.notes(ctx, section.notes, x, width));
                if (section.table) blocks.push(...this.tables(ctx, section.table, x, width));
                blocks.push({ height: 14, draw: () => undefined });
                remember();
                continue;
            }
            const chartHeight = Math.round(width * 0.52);
            const heading = this.heading(section.title, section.period, x, width);
            // Tytuł sekcji trzymany razem z wykresem (bez rozdzielania na dwie strony)
            blocks.push({
                height: heading.height + (section.chart ? chartHeight : 40) + 6,
                draw: (c, y) => {
                    heading.draw(c, y);
                    const top = y + heading.height;
                    if (section.chart) {
                        c.strokeStyle = t.chartBorder;
                        c.lineWidth = 0.5;
                        c.strokeRect(x, top, width, chartHeight);
                        drawChart(c, section.chart, { x, y: top, width, height: chartHeight }, { fontSize: 7.5, fontFamily: FONT, showTitle: false });
                    } else {
                        c.setLineDash([3, 2]);
                        c.strokeStyle = t.noDataBorder;
                        c.lineWidth = 0.75;
                        c.strokeRect(x, top, width, 34);
                        c.setLineDash([]);
                        c.fillStyle = t.muted;
                        c.font = `9px ${FONT}`;
                        c.textAlign = 'left';
                        c.textBaseline = 'middle';
                        c.fillText(`Brak danych dla wykresu „${section.title}”`, x + 10, top + 17, width - 20);
                    }
                },
            });
            blocks.push(...this.notes(ctx, section.notes, x, width));
            if (section.table) blocks.push(...this.tables(ctx, section.table, x, width));
            if (section.events) blocks.push(...this.describedTable(ctx, section.events, x, width));
            blocks.push({ height: 14, draw: () => undefined });
            remember();
        }
        return blocks;
    }

    /**
     * Spis treści: pozycje numerowane, z kropkami i numerem strony (z pageOf - po podziale na strony); `key` wskazuje
     * w firstBlock pierwszy blok pozycji. Każda pozycja to osobny blok, więc długi spis przechodzi na kolejną stronę.
     */
    private tableOfContents(entries: readonly { title: string; key: object }[], firstBlock: ReadonlyMap<object, Block>, x: number, width: number): Block[] {
        const t = this.theme;
        if (entries.length === 0) return [];
        const size = 9, rowHeight = 15, numberWidth = 22, pageWidth = 26;
        const title: Block = {
            height: 26,
            draw: (c, y) => {
                c.textAlign = 'left';
                c.textBaseline = 'top';
                c.fillStyle = t.sectionTitle;
                c.font = `bold 12.5px ${FONT}`;
                c.fillText('Spis treści', x, y + 4, width);
                if (t.sectionRule) {
                    c.strokeStyle = t.sectionRule;
                    c.lineWidth = 0.75;
                    c.beginPath();
                    c.moveTo(x, y + 21.5);
                    c.lineTo(x + width, y + 21.5);
                    c.stroke();
                }
            },
        };
        const entry = (item: { title: string; key: object }, index: number): Block => ({
            height: rowHeight,
            draw: (c, y) => {
                const target = firstBlock.get(item.key);
                const page = target ? String(this.pageOf.get(target) ?? '') : '';
                const middle = y + rowHeight / 2;
                c.textBaseline = 'middle';
                c.font = `${size}px ${FONT}`;
                c.fillStyle = t.muted;
                c.textAlign = 'left';
                c.fillText(`${index + 1}.`, x + 4, middle);
                c.fillStyle = t.text;
                const label = item.title;
                const maxLabel = width - numberWidth - pageWidth - 12;
                c.fillText(label, x + numberWidth, middle, maxLabel);
                // kropki od końca tytułu do numeru strony
                const labelEnd = x + numberWidth + Math.min(c.measureText(label).width, maxLabel) + 6;
                const dotsEnd = x + width - pageWidth;
                c.fillStyle = t.muted;
                for (let dot = labelEnd; dot < dotsEnd; dot += 4) c.fillRect(dot, middle + 2.5, 0.8, 0.8);
                c.textAlign = 'right';
                c.fillStyle = t.text;
                c.fillText(page, x + width, middle);
            },
        });
        return [title, ...entries.map(entry), { height: 18, draw: () => undefined }];
    }

    /**
     * Teksty z szablonu (<!-- PDF -->): nagłówek jak tytuł sekcji, podtytuł jak tytuł tabeli, akapity i punkty z
     * pogrubieniami. Nagłówek i podtytuł są trzymane razem z następnym elementem (nie zostają same na końcu strony).
     */
    private texts(ctx: CanvasRenderingContext2D, texts: readonly ReportTextBlock[], firstBlock: Map<object, Block>, x: number, width: number): Block[] {
        const t = this.theme;
        const blocks: Block[] = [];
        let pending: { block: Block; key?: ReportTextBlock } | null = null;
        const push = (block: Block) => {
            if (!pending) {
                blocks.push(block);
                return;
            }
            const head = pending.block;
            const joined: Block = { height: head.height + block.height, draw: (c, y) => { head.draw(c, y); block.draw(c, y + head.height); } };
            if (pending.key) firstBlock.set(pending.key, joined);
            blocks.push(joined);
            pending = null;
        };
        texts.forEach((text, i) => {
            const plain = text.runs.map(r => r.text).join('');
            if (text.kind === 'heading') {
                const heading: Block = {
                    height: (i > 0 ? 14 : 0) + 30,
                    draw: (c, y0) => {
                        const y = y0 + (i > 0 ? 14 : 0);
                        c.textAlign = 'left';
                        c.textBaseline = 'top';
                        c.fillStyle = t.sectionTitle;
                        c.font = `bold 12.5px ${FONT}`;
                        c.fillText(plain, x, y + 4, width);
                        if (t.sectionRule) {
                            c.strokeStyle = t.sectionRule;
                            c.lineWidth = 0.75;
                            c.beginPath();
                            c.moveTo(x, y + 22.5);
                            c.lineTo(x + width, y + 22.5);
                            c.stroke();
                        }
                    },
                };
                if (pending) push({ height: 0, draw: () => undefined });
                pending = { block: heading, key: text };
            } else if (text.kind === 'subheading') {
                const title = this.tableTitle(ctx, plain, x, width);
                const sub: Block = { height: 8 + title.height, draw: (c, y) => title.draw(c, y + 8) };
                if (pending) {
                    const head = pending.block, key = pending.key;
                    pending = { block: { height: head.height + sub.height, draw: (c, y) => { head.draw(c, y); sub.draw(c, y + head.height); } }, key };
                } else {
                    pending = { block: sub };
                }
            } else if (text.kind === 'paragraph') {
                push(this.richParagraph(ctx, text.runs, x, width, 9.5, t.text, 6));
            } else {
                const body = this.richParagraph(ctx, text.runs, x + 16, width - 16, 9, t.text, 3);
                push({
                    height: body.height,
                    draw: (c, y) => {
                        body.draw(c, y);
                        c.font = `9px ${FONT}`;
                        c.fillStyle = t.text;
                        c.textAlign = 'left';
                        c.textBaseline = 'top';
                        c.fillText('•', x + 6, y);
                    },
                });
            }
        });
        if (pending) push({ height: 0, draw: () => undefined });
        blocks.push({ height: 16, draw: () => undefined });
        return blocks;
    }

    /** Akapit z fragmentami o różnym kroju (pogrubienie, kursywa), zawijany po słowach */
    private richParagraph(ctx: CanvasRenderingContext2D, runs: readonly ReportTextRun[], x: number, width: number, size: number, color: string, after: number): Block {
        const fontOf = (r: ReportTextRun) => `${r.italic ? 'italic ' : ''}${r.bold ? 'bold ' : ''}${size}px ${FONT}`;
        // słowa z krojem; space - czy przed słowem jest odstęp
        const words: { text: string; font: string; space: boolean }[] = [];
        let space = false;
        for (const run of runs) {
            for (const part of run.text.split(/(\s+)/)) {
                if (!part) continue;
                if (/^\s+$/.test(part)) { space = true; continue; }
                words.push({ text: part, font: fontOf(run), space: space && words.length > 0 });
                space = false;
            }
        }
        ctx.font = `${size}px ${FONT}`;
        const spaceWidth = ctx.measureText(' ').width;
        const lines: { text: string; font: string; dx: number }[][] = [[]];
        let lineWidth = 0;
        for (const word of words) {
            ctx.font = word.font;
            const w = ctx.measureText(word.text).width;
            const gap = word.space && lineWidth > 0 ? spaceWidth : 0;
            if (lineWidth > 0 && lineWidth + gap + w > width) {
                lines.push([]);
                lineWidth = 0;
            }
            const dx = lineWidth + (lineWidth > 0 ? gap : 0);
            lines[lines.length - 1].push({ text: word.text, font: word.font, dx });
            lineWidth = dx + w;
        }
        const lineHeight = size * 1.4;
        return {
            height: lines.length * lineHeight + after,
            draw: (c, y) => {
                c.fillStyle = color;
                c.textAlign = 'left';
                c.textBaseline = 'top';
                lines.forEach((line, i) => line.forEach(word => {
                    c.font = word.font;
                    c.fillText(word.text, x + word.dx, y + i * lineHeight);
                }));
            },
        };
    }

    /** Tytuł sekcji, zakres dat i linia pod nimi */
    private heading(title: string, period: string, x: number, width: number): Block {
        const t = this.theme;
        return {
            height: 36,
            draw: (c, y) => {
                c.textAlign = 'left';
                c.textBaseline = 'top';
                c.fillStyle = t.sectionTitle;
                c.font = `bold 12.5px ${FONT}`;
                c.fillText(title, x, y + 4, width);
                c.fillStyle = t.muted;
                c.font = `8px ${FONT}`;
                c.fillText(period, x, y + 20, width);
                if (t.sectionRule) {
                    c.strokeStyle = t.sectionRule;
                    c.lineWidth = 0.75;
                    c.beginPath();
                    c.moveTo(x, y + 31.5);
                    c.lineTo(x + width, y + 31.5);
                    c.stroke();
                }
            },
        };
    }

    /** Notatki pod wykresem: punkt na notatkę, kolejne wiersze notatki jako podpunkty (np. lista szczytów); notatka z podpunktami w jednym bloku */
    private notes(ctx: CanvasRenderingContext2D, notes: readonly string[], x: number, width: number): Block[] {
        return notes.map((note, i) => {
            const { text, items } = noteLines(note);
            const parts = [
                this.bullet(ctx, '•', text, x + 6, width - 6, 9, this.theme.text, items.length ? 2 : 4, i === 0 ? 6 : 0),
                ...items.map((item, k) => this.bullet(ctx, '–', item, x + 20, width - 20, 8.5, this.theme.muted, k === items.length - 1 ? 4 : 1.5)),
            ];
            return {
                height: parts.reduce((sum, p) => sum + p.height, 0),
                draw: (c, y) => parts.reduce((top, p) => (p.draw(c, top), top + p.height), y),
            };
        });
    }

    /** Punkt listy: znak i tekst z wcięciem (zawijane wiersze wyrównane do tekstu, nie do znaku) */
    private bullet(ctx: CanvasRenderingContext2D, mark: string, text: string, x: number, width: number, size: number, color: string, after: number, before = 0): Block {
        const indent = size * 1.1;
        const body = this.paragraph(ctx, text, x + indent, width - indent, size, color, after);
        return {
            height: before + body.height,
            draw: (c, y) => {
                body.draw(c, y + before);
                c.font = `${size}px ${FONT}`;
                c.fillStyle = color;
                c.textAlign = 'left';
                c.textBaseline = 'top';
                c.fillText(mark, x, y + before);
            },
        };
    }

    /** Ramka "Wymaga uwagi": nagłówek + pozycje (każda jako osobny blok - długa lista przechodzi na kolejną stronę) */
    private attention(ctx: CanvasRenderingContext2D, items: string[], x: number, width: number): Block[] {
        const t = this.theme.attention;
        const inner = x + 14;
        const innerWidth = width - 22;
        const band = (block: Block, top = 0, bottom = 0): Block => ({
            height: block.height + top + bottom,
            draw: (c, y) => {
                c.fillStyle = t.background;
                c.fillRect(x, y, width, block.height + top + bottom);
                c.fillStyle = t.accent;
                c.fillRect(x, y, 4, block.height + top + bottom);
                block.draw(c, y + top);
            },
        });
        const title: Block = {
            height: 17,
            draw: (c, y) => {
                c.textAlign = 'left';
                c.textBaseline = 'top';
                c.fillStyle = t.title;
                c.font = `bold 11px ${FONT}`;
                c.fillText(`Wymaga uwagi (${items.length})`, inner, y + 2, innerWidth);
            },
        };
        return [
            band(title, 8),
            ...items.map((item, i) => band(this.bullet(ctx, '•', item, inner, innerWidth, 9, t.text, 2), 0, i === items.length - 1 ? 8 : 0)),
            { height: 14, draw: () => undefined },
        ];
    }

    /** Wiersze tekstu o szerokości do `width` (bieżąca czcionka ctx) */
    private wrap(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
        const lines: string[] = [];
        for (const rawLine of text.split('\n')) {
            let line = '';
            for (const word of rawLine.split(/\s+/)) {
                const candidate = line ? `${line} ${word}` : word;
                if (line && ctx.measureText(candidate).width > width) {
                    lines.push(line);
                    line = word;
                } else {
                    line = candidate;
                }
            }
            lines.push(line);
        }
        return lines;
    }

    /** Akapit z zawijaniem wierszy */
    private paragraph(ctx: CanvasRenderingContext2D, text: string, x: number, width: number, size: number, color: string, after: number): Block {
        ctx.font = `${size}px ${FONT}`;
        const lines = this.wrap(ctx, text, width);
        const lineHeight = size * 1.35;
        return {
            height: lines.length * lineHeight + after,
            draw: (c, y) => {
                c.font = `${size}px ${FONT}`;
                c.fillStyle = color;
                c.textAlign = 'left';
                c.textBaseline = 'top';
                lines.forEach((l, i) => c.fillText(l, x, y + i * lineHeight));
            },
        };
    }

    /** Tytuł tabeli (np. "Duże zmiany na wykresie") z kreską akcentu po lewej */
    private tableTitle(ctx: CanvasRenderingContext2D, title: string, x: number, width: number): Block {
        const t = this.theme.tableTitle;
        const text = this.paragraph(ctx, title, x + 9, width - 9, 9.5, t.text, 0);
        return {
            height: text.height + 6,
            draw: (c, y) => {
                if (t.accent) {
                    c.fillStyle = t.accent;
                    c.fillRect(x, y, 3, text.height);
                }
                c.font = `bold 9.5px ${FONT}`;
                c.fillStyle = t.text;
                c.textAlign = 'left';
                c.textBaseline = 'top';
                c.fillText(title, x + 9, y + 1, width - 9);
            },
        };
    }

    /** Szerokości kolumn: naturalne, rozciągnięte do szerokości tabeli z CSS (np. 85%), najwyżej cała strona; tabela wyśrodkowana */
    private tableLayout(natural: number[], x: number, maxWidth: number, fixed?: number): TableLayout {
        const sum = natural.reduce((a, b) => a + b, 0);
        const target = maxWidth * this.theme.table.width;
        const width = fixed ?? Math.min(maxWidth, Math.max(sum, target));
        const scale = width / (sum || 1);
        return { x: x + (maxWidth - width) / 2, width, cols: natural.map(w => w * scale) };
    }

    /** Tło i obramowanie nagłówka tabeli */
    private drawHead(c: CanvasRenderingContext2D, layout: TableLayout, y: number, height: number): void {
        const t = this.theme.table;
        c.fillStyle = t.headBackground;
        c.fillRect(layout.x, y, layout.width, height);
        if (t.headAccent) {
            c.fillStyle = t.headAccent;
            c.fillRect(layout.x, y, layout.width, 2);
        }
    }

    /** Kolor i krój komórki treści: kolumny tekstowe jak .ga-td.ga-text, liczby wg rodzaju wartości (wzrost, spadek, tak / NIE…) */
    private cellStyle(value: string, textColumn: boolean, bold: boolean): { color: string; font: string } {
        const t = this.theme;
        if (textColumn) return { color: t.table.textColumn, font: `${bold || t.table.textColumnBold ? 'bold ' : ''}${TABLE_FONT}px ${FONT}` };
        const tone = valueTone(value);
        return {
            color: tone ? t.values[tone] : t.table.cellText,
            font: `${bold || tone === 'good' || tone === 'bad' ? 'bold ' : ''}${TABLE_FONT}px ${FONT}`,
        };
    }

    /** Linia pod wierszem i obramowanie boków tabeli */
    private drawRowLines(c: CanvasRenderingContext2D, layout: TableLayout, y: number, height: number, last: boolean): void {
        const t = this.theme.table;
        c.lineWidth = 0.5;
        c.strokeStyle = last && t.border ? t.border : t.rowRule;
        c.beginPath();
        c.moveTo(layout.x, y + height);
        c.lineTo(layout.x + layout.width, y + height);
        c.stroke();
        if (t.border) {
            c.strokeStyle = t.border;
            c.beginPath();
            c.moveTo(layout.x, y);
            c.lineTo(layout.x, y + height);
            c.moveTo(layout.x + layout.width, y);
            c.lineTo(layout.x + layout.width, y + height);
            c.stroke();
        }
    }

    /** Tabela z kolumną opisu (descriptionColumn): opis zawijany, każdy wiersz osobnym blokiem (podział na strony) */
    private describedTable(ctx: CanvasRenderingContext2D, table: TitledTable, x: number, width: number): Block[] {
        const t = this.theme.table;
        const lineHeight = TABLE_FONT * 1.35, rowPad = 5;
        const description = table.descriptionColumn ?? table.headers.length - 1;
        const textColumns = table.textColumns ?? 1;
        const natural = table.headers.map((h, col) => {
            ctx.font = `bold ${TABLE_FONT}px ${FONT}`;
            return Math.max(...[h, ...table.rows.map(r => r[col] ?? '')].map(v => ctx.measureText(v).width)) + 2 * CELL_PADDING;
        });
        // opis dostaje resztę szerokości tabeli, nie mniej niż 40%
        const tableWidth = width * t.width;
        const others = natural.reduce((sum, w, col) => (col === description ? sum : sum + w), 0);
        const scale = Math.min(1, (tableWidth * 0.6) / others);
        const widths = natural.map((w, col) => (col === description ? tableWidth - others * scale : w * scale));
        const layout = this.tableLayout(widths, x, width, tableWidth);

        const row = (cells: string[], header: boolean, index: number, last: boolean): Block => {
            ctx.font = `${header ? 'bold ' : ''}${TABLE_FONT}px ${FONT}`;
            const lines = this.wrap(ctx, cells[description] ?? '', layout.cols[description] - 2 * CELL_PADDING);
            const height = Math.max(header ? HEAD_ROW : BODY_ROW, lines.length * lineHeight + 2 * rowPad);
            return {
                height,
                draw: (c, y) => {
                    if (header) this.drawHead(c, layout, y, height);
                    else if (index % 2 === 1 && t.altBackground) {
                        c.fillStyle = t.altBackground;
                        c.fillRect(layout.x, y, layout.width, height);
                    }
                    c.textBaseline = 'top';
                    let left = layout.x;
                    cells.forEach((cell, col) => {
                        const leftAligned = col < textColumns || col === description;
                        const style = header
                            ? { color: t.headText, font: `bold ${TABLE_FONT}px ${FONT}` }
                            : col === description
                                ? { color: valueTone(cell) === 'muted' ? this.theme.values.muted : t.cellText, font: `${TABLE_FONT}px ${FONT}` }
                                : this.cellStyle(cell, col < textColumns, false);
                        c.font = style.font;
                        c.fillStyle = style.color;
                        c.textAlign = leftAligned ? 'left' : 'right';
                        const top = y + (header ? (height - TABLE_FONT) / 2 : rowPad);
                        if (col === description) lines.forEach((l, i) => c.fillText(l, left + CELL_PADDING, top + i * lineHeight, layout.cols[col] - 2 * CELL_PADDING));
                        else c.fillText(cell, leftAligned ? left + CELL_PADDING : left + layout.cols[col] - CELL_PADDING, top, layout.cols[col] - 2 * CELL_PADDING);
                        left += layout.cols[col];
                    });
                    if (!header) this.drawRowLines(c, layout, y, height, last);
                },
            };
        };
        const title = this.tableTitle(ctx, table.title, layout.x, layout.width);
        const head = row(table.headers, true, 0, false);
        const [first, ...rest] = table.rows.map((r, i) => row(r, false, i, i === table.rows.length - 1));
        // tytuł i nagłówek razem z pierwszym wierszem
        const lead: Block = {
            height: 10 + title.height + head.height + first.height,
            draw: (c, y) => {
                title.draw(c, y + 10);
                head.draw(c, y + 10 + title.height);
                first.draw(c, y + 10 + title.height + head.height);
            },
        };
        return [lead, ...rest];
    }

    /** Długa tabela w częściach z powtórzonym nagłówkiem (blok nie jest dzielony między strony); grupy wierszy zostają razem */
    private tables(ctx: CanvasRenderingContext2D, table: ReportTable, x: number, width: number): Block[] {
        const blocks: Block[] = [];
        for (let from = 0; from === 0 || from < table.rows.length;) {
            let to = Math.min(table.rows.length, from + MAX_TABLE_ROWS);
            if (table.grouped && to < table.rows.length) while (to > from + 1 && !table.rows[to][0]) to--;
            blocks.push(this.table(ctx, { ...table, rows: table.rows.slice(from, to) }, x, width, table.textColumns, table.rows, from));
            from = to;
        }
        return blocks;
    }

    /**
     * Tabela jak w HTML: nagłówek w kolorze .ga-th, co drugi wiersz tłem .ga-tr-alt, kolumny tekstowe do lewej,
     * liczby do prawej w kolorze rodzaju wartości; szerokości kolumn z wierszy `all` (cała tabela), `offset` - numer
     * pierwszego wiersza części (ciągłość pasków).
     */
    private table(ctx: CanvasRenderingContext2D, table: ReportTable, x: number, maxWidth: number, textColumns = 1, all = table.rows, offset = 0): Block {
        const t = this.theme.table;
        const natural = table.headers.map((h, col) => {
            ctx.font = `bold ${TABLE_FONT}px ${FONT}`;
            return Math.max(ctx.measureText(h).width, ...all.map(r => {
                ctx.font = `${(table.grouped && r[0]) || col < textColumns ? 'bold ' : ''}${TABLE_FONT}px ${FONT}`;
                return ctx.measureText(r[col] ?? '').width;
            })) + 2 * CELL_PADDING;
        });
        const layout = this.tableLayout(natural, x, maxWidth);

        return {
            height: HEAD_ROW + table.rows.length * BODY_ROW + 8,
            draw: (c, y) => {
                c.textBaseline = 'middle';
                this.drawHead(c, layout, y, HEAD_ROW);
                let left = layout.x;
                table.headers.forEach((h, i) => {
                    const leftAligned = i < textColumns;
                    c.font = `bold ${TABLE_FONT}px ${FONT}`;
                    c.fillStyle = t.headText;
                    c.textAlign = leftAligned ? 'left' : 'right';
                    c.fillText(h, leftAligned ? left + CELL_PADDING : left + layout.cols[i] - CELL_PADDING, y + HEAD_ROW / 2 + 1, layout.cols[i] - 2 * CELL_PADDING);
                    left += layout.cols[i];
                });
                table.rows.forEach((row, r) => {
                    const top = y + HEAD_ROW + r * BODY_ROW;
                    // pierwszy wiersz grupy (np. bieżący rok) wyróżniony; bez grup - co drugi wiersz z tłem
                    const group = Boolean(table.grouped && row[0]);
                    const background = group ? t.groupBackground : !table.grouped && (offset + r) % 2 === 1 ? t.altBackground : null;
                    if (background) {
                        c.fillStyle = background;
                        c.fillRect(layout.x, top, layout.width, BODY_ROW);
                    }
                    let cellLeft = layout.x;
                    row.forEach((cell, i) => {
                        const leftAligned = i < textColumns;
                        const style = this.cellStyle(cell, leftAligned, group);
                        c.font = style.font;
                        c.fillStyle = style.color;
                        c.textAlign = leftAligned ? 'left' : 'right';
                        c.fillText(cell, leftAligned ? cellLeft + CELL_PADDING : cellLeft + layout.cols[i] - CELL_PADDING, top + BODY_ROW / 2, layout.cols[i] - 2 * CELL_PADDING);
                        cellLeft += layout.cols[i];
                    });
                    this.drawRowLines(c, layout, top, BODY_ROW, r === table.rows.length - 1);
                });
            },
        };
    }
}
