import { escapeHtml } from '../../domain/notification/html-template';
import { AttentionItem } from '../../domain/reporting/attention';
import { RankingMetric, RankingRow } from '../../domain/reporting/ranking';
import { formatDisplayDay } from '../../shared/time-format';
import { formatValue } from '../../domain/charting/units';
import { SeriesStats } from '../../domain/metrics/time-series';
import { ComparedPeriod, RenderedChart } from '../charting/chart.service';
import { ReportTable } from '../ports';

const fmt = (value: number) => {
    const abs = Math.abs(value);
    return value.toLocaleString('pl-PL', { maximumFractionDigits: abs >= 100 ? 0 : abs >= 10 ? 1 : 2 });
};

/**
 * Fragmenty HTML raportu. Wygląd - klasy "ga-*" z templates/report/report.css (REPORT_CSS_PATH), przepisywane
 * przy generowaniu do style="..." (Outlook).
 */

/** Szerokość wykresu w raporcie - Outlook respektuje tylko atrybut width, ignoruje width:100% */
export const REPORT_IMAGE_WIDTH = 910;

export function chartImageHtml(src: string, alt: string): string {
    return `<img src="${escapeHtml(src)}" width="${REPORT_IMAGE_WIDTH}" alt="${escapeHtml(alt)}" class="ga-chart-img">`;
}

export function noDataHtml(title: string): string {
    return `<div class="ga-no-data">Brak danych dla wykresu „${escapeHtml(title)}”</div>`;
}

const percent = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toLocaleString('pl-PL', { maximumFractionDigits: 1 })}%`;

/** Formatowanie wartości serii wykresu: seria prawej osi (inna jednostka, np. %) - z jej jednostką zamiast przeliczenia GB -> TB */
function seriesFormat({ chart }: RenderedChart, label: string) {
    const right = chart.series.find(s => s.label === label && !s.derived)?.axis === 'right';
    const show = (v: number) => (right ? formatValue(v, chart.rightUnit) : fmt(v / chart.valueDivider));
    const signedShow = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${show(Math.abs(v))}`;
    /** Zmiana średniej, np. "+0,07 (+2,1%)"; "–" gdy brak danych w jednym z okresów */
    const change = (now: SeriesStats | null | undefined, before: SeriesStats | null | undefined) => (now && before
        ? `${signedShow(now.avg - before.avg)}${before.avg !== 0 ? ` (${percent(((now.avg - before.avg) / Math.abs(before.avg)) * 100)})` : ''}`
        : '–');
    return { show, change };
}

/**
 * Porównanie z tym samym okresem w poprzednich latach: grupa wierszy na serię (bieżący okres i kolejne lata wstecz).
 * Zmiana r/r - względem poprzedniego roku, ostatnia kolumna - od tego roku do bieżącego (gdy lat jest więcej niż jeden).
 */
function yearsTable(rendered: RenderedChart, periods: ComparedPeriod[], currentLabel: string): ReportTable {
    const units = rendered.chart.displayUnitLabel ? ` [${rendered.chart.displayUnitLabel}]` : '';
    const several = periods.length > 1;
    return {
        headers: ['Seria', 'Okres', ...['Ostatnia', 'Min', 'Max', 'Średnia'].map(h => h + units),
            'Zmiana średniej r/r', ...(several ? [`Zmiana średniej do: ${currentLabel}`] : [])],
        textColumns: 2,
        grouped: true,
        rows: rendered.stats.flatMap(({ label, stats }) => {
            const { show, change } = seriesFormat(rendered, label);
            const years = [{ label: currentLabel, stats }, ...periods.map(p => ({ label: p.label, stats: p.stats.find(s => s.label === label)?.stats ?? null }))];
            return years.map((y, i) => [
                i === 0 ? label : '', y.label,
                ...(y.stats ? [y.stats.last, y.stats.min, y.stats.max, y.stats.avg].map(show) : ['brak danych', '', '', '']),
                // najdawniejszy rok nie ma z czym się porównać
                i + 1 < years.length ? change(y.stats, years[i + 1].stats) : '',
                ...(several ? [i === 0 ? '' : change(stats, y.stats)] : []),
            ]);
        }),
    };
}

