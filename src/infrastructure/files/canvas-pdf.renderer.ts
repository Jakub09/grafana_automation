import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { CanvasRenderingContext2D } from 'canvas';
import type { Chart } from '../../domain/charting/chart';
import { ExternalServiceError } from '../../shared/errors';
import { logger } from '../../shared/logger';
import { drawChart } from '../charting/chart-drawing';
import { ElementNode, isElement, parseHtml } from './html-print/dom';
import { KeepRange, Op, PrintImage, PrintLayout, PrintLayouter, RepeatedHead } from './html-print/layout';

export interface PdfOptions {
    format: 'A4' | 'A3' | 'Letter';
    landscape: boolean;
}

/** HTML raportu do wydruku: gotowy plik (po CSS inlining); obrazy o src z "charts" są rysowane wektorowo */
export interface PrintDocument {
    html: string;
    charts: ReadonlyMap<string, Chart>;
    /** Stopka, gdy HTML nie ma <title> */
    title?: string;
}

// Rozmiary stron w punktach (1/72 cala) - jednostka powierzchni PDF w cairo
const PAGE_SIZES: Record<PdfOptions['format'], [number, number]> = {
    A4: [595, 842],
    A3: [842, 1191],
    Letter: [612, 792],
};

/** Szerokość "okna przeglądarki" w px CSS: szablon 960 px + odstępy po bokach; szersza treść - skala dopasowana do niej */
const VIEWPORT = 976;
const MARGIN_X = 22;
const MARGIN_TOP = 24;
const MARGIN_BOTTOM = 32;
const FOOTER_FONT = 'Arial';
const FOOTER_COLOR = '#627084';

export interface Page {
    start: number;
    end: number;
    head: RepeatedHead | null;
}

/**
 * PDF raportu = wydruk gotowego HTML (ten sam plik co raport HTML, z CSS i danymi) podzielony na strony,
 * rysowany przez node-canvas (cairo) bez przeglądarki. Treść jest skalowana do szerokości strony; granice stron
 * nie przecinają wierszy tekstu, wierszy tabel ani obrazów, nagłówki zostają z treścią pod nimi, nagłówek tabeli
 * (thead) powtarza się na kolejnych stronach, a odnośniki spisu treści (klasy ga-toc*) dostają numery stron.
 * Tego, co jest w HTML zakomentowane, nie ma w PDF. Podział strony wymusza page-break-before / -after: always.
 */
export class CanvasPdfRenderer {
    public async render(print: PrintDocument, outputPath: string, options: PdfOptions): Promise<void> {
        let canvasModule: typeof import('canvas');
        try {
            canvasModule = await import('canvas');
        } catch (error) {
            throw new ExternalServiceError('PDF', `Moduł "canvas" jest niedostępny: ${(error as Error).message}`, { cause: error });
        }
        const [w, h] = PAGE_SIZES[options.format];
        const [pageWidth, pageHeight] = options.landscape ? [h, w] : [w, h];
        const canvas = canvasModule.createCanvas(pageWidth, pageHeight, 'pdf');
        const ctx = canvas.getContext('2d');
        // tekst jako znaki z osadzonym podzbiorem czcionki, a nie krzywe: plik kilka-kilkanaście razy mniejszy, tekst można wyszukać i skopiować
        ctx.textDrawingMode = 'glyph';

        const root = parseHtml(print.html);
        const images = await this.images(root, print.charts, canvasModule.loadImage);
        const layout = new PrintLayouter({
            width: (text, font) => {
                ctx.font = font;
                return ctx.measureText(text).width;
            },
        }, images).layout(root, VIEWPORT);

        const scale = (pageWidth - 2 * MARGIN_X) / layout.width;
        const pageContent = (pageHeight - MARGIN_TOP - MARGIN_BOTTOM) / scale;
        const pages = paginate(layout, pageContent);
        const pageOf = (y: number) => Math.max(0, pages.findIndex(p => y >= p.start - 0.5 && y < p.end - 0.5)) + 1;
        const title = layout.title || print.title || '';

        pages.forEach((page, index) => {
            if (index > 0) ctx.addPage(pageWidth, pageHeight);
            ctx.fillStyle = layout.background ?? '#ffffff';
            ctx.fillRect(0, 0, pageWidth, pageHeight);

            ctx.save();
            ctx.translate(MARGIN_X, MARGIN_TOP);
            ctx.scale(scale, scale);
            let offset = 0;
            if (page.head) {
                // nagłówek tabeli z poprzedniej strony
                const headHeight = page.head.headBottom - page.head.headTop;
                ctx.save();
                ctx.translate(0, -page.head.headTop);
                clip(ctx, 0, page.head.headTop, layout.width, headHeight);
                for (const op of page.head.ops) drawOp(ctx, op);
                ctx.restore();
                offset = headHeight;
            }
            ctx.translate(0, offset - page.start);
            clip(ctx, 0, page.start, layout.width, page.end - page.start);
            for (const op of layout.ops) {
                if (op.bottom > page.start && op.top < page.end) drawOp(ctx, op);
            }
            for (const link of layout.links) {
                const target = layout.anchors.get(link.target);
                if (target === undefined || link.baseline < page.start || link.baseline >= page.end) continue;
                drawPageNumber(ctx, link, String(pageOf(target)));
            }
            ctx.restore();

            ctx.font = `7.5px ${FOOTER_FONT}`;
            ctx.fillStyle = FOOTER_COLOR;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'alphabetic';
            ctx.fillText(`${title ? `${title} · ` : ''}strona ${index + 1} z ${pages.length}`, pageWidth / 2, pageHeight - MARGIN_BOTTOM / 2 + 3);
        });

        await fs.writeFile(outputPath, canvas.toBuffer('application/pdf'));
    }

