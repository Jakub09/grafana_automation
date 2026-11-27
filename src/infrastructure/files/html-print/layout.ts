import type { Chart } from '../../../domain/charting/chart';
import { ElementNode, findElement, hasClass, HtmlNode, isElement, textContent } from './dom';
import { Border, ComputedStyle, computeStyle, resolveLength, ROOT_STYLE } from './style';

/**
 * Układ HTML raportu do wydruku: jedna długa "strona" w px CSS (jak w przeglądarce o zadanej szerokości), z której
 * renderer PDF wycina kolejne strony A4. Obsługuje to, czego używają szablony raportów i HTML aplikacji: bloki
 * (marginesy ze zwijaniem, padding, obramowania, tło, width / max-width, wyśrodkowanie), tekst z łamaniem wierszy
 * i stylami w wierszu, listy, tabele (automatyczne szerokości kolumn, colspan, wyrównanie w pionie), obrazy i wykresy.
 * Nie obsługuje: float, position, flex / grid (zwykłe bloki), reguł z <style>.
 */

/** Obraz o znanym rozmiarze: wykres (rysowany wektorowo) albo bitmapa wczytana przez canvas */
export type PrintImage =
    | { kind: 'chart'; chart: Chart; width: number; height: number }
    | { kind: 'bitmap'; image: unknown; width: number; height: number };

/** Element do narysowania; top / bottom - zasięg w pionie (podział na strony) */
export type Op = { top: number; bottom: number } & (
    | { kind: 'box'; x: number; y: number; w: number; h: number; background: string | null; border: ComputedStyle['border'] }
    | { kind: 'text'; x: number; y: number; text: string; font: string; size: number; color: string; decoration: ComputedStyle['decoration']; width: number }
    | { kind: 'image'; x: number; y: number; w: number; h: number; image: PrintImage | null; alt: string }
    | { kind: 'marker'; x: number; y: number; text: string; font: string; color: string }
);

/** Zakres, którego nie należy przecinać granicą strony; level: 0 - nagłówek z następnym elementem, 1 - wiersz tabeli, 2 - wiersz tekstu / obraz */
export interface KeepRange {
    top: number;
    bottom: number;
    level: 0 | 1 | 2;
}

/** Odnośnik spisu treści: numer strony celu rysowany przy prawej krawędzi bloku */
export interface TocLink {
    target: string;
    /** koniec tekstu odnośnika (ostatni wiersz) */
    endX: number;
    baseline: number;
    right: number;
    font: string;
    color: string;
}

/** Nagłówek tabeli (thead) powtarzany na kolejnych stronach */
export interface RepeatedHead {
    headTop: number;
    headBottom: number;
    bottom: number;
    ops: Op[];
}

export interface PrintLayout {
    width: number;
    height: number;
    ops: Op[];
    ranges: KeepRange[];
    /** Nagłówki: zakres do połączenia z pierwszym elementem za nimi */
    keeps: { top: number; bottom: number }[];
    anchors: Map<string, number>;
    links: TocLink[];
    /** Wymuszone podziały stron (page-break-before / -after) */
    breaks: number[];
    heads: RepeatedHead[];
    background: string | null;
    title: string;
}

export interface TextMeasurer {
    width(text: string, font: string): number;
}

/** Klasy aplikacji trzymane z następnym elementem (jak nagłówki h1-h6) */
const KEEP_WITH_NEXT = ['ga-section-period', 'ga-table-title', 'ga-forecast-series', 'ga-toc-title', 'ga-attention-title', 'ga-heading', 'ga-section-title'];

const METRICS: Record<string, [number, number]> = { Arial: [0.905, 0.212], serif: [0.891, 0.216], monospace: [0.76, 0.24] };
const metrics = (s: ComputedStyle) => METRICS[s.family] ?? METRICS.Arial;
const fontOf = (s: ComputedStyle) => `${s.italic ? 'italic ' : ''}${s.bold ? 'bold ' : ''}${Math.round(s.fontSize * 100) / 100}px ${s.family}`;
const lineHeightOf = (s: ComputedStyle) => ('factor' in s.lineHeight ? s.lineHeight.factor * s.fontSize : s.lineHeight.px);
const bw = (b: Border | null) => b?.width ?? 0;
const collapse = (a: number, b: number) => (a >= 0 && b >= 0 ? Math.max(a, b) : a < 0 && b < 0 ? Math.min(a, b) : a + b);
const px = (length: ComputedStyle['padding'][number], base: number) => resolveLength(length, base);

const BLOCK_DISPLAYS = new Set(['block', 'list-item', 'table', 'table-row', 'table-row-group', 'table-cell']);

/** Fragment wiersza do łamania */
interface Segment {
    text: string;
    style: ComputedStyle;
    width: number;
    /** spacja, przy której można złamać wiersz */
    space: boolean;
    link: string | null;
    image?: { image: PrintImage | null; w: number; h: number; alt: string };
    /** identyfikator elementu w wierszu (cel odnośnika) */
    anchor?: string;
}

type InlineItem = { kind: 'segment'; segment: Segment } | { kind: 'break'; style: ComputedStyle };

/** Rezultat układu bloku: wysokość obramowania, dolny margines (po zwinięciu z dziećmi), linia bazowa pierwszego wiersza */
interface BoxResult {
    height: number;
    marginBottom: number;
    baseline: number | null;
}

interface Mark {
    ops: number;
    ranges: number;
    keeps: number;
    anchors: number;
    links: number;
    breaks: number;
    heads: number;
}

export class PrintLayouter {
    private readonly ops: Op[] = [];
    private readonly ranges: KeepRange[] = [];
    private readonly keeps: { top: number; bottom: number }[] = [];
    private readonly anchors: { id: string; y: number }[] = [];
    private readonly links: TocLink[] = [];
    private readonly breaks: number[] = [];
    private readonly heads: RepeatedHead[] = [];
    private readonly styles = new WeakMap<ElementNode, ComputedStyle>();
    private readonly widths = new Map<string, number>();