/**
 * Statystyki serii (w jednostce wyświetlanej na wykresie) - wspólne dla HTML i PDF.
 * Z porównaniem okresów: średnia z okresu porównawczego i zmiana średniej; z poprzednimi latami - wiersz na każdy rok.
 */
export function statsTable(rendered: RenderedChart): ReportTable {
    const { chart } = rendered;
    if (rendered.comparison?.currentLabel !== undefined) return yearsTable(rendered, rendered.comparison.periods, rendered.comparison.currentLabel);
    const comparison = rendered.comparison?.periods[0];
    const units = chart.displayUnitLabel ? ` [${chart.displayUnitLabel}]` : '';
    const previous = new Map(comparison?.stats.map(s => [s.label, s.stats]) ?? []);
    return {
        headers: [
            'Seria', ...['Ostatnia', 'Min', 'Max', 'Średnia'].map(h => h + units),
            ...(comparison ? [`Średnia (${comparison.label})${units}`, 'Zmiana średniej'] : []),
        ],
        rows: rendered.stats.map(({ label, stats }) => {
            const { show, change } = seriesFormat(rendered, label);
            const base = stats ? [stats.last, stats.min, stats.max, stats.avg].map(show) : ['brak danych', '', '', ''];
            if (!comparison) return [label, ...base];
            const prev = previous.get(label);
            return [label, ...base, prev ? show(prev.avg) : 'brak danych', change(stats, prev)];
        }),
    };
}

const METRIC_HEADERS: Record<RankingMetric, string> = {
    rate: 'Tempo / dobę', change: 'Zmiana', 'change-percent': 'Zmiana %', last: 'Ostatnia',
};