    /** Obrazy z HTML: wykresy z "charts" (wektorowo), pliki i data URI wczytane przez canvas; reszta - prostokąt z opisem */
    private async images(root: ElementNode, charts: ReadonlyMap<string, Chart>, loadImage: typeof import('canvas').loadImage): Promise<Map<string, PrintImage>> {
        const sources = new Set<string>();
        const walk = (el: ElementNode) => {
            for (const child of el.children) {
                if (!isElement(child)) continue;
                if (child.tag === 'img' && child.attrs.src) sources.add(child.attrs.src);
                walk(child);
            }
        };
        walk(root);
        const images = new Map<string, PrintImage>();
        for (const src of sources) {
            const chart = charts.get(src);
            if (chart) {
                images.set(src, { kind: 'chart', chart, width: chart.width, height: chart.height });
                continue;
            }
            if (!/^(data:|file:)/i.test(src)) {
                logger.warn(`[PDF] Obraz ${src.slice(0, 80)} - w PDF tylko obrazy z pliku lub data URI (pominięty)`);
                continue;
            }
            try {
                const image = await loadImage(src.startsWith('file:') ? fileURLToPath(src) : src);
                images.set(src, { kind: 'bitmap', image, width: image.width, height: image.height });
            } catch (error) {
                logger.warn(`[PDF] Nie można wczytać obrazu ${src.slice(0, 80)}: ${(error as Error).message}`);
            }
        }
        return images;
    }
}

function clip(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
}

/** Zakresy niedzielące się, scalone (rosnąco, rozłączne) */
function merged(ranges: readonly KeepRange[]): KeepRange[] {
    const sorted = [...ranges].sort((a, b) => a.top - b.top);
    const result: KeepRange[] = [];
    for (const r of sorted) {
        const last = result[result.length - 1];
        if (last && r.top < last.bottom - 0.01) last.bottom = Math.max(last.bottom, r.bottom);
        else result.push({ ...r });
    }
    return result;
}

/**
 * Podział na strony: granica możliwie nisko, ale nie w środku wiersza tekstu, obrazu, wiersza tabeli ani między
 * nagłówkiem a treścią pod nim. Gdy się nie da (np. wiersz tabeli wyższy niż strona) - kolejno mniej ograniczeń.
 */
export function paginate(layout: PrintLayout, pageHeight: number): Page[] {
    const byTop = [...layout.ranges].sort((a, b) => a.top - b.top);
    // nagłówek + pierwszy element za nim (wiersz tekstu, wiersz tabeli, obraz)
    const keeps: KeepRange[] = layout.keeps.flatMap(k => {
        const next = byTop.find(r => r.top >= k.bottom - 0.5);
        return next ? [{ top: k.top, bottom: next.bottom, level: 0 as const }] : [];
    });
    const fits = (r: KeepRange) => r.bottom - r.top <= pageHeight * 0.95;
    const levels = [
        merged([...keeps, ...layout.ranges].filter(fits)),
        merged(layout.ranges.filter(r => r.level >= 1 && fits(r))),
        merged(layout.ranges.filter(r => r.level === 2 && fits(r))),
    ];
    const breaks = [...layout.breaks].sort((a, b) => a - b);
    const hasContent = (from: number) => layout.ops.some(op => op.kind !== 'box' && op.bottom > from + 0.5);

    const pages: Page[] = [];
    let start = 0;
    while (start < layout.height - 0.5 && hasContent(start) && pages.length < 2000) {
        const head = layout.heads
            .filter(h => h.headBottom <= start + 0.5 && start < h.bottom - 0.5)
            .sort((a, b) => b.headTop - a.headTop)[0] ?? null;
        const capacity = pageHeight - (head ? head.headBottom - head.headTop : 0);
        const limit = start + capacity;
        const forced = breaks.find(b => b > start + 1 && b <= Math.min(limit, layout.height));
        let end: number;
        if (forced !== undefined) end = forced;
        else if (limit >= layout.height) end = layout.height;
        else end = cut(levels, start, limit);
        pages.push({ start, end, head });
        start = end;
    }
    return pages.length ? pages : [{ start: 0, end: Math.max(layout.height, 1), head: null }];
}