    constructor(
        private readonly measurer: TextMeasurer,
        /** Obrazy według src (wykresy, bitmapy); brak - prostokąt z tekstem alt */
        private readonly images: ReadonlyMap<string, PrintImage>,
    ) {}

    public layout(root: ElementNode, viewportWidth: number): PrintLayout {
        const body = findElement(root, 'body');
        const html = findElement(root, 'html');
        const container = this.blockContainer(root, ROOT_STYLE, 0, 0, viewportWidth, false, false);
        const titleEl = findElement(root, 'title');
        const bodyStyle = body ? this.styles.get(body) : undefined;
        const htmlStyle = html ? this.styles.get(html) : undefined;
        const height = Math.max(container.height, ...this.ops.map(o => o.bottom));
        const width = Math.max(viewportWidth, ...this.ops.map(o => ('w' in o ? o.x + o.w : 'width' in o ? o.x + o.width : 0)));
        return {
            width, height, ops: this.ops, ranges: this.ranges, keeps: this.keeps,
            anchors: new Map(this.anchors.map(a => [a.id, a.y])), links: this.links, breaks: this.breaks, heads: this.heads,
            background: htmlStyle?.background ?? bodyStyle?.background ?? null,
            title: titleEl ? textContent(titleEl).trim() : '',
        };
    }

    // ---------------------------------------------------------------- style i pomiary

    private styleOf(el: ElementNode, parent: ComputedStyle, extra?: string): ComputedStyle {
        let s = this.styles.get(el);
        if (!s) {
            s = computeStyle(el, parent, { extra });
            this.styles.set(el, s);
        }
        return s;
    }

    private measure(text: string, font: string): number {
        const key = `${font}|${text}`;
        let w = this.widths.get(key);
        if (w === undefined) {
            w = this.measurer.width(text, font);
            this.widths.set(key, w);
        }
        return w;
    }

    private isBlockLevel(node: HtmlNode, parent: ComputedStyle): node is ElementNode {
        if (!isElement(node)) return false;
        const s = this.styleOf(node, parent);
        if (s.display === 'none') return false;
        if (BLOCK_DISPLAYS.has(s.display)) return true;
        // element w wierszu zawierający bloki (np. <a><div>) - jak blok
        return node.children.some(c => this.isBlockLevel(c, s));
    }

    /** Dzieci kontenera blokowego: bloki i grupy treści w wierszu (puste grupy między blokami pomijane) */
    private flowItems(el: ElementNode, s: ComputedStyle): ({ kind: 'block'; el: ElementNode; style: ComputedStyle } | { kind: 'inline'; nodes: HtmlNode[] })[] {
        const items: ({ kind: 'block'; el: ElementNode; style: ComputedStyle } | { kind: 'inline'; nodes: HtmlNode[] })[] = [];
        let inline: HtmlNode[] = [];
        const flush = () => {
            const meaningful = inline.some(n => (isElement(n) ? this.styleOf(n, s).display !== 'none' : s.whiteSpace.startsWith('pre') ? n.text.length > 0 : /[^ \t\n\r\f]/.test(n.text)));
            if (meaningful) items.push({ kind: 'inline', nodes: inline });
            inline = [];
        };
        for (const child of el.children) {
            if (this.isBlockLevel(child, s)) {
                flush();
                items.push({ kind: 'block', el: child, style: this.styleOf(child, s) });
            } else if (!isElement(child) || this.styleOf(child, s).display !== 'none') inline.push(child);
        }
        flush();
        return items;
    }

    // ---------------------------------------------------------------- znaczniki i przesunięcia

    private mark(): Mark {
        return {
            ops: this.ops.length, ranges: this.ranges.length, keeps: this.keeps.length, anchors: this.anchors.length,
            links: this.links.length, breaks: this.breaks.length, heads: this.heads.length,
        };
    }

    /** Przesuwa w pionie wszystko, co powstało między znacznikami (wyrównanie komórek tabeli) */
    private shift(from: Mark, to: Mark, dy: number): void {
        if (dy === 0) return;
        for (let i = from.ops; i < to.ops; i++) shiftOp(this.ops[i], dy);
        for (let i = from.ranges; i < to.ranges; i++) { this.ranges[i].top += dy; this.ranges[i].bottom += dy; }
        for (let i = from.keeps; i < to.keeps; i++) { this.keeps[i].top += dy; this.keeps[i].bottom += dy; }
        for (let i = from.anchors; i < to.anchors; i++) this.anchors[i].y += dy;
        for (let i = from.links; i < to.links; i++) this.links[i].baseline += dy;
        for (let i = from.breaks; i < to.breaks; i++) this.breaks[i] += dy;
        for (let i = from.heads; i < to.heads; i++) {
            const h = this.heads[i];
            h.headTop += dy;
            h.headBottom += dy;
            h.bottom += dy;
        }
    }

    private box(s: ComputedStyle): Extract<Op, { kind: 'box' }> {
        const op: Extract<Op, { kind: 'box' }> = { kind: 'box', x: 0, y: 0, w: 0, h: 0, top: 0, bottom: 0, background: s.hidden ? null : s.background, border: s.hidden ? [null, null, null, null] : s.border };
        if (op.background || op.border.some(Boolean)) this.ops.push(op);
        return op;
    }

    private place(op: Extract<Op, { kind: 'box' }>, x: number, y: number, w: number, h: number): void {
        Object.assign(op, { x, y, w, h, top: y, bottom: y + h });
    }

    // ---------------------------------------------------------------- bloki

    /** Górny margines bloku po zwinięciu z pierwszym dzieckiem (bez obramowania i paddingu u góry) */
    private collapsedTop(el: ElementNode, s: ComputedStyle, cbWidth: number): number {
        const own = px(s.margin[0] === 'auto' ? 0 : s.margin[0], cbWidth);
        if (s.display === 'table' || el.tag === 'img' || bw(s.border[0]) > 0 || px(s.padding[0], cbWidth) > 0) return own;
        const [first] = this.flowItems(el, s);
        return first?.kind === 'block' ? collapse(own, this.collapsedTop(first.el, first.style, cbWidth)) : own;
    }

