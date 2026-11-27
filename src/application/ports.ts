import { PlannedDashboard } from '../domain/provisioning/provisioning-planner';
import { Chart } from '../domain/charting/chart';
import { EmailMessage } from '../domain/notification/email-message';
import { StoredEvent } from '../domain/reporting/events';
import { ReportFormat } from '../domain/reporting/report-definition';

/** Silnik rysujący wykres do pliku */
export interface ChartRenderer {
    readonly fileExtension: 'svg' | 'png';
    render(chart: Chart, outputPath: string): Promise<void>;
}

/** Baza InfluxDB, z której korzysta źródło danych Grafany (panele mogą używać różnych źródeł) */
export interface DatabaseResolver {
    databaseFor(datasourceUid: string | undefined): Promise<string | undefined>;
}

export interface MailSender {
    send(message: EmailMessage): Promise<void>;
}

/** Wyznacza odbiorców alertu na podstawie miejsca, którego dotyczy */
export interface AlertRecipientResolver {
    resolve(dashboardUid: string | null, panelId: number | null): Promise<string[]>;
}

export interface TemplateRepository {
    load(templatePath: string): Promise<string>;
}

/**
 * Przepisuje style CSS do atrybutów style="..." elementów (CSS inlining) - klienci poczty, zwłaszcza Outlook,
 * pomijają klasy i <style>. Reguły @media zostają w <style> (dla klientów, które je obsługują).
 */
export interface HtmlStyler {
    inline(html: string, css: string): string;
}

export interface ReportFiles {
    html?: string;
    pdf?: string;
    /** index.html paczki (katalog z HTML, CSS i obrazami) */
    package?: string;
}

/** Raport do edycji w przeglądarce: HTML z klasami i linkami do plików CSS zamiast stylów inline */
export interface ReportPackage {
    /** HTML z szablonu bez lokalnych <link rel="stylesheet">; obrazy z src="file://..." są kopiowane do paczki */
    html: string;
    /** Pliki CSS w kolejności stosowania (bazowy REPORT_CSS_PATH, potem dołączone w szablonie) */
    stylesheets: string[];
    /** Szablon, z którego powstał HTML - do opisu w paczce */
    templatePath: string;
}

/** Treść raportu niezależna od formatu - z niej powstaje PDF */
export interface ReportDocument {
    title: string;
    description: string;
    period: string;
    generatedAt: string;
    /** Pozycje "wymaga uwagi" - ramka na początku dokumentu */
    attention: string[];
    /** Spis treści z numerami stron (szablon ma {{TOC}}) - pozycje: nagłówki tekstów i sekcje z tocTitle */
    toc?: boolean;
    /** Teksty z szablonu oznaczone <!-- PDF --> ... <!-- /PDF --> (np. "Jak czytać ten raport") - przed sekcjami */
    texts?: ReportTextBlock[];
    sections: ReportDocumentSection[];
}

/** Fragment tekstu o jednym kroju */
export interface ReportTextRun {
    text: string;
    bold?: boolean;
    italic?: boolean;
}

/** Element tekstu z szablonu w PDF: nagłówek (h1-h3, w spisie treści), podtytuł (h4-h6), akapit, punkt listy */
export interface ReportTextBlock {
    kind: 'heading' | 'subheading' | 'paragraph' | 'item';
    runs: ReportTextRun[];
}

export interface ReportTable {
    headers: string[];
    rows: string[][];
    /** Ile pierwszych kolumn to tekst (do lewej) - domyślnie 1 */
    textColumns?: number;
    /** Wiersze w grupach: pierwszy wiersz grupy jest wyróżniony, kolejne mają pustą pierwszą komórkę (np. poprzednie lata) */
    grouped?: boolean;
    /** Kolumna dłuższego opisu: do lewej, z zawijaniem (np. wyjaśnienia zdarzeń) */
    descriptionColumn?: number;
}

export interface TitledTable extends ReportTable {
    title: string;
}

export interface ReportDocumentSection {
    /** chart - wykres (null = brak danych) z tabelą; table - sama tabela (ranking) */
    kind: 'chart' | 'table';
    title: string;
    /** Pozycja w spisie treści PDF; brak - sekcja nie jest w spisie (np. kolejne tabele prognozy) */
    tocTitle?: string;
    period: string;
    /** null - brak danych */
    chart: Chart | null;
    notes: readonly string[];
    table: ReportTable | null;
    /** Nagłe wzrosty i spadki na wykresie z wyjaśnieniami - pod tabelą */
    events?: TitledTable;
}

export interface ReportWriteRequest {
    directory: string;
    fileName: string; // bez rozszerzenia
    title: string;
    /** HTML raportu (z szablonu); obrazy z src="file://..." są osadzane w pliku */
    html: string;
    /** Treść do PDF (układ PDF jest stały, niezależny od szablonu HTML) */
    document: ReportDocument;
    formats: ReportFormat[];
    /** Wymagany przy formacie "package" */
    package?: ReportPackage;
    pdf: { format: 'A4' | 'A3' | 'Letter'; landscape: boolean };
}

/** Zdarzenia raportu (nagłe wzrosty i spadki) z wyjaśnieniami użytkownika: events.json obok report.json */
export interface ReportEventRepository {
    /** @throws gdy plik istnieje, ale jest niepoprawny */
    load(reportId: string): Promise<StoredEvent[]>;
    /**
     * Zmiana na podstawie aktualnej treści pliku (edycja użytkownika w trakcie raportu nie ginie); bez zapisu, gdy nic
     * się nie zmieniło. Zwraca ścieżkę pliku.
     * @throws gdy plik jest niepoprawny (nie jest wtedy nadpisywany) albo nie da się go zapisać
     */
    update(reportId: string, change: (current: StoredEvent[]) => StoredEvent[]): Promise<string>;
}

/** Zapis raportu do plików HTML / PDF */
export interface ReportWriter {
    write(request: ReportWriteRequest): Promise<ReportFiles>;
}

/** Panele wyliczone ze schematu danych (blueprintu) - źródło wykresów i rankingów raportów */
export interface BlueprintPlans {
    plan(blueprint: string): Promise<{ database?: string; dashboards: PlannedDashboard[] }>;
    has(blueprint: string): Promise<boolean>;
}
