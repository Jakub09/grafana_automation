/**
 * Wygląd PDF raportu brany z report.css (REPORT_CSS_PATH): kolory nagłówka, tytułów, tabel, wartości i ramki
 * "Wymaga uwagi" oraz szerokość tabel. PDF ma własny układ i rozmiary czcionek (strona A4), więc z CSS czytane są
 * tylko kolory i szerokość tabeli. Brak pliku albo reguły - wartości domyślne (paleta z report.css).
 */
export interface PdfTheme {
    header: { background: string; text: string; subtitle: string; accent: string | null };
    text: string;
    muted: string;
    sectionTitle: string;
    sectionRule: string | null;
    chartBorder: string;
    noDataBorder: string;
    table: {
        /** Część szerokości strony (0-1); tabela wyśrodkowana */
        width: number;
        border: string | null;
        headBackground: string;
        headText: string;
        headAccent: string | null;
        cellText: string;
        rowRule: string;
        altBackground: string | null;
        groupBackground: string;
        textColumn: string;
        textColumnBold: boolean;
    };
    values: { up: string; down: string; good: string; bad: string; muted: string };
    tableTitle: { text: string; accent: string | null };
    attention: { background: string; accent: string; title: string; text: string };
}

export const DEFAULT_PDF_THEME: PdfTheme = {
    header: { background: '#244c80', text: '#ffffff', subtitle: '#C9D6E6', accent: '#cf6e6e' },
    text: '#121920',
    muted: '#424f5e',
    sectionTitle: '#244c80',
    sectionRule: '#D5DFEA',
    chartBorder: '#D5DFEA',
    noDataBorder: '#8C9BAF',
    table: {
        width: 0.85,
        border: '#D5DFEA',
        headBackground: '#21416b',
        headText: '#ffffff',
        headAccent: '#cf6e6e',
        cellText: '#121920',
        rowRule: '#EBF1F7',
        altBackground: '#F8FAFC',
        groupBackground: '#F0F5FB',
        textColumn: '#244c80',
        textColumnBold: true,
    },
    values: { up: '#2f6db0', down: '#257a78', good: '#2f7d4f', bad: '#b54848', muted: '#627084' },
    tableTitle: { text: '#3b5779', accent: '#cf6e6e' },
    attention: { background: '#FBF0F1', accent: '#cf6e6e', title: '#cf6e6e', text: '#121920' },
};

type Declarations = Record<string, string>;

/** Reguły CSS: selektor (z pojedynczymi spacjami) -> deklaracje; późniejsze reguły nadpisują wcześniejsze */
export function parseCssRules(css: string): Map<string, Declarations> {
    const rules = new Map<string, Declarations>();
    const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
    // tylko reguły najwyższego poziomu: @media { ... } i podobne pomijamy razem z zawartością
    let depth = 0, start = 0;
    const blocks: string[] = [];
    for (let i = 0; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') {
            depth--;
            if (depth === 0) {
                blocks.push(source.slice(start, i + 1));
                start = i + 1;
            }
        }
    }
    for (const block of blocks) {
        const open = block.indexOf('{');
        const selectors = block.slice(0, open).trim();
        if (!selectors || selectors.startsWith('@')) continue;
        const body = block.slice(open + 1, -1);
        const declarations: Declarations = {};
        for (const part of body.split(';')) {
            const colon = part.indexOf(':');
            if (colon < 0) continue;
            const name = part.slice(0, colon).trim().toLowerCase();
            const value = part.slice(colon + 1).replace(/!important/i, '').trim();
            if (name && value) declarations[name] = value;
        }
        for (const selector of selectors.split(',')) {
            const key = selector.trim().replace(/\s+/g, ' ');
            rules.set(key, { ...rules.get(key), ...declarations });
        }
    }
    return rules;
}

const BORDER_STYLES = new Set(['none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset']);

/** Kolor z zapisu obramowania, np. "4px solid #cf6e6e" -> "#cf6e6e"; "none" / brak koloru -> null */
function borderColor(value: string | undefined): string | null | undefined {
    if (value === undefined) return undefined;
    if (/^(none|0)$/i.test(value.trim())) return null;
    const color = value.replace(/rgba?\([^)]*\)/g, m => m.replace(/\s+/g, '')).split(/\s+/)
        .find(token => !BORDER_STYLES.has(token.toLowerCase()) && !/^-?[\d.]+(px|pt|em|rem|%)?$/i.test(token) && !/^(thin|medium|thick)$/i.test(token));
    return color ?? undefined;
}