    /**
     * Treść kontenera blokowego od y = top; collapseTop / collapseBottom - marginesy pierwszego / ostatniego dziecka
     * przechodzą na kontener (rodzic już je uwzględnił / uwzględni).
     */
    private blockContainer(el: ElementNode, s: ComputedStyle, x: number, top: number, width: number, collapseTop: boolean, collapseBottom: boolean): BoxResult {
        let cursor = top;
        let pending = 0;
        let first = true;
        let baseline: number | null = null;
        let counter = el.tag === 'ol' && el.attrs.start !== undefined ? Number(el.attrs.start) || 1 : 1;
        for (const item of this.flowItems(el, s)) {
            if (item.kind === 'inline') {
                const y = cursor + pending;
                const lines = this.inline(item.nodes, s, x, y, width);
                baseline ??= lines.baseline;
                cursor = y + lines.height;
                pending = 0;
            } else {
                const mt = this.collapsedTop(item.el, item.style, width);
                const boxTop = cursor + (first && collapseTop ? 0 : collapse(pending, mt));
                const number = item.style.display === 'list-item' ? counter++ : 0;
                const result = this.blockBox(item.el, item.style, s, x, boxTop, width, number);
                baseline ??= result.baseline;
                cursor = boxTop + result.height;
                pending = result.marginBottom;
            }
            first = false;
        }
        return collapseBottom
            ? { height: cursor - top, marginBottom: pending, baseline }
            : { height: cursor + pending - top, marginBottom: 0, baseline };
    }

    /** Szerokość i położenie bloku w poziomie: [lewy margines, szerokość obramowania] */
    private horizontal(s: ComputedStyle, parent: ComputedStyle, cbWidth: number, contentWidth: number | null): [number, number] {
        const [, mr, , ml] = s.margin;
        const frame = bw(s.border[1]) + bw(s.border[3]) + px(s.padding[1], cbWidth) + px(s.padding[3], cbWidth);
        if (contentWidth === null) {
            const left = px(ml === 'auto' ? 0 : ml, cbWidth);
            return [left, Math.max(0, cbWidth - left - px(mr === 'auto' ? 0 : mr, cbWidth))];
        }
        const outer = contentWidth + frame;
        const free = cbWidth - outer;
        if ((ml === 'auto' && mr === 'auto') || (parent.centerBlocks && ml !== 'auto' && mr !== 'auto' && px(ml, cbWidth) === 0 && px(mr, cbWidth) === 0)) {
            return [Math.max(0, free / 2), outer];
        }
        if (ml === 'auto') return [Math.max(0, free - px(mr === 'auto' ? 0 : mr, cbWidth)), outer];
        if (parent.textAlign === 'right' && parent.centerBlocks) return [Math.max(0, free), outer];
        return [px(ml, cbWidth), outer];
    }

    /** Szerokość treści z width / max-width / min-width (null - auto) */
    private specifiedWidth(s: ComputedStyle, cbWidth: number, available: number): number | null {
        const frame = bw(s.border[1]) + bw(s.border[3]) + px(s.padding[1], cbWidth) + px(s.padding[3], cbWidth);
        let w = s.width === 'auto' ? null : resolveLength(s.width, cbWidth) - (s.borderBox ? frame : 0);
        const max = s.maxWidth === null ? null : resolveLength(s.maxWidth, cbWidth) - (s.borderBox ? frame : 0);
        const min = s.minWidth === null ? null : resolveLength(s.minWidth, cbWidth) - (s.borderBox ? frame : 0);
        if (max !== null && (w ?? available - frame) > max) w = max;
        if (min !== null && (w ?? available - frame) < min) w = min;
        return w === null ? null : Math.max(0, w);
    }

    private blockBox(el: ElementNode, s: ComputedStyle, parent: ComputedStyle, x: number, top: number, cbWidth: number, listNumber: number): BoxResult {
        if (s.breakBefore) this.breaks.push(top);
        if (el.attrs.id) this.anchors.push({ id: el.attrs.id, y: top });
        const result = s.display === 'table' ? this.table(el, s, parent, x, top, cbWidth)
            : el.tag === 'img' ? this.imageBlock(el, s, parent, x, top, cbWidth)
            : this.plainBlock(el, s, parent, x, top, cbWidth, listNumber);
        const bottom = top + result.height;
        if (s.avoidBreakInside) this.ranges.push({ top, bottom, level: 1 });
        if (/^h[1-6]$/.test(el.tag) || KEEP_WITH_NEXT.some(c => hasClass(el, c))) this.keeps.push({ top, bottom });
        if (s.breakAfter) this.breaks.push(bottom);
        return result;
    }

    private plainBlock(el: ElementNode, s: ComputedStyle, parent: ComputedStyle, x: number, top: number, cbWidth: number, listNumber: number): BoxResult {
        const op = this.box(s);
        const [bt, br, bb, bl] = s.border.map(bw);
        const [pt, pr, pb, pl] = s.padding.map(p => px(p, cbWidth));
        const specified = this.specifiedWidth(s, cbWidth, cbWidth);
        const [left, outer] = this.horizontal(s, parent, cbWidth, specified);
        const contentWidth = Math.max(0, outer - bl - br - pl - pr);
        const collapseTop = bt === 0 && pt === 0;
        const collapseBottom = bb === 0 && pb === 0 && s.height === 'auto';
        const content = this.blockContainer(el, s, x + left + bl + pl, top + bt + pt, contentWidth, collapseTop, collapseBottom);
        const minHeight = s.height === 'auto' || typeof s.height !== 'number' ? 0 : s.height - (s.borderBox ? bt + bb + pt + pb : 0);
        const height = bt + pt + Math.max(content.height, minHeight) + pb + bb;
        this.place(op, x + left, top, outer, height);

        if (s.display === 'list-item' && s.listStyle !== 'none' && !s.hidden) {
            const [ascent] = metrics(s);
            const baseline = content.baseline ?? top + bt + pt + ascent * s.fontSize;
            const text = listMarker(s.listStyle, listNumber);
            const font = fontOf({ ...s, bold: s.bold && /^\d|^[a-z]/i.test(text) });
            const markerWidth = this.measure(text, font);
            const contentX = x + left + bl + pl;
            this.ops.push({ kind: 'marker', x: contentX - markerWidth - s.fontSize * 0.45, y: baseline, text, font, color: s.color, top: baseline - ascent * s.fontSize, bottom: baseline + s.fontSize * 0.25 });
        }
        const ownBottom = px(s.margin[2] === 'auto' ? 0 : s.margin[2], cbWidth);
        return { height, marginBottom: collapseBottom ? collapse(ownBottom, content.marginBottom) : ownBottom, baseline: content.baseline };
    }

