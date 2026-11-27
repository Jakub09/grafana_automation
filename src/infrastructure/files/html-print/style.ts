import { ElementNode } from './dom';

/**
 * Styl elementu do wydruku: domyślne style przeglądarki, atrybuty prezentacyjne (bgcolor, width, align, valign) i style
 * inline z atrybutu style="..." - po CSS inlining (juice) są tam wszystkie reguły z report.css i CSS szablonu.
 * Reguły z <style> (np. @media) nie są stosowane - jak w Outlooku.
 */

/** Długość w px, procent rozmiaru bloku zawierającego albo auto */
export type Length = number | { pct: number } | 'auto';

export interface Border {
    width: number;
    style: 'solid' | 'dashed' | 'dotted' | 'double';
    color: string;
}

export type Display = 'block' | 'inline' | 'none' | 'table' | 'table-row' | 'table-row-group' | 'table-cell' | 'list-item';

export interface ComputedStyle {
    display: Display;
    color: string;
    background: string | null;
    fontSize: number;
    bold: boolean;
    italic: boolean;
    family: string;
    /** line-height: mnożnik wielkości czcionki (dziedziczony jako mnożnik) albo px */
    lineHeight: { factor: number } | { px: number };
    textAlign: 'left' | 'right' | 'center';
    /** align="center" (td, div): wyśrodkowane są też bloki o stałej szerokości, np. tabela 960 px (-webkit-center) */
    centerBlocks: boolean;
    verticalAlign: 'top' | 'middle' | 'bottom' | 'baseline';
    whiteSpace: 'normal' | 'nowrap' | 'pre' | 'pre-wrap' | 'pre-line';
    decoration: 'none' | 'underline' | 'line-through';
    textTransform: 'none' | 'uppercase' | 'lowercase' | 'capitalize';
    /** góra, prawo, dół, lewo */
    margin: [Length, Length, Length, Length];
    padding: [Length, Length, Length, Length];
    border: [Border | null, Border | null, Border | null, Border | null];
    width: Length;
    height: Length;
    maxWidth: Length | null;
    minWidth: Length | null;
    borderBox: boolean;
    listStyle: string;
    borderCollapse: boolean;
    borderSpacing: number | null;
    breakBefore: boolean;
    breakAfter: boolean;
    avoidBreakInside: boolean;
    hidden: boolean;
    /** Wewnątrz spisu treści (klasa ga-toc*) - odnośniki dostają w PDF numery stron */
    toc: boolean;
}

export const ROOT_STYLE: ComputedStyle = {
    display: 'block', color: '#000000', background: null, fontSize: 16, bold: false, italic: false, family: 'serif',
    lineHeight: { factor: 1.15 }, textAlign: 'left', centerBlocks: false, verticalAlign: 'baseline', whiteSpace: 'normal',
    decoration: 'none', textTransform: 'none', margin: [0, 0, 0, 0], padding: [0, 0, 0, 0], border: [null, null, null, null],
    width: 'auto', height: 'auto', maxWidth: null, minWidth: null, borderBox: false, listStyle: 'disc', borderCollapse: false,
    borderSpacing: null, breakBefore: false, breakAfter: false, avoidBreakInside: false, hidden: false, toc: false,
};

const BLOCK = 'display:block';
const HEADING = (size: string, margin: string) => `${BLOCK};font-size:${size};font-weight:bold;margin:${margin} 0`;

