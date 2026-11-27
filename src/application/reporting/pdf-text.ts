import { ReportTextBlock, ReportTextRun } from '../ports';

/** Fragment szablonu, który trafia też do PDF: <!-- PDF --> ... <!-- /PDF --> (wielkość liter i spacje dowolne) */
const PDF_FRAGMENT = /<!--\s*PDF\s*-->([\s\S]*?)<!--\s*\/PDF\s*-->/gi;
/** Elementy z treścią: nagłówki, akapity, punkty list (jeden poziom list) */
const BLOCK = /<(h[1-6]|p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
    return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
        if (code[0] === '#') {
            const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
            return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
        }
        return ENTITIES[code.toLowerCase()] ?? whole;
    });
}

/** Treść elementu jako fragmenty: <strong>/<b> - pogrubienie, <em>/<i> - kursywa, <br> - spacja, reszta znaczników pomijana */
function runsOf(html: string): ReportTextRun[] {
    const runs: ReportTextRun[] = [];
    let bold = 0, italic = 0;
    for (const token of html.replace(/<br\s*\/?>/gi, ' ').split(/(<[^>]+>)/)) {
        const tag = token.match(/^<(\/?)(\w+)/);
        if (tag) {
            const delta = tag[1] ? -1 : 1;
            const name = tag[2].toLowerCase();
            if (name === 'strong' || name === 'b') bold = Math.max(0, bold + delta);
            else if (name === 'em' || name === 'i') italic = Math.max(0, italic + delta);
            continue;
        }
        const text = decodeEntities(token).replace(/\s+/g, ' ');
        if (!text) continue;
        const last = runs[runs.length - 1];
        const style = { bold: bold > 0, italic: italic > 0 };
        if (last && Boolean(last.bold) === style.bold && Boolean(last.italic) === style.italic) last.text += text;
        else runs.push({ text, ...(style.bold ? { bold: true } : {}), ...(style.italic ? { italic: true } : {}) });
    }
    // bez spacji na początku i końcu elementu
    if (runs.length) {
        runs[0].text = runs[0].text.replace(/^\s+/, '');
        runs[runs.length - 1].text = runs[runs.length - 1].text.replace(/\s+$/, '');
    }
    return runs.filter(r => r.text);
}

/**
 * Teksty szablonu oznaczone do PDF (<!-- PDF --> ... <!-- /PDF -->), w kolejności z szablonu. PDF ma stały układ,
 * więc brane są tylko nagłówki, akapity i punkty list - bez tabel, obrazów i stylów. Bez znaczników - pusta lista.
 */
export function pdfTextBlocks(html: string): ReportTextBlock[] {
    const blocks: ReportTextBlock[] = [];
    for (const [, fragment] of html.matchAll(PDF_FRAGMENT)) {
        const content = fragment.replace(/<!--[\s\S]*?-->/g, '');
        for (const [, tag, inner] of content.matchAll(BLOCK)) {
            const runs = runsOf(inner);
            if (!runs.length) continue;
            const name = tag.toLowerCase();
            const kind = name === 'p' ? 'paragraph' : name === 'li' ? 'item' : Number(name[1]) <= 3 ? 'heading' : 'subheading';
            blocks.push({ kind, runs });
        }
    }
    return blocks;
}