    // ---------------------------------------------------------------- obrazy

    /** Rozmiar obrazu: width / height z CSS lub atrybutów, proporcje z obrazu, max-width */
    private imageSize(el: ElementNode, s: ComputedStyle, cbWidth: number): { image: PrintImage | null; w: number; h: number } {
        const image = this.images.get(el.attrs.src ?? '') ?? null;
        const ratio = image && image.width > 0 ? image.height / image.width : 0.5;
        let w = s.width === 'auto' ? null : resolveLength(s.width, cbWidth);
        let h = s.height === 'auto' ? null : resolveLength(s.height, cbWidth);
        if (w === null && h === null) {
            w = image?.width ?? 300;
            h = image?.height ?? (el.attrs.alt ? 40 : 0);
        } else if (w === null) w = h! / (ratio || 1);
        else if (h === null) h = image ? w * ratio : 40;
        const max = s.maxWidth === null ? null : resolveLength(s.maxWidth, cbWidth);
        if (max !== null && w > max) {
            if (s.height === 'auto') h = h! * (max / w);
            w = max;
        }
        return { image, w, h: h! };
    }

    private imageBlock(el: ElementNode, s: ComputedStyle, parent: ComputedStyle, x: number, top: number, cbWidth: number): BoxResult {
        const op = this.box(s);
        const [bt, br, bb, bl] = s.border.map(bw);
        const [pt, pr, pb, pl] = s.padding.map(p => px(p, cbWidth));
        const frame = bl + br + pl + pr;
        const { image, w, h } = this.imageSize(el, s, Math.max(0, cbWidth - frame));
        const [left, outer] = this.horizontal(s, parent, cbWidth, w);
        const height = bt + pt + h + pb + bb;
        this.place(op, x + left, top, outer, height);
        const ix = x + left + bl + pl;
        const iy = top + bt + pt;
        if (!s.hidden) this.ops.push({ kind: 'image', x: ix, y: iy, w, h, image, alt: el.attrs.alt ?? '', top: iy, bottom: iy + h });
        this.ranges.push({ top, bottom: top + height, level: 2 });
        return { height, marginBottom: px(s.margin[2] === 'auto' ? 0 : s.margin[2], cbWidth), baseline: null };
    }

    // ---------------------------------------------------------------- tekst w wierszu

    /** Fragmenty treści w wierszu: tekst po zwinięciu odstępów, podziały <br>, obrazy, cele odnośników */
    private inlineItems(nodes: HtmlNode[], parent: ComputedStyle, cbWidth: number): InlineItem[] {
        const items: InlineItem[] = [];
        let lastSpace = true; // początek wiersza: odstęp na początku jest pomijany
        const walk = (list: HtmlNode[], s: ComputedStyle, link: string | null) => {
            for (const node of list) {
                if (!isElement(node)) {
                    pushText(node.text, s, link);
                    continue;
                }
                const cs = this.styleOf(node, s);
                if (cs.display === 'none') continue;
                if (node.attrs.id) items.push({ kind: 'segment', segment: { text: '', style: cs, width: 0, space: false, link, anchor: node.attrs.id } });
                if (node.tag === 'br') {
                    items.push({ kind: 'break', style: cs });
                    lastSpace = true;
                } else if (node.tag === 'img') {
                    const { image, w, h } = this.imageSize(node, cs, cbWidth);
                    const [bt, br, bb, bl] = cs.border.map(bw);
                    items.push({ kind: 'segment', segment: { text: '', style: cs, width: w + bl + br, space: false, link, image: { image, w, h: h + bt + bb, alt: node.attrs.alt ?? '' } } });
                    lastSpace = false;
                } else {
                    const href = node.tag === 'a' && node.attrs.href?.startsWith('#') && cs.toc ? node.attrs.href.slice(1) : link;
                    walk(node.children, cs, href);
                }
            }
        };
        const pushText = (raw: string, s: ComputedStyle, link: string | null) => {
            const pre = s.whiteSpace === 'pre' || s.whiteSpace === 'pre-wrap';
            let text = raw.replace(/­/g, '');
            if (!pre) text = s.whiteSpace === 'pre-line' ? text.replace(/[ \t\f\r]+/g, ' ').replace(/ ?\n ?/g, '\n') : text.replace(/[ \t\n\r\f]+/g, ' ');
            else text = text.replace(/\r\n?/g, '\n').replace(/\t/g, '        ');
            text = transform(text, s.textTransform);
            const font = fontOf(s);
            const lines = text.split('\n');
            lines.forEach((line, i) => {
                if (i > 0) {
                    items.push({ kind: 'break', style: s });
                    lastSpace = true;
                }
                let value = line;
                if (!pre && lastSpace) value = value.replace(/^ /, '');
                if (!value) return;
                const wrap = s.whiteSpace === 'normal' || s.whiteSpace === 'pre-wrap' || s.whiteSpace === 'pre-line';
                const parts = wrap ? value.split(/( +)/).filter(Boolean) : [value];
                for (const part of parts) {
                    const space = wrap && part.startsWith(' ');
                    items.push({ kind: 'segment', segment: { text: part, style: s, width: this.measure(part, font), space, link } });
                }
                lastSpace = !pre && value.endsWith(' ');
            });
        };
        walk(nodes, parent, null);
        return items;
    }