/** Domyślne style przeglądarki (fragment arkusza HTML) */
const UA: Record<string, string> = {
    html: BLOCK, body: `${BLOCK};margin:8px`, div: BLOCK, section: BLOCK, article: BLOCK, header: BLOCK, footer: BLOCK, main: BLOCK,
    nav: BLOCK, aside: BLOCK, form: BLOCK, figure: `${BLOCK};margin:1em 40px`, figcaption: BLOCK, address: `${BLOCK};font-style:italic`,
    center: `${BLOCK};text-align:-webkit-center`, p: `${BLOCK};margin:1em 0`, blockquote: `${BLOCK};margin:1em 40px`,
    pre: `${BLOCK};margin:1em 0;font-family:monospace;white-space:pre`, hr: `${BLOCK};margin:0.5em 0;border:1px solid #9a9a9a`,
    h1: HEADING('2em', '0.67em'), h2: HEADING('1.5em', '0.83em'), h3: HEADING('1.17em', '1em'), h4: HEADING('1em', '1.33em'),
    h5: HEADING('0.83em', '1.67em'), h6: HEADING('0.67em', '2.33em'),
    ul: `${BLOCK};margin:1em 0;padding-left:40px;list-style-type:disc`, ol: `${BLOCK};margin:1em 0;padding-left:40px;list-style-type:decimal`,
    dl: `${BLOCK};margin:1em 0`, dt: BLOCK, dd: `${BLOCK};margin-left:40px`, li: 'display:list-item',
    // tabela zaczyna od wyrównania do lewej (align="center" komórki nad nią wyśrodkowuje samą tabelę, nie jej tekst)
    table: 'display:table;text-align:left', thead: 'display:table-row-group', tbody: 'display:table-row-group', tfoot: 'display:table-row-group',
    tr: 'display:table-row', td: 'display:table-cell;vertical-align:middle', th: 'display:table-cell;vertical-align:middle;font-weight:bold;text-align:-webkit-center',
    caption: `${BLOCK};text-align:center`,
    strong: 'font-weight:bold', b: 'font-weight:bold', em: 'font-style:italic', i: 'font-style:italic', cite: 'font-style:italic',
    u: 'text-decoration:underline', ins: 'text-decoration:underline', s: 'text-decoration:line-through', strike: 'text-decoration:line-through',
    del: 'text-decoration:line-through', small: 'font-size:0.83em', big: 'font-size:1.2em', sub: 'font-size:0.83em', sup: 'font-size:0.83em',
    code: 'font-family:monospace;font-size:0.875em', kbd: 'font-family:monospace;font-size:0.875em', samp: 'font-family:monospace;font-size:0.875em',
    tt: 'font-family:monospace;font-size:0.875em', mark: 'background-color:#ffff00',
    head: 'display:none', script: 'display:none', style: 'display:none', title: 'display:none', meta: 'display:none',
    link: 'display:none', template: 'display:none', noscript: 'display:none', col: 'display:none', colgroup: 'display:none',
};

/** Deklaracje z tekstu "a: b; c: d" (średniki w nawiasach i cudzysłowach nie dzielą) */
export function parseDeclarations(source: string): [string, string][] {
    const result: [string, string][] = [];
    let depth = 0;
    let quote = '';
    let start = 0;
    const push = (part: string) => {
        const colon = part.indexOf(':');
        if (colon <= 0) return;
        const name = part.slice(0, colon).trim().toLowerCase();
        const value = part.slice(colon + 1).replace(/!\s*important\s*$/i, '').trim();
        if (name && value) result.push([name, value]);
    };
    for (let i = 0; i < source.length; i++) {
        const c = source[i];
        if (quote) {
            if (c === quote) quote = '';
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '(') depth++;
        else if (c === ')') depth = Math.max(0, depth - 1);
        else if (c === ';' && depth === 0) {
            push(source.slice(start, i));
            start = i + 1;
        }
    }
    push(source.slice(start));
    return result;
}

/** Wartości oddzielone spacjami (bez dzielenia rgb(1, 2, 3)) */
export function splitValues(value: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let current = '';
    for (const c of value.trim()) {
        if (c === '(') depth++;
        if (c === ')') depth--;
        if (/\s/.test(c) && depth === 0) {
            if (current) parts.push(current);
            current = '';
        } else current += c;
    }
    if (current) parts.push(current);
    return parts;
}

const UNITS: Record<string, number> = { px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4 };

