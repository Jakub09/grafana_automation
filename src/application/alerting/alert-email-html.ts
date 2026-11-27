import { AlertInstance } from '../../domain/alerting/alert-notification';
import { formatValue } from '../../domain/charting/units';
import { escapeHtml } from '../../domain/notification/html-template';
import { formatDisplayDate } from '../../shared/time-format';

/**
 * Fragmenty HTML maila z alertem, zgodne z Outlookiem (silnik Worda): układ tabelowy, obrazy z jawnym width,
 * przyciski jako komórki tabeli. Wygląd - klasy "ga-*" z templates/email/alert.css (ALERT_CSS_PATH),
 * przepisywane przy wysyłce do style="..." i bgcolor.
 */

export const CONTENT_WIDTH = 632;

/** Kolory stanów dla nagłówka maila ({{HEADER_COLOR}}); odznaki stanu - klasy .ga-state-* w alert.css */
export const STATE_COLORS = {
    firing: '#C4162A',
    nodata: '#E0752D',
    error: '#8F3BB8',
    resolved: '#37872D',
} as const;

export interface AlertSectionView {
    title: string;
    subtitle?: string; // np. "LPAR1 - HF.STG_SPACE / LPAR1 / SG2"
    instances: AlertInstance[];
    unit?: string;
    valueRefId?: string;
    imageSrc?: string; // cid:... dla maila
    chartNote?: string; // gdy brak wykresu
    notes?: readonly string[]; // notatki analiz pod wykresem (np. moment przekroczenia progu)
    links: { panel?: string; rule?: string; silenceRule?: string };
}

interface Button {
    label: string;
    href?: string;
    /** Kolor z alert.css: .ga-btn-primary / -secondary / -muted */
    variant: 'primary' | 'secondary' | 'muted';
}

/** Przycisk "bulletproof" - kolor tła na komórce tabeli, działa w Outlooku bez obrazków i VML */
function buttonHtml({ label, href, variant }: Button, small = false): string {
    return `<table role="presentation" cellspacing="0" cellpadding="0" border="0"${small ? ' class="ga-btn-small"' : ''}><tr>`
        + `<td class="ga-btn-cell ga-btn-${variant}">`
        + `<a href="${escapeHtml(href!)}" target="_blank" class="ga-btn">${escapeHtml(label)}</a>`
        + `</td></tr></table>`;
}

function buttonsRow(buttons: Button[]): string {
    const cells = buttons.filter(b => b.href).map(b => `<td class="ga-buttons-cell">${buttonHtml(b)}</td>`).join('');
    return cells
        ? `<table role="presentation" cellspacing="0" cellpadding="0" border="0" class="ga-buttons"><tr>${cells}</tr></table>`
        : '';
}

export function stateOf(instance: AlertInstance): keyof typeof STATE_COLORS {
    if (instance.status === 'resolved') return 'resolved';
    return instance.kind === 'threshold' ? 'firing' : instance.kind;
}

const STATE_LABELS: Record<keyof typeof STATE_COLORS, string> = {
    firing: 'Aktywny',
    nodata: 'Brak danych',
    error: 'Błąd danych',
    resolved: 'Rozwiązany',
};

function badge(instance: AlertInstance): string {
    const state = stateOf(instance);
    return `<span class="ga-badge ga-state-${state}">${STATE_LABELS[state]}</span>`;
}

function valueOf(instance: AlertInstance, valueRefId?: string, unit?: string): string {
    if (instance.kind !== 'threshold') return '—';
    const value = valueRefId !== undefined && valueRefId in instance.values
        ? instance.values[valueRefId]
        : Object.values(instance.values)[0];
    if (typeof value === 'number' && Number.isFinite(value)) return formatValue(value, unit);
    return instance.valueString || '—';
}

function dimensionsOf(instance: AlertInstance): string {
    const entries = Object.entries(instance.dimensions);
    return entries.length ? entries.map(([k, v]) => `${k}: ${v}`).join(', ') : '—';
}

const TH = 'class="ga-th"';
const TD = 'class="ga-td"';

function instancesTable(section: AlertSectionView): string {
    const rows = section.instances.map(i => {
        const silence = i.status === 'firing' && i.links.silence
            ? buttonHtml({ label: 'Wycisz', href: i.links.silence, variant: 'muted' }, true)
            : '';
        const since = i.status === 'resolved' && i.endsAt ? `do ${formatDisplayDate(i.endsAt)}` : i.startsAt ? formatDisplayDate(i.startsAt) : '—';
        return `<tr>`
            + `<td ${TD}>${escapeHtml(dimensionsOf(i))}</td>`
            + `<td ${TD}><b>${escapeHtml(valueOf(i, section.valueRefId, section.unit))}</b></td>`
            + `<td ${TD}>${escapeHtml(since)}</td>`
            + `<td ${TD}>${badge(i)}</td>`
            + `<td ${TD}>${silence}</td>`
            + `</tr>`;
    }).join('');

    return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="ga-instances">`
        + `<tr><th ${TH}>Seria</th><th ${TH}>Wartość</th><th ${TH}>Od</th><th ${TH}>Stan</th><th ${TH}></th></tr>${rows}</table>`;
}

export function sectionHtml(section: AlertSectionView): string {
    const summary = [...new Set(section.instances.map(i => i.summary).filter(Boolean))].join(' ');
    const chart = section.imageSrc
        ? `<img src="${escapeHtml(section.imageSrc)}" width="${CONTENT_WIDTH}" alt="Wykres: ${escapeHtml(section.title)}" class="ga-chart-img">`
        : `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>`
            + `<td class="ga-chart-missing">${escapeHtml(section.chartNote ?? 'Brak wykresu')}</td></tr></table>`;

    return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="ga-section"><tr><td>`
        + `<div class="ga-section-title">${escapeHtml(section.title)}</div>`
        + (section.subtitle ? `<div class="ga-section-subtitle">${escapeHtml(section.subtitle)}</div>` : '')
        + (summary ? `<div class="ga-section-summary">${escapeHtml(summary)}</div>` : '')
        + `<div class="ga-chart">${chart}</div>`
        + (section.notes?.length
            ? `<div class="ga-notes">${section.notes.map(noteHtml).join('<br>')}</div>`
            : '')
        + instancesTable(section)
        + buttonsRow([
            { label: 'Otwórz panel', href: section.links.panel, variant: 'primary' },
            { label: 'Reguła alertu', href: section.links.rule, variant: 'secondary' },
            { label: 'Wycisz regułę', href: section.instances.some(i => i.status === 'firing') ? section.links.silenceRule : undefined, variant: 'muted' },
        ])
        + `</td></tr></table>`;
}

/** Notatka analizy: kolejne wiersze (np. lista szczytów) jako wcięte podpunkty */
function noteHtml(note: string): string {
    const [first, ...rest] = note.split(/\r?\n/).filter(Boolean);
    return [escapeHtml(first ?? ''), ...rest.map(r => `&nbsp;&nbsp;– ${escapeHtml(r.trim())}`)].join('<br>');
}