    /** Jednostki łamania: słowa (ciągi fragmentów bez spacji), spacje i podziały */
    private units(items: InlineItem[]): ({ kind: 'word'; segments: Segment[]; width: number } | { kind: 'space'; segment: Segment } | { kind: 'break'; style: ComputedStyle })[] {
        const units: ({ kind: 'word'; segments: Segment[]; width: number } | { kind: 'space'; segment: Segment } | { kind: 'break'; style: ComputedStyle })[] = [];
        let word: { kind: 'word'; segments: Segment[]; width: number } | null = null;
        for (const item of items) {
            if (item.kind === 'break') {
                word = null;
                units.push(item);
            } else if (item.segment.space) {
                word = null;
                units.push({ kind: 'space', segment: item.segment });
            } else {
                if (!word) {
                    word = { kind: 'word', segments: [], width: 0 };
                    units.push(word);
                }
                word.segments.push(item.segment);
                word.width += item.segment.width;
            }
        }
        return units;
    }

    /** Najmniejsza (najdłuższe słowo) i największa (bez łamania) szerokość treści w wierszu */
    private inlineIntrinsic(nodes: HtmlNode[], s: ComputedStyle): { min: number; max: number } {
        let min = 0;
        let max = 0;
        let line = 0;
        let spaces = 0;
        for (const unit of this.units(this.inlineItems(nodes, s, 0))) {
            if (unit.kind === 'break') {
                max = Math.max(max, line);
                line = 0;
                spaces = 0;
            } else if (unit.kind === 'space') spaces += line > 0 ? unit.segment.width : 0;
            else {
                min = Math.max(min, unit.width);
                line += spaces + unit.width;
                spaces = 0;
            }
        }
        return { min, max: Math.max(max, line) };
    }

    /** Wiersze tekstu od y = top w kolumnie [x, x + width]; wyrównanie wg text-align kontenera */
    private inline(nodes: HtmlNode[], s: ComputedStyle, x: number, top: number, width: number): { height: number; baseline: number | null } {
        type Line = { segments: Segment[]; width: number; forced: boolean };
        const lines: Line[] = [];
        let line: Line = { segments: [], width: 0, forced: false };
        let spaces: Segment[] = [];
        const finish = (force: boolean) => {
            line.forced = force;
            if (line.segments.length || force) lines.push(line);
            line = { segments: [], width: 0, forced: false };
            spaces = [];
        };
        for (const unit of this.units(this.inlineItems(nodes, s, width))) {
            if (unit.kind === 'break') {
                finish(true);
                continue;
            }
            if (unit.kind === 'space') {
                if (line.segments.some(sg => sg.text || sg.image)) spaces.push(unit.segment);
                continue;
            }
            const spaceWidth = spaces.reduce((sum, sg) => sum + sg.width, 0);
            if (line.segments.some(sg => sg.text || sg.image) && line.width + spaceWidth + unit.width > width + 0.01) finish(false);
            const segments = !line.segments.length && unit.width > width && unit.segments.length === 1 && unit.segments[0].text
                ? this.breakWord(unit.segments[0], width)
                : [unit.segments];
            segments.forEach((parts, i) => {
                if (i > 0) finish(false);
                for (const sg of [...spaces, ...parts]) {
                    line.segments.push(sg);
                    line.width += sg.width;
                }
                spaces = [];
            });
        }
        finish(false);

        let y = top;
        let firstBaseline: number | null = null;
        const links = new Map<string, TocLink>();
        for (const l of lines) {
            // linia bazowa: najwyższy fragment nad nią, najniższy pod nią (łącznie z "rozpórką" czcionki kontenera)
            // wiersz bez treści (np. sam pusty <span id>) nie zajmuje miejsca; pusty wiersz z <br> - wysokość czcionki
            const hasContent = l.forced || l.segments.some(sg => sg.text || sg.image);
            const strut = hasContent ? halfLeading(s) : { above: 0, below: 0 };
            let above = strut.above;
            let below = strut.below;
            for (const sg of l.segments) {
                if (sg.image) above = Math.max(above, sg.image.h);
                else if (sg.text) {
                    const m = halfLeading(sg.style);
                    above = Math.max(above, m.above);
                    below = Math.max(below, m.below);
                }
            }
            const baseline = y + above;
            firstBaseline ??= baseline;
            const free = width - l.width;
            let cx = x + (s.textAlign === 'center' ? free / 2 : s.textAlign === 'right' ? free : 0);
            if (free < 0) cx = x;
            let last: Extract<Op, { kind: 'text' }> | null = null;
            let lastLink: string | null = null;
            for (const sg of l.segments) {
                if (sg.anchor) this.anchors.push({ id: sg.anchor, y });
                if (sg.image) {
                    if (!sg.style.hidden) {
                        const box = this.box(sg.style);
                        const [bt, br, bb, bl] = sg.style.border.map(bw);
                        this.place(box, cx, baseline - sg.image.h, sg.width, sg.image.h);
                        this.ops.push({ kind: 'image', x: cx + bl, y: baseline - sg.image.h + bt, w: sg.width - bl - br, h: sg.image.h - bt - bb, image: sg.image.image, alt: sg.image.alt, top: baseline - sg.image.h, bottom: baseline });
                    }
                    last = null;
                } else if (sg.text && !sg.style.hidden) {
                    const font = fontOf(sg.style);
                    // kolejne fragmenty o tym samym wyglądzie - jeden napis
                    if (last && last.font === font && last.color === sg.style.color && last.decoration === sg.style.decoration && lastLink === sg.link) {
                        last.text += sg.text;
                        last.width += sg.width;
                    } else {
                        const [ascent, descent] = metrics(sg.style);
                        last = { kind: 'text', x: cx, y: baseline, text: sg.text, font, size: sg.style.fontSize, color: sg.style.color, decoration: sg.style.decoration, width: sg.width, top: baseline - ascent * sg.style.fontSize, bottom: baseline + descent * sg.style.fontSize };
                        lastLink = sg.link;
                        this.ops.push(last);
                    }
                    if (sg.link) {
                        // odnośnik spisu treści: koniec jego tekstu (w ostatnim wierszu, jeśli się zawija)
                        const entry = links.get(sg.link);
                        const position = { endX: cx + sg.width, baseline, right: x + width, font, color: sg.style.color };
                        if (entry) Object.assign(entry, position);
                        else {
                            const created: TocLink = { target: sg.link, ...position };
                            links.set(sg.link, created);
                            this.links.push(created);
                        }
                    }
                }
                cx += sg.width;
            }
            const lineHeight = above + below;
            if (lineHeight > 0) this.ranges.push({ top: y, bottom: y + lineHeight, level: 2 });
            y += lineHeight;
        }
        return { height: y - top, baseline: firstBaseline };
    }