/** Długość CSS; em względem fontSize; undefined - wartość nieobsługiwana */
export function parseLength(value: string, fontSize: number): Length | undefined {
    const v = value.trim().toLowerCase();
    if (v === 'auto') return 'auto';
    const m = /^(-?(?:\d+\.?\d*|\.\d+))(px|pt|pc|in|cm|mm|em|rem|ex|ch|%)?$/.exec(v);
    if (!m) return undefined;
    const n = Number(m[1]);
    const unit = m[2] ?? 'px';
    if (unit === '%') return { pct: n };
    if (unit === 'em') return n * fontSize;
    if (unit === 'rem') return n * 16;
    if (unit === 'ex' || unit === 'ch') return n * fontSize * 0.5;
    return n * UNITS[unit];
}

/** Długość w px: procent względem "base"; auto - "auto" */
export function resolveLength(length: Length, base: number, auto = 0): number {
    if (length === 'auto') return auto;
    return typeof length === 'number' ? length : (length.pct / 100) * base;
}

const FONT_SIZES: Record<string, number> = {
    'xx-small': 9, 'x-small': 10, small: 13, medium: 16, large: 18, 'x-large': 24, 'xx-large': 32,
};

function parseFontSize(value: string, parent: number): number | undefined {
    const v = value.trim().toLowerCase();
    if (v in FONT_SIZES) return FONT_SIZES[v];
    if (v === 'smaller') return parent / 1.2;
    if (v === 'larger') return parent * 1.2;
    const length = parseLength(v, parent);
    if (length === undefined || length === 'auto') return undefined;
    return typeof length === 'number' ? length : (length.pct / 100) * parent;
}