function cut(levels: KeepRange[][], start: number, limit: number): number {
    for (const intervals of levels) {
        const inside = intervals.find(r => r.top < limit && limit < r.bottom);
        const y = inside ? inside.top : limit;
        if (y > start + 1) return y;
    }
    return limit;
}

function drawOp(ctx: CanvasRenderingContext2D, op: Op): void {
    switch (op.kind) {
        case 'box': {
            if (op.background) {
                ctx.fillStyle = op.background;
                ctx.fillRect(op.x, op.y, op.w, op.h);
            }
            const [top, right, bottom, left] = op.border;
            if (top) side(ctx, top, op.x, op.y, op.w, top.width, true);
            if (bottom) side(ctx, bottom, op.x, op.y + op.h - bottom.width, op.w, bottom.width, true);
            if (left) side(ctx, left, op.x, op.y, left.width, op.h, false);
            if (right) side(ctx, right, op.x + op.w - right.width, op.y, right.width, op.h, false);
            break;
        }
        case 'text': {
            ctx.font = op.font;
            ctx.fillStyle = op.color;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'alphabetic';
            ctx.fillText(op.text, op.x, op.y);
            if (op.decoration !== 'none') {
                const thickness = Math.max(0.75, op.size / 14);
                ctx.fillRect(op.x, op.decoration === 'underline' ? op.y + op.size * 0.12 : op.y - op.size * 0.28, op.width, thickness);
            }
            break;
        }
        case 'marker':
            ctx.font = op.font;
            ctx.fillStyle = op.color;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'alphabetic';
            ctx.fillText(op.text, op.x, op.y);
            break;
        case 'image': {
            const image = op.image;
            if (image?.kind === 'chart') {
                // jak obraz PNG wykresu przeskalowany do szerokości w HTML (te same proporcje czcionek i marginesów)
                drawChart(ctx, image.chart, { x: op.x, y: op.y, width: op.w, height: op.h }, { fontSize: (12 * op.w) / image.chart.width, background: '#FFFFFF' });
            } else if (image?.kind === 'bitmap') {
                ctx.drawImage(image.image as Parameters<CanvasRenderingContext2D['drawImage']>[0], op.x, op.y, op.w, op.h);
            } else {
                ctx.save();
                ctx.setLineDash([4, 3]);
                ctx.strokeStyle = '#8C9BAF';
                ctx.lineWidth = 1;
                ctx.strokeRect(op.x, op.y, op.w, op.h);
                ctx.restore();
                if (op.alt) {
                    ctx.font = `12px ${FOOTER_FONT}`;
                    ctx.fillStyle = FOOTER_COLOR;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(op.alt, op.x + op.w / 2, op.y + op.h / 2, op.w - 8);
                }
            }
            break;
        }
    }
}

/** Krawędź obramowania: pasek (solid, double) albo linia przerywana / kropkowana */
function side(ctx: CanvasRenderingContext2D, border: NonNullable<Extract<Op, { kind: 'box' }>['border'][number]>, x: number, y: number, w: number, h: number, horizontal: boolean): void {
    if (border.style === 'solid' || border.style === 'double') {
        ctx.fillStyle = border.color;
        ctx.fillRect(x, y, w, h);
        return;
    }
    ctx.save();
    ctx.strokeStyle = border.color;
    ctx.lineWidth = border.width;
    ctx.setLineDash(border.style === 'dotted' ? [border.width, border.width] : [border.width * 3, border.width * 2]);
    ctx.beginPath();
    if (horizontal) {
        ctx.moveTo(x, y + h / 2);
        ctx.lineTo(x + w, y + h / 2);
    } else {
        ctx.moveTo(x + w / 2, y);
        ctx.lineTo(x + w / 2, y + h);
    }
    ctx.stroke();
    ctx.restore();
}

/** Numer strony przy prawej krawędzi pozycji spisu treści, z kropkami od końca tekstu */
function drawPageNumber(ctx: CanvasRenderingContext2D, link: PrintLayout['links'][number], page: string): void {
    ctx.font = link.font;
    ctx.fillStyle = link.color;
    ctx.textBaseline = 'alphabetic';
    const numberWidth = ctx.measureText(page).width;
    ctx.textAlign = 'right';
    ctx.fillText(page, link.right, link.baseline);
    const dot = ctx.measureText(' .').width;
    const space = link.right - numberWidth - dot - link.endX;
    if (space > dot * 2) {
        ctx.textAlign = 'left';
        const count = Math.floor(space / dot);
        ctx.fillText(' .'.repeat(count), link.right - numberWidth - dot * 0.5 - count * dot, link.baseline);
    }
}