    /** Słowo dłuższe niż wiersz - dzielone na znaki (zamiast wychodzić poza kolumnę) */
    private breakWord(segment: Segment, width: number): Segment[][] {
        const font = fontOf(segment.style);
        const parts: Segment[][] = [];
        let current = '';
        for (const char of segment.text) {
            if (current && this.measure(current + char, font) > width) {
                parts.push([{ ...segment, text: current, width: this.measure(current, font) }]);
                current = '';
            }
            current += char;
        }
        if (current) parts.push([{ ...segment, text: current, width: this.measure(current, font) }]);
        return parts;
    }

    // ---------------------------------------------------------------- szerokości własne (tabele)

    /** Najmniejsza i największa szerokość obramowania elementu blokowego */
    private blockIntrinsic(el: ElementNode, s: ComputedStyle): { min: number; max: number } {
        const frame = bw(s.border[1]) + bw(s.border[3]) + (typeof s.padding[1] === 'number' ? s.padding[1] : 0) + (typeof s.padding[3] === 'number' ? s.padding[3] : 0);
        const margins = (typeof s.margin[1] === 'number' ? s.margin[1] : 0) + (typeof s.margin[3] === 'number' ? s.margin[3] : 0);
        if (typeof s.width === 'number') {
            const w = s.width + (s.borderBox ? 0 : frame);
            return { min: w + margins, max: w + margins };
        }
        if (el.tag === 'img') {
            const { w } = this.imageSize(el, { ...s, maxWidth: null }, 0);
            const percent = typeof s.maxWidth === 'object' && s.maxWidth !== null;
            return { min: (percent ? 0 : w) + frame + margins, max: w + frame + margins };
        }
        const inner = s.display === 'table' ? this.tableIntrinsic(el, s) : this.containerIntrinsic(el, s);
        const max = s.maxWidth !== null && typeof s.maxWidth === 'number' ? Math.min(inner.max, s.maxWidth) : inner.max;
        return { min: inner.min + frame + margins, max: Math.max(inner.min, max) + frame + margins };
    }

    private containerIntrinsic(el: ElementNode, s: ComputedStyle): { min: number; max: number } {
        let min = 0;
        let max = 0;
        for (const item of this.flowItems(el, s)) {
            const r = item.kind === 'inline' ? this.inlineIntrinsic(item.nodes, s) : this.blockIntrinsic(item.el, item.style);
            min = Math.max(min, r.min);
            max = Math.max(max, r.max);
        }
        return { min, max };
    }

    // ---------------------------------------------------------------- tabele

