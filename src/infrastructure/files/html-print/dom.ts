/**
 * Prosty parser HTML do wydruku raportu (PDF): drzewo elementów i tekstów. Wystarcza dla HTML generowanego z szablonów
 * raportów (po CSS inlining): komentarze, <!DOCTYPE>, <script>, <style> i <title> są pomijane, elementy puste (img, br...)
 * nie mają zamknięcia, a niezamknięte p / li / td / th / tr zamykają się jak w przeglądarce.
 */

export interface TextNode {
    type: 'text';
    text: string;
}

export interface ElementNode {
    type: 'element';
    tag: string;
    attrs: Record<string, string>;
    children: HtmlNode[];
}

export type HtmlNode = TextNode | ElementNode;

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
/** Treść pomijana w całości (do znacznika zamykającego) */
const RAW = new Set(['script', 'style', 'title', 'textarea', 'template']);
/** Elementy blokowe zamykające otwarty <p> */
const CLOSES_P = new Set(['address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset', 'footer', 'form', 'h1', 'h2', 'h3', 'h4',
    'h5', 'h6', 'header', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul']);

const NAMED_ENTITIES: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', bdquo: '„',
    ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', sbquo: '‚', laquo: '«', raquo: '»', middot: '·', bull: '•', copy: '©',
    reg: '®', deg: '°', times: '×', minus: '−', plusmn: '±', euro: '€', shy: '­', larr: '←', rarr: '→', uarr: '↑',
    darr: '↓', le: '≤', ge: '≥', ne: '≠', asymp: '≈', sect: '§', para: '¶', thinsp: ' ', ensp: ' ', emsp: ' ',
};

export function decodeEntities(text: string): string {
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (whole, name: string) => {
        if (name[0] === '#') {
            const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
            return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
        }
        return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    });
}

const ATTR = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function parseAttrs(source: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    for (const m of source.matchAll(ATTR)) {
        const name = m[1].toLowerCase();
        if (!(name in attrs)) attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
    }
    return attrs;
}

const TOKEN = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<\?[^>]*>|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/g;

/** Drzewo dokumentu: korzeń to sztuczny element "#root" */
export function parseHtml(html: string): ElementNode {
    const root: ElementNode = { type: 'element', tag: '#root', attrs: {}, children: [] };
    const stack: ElementNode[] = [root];
    const current = () => stack[stack.length - 1];
    const text = (value: string) => {
        if (value) current().children.push({ type: 'text', text: decodeEntities(value) });
    };
    /** Zamyka elementy do podanego (włącznie), o ile jest otwarty przed granicą */
    const closeUpTo = (tags: ReadonlySet<string>, boundary: ReadonlySet<string>) => {
        for (let i = stack.length - 1; i > 0; i--) {
            if (tags.has(stack[i].tag)) {
                stack.length = i;
                return;
            }
            if (boundary.has(stack[i].tag)) return;
        }
    };

    let last = 0;
    TOKEN.lastIndex = 0;
    for (let m = TOKEN.exec(html); m; m = TOKEN.exec(html)) {
        text(html.slice(last, m.index));
        last = TOKEN.lastIndex;
        const [whole, closing, opening, attrSource, selfClosing] = m;
        if (closing) {
            const tag = closing.toLowerCase();
            const index = stack.map(e => e.tag).lastIndexOf(tag);
            if (index > 0) stack.length = index;
            else if (tag === 'br') current().children.push({ type: 'element', tag: 'br', attrs: {}, children: [] }); // </br> = <br>
            continue;
        }
        if (!opening) continue; // komentarz, <!DOCTYPE>, <?xml?>
        const tag = opening.toLowerCase();
        if (CLOSES_P.has(tag)) closeUpTo(new Set(['p']), new Set(['td', 'th', 'li', 'table', 'div']));
        if (tag === 'li') closeUpTo(new Set(['li']), new Set(['ul', 'ol']));
        if (tag === 'td' || tag === 'th') closeUpTo(new Set(['td', 'th']), new Set(['tr', 'table']));
        if (tag === 'tr') closeUpTo(new Set(['tr']), new Set(['table', 'thead', 'tbody', 'tfoot']));
        if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') closeUpTo(new Set(['thead', 'tbody', 'tfoot']), new Set(['table']));
        const element: ElementNode = { type: 'element', tag, attrs: parseAttrs(attrSource ?? ''), children: [] };
        current().children.push(element);
        if (RAW.has(tag)) {
            const found = html.toLowerCase().indexOf(`</${tag}`, last);
            const end = found < 0 ? html.length : found;
            element.children.push({ type: 'text', text: decodeEntities(html.slice(last, end)) }); // np. <title> - stopka PDF
            last = found < 0 ? html.length : html.indexOf('>', found) + 1 || html.length;
            TOKEN.lastIndex = last;
            continue;
        }
        if (!VOID.has(tag) && !selfClosing && !whole.endsWith('/>')) stack.push(element);
    }
    text(html.slice(last));
    return root;
}

export const isElement = (node: HtmlNode): node is ElementNode => node.type === 'element';

/** Pierwszy element o danej nazwie (przeszukiwanie w głąb) */
export function findElement(node: ElementNode, tag: string): ElementNode | null {
    for (const child of node.children) {
        if (!isElement(child)) continue;
        if (child.tag === tag) return child;
        const found = findElement(child, tag);
        if (found) return found;
    }
    return null;
}

/** Tekst elementu (bez znaczników) */
export function textContent(node: HtmlNode): string {
    return node.type === 'text' ? node.text : node.children.map(textContent).join('');
}

export const hasClass = (node: ElementNode, name: string) => (node.attrs.class ?? '').split(/\s+/).includes(name);
