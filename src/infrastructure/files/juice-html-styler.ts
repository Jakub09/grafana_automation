import juice from 'juice';
import { HtmlStyler } from '../../application/ports';

/** CSS inlining biblioteką juice: style klas do style="...", a tło / szerokość komórek tabel także do bgcolor / width */
export class JuiceHtmlStyler implements HtmlStyler {
    public inline(html: string, css: string): string {
        return juice(html, {
            extraCss: css,
            applyAttributesTableElements: true, // background-color -> bgcolor itp. (Outlook)
            applyWidthAttributes: true,
            applyHeightAttributes: false,
            preserveMediaQueries: true,
            preserveFontFaces: true,
            preserveImportant: true,
            removeStyleTags: false, // <style> z szablonu (np. dla Outlooka w komentarzu warunkowym) zostaje
            insertPreservedExtraCss: true,
        });
    }
}