    /** Wiersze tabeli; komórki z kolumną w siatce (z uwzględnieniem colspan i rowspan komórek z wierszy wyżej) */
    private tableRows(el: ElementNode, s: ComputedStyle): { el: ElementNode; style: ComputedStyle; head: boolean; cells: { el: ElementNode; style: ComputedStyle; span: number; rowSpan: number; col: number }[] }[] {
        const cellpadding = el.attrs.cellpadding !== undefined ? `padding:${Number(el.attrs.cellpadding) || 0}px` : undefined;
        const borderAttr = el.attrs.border && Number(el.attrs.border) > 0 ? 'border:1px solid #808080' : undefined;
        const extra = [cellpadding, borderAttr].filter(Boolean).join(';') || undefined;
        const rows: ReturnType<PrintLayouter['tableRows']> = [];
        const addRow = (tr: ElementNode, parent: ComputedStyle, head: boolean) => {
            const style = this.styleOf(tr, parent);
            if (style.display === 'none') return;
            const cells = tr.children.filter(isElement).filter(c => c.tag === 'td' || c.tag === 'th')
                .map(c => ({ el: c, style: this.styleOf(c, style, extra), span: Math.max(1, Number(c.attrs.colspan) || 1), rowSpan: rowSpanOf(c.attrs.rowspan), col: 0 }))
                .filter(c => c.style.display !== 'none');
            rows.push({ el: tr, style, head: head || (cells.length > 0 && cells.every(c => c.el.tag === 'th') && rows.every(r => r.head)), cells });
        };
        for (const child of el.children.filter(isElement)) {
            if (child.tag === 'tr') addRow(child, s, false);
            else if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') {
                const group = this.styleOf(child, s);
                if (group.display === 'none') continue;
                for (const tr of child.children.filter(isElement).filter(c => c.tag === 'tr')) addRow(tr, group, child.tag === 'thead');
            }
        }
        // siatka: kolumny zajęte przez rowspan z wcześniejszych wierszy są pomijane; rowspan="0" - do końca tabeli
        const occupied: number[] = [];
        rows.forEach((row, r) => {
            let col = 0;
            for (const cell of row.cells) {
                while ((occupied[col] ?? 0) > 0) col++;
                cell.col = col;
                cell.rowSpan = Math.min(cell.rowSpan || rows.length - r, rows.length - r);
                for (let k = 0; k < cell.span; k++) occupied[col + k] = cell.rowSpan;
                col += cell.span;
            }
            for (let i = 0; i < occupied.length; i++) if (occupied[i] > 0) occupied[i]--;
        });
        return rows;
    }

    /** Szerokości własne kolumn: min / max (treść), stała szerokość (px) i procent */
    private columns(rows: ReturnType<PrintLayouter['tableRows']>) {
        const count = Math.max(0, ...rows.flatMap(r => r.cells.map(c => c.col + c.span)));
        const cols = Array.from({ length: count }, () => ({ min: 0, max: 0, fixed: 0, pct: 0 }));
        const spanning: { start: number; span: number; min: number; max: number }[] = [];
        for (const row of rows) {
            for (const cell of row.cells) {
                const col = cell.col;
                const s = cell.style;
                const frame = bw(s.border[1]) + bw(s.border[3]) + (typeof s.padding[1] === 'number' ? s.padding[1] : 0) + (typeof s.padding[3] === 'number' ? s.padding[3] : 0);
                const inner = this.containerIntrinsic(cell.el, s);
                let min = inner.min + frame;
                let max = Math.max(inner.max + frame, min);
                if (typeof s.width === 'number') {
                    max = Math.max(min, s.width + (s.borderBox ? 0 : frame));
                    if (cell.span === 1) cols[col].fixed = Math.max(cols[col].fixed, max);
                } else if (typeof s.width === 'object' && cell.span === 1) cols[col].pct = Math.max(cols[col].pct, s.width.pct);
                if (cell.span === 1) {
                    cols[col].min = Math.max(cols[col].min, min);
                    cols[col].max = Math.max(cols[col].max, max);
                } else spanning.push({ start: col, span: cell.span, min, max });
            }
        }
        for (const sp of spanning) {
            const part = cols.slice(sp.start, sp.start + sp.span);
            const [min, max] = [part.reduce((a, c) => a + c.min, 0), part.reduce((a, c) => a + c.max, 0)];
            for (const c of part) {
                if (sp.min > min) c.min += (sp.min - min) / sp.span;
                if (sp.max > max) c.max += (sp.max - max) / sp.span;
                c.max = Math.max(c.max, c.min);
            }
        }
        return cols;
    }

    private tableFrame(el: ElementNode, s: ComputedStyle, cols: number) {
        const spacing = s.borderCollapse ? 0 : el.attrs.cellspacing !== undefined ? Number(el.attrs.cellspacing) || 0 : s.borderSpacing ?? 2;
        const frame = bw(s.border[1]) + bw(s.border[3]) + (typeof s.padding[1] === 'number' ? s.padding[1] : 0) + (typeof s.padding[3] === 'number' ? s.padding[3] : 0);
        return { spacing, extra: frame + spacing * (cols + 1) };
    }

    private tableIntrinsic(el: ElementNode, s: ComputedStyle): { min: number; max: number } {
        const cols = this.columns(this.tableRows(el, s));
        const { extra } = this.tableFrame(el, s, cols.length);
        const min = cols.reduce((a, c) => a + Math.max(c.min, c.fixed), 0) + extra;
        const max = cols.reduce((a, c) => a + Math.max(c.max, c.fixed), 0) + extra;
        return { min, max: Math.max(min, max) };
    }

    /** Podział szerokości tabeli między kolumny (jak automatyczny układ tabel w przeglądarce) */
    private distribute(cols: ReturnType<PrintLayouter['columns']>, inner: number, explicit: boolean): number[] {
        const widths = cols.map(c => (c.pct > 0 ? Math.max(c.min, (c.pct / 100) * inner) : c.fixed > 0 ? Math.max(c.min, c.fixed) : 0));
        const auto = cols.map((c, i) => (c.pct > 0 || c.fixed > 0 ? -1 : i)).filter(i => i >= 0);
        const rest = inner - widths.reduce((a, b) => a + b, 0);
        const sumMin = auto.reduce((a, i) => a + cols[i].min, 0);
        const sumMax = auto.reduce((a, i) => a + cols[i].max, 0);
        if (auto.length) {
            for (const i of auto) {
                const c = cols[i];
                if (rest >= sumMax) widths[i] = sumMax > 0 ? c.max + (explicit ? ((rest - sumMax) * c.max) / sumMax : 0) : rest / auto.length;
                else if (rest >= sumMin) widths[i] = c.min + (sumMax > sumMin ? ((c.max - c.min) * (rest - sumMin)) / (sumMax - sumMin) : 0);
                else widths[i] = c.min;
            }
        }
        const total = widths.reduce((a, b) => a + b, 0);
        if (explicit && total < inner - 0.5 && total > 0 && (!auto.length || sumMax === 0)) {
            const scale = inner / total;
            return widths.map(w => w * scale);
        }
        return widths;
    }

    private table(el: ElementNode, s: ComputedStyle, parent: ComputedStyle, x: number, top: number, cbWidth: number): BoxResult {
        const op = this.box(s);
        const rows = this.tableRows(el, s);
        const cols = this.columns(rows);
        const { spacing, extra } = this.tableFrame(el, s, cols.length);
        const [bt, br, bb, bl] = s.border.map(bw);
        const [pt, pr, pb, pl] = s.padding.map(p => px(p, cbWidth));
        const margins = px(s.margin[1] === 'auto' ? 0 : s.margin[1], cbWidth) + px(s.margin[3] === 'auto' ? 0 : s.margin[3], cbWidth);
        const sumMin = cols.reduce((a, c) => a + Math.max(c.min, c.fixed), 0) + extra;
        const sumMax = cols.reduce((a, c) => a + Math.max(c.max, c.fixed), 0) + extra;
        // szerokość tabeli obejmuje obramowanie i odstępy (jak w przeglądarce)
        const specified = s.width === 'auto' ? null : resolveLength(s.width, cbWidth);
        const outer = Math.max(specified ?? Math.min(cbWidth - margins, sumMax), sumMin);
        const widths = this.distribute(cols, outer - extra, specified !== null);
        const [left, boxWidth] = this.horizontal({ ...s, padding: [0, 0, 0, 0], border: [null, null, null, null] }, parent, cbWidth, outer);
        const tx = x + left;

        const colX: number[] = [];
        let cx = tx + bl + pl + spacing;
        for (const w of widths) {
            colX.push(cx);
            cx += w + spacing;
        }
        let y = top + bt + pt + spacing;
        let baseline: number | null = null;
        let head: RepeatedHead | null = null;
        type CellResult = { start: Mark; end: Mark; height: number; style: ComputedStyle; box: Extract<Op, { kind: 'box' }>; x: number; w: number; top: number; lastRow: number };
        /** komórki z rowspan - wysokość i wyrównanie znane po ostatnim wierszu, który obejmują */
        let spanning: CellResult[] = [];
        for (const [r, row] of rows.entries()) {
            const rowStart = this.mark();
            const rowTop = y;
            const rowBox = this.box(row.style);
            const cellResults: CellResult[] = [];
            for (const cell of row.cells) {
                const cs = cell.style;
                const col = cell.col;
                const w = widths.slice(col, col + cell.span).reduce((a, b) => a + b, 0) + spacing * (cell.span - 1);
                const cellX = colX[col] ?? cx;
                const box = this.box(cs);
                const start = this.mark();
                if (cell.el.attrs.id) this.anchors.push({ id: cell.el.attrs.id, y: rowTop });
                const [cbt, cbr, cbb, cbl] = cs.border.map(bw);
                const [cpt, cpr, cpb, cpl] = cs.padding.map(p => px(p, w));
                const content = this.blockContainer(cell.el, cs, cellX + cbl + cpl, rowTop + cbt + cpt, Math.max(0, w - cbl - cbr - cpl - cpr), false, false);
                baseline ??= content.baseline;
                const minHeight = typeof cs.height === 'number' ? cs.height : 0;
                const result = { start, end: this.mark(), height: Math.max(cbt + cpt + content.height + cpb + cbb, minHeight), style: cs, box, x: cellX, w, top: rowTop, lastRow: r + cell.rowSpan - 1 };
                (result.lastRow > r ? spanning : cellResults).push(result);
            }
            const ending = spanning.filter(c => c.lastRow === r);
            spanning = spanning.filter(c => c.lastRow !== r);
            // wiersz rośnie, gdy komórka z rowspan kończąca się tutaj nie mieści się w wierszach, które obejmuje
            const rowHeight = Math.max(0, typeof row.style.height === 'number' ? row.style.height : 0, ...cellResults.map(c => c.height),
                ...ending.map(c => c.height - (rowTop - c.top)));
            for (const c of [...cellResults, ...ending]) {
                const total = rowTop + rowHeight - c.top;
                const free = total - c.height;
                const dy = c.style.verticalAlign === 'middle' ? free / 2 : c.style.verticalAlign === 'bottom' ? free : 0;
                this.shift(c.start, c.end, dy);
                this.place(c.box, c.x, c.top, c.w, total);
                if (c.top < rowTop) this.ranges.push({ top: c.top, bottom: rowTop + rowHeight, level: 1 });
            }
            const first = cellResults[0];
            const lastCell = cellResults[cellResults.length - 1];
            if (first) this.place(rowBox, first.x, rowTop, lastCell.x + lastCell.w - first.x, rowHeight);
            this.ranges.push({ top: rowTop, bottom: rowTop + rowHeight, level: 1 });
            if (row.head) {
                this.keeps.push({ top: rowTop, bottom: rowTop + rowHeight });
                head ??= { headTop: rowTop, headBottom: rowTop, bottom: 0, ops: [] };
                head.headBottom = rowTop + rowHeight;
                head.ops.push(...this.ops.slice(rowStart.ops));
            }
            y = rowTop + rowHeight + spacing;
        }
        const height = y - top + pb + bb;
        this.place(op, tx, top, boxWidth, height);
        if (head && head.ops.length) {
            head.bottom = top + height;
            this.heads.push(head);
        }
        return { height, marginBottom: px(s.margin[2] === 'auto' ? 0 : s.margin[2], cbWidth), baseline };
    }
}