/** Tabela rankingu - wspólna dla HTML i PDF; wartości sformatowane jednostką danych (np. GB -> TB) */
export function rankingTable(
    rows: readonly RankingRow[], metric: RankingMetric, format: (value: number) => string, threshold?: number,
): { headers: string[]; rows: string[][] } {
    const fmtSigned = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${format(Math.abs(v))}`;
    const headers = ['#', 'Seria', 'Początek', 'Koniec', 'Zmiana', 'Zmiana %', 'Tempo / dobę'];
    if (threshold !== undefined) headers.push(`Osiągnie ${format(threshold)}`);
    return {
        headers: headers.map(h => (h === METRIC_HEADERS[metric] ? `${h} ▼` : h)),
        rows: rows.map((r, i) => {
            const cells = [
                String(i + 1), r.label, format(r.first), format(r.last), fmtSigned(r.change),
                r.changePercent === null ? '–' : percent(r.changePercent),
                r.ratePerDay === null ? '–' : fmtSigned(r.ratePerDay),
            ];
            if (threshold !== undefined) cells.push(r.reachesThresholdAt ? formatDisplayDay(new Date(r.reachesThresholdAt)) : '–');
            return cells;
        }),
    };
}

/** Od tylu kolumn tabela dostaje klasę ga-table-wide (mniejsza czcionka, żeby zmieściła się w raporcie) */
const WIDE_TABLE_COLUMNS = 8;

/** Klasy koloru komórki na podstawie treści; kolory - w report.css */
function valueClasses(value: string): string[] {
    const classes: string[] = [];
    // liczba z jednostką lub data - bez łamania między liczbą a jednostką
    if (/^[+−-]?\d/.test(value) && value.length <= 20) classes.push('ga-num');
    // zmiana ze znakiem (różna od zera), np. "+252 GB", "−0,5 (−2%)"
    if (/^\+[^(]*[1-9]/.test(value)) classes.push('ga-up');
    else if (/^−[^(]*[1-9]/.test(value)) classes.push('ga-down');
    else if (value === 'tak') classes.push('ga-good');
    else if (value === 'NIE') classes.push('ga-bad');
    else if (['–', 'brak', 'brak danych', 'nie w horyzoncie'].includes(value)) classes.push('ga-muted');
    return classes;
}

/**
 * Tabela z nagłówkiem (statystyki, ranking): pierwsze kolumny tekstowe do lewej, reszta do prawej.
 * align="center" - wyśrodkowanie w Outlooku (pomija margin: auto); szerokość i kolory - w report.css.
 */
export function tableHtml(table: ReportTable, textColumns = table.textColumns ?? 1): string {
    const sorted = table.headers.findIndex(h => h.endsWith('▼'));
    const cls = (base: string, i: number, extra: string[] = []) =>
        [base, ...(i < textColumns ? ['ga-text'] : extra), ...(i === sorted ? ['ga-sorted'] : [])].join(' ');
    const header = table.headers.map((h, i) => `<th class="${cls('ga-th', i)}">${escapeHtml(h)}</th>`).join('');
    const rowClass = (row: string[], r: number) => (table.grouped ? (row[0] ? ' class="ga-group"' : '') : r % 2 ? ' class="ga-tr-alt"' : '');
    const body = table.rows.map((row, r) => `<tr${rowClass(row, r)}>`
        + `${row.map((v, i) => `<td class="${cls('ga-td', i, valueClasses(v))}">${escapeHtml(v)}</td>`).join('')}</tr>`).join('');
    const wide = table.headers.length >= WIDE_TABLE_COLUMNS ? ' ga-table-wide' : '';
    return `<table align="center" cellspacing="0" cellpadding="0" class="ga-table${wide}"><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table>`;
}

/** Nagłówek sekcji (wykres, ranking, prognoza): tytuł i zakres dat */
export function sectionHeadingHtml(title: string, period: string): string {
    return `<h3 class="ga-section-title">${escapeHtml(title)}</h3><div class="ga-section-period">${escapeHtml(period)}</div>`;
}

/** Tabela prognozy z tytułem; main - tabela zbiorcza */
export function titledTableHtml(table: { title: string; headers: string[]; rows: string[][] }, main = false): string {
    const tag = main ? 'h4' : 'h5';
    return `<${tag} class="ga-table-title${main ? ' ga-table-title-main' : ''}">${escapeHtml(table.title)}</${tag}>${tableHtml(table, 1)}`;
}

/** Nagłówek części prognozy dotyczącej jednej serii */
export function forecastSeriesHtml(label: string): string {
    return `<h4 class="ga-forecast-series">${escapeHtml(label)}</h4>`;
}

/** Ramka "Wymaga uwagi" (pusta, gdy brak pozycji - wtedy {{#IF ATTENTION}} jej nie pokaże) */
export function attentionHtml(items: readonly AttentionItem[], title = 'Wymaga uwagi'): string {
    if (items.length === 0) return '';
    const list = items.map(i => `<li class="ga-attention-item"><b>${escapeHtml(i.series)}</b> (${escapeHtml(i.source)}): ${escapeHtml(i.message)}</li>`).join('');
    return '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="ga-attention"><tr>'
        + '<td class="ga-attention-box">'
        + `<div class="ga-attention-title">${escapeHtml(title)} (${items.length})</div>`
        + `<ul class="ga-attention-list">${list}</ul></td></tr></table>`;
}

/** Tabela statystyk serii (w jednostce wyświetlanej na wykresie) */
export function statsTableHtml(rendered: RenderedChart): string {
    return tableHtml(statsTable(rendered));
}

/** Notatki analiz (np. tempo trendu, data osiągnięcia progu) pod wykresem */
export function notesHtml(notes: readonly string[]): string {
    if (notes.length === 0) return '';
    const items = notes.map(n => `<li class="ga-note">${escapeHtml(n)}</li>`).join('');
    return `<ul class="ga-notes">${items}</ul>`;
}