/** Rodzina czcionki dla cairo / pango: Arial (w systemie zwykle Liberation Sans), serif, monospace */
function fontFamily(value: string): string {
    const families = value.split(',').map(f => f.trim().replace(/^["']|["']$/g, '').toLowerCase());
    for (const f of families) {
        if (/mono|courier|consolas|menlo/.test(f)) return 'monospace';
        if (/arial|helvetica|sans|verdana|tahoma|segoe|calibri|trebuchet|roboto|liberation sans|dejavu sans/.test(f)) return 'Arial';
        if (/serif|times|georgia|cambria|garamond/.test(f)) return 'serif';
    }
    return 'Arial';
}

const BORDER_STYLES = new Set(['none', 'hidden', 'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset']);
const BORDER_WIDTHS: Record<string, number> = { thin: 1, medium: 3, thick: 5 };
const CURRENT = 'currentcolor';

type BorderPart = { width?: number; style?: string; color?: string };

function parseBorder(value: string, fontSize: number): BorderPart {
    const part: BorderPart = {};
    for (const token of splitValues(value)) {
        const t = token.toLowerCase();
        if (BORDER_STYLES.has(t)) part.style = t;
        else if (t in BORDER_WIDTHS) part.width = BORDER_WIDTHS[t];
        else {
            const length = parseLength(t, fontSize);
            if (typeof length === 'number') part.width = length;
            else part.color = token;
        }
    }
    return part;
}

/** Kolor tła z "background" (pomija url(), położenie, powtarzanie) */
function backgroundColor(value: string): string | null | undefined {
    const ignored = /^(url\(|no-repeat|repeat|repeat-x|repeat-y|center|top|left|right|bottom|fixed|scroll|local|cover|contain|border-box|padding-box|content-box|-?\d)/i;
    for (const token of splitValues(value)) {
        if (token.toLowerCase() === 'none') continue;
        if (!ignored.test(token)) return colorOrNull(token);
    }
    return /none/i.test(value) ? null : undefined;
}

const colorOrNull = (value: string) => (/^(transparent|none|initial|inherit)$/i.test(value.trim()) || /^rgba\([^)]*,\s*0\s*\)$/i.test(value) ? null : value.trim());

const boxValues = <T>(values: T[]): [T, T, T, T] => {
    const [a, b = a, c = a, d = b] = values;
    return [a, b, c, d];
};

const SIDES = ['top', 'right', 'bottom', 'left'] as const;

/** Mutowalne obramowanie w trakcie liczenia stylu */
type DraftBorder = { width: number; style: string; color: string };

export interface StyleContext {
    /** Dodatkowe deklaracje stosowane przed atrybutem style (np. cellpadding tabeli dla komórek) */
    extra?: string;
}

/** Styl elementu na podstawie stylu rodzica */
export function computeStyle(el: ElementNode, parent: ComputedStyle, context: StyleContext = {}): ComputedStyle {
    const s: ComputedStyle = {
        ...ROOT_STYLE,
        color: parent.color, fontSize: parent.fontSize, bold: parent.bold, italic: parent.italic, family: parent.family,
        lineHeight: parent.lineHeight, textAlign: parent.textAlign, centerBlocks: parent.centerBlocks, whiteSpace: parent.whiteSpace,
        decoration: parent.decoration, textTransform: parent.textTransform, listStyle: parent.listStyle,
        borderCollapse: parent.borderCollapse, borderSpacing: parent.borderSpacing, hidden: parent.hidden,
        toc: parent.toc || /(^|\s)ga-toc/.test(el.attrs.class ?? ''),
        display: 'inline', margin: [0, 0, 0, 0], padding: [0, 0, 0, 0],
    };
    // zagnieżdżone listy: bez marginesów, kółko zamiast kropki
    const nestedList: [string, string][] = (el.tag === 'ul' || el.tag === 'ol') && parent.display === 'list-item'
        ? [['margin', '0'], ['list-style-type', el.tag === 'ul' ? 'circle' : 'decimal']]
        : [];
    const declarations = [
        ...parseDeclarations(UA[el.tag] ?? ''),
        ...nestedList,
        ...presentational(el),
        ...parseDeclarations(context.extra ?? ''),
        ...parseDeclarations(el.attrs.style ?? ''),
    ];

    // najpierw wielkość czcionki - od niej zależą jednostki em pozostałych właściwości
    for (const [name, value] of declarations) {
        if (name === 'font-size') s.fontSize = parseFontSize(value, parent.fontSize) ?? s.fontSize;
        if (name === 'font') {
            const size = splitValues(value).find(t => /^[\d.]/.test(t));
            if (size) s.fontSize = parseFontSize(size.split('/')[0], parent.fontSize) ?? s.fontSize;
        }
    }
    const fs = s.fontSize;
    const borders: DraftBorder[] = SIDES.map(() => ({ width: 3, style: 'none', color: CURRENT }));
    const setBorder = (sides: number[], part: BorderPart, reset: boolean) => {
        for (const i of sides) {
            if (reset) borders[i] = { width: 3, style: 'none', color: CURRENT };
            if (part.width !== undefined) borders[i].width = part.width;
            if (part.style !== undefined) borders[i].style = part.style;
            if (part.color !== undefined) borders[i].color = part.color;
        }
    };
    const length = (value: string) => parseLength(value, fs);

    for (const [name, value] of declarations) {
        const v = value.toLowerCase();
        const sideIndex = SIDES.findIndex(side => name.endsWith(`-${side}`) || name.includes(`-${side}-`));
        switch (name) {
            case 'display': s.display = displayOf(v, el.tag); break;
            case 'color': s.color = v === 'inherit' ? parent.color : value; break;
            case 'background-color': s.background = colorOrNull(value); break;
            case 'background': {
                const color = backgroundColor(value);
                if (color !== undefined) s.background = color;
                break;
            }
            case 'font-weight': s.bold = v === 'bold' || v === 'bolder' || (Number(v) >= 600); break;
            case 'font-style': s.italic = v === 'italic' || v === 'oblique'; break;
            case 'font-family': s.family = fontFamily(value); break;
            case 'font': {
                const tokens = splitValues(value);
                const sizeAt = tokens.findIndex(t => /^[\d.]/.test(t) && !/^\d00$/.test(t));
                if (sizeAt < 0) break;
                const before = tokens.slice(0, sizeAt).map(t => t.toLowerCase());
                s.bold = before.some(t => t === 'bold' || t === 'bolder' || Number(t) >= 600);
                s.italic = before.includes('italic') || before.includes('oblique');
                const [, lh] = tokens[sizeAt].split('/');
                if (lh) s.lineHeight = lineHeight(lh, fs) ?? s.lineHeight;
                s.family = fontFamily(tokens.slice(sizeAt + 1).join(' '));
                break;
            }
            case 'line-height': s.lineHeight = lineHeight(v, fs) ?? s.lineHeight; break;
            case 'text-align':
                s.textAlign = v === 'right' || v === 'end' ? 'right' : v.includes('center') ? 'center' : 'left';
                s.centerBlocks = v === '-webkit-center';
                break;
            case 'vertical-align':
                if (v === 'top' || v === 'text-top') s.verticalAlign = 'top';
                else if (v === 'bottom' || v === 'text-bottom') s.verticalAlign = 'bottom';
                else if (v === 'middle') s.verticalAlign = 'middle';
                else s.verticalAlign = 'baseline';
                break;
            case 'white-space':
                s.whiteSpace = v === 'nowrap' || v === 'pre' || v === 'pre-wrap' || v === 'pre-line' ? v : 'normal';
                break;
            case 'text-decoration':
            case 'text-decoration-line':
                s.decoration = v.includes('underline') ? 'underline' : v.includes('line-through') ? 'line-through' : 'none';
                break;
            case 'text-transform':
                s.textTransform = v === 'uppercase' || v === 'lowercase' || v === 'capitalize' ? v : 'none';
                break;
            case 'margin':
            case 'padding': {
                const values = splitValues(v).map(length);
                if (values.length && values.every(x => x !== undefined)) {
                    const box = boxValues(values as Length[]);
                    if (name === 'margin') s.margin = box;
                    else s.padding = box.map(x => (x === 'auto' ? 0 : x)) as ComputedStyle['padding'];
                }
                break;
            }
            case 'margin-top': case 'margin-right': case 'margin-bottom': case 'margin-left': {
                const l = length(v);
                if (l !== undefined) s.margin[sideIndex] = l;
                break;
            }
            case 'padding-top': case 'padding-right': case 'padding-bottom': case 'padding-left': {
                const l = length(v);
                if (l !== undefined && l !== 'auto') s.padding[sideIndex] = l;
                break;
            }
            case 'border': setBorder([0, 1, 2, 3], parseBorder(value, fs), true); break;
            case 'border-top': case 'border-right': case 'border-bottom': case 'border-left':
                setBorder([sideIndex], parseBorder(value, fs), true);
                break;
            case 'border-width':
                boxValues(splitValues(v)).forEach((part, i) => {
                    const width = BORDER_WIDTHS[part] ?? length(part);
                    if (typeof width === 'number') setBorder([i], { width }, false);
                });
                break;
            case 'border-style': boxValues(splitValues(v)).forEach((style, i) => setBorder([i], { style }, false)); break;
            case 'border-color': boxValues(splitValues(value)).forEach((color, i) => setBorder([i], { color }, false)); break;
            case 'border-top-width': case 'border-right-width': case 'border-bottom-width': case 'border-left-width': {
                const l = BORDER_WIDTHS[v] ?? length(v);
                if (typeof l === 'number') setBorder([sideIndex], { width: l }, false);
                break;
            }
            case 'border-top-style': case 'border-right-style': case 'border-bottom-style': case 'border-left-style':
                setBorder([sideIndex], { style: v }, false);
                break;
            case 'border-top-color': case 'border-right-color': case 'border-bottom-color': case 'border-left-color':
                setBorder([sideIndex], { color: value }, false);
                break;
            case 'width': case 'height': case 'max-width': case 'min-width': {
                const l = length(v);
                if (l === undefined) break;
                if (name === 'width') s.width = l;
                else if (name === 'height') s.height = l;
                else if (name === 'max-width') s.maxWidth = l === 'auto' ? null : l;
                else s.minWidth = l === 'auto' ? null : l;
                break;
            }
            case 'box-sizing': s.borderBox = v === 'border-box'; break;
            case 'list-style-type': s.listStyle = v; break;
            case 'list-style': {
                const type = splitValues(v).find(t => /^(none|disc|circle|square|decimal|lower-alpha|upper-alpha|lower-roman|upper-roman|lower-latin|upper-latin)$/.test(t));
                if (type) s.listStyle = type;
                break;
            }
            case 'border-collapse': s.borderCollapse = v === 'collapse'; break;
            case 'border-spacing': {
                const l = length(splitValues(v)[0] ?? '');
                if (typeof l === 'number') s.borderSpacing = l;
                break;
            }
            case 'page-break-before': case 'break-before': s.breakBefore = /always|page|left|right/.test(v); break;
            case 'page-break-after': case 'break-after': s.breakAfter = /always|page|left|right/.test(v); break;
            case 'page-break-inside': case 'break-inside': s.avoidBreakInside = v.startsWith('avoid'); break;
            case 'visibility': s.hidden = v === 'hidden' || v === 'collapse'; break;
            default: break;
        }
    }
    s.border = borders.map(b => (b.style === 'none' || b.style === 'hidden' || b.width <= 0 || b.color === 'transparent'
        ? null
        : { width: b.width, style: b.style === 'dashed' || b.style === 'dotted' || b.style === 'double' ? b.style : 'solid', color: b.color.toLowerCase() === CURRENT ? s.color : b.color })) as ComputedStyle['border'];
    if (s.display === 'none' || el.attrs.hidden !== undefined) s.display = 'none';
    return s;
}

function displayOf(value: string, tag: string): Display {
    switch (value) {
        case 'none': return 'none';
        case 'inline': return 'inline';
        case 'inline-block': return tag === 'img' ? 'inline' : 'block';
        case 'table': case 'inline-table': return 'table';
        case 'table-row': return 'table-row';
        case 'table-cell': return 'table-cell';
        case 'table-row-group': case 'table-header-group': case 'table-footer-group': return 'table-row-group';
        case 'list-item': return 'list-item';
        default: return 'block'; // block, flex, grid...
    }
}

function lineHeight(value: string, fontSize: number): ComputedStyle['lineHeight'] | undefined {
    if (value === 'normal') return { factor: 1.15 };
    if (/^\d*\.?\d+$/.test(value)) return { factor: Number(value) };
    const l = parseLength(value, fontSize);
    if (l === undefined || l === 'auto') return undefined;
    return { px: typeof l === 'number' ? l : (l.pct / 100) * fontSize };
}

/** Atrybuty HTML wpływające na wygląd (Outlook / juice: bgcolor, width, align, valign...) */
function presentational(el: ElementNode): [string, string][] {
    const a = el.attrs;
    const result: [string, string][] = [];
    const size = (value: string) => (/^\d+(\.\d+)?$/.test(value.trim()) ? `${value.trim()}px` : value.trim());
    if (a.bgcolor) result.push(['background-color', a.bgcolor]);
    if (a.width && el.tag !== 'col') result.push(['width', size(a.width)]);
    if (a.height && (el.tag === 'img' || el.tag === 'td' || el.tag === 'th' || el.tag === 'tr' || el.tag === 'table')) result.push(['height', size(a.height)]);
    if (a.valign) result.push(['vertical-align', a.valign]);
    if (a.nowrap !== undefined && (el.tag === 'td' || el.tag === 'th')) result.push(['white-space', 'nowrap']);
    if (a.color && el.tag === 'font') result.push(['color', a.color]);
    if (a.face && el.tag === 'font') result.push(['font-family', a.face]);
    const align = a.align?.toLowerCase();
    if (align) {
        if (el.tag === 'table' || el.tag === 'img') {
            if (align === 'center') result.push(['margin-left', 'auto'], ['margin-right', 'auto']);
        } else if (align === 'center' || align === 'middle') result.push(['text-align', '-webkit-center']);
        else if (align === 'left' || align === 'right' || align === 'justify') result.push(['text-align', align]);
    }
    if (el.tag === 'table' && a.border && Number(a.border) > 0) result.push(['border', `${Number(a.border)}px solid #808080`]);
    return result;
}