/** rowspan: liczba wierszy; 0 - do końca tabeli; brak lub błędna wartość - 1 */
function rowSpanOf(value: string | undefined): number {
    const n = Number(value ?? 1);
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 1;
}

function halfLeading(s: ComputedStyle): { above: number; below: number } {
    const [ascent, descent] = metrics(s);
    const content = (ascent + descent) * s.fontSize;
    const leading = (lineHeightOf(s) - content) / 2;
    return { above: ascent * s.fontSize + leading, below: descent * s.fontSize + leading };
}

function shiftOp(op: Op, dy: number): void {
    op.top += dy;
    op.bottom += dy;
    op.y += dy;
}

function transform(text: string, mode: ComputedStyle['textTransform']): string {
    if (mode === 'uppercase') return text.toLocaleUpperCase('pl-PL');
    if (mode === 'lowercase') return text.toLocaleLowerCase('pl-PL');
    if (mode === 'capitalize') return text.replace(/(^|\s)(\S)/g, (_, a: string, b: string) => a + b.toLocaleUpperCase('pl-PL'));
    return text;
}

function roman(n: number): string {
    const table: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
    let result = '';
    for (const [value, letters] of table) {
        while (n >= value) {
            result += letters;
            n -= value;
        }
    }
    return result;
}

function listMarker(type: string, n: number): string {
    switch (type) {
        case 'circle': return '◦';
        case 'square': return '▪';
        case 'decimal': return `${n}.`;
        case 'lower-alpha': case 'lower-latin': return `${String.fromCharCode(96 + ((n - 1) % 26) + 1)}.`;
        case 'upper-alpha': case 'upper-latin': return `${String.fromCharCode(64 + ((n - 1) % 26) + 1)}.`;
        case 'lower-roman': return `${roman(n)}.`;
        case 'upper-roman': return `${roman(n).toUpperCase()}.`;
        default: return '•';
    }
}