/** Szerokość tabeli: "85%" -> 0.85; inne jednostki / brak -> undefined */
function percent(value: string | undefined): number | undefined {
    const match = value?.match(/^([\d.]+)%$/);
    if (!match) return undefined;
    const fraction = Number(match[1]) / 100;
    return fraction > 0 && fraction <= 1 ? fraction : undefined;
}

/** Motyw PDF z treści report.css; czego nie ma w CSS - z DEFAULT_PDF_THEME */
export function pdfThemeFromCss(css: string): PdfTheme {
    const rules = parseCssRules(css);
    const get = (selector: string, property: string): string | undefined => rules.get(selector)?.[property];
    const background = (selector: string) => get(selector, 'background-color') ?? get(selector, 'background');
    const d = DEFAULT_PDF_THEME;
    const pick = <T>(value: T | undefined, fallback: T): T => (value === undefined ? fallback : value);

    return {
        header: {
            background: pick(background('.ga-header'), d.header.background),
            text: pick(get('.ga-header-title', 'color') ?? get('.ga-header', 'color'), d.header.text),
            subtitle: pick(get('.ga-header-subtitle', 'color'), d.header.subtitle),
            accent: pick(borderColor(get('.ga-header', 'border-bottom')), d.header.accent),
        },
        text: pick(get('.ga-content', 'color'), d.text),
        muted: pick(get('.ga-section-period', 'color'), d.muted),
        sectionTitle: pick(get('.ga-section-title', 'color'), d.sectionTitle),
        sectionRule: pick(borderColor(get('.ga-section-period', 'border-bottom')), d.sectionRule),
        chartBorder: pick(borderColor(get('.ga-chart-img', 'border')) ?? undefined, d.chartBorder),
        noDataBorder: pick(borderColor(get('.ga-no-data', 'border')) ?? undefined, d.noDataBorder),
        table: {
            width: pick(percent(get('.ga-table', 'width')), d.table.width),
            border: pick(borderColor(get('.ga-table', 'border')), d.table.border),
            headBackground: pick(background('.ga-th'), d.table.headBackground),
            headText: pick(get('.ga-th', 'color'), d.table.headText),
            headAccent: pick(borderColor(get('.ga-th', 'border-top')), d.table.headAccent),
            cellText: pick(get('.ga-td', 'color'), d.table.cellText),
            rowRule: pick(borderColor(get('.ga-td', 'border-bottom')) ?? undefined, d.table.rowRule),
            altBackground: pick(background('.ga-tr-alt .ga-td'), d.table.altBackground),
            groupBackground: pick(background('.ga-group .ga-td'), d.table.groupBackground),
            textColumn: pick(get('.ga-td.ga-text', 'color'), d.table.textColumn),
            textColumnBold: rules.get('.ga-td.ga-text')?.['font-weight'] !== undefined
                ? /bold|[6-9]00/.test(rules.get('.ga-td.ga-text')!['font-weight'])
                : d.table.textColumnBold,
        },
        values: {
            up: pick(get('.ga-td.ga-up', 'color'), d.values.up),
            down: pick(get('.ga-td.ga-down', 'color'), d.values.down),
            good: pick(get('.ga-td.ga-good', 'color'), d.values.good),
            bad: pick(get('.ga-td.ga-bad', 'color'), d.values.bad),
            muted: pick(get('.ga-td.ga-muted', 'color'), d.values.muted),
        },
        tableTitle: {
            text: pick(get('.ga-table-title', 'color'), d.tableTitle.text),
            accent: pick(borderColor(get('.ga-table-title', 'border-left')), d.tableTitle.accent),
        },
        attention: {
            background: pick(background('.ga-attention-box'), d.attention.background),
            accent: pick(borderColor(get('.ga-attention-box', 'border-left')) ?? undefined, d.attention.accent),
            title: pick(get('.ga-attention-title', 'color'), d.attention.title),
            text: pick(get('.ga-attention-list', 'color'), d.attention.text),
        },
    };
}
