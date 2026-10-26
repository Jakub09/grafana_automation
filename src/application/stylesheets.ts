import path from 'node:path';
import { HtmlStyler, TemplateRepository } from './ports';

const STYLESHEET_LINK = /<link\b[^>]*\brel\s*=\s*["']?stylesheet["']?[^>]*>/gi;
const HREF = /\bhref\s*=\s*["']([^"']+)["']/i;
const isRemote = (href: string) => /^(?:[a-z]+:)?\/\//i.test(href);
// komentarze HTML (także opisy szablonu z przykładowym <link>) - bez komentarzy warunkowych Outlooka <!--[if mso]>
const COMMENT = /<!--(?!\[if)[\s\S]*?-->/g;

/** Zamienia linki do arkuszy tylko poza komentarzami */
function replaceLinks(template: string, replace: (link: string) => string): string {
    let result = '';
    let last = 0;
    for (const m of template.matchAll(COMMENT)) {
        result += template.slice(last, m.index).replace(STYLESHEET_LINK, replace) + m[0];
        last = m.index! + m[0].length;
    }
    return result + template.slice(last).replace(STYLESHEET_LINK, replace);
}

/** Szablon gotowy do renderowania i funkcja nakładająca na wynik style CSS (inline) */
export interface StyledTemplate {
    /** Szablon bez lokalnych <link rel="stylesheet"> (ich treść jest wpisywana w style elementów) */
    template: string;
    /** Pliki CSS w kolejności stosowania - do logu */
    stylesheets: string[];
    style(html: string): string;
}

/**
 * Style maili i raportów w osobnych plikach CSS: bazowy plik (ALERT_CSS_PATH / REPORT_CSS_PATH) i pliki dołączone
 * w szablonie przez <link rel="stylesheet" href="..."> (ścieżka względem szablonu; mają pierwszeństwo - są później).
 * Wynik HTML ma style wpisane w atrybuty (Outlook), bez zależności od plików CSS przy odbiorcy.
 */
export class Stylesheets {
    constructor(
        private readonly templates: TemplateRepository,
        private readonly styler: HtmlStyler,
        private readonly baseCssPath?: string,
    ) {}

    /**
     * Jak prepare, ale brak / błąd pliku CSS nie zatrzymuje wysyłki: szablon bez stylów i błąd w logu
     * (alert ważniejszy niż jego wygląd; "ga doctor" i "report validate" zgłaszają brakujące pliki).
     */
    public async prepareOrPlain(templatePath: string, template: string, onError: (error: Error) => void): Promise<StyledTemplate> {
        try {
            return await this.prepare(templatePath, template);
        } catch (error) {
            onError(error as Error);
            return { template: replaceLinks(template, link => (isRemote(link.match(HREF)?.[1] ?? '') ? link : '')), stylesheets: [], style: html => html };
        }
    }

    public async prepare(templatePath: string, template: string): Promise<StyledTemplate> {
        const files = this.baseCssPath ? [path.resolve(this.baseCssPath)] : [];
        for (const link of template.replace(COMMENT, '').match(STYLESHEET_LINK) ?? []) {
            const href = link.match(HREF)?.[1];
            if (href && !isRemote(href)) files.push(path.resolve(path.dirname(templatePath), href));
        }
        const css = (await Promise.all(files.map(file => this.templates.load(file)))).join('\n');
        // lokalne arkusze trafiają do style="..."; zdalne <link> zostają (klient poczty i tak ich zwykle nie pobierze)
        const stripped = replaceLinks(template, link => {
            const href = link.match(HREF)?.[1];
            return href && isRemote(href) ? link : '';
        });
        return {
            template: stripped,
            stylesheets: files,
            style: html => (css.trim() ? this.styler.inline(html, css) : html),
        };
    }
}
