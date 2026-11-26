import { createHash } from 'node:crypto';
import { median, robustSd } from '../forecasting/stats';
import { DataPoint } from '../metrics/time-series';
import { parseDurationMs, parseTimeExpression } from '../shared/time-range';
import { formatDataTimestamp } from '../../shared/time-format';

/**
 * Zdarzenia na wykresach raportu: nagłe duże wzrosty i spadki. Wykryte zdarzenia są zapisywane w events.json obok
 * report.json, gdzie można dopisać wyjaśnienie (description) albo wykluczyć zdarzenie z opisów (exclude).
 */

/** Warunki zmiany - podane muszą być spełnione wszystkie */
export interface EventThreshold {
    /** Zmiana o co najmniej tyle procent wartości sprzed zmiany */
    percent?: number;
    /** Zmiana o co najmniej tyle w jednostkach danych (np. GB) */
    value?: number;
    /** Zmiana co najmniej tyle razy większa od typowej zmiany między punktami serii (odporne odchylenie standardowe) */
    sigmas?: number;
}

export interface ReportEventRules {
    /** Brak = wzrosty nie są wykrywane */
    rise?: EventThreshold;
    /** Brak = spadki nie są wykrywane */
    fall?: EventThreshold;
    /** Zmiana w takim czasie jest "nagła", np. "1d" */
    window: string;
    /** Etykiety serii (wzorce z *); brak = wszystkie */
    series?: string[];
}

export type EventDirection = 'rise' | 'fall';
export type EventType = 'wzrost' | 'spadek';
export const EVENT_TYPES: Record<EventDirection, EventType> = { rise: 'wzrost', fall: 'spadek' };

export interface DetectedEvent {
    direction: EventDirection;
    /** Chwila największego skoku (punkt po skoku) i wartość w tym punkcie */
    timestamp: number;
    value: number;
    /** Wartość przed zmianą i po niej */
    from: number;
    to: number;
}

/** Wpis pliku events.json */
export interface StoredEvent {
    id: string;
    /** Id wykresu z report.json */
    chart: string;
    /** Tytuł wykresu, gdy jedno id daje wiele wykresów (blueprint) */
    panel?: string;
    series: string;
    type: EventType;
    /** "RRRR-MM-DD GG:MM" (czas serwera) */
    time: string;
    from?: number;
    to?: number;
    summary?: string;
    /** Wyjaśnienie - dopisuje użytkownik */
    description: string;
    /** true - zdarzenie zostaje na wykresie, ale bez numeru i opisu pod tabelą */
    exclude: boolean;
}

/** Typowy odstęp między punktami serii (ms) */
export const typicalStep = (points: readonly DataPoint[]): number =>
    (points.length < 2 ? 0 : median(points.slice(1).map((p, i) => p.timestamp - points[i].timestamp)));

/** Duże zmiany serii wg progów, od najdawniejszej */
export function detectEvents(points: readonly DataPoint[], rules: Pick<ReportEventRules, 'rise' | 'fall' | 'window'>): DetectedEvent[] {
    const windowMs = parseDurationMs(rules.window);
    return [
        ...(rules.rise ? detectDirection(points, 'rise', rules.rise, windowMs) : []),
        ...(rules.fall ? detectDirection(points, 'fall', rules.fall, windowMs) : []),
    ].sort((a, b) => a.timestamp - b.timestamp);
}

function detectDirection(points: readonly DataPoint[], direction: EventDirection, threshold: EventThreshold, windowMs: number): DetectedEvent[] {
    const n = points.length;
    if (n < 2) return [];
    const sign = direction === 'rise' ? 1 : -1;
    const v = points.map(p => p.value);
    // zmiana w kierunku zdarzenia (dodatnia dla wzrostu przy rise i spadku przy fall)
    const change = (from: number, to: number) => sign * (v[to] - v[from]);
    const maxGap = Math.max(windowMs, 3 * typicalStep(points));
    const typicalChange = threshold.sigmas !== undefined ? robustSd(v.slice(1).map((x, i) => x - v[i])) || 0 : 0;
    const meets = (from: number, to: number) => {
        const c = change(from, to);
        return c > 0
            && (threshold.percent === undefined || v[from] === 0 || (c / Math.abs(v[from])) * 100 >= threshold.percent)
            && (threshold.value === undefined || c >= threshold.value)
            && (threshold.sigmas === undefined || c >= threshold.sigmas * typicalChange);
    };
    /** Punkt po największym pojedynczym skoku w (from, to] */
    const steepest = (from: number, to: number) => {
        let best = from + 1;
        for (let i = from + 2; i <= to; i++) if (change(i - 1, i) > change(best - 1, best)) best = i;
        return best;
    };

    // 1. Kandydaci: zmiana względem najniższej (wzrost) / najwyższej (spadek) wartości w oknie przed punktem
    const groups: { base: number; steep: number; tos: number[] }[] = [];
    for (let to = 1; to < n; to++) {
        let base = -1;
        for (let j = to - 1; j >= 0; j--) {
            // skok po przerwie w danych nie jest nagłą zmianą
            if (points[j + 1].timestamp - points[j].timestamp > maxGap) break;
            if (j < to - 1 && points[to].timestamp - points[j].timestamp > windowMs) break;
            if (base < 0 || change(base, j) < 0) base = j;
        }
        if (base < 0 || !meets(base, to)) continue;
        const steep = steepest(base, to);
        // 2. Największe skoki w odstępie do "window" to jedno zdarzenie
        const group = groups.at(-1);
        if (group && Math.abs(points[steep].timestamp - points[group.steep].timestamp) <= windowMs) {
            group.base = Math.min(group.base, base);
            group.steep = Math.max(group.steep, steep);
            group.tos.push(to);
        } else {
            groups.push({ base, steep, tos: [to] });
        }
    }

    // 3. Wartość przed i po: skrajne wartości grupy; chwila: największy skok między nimi
    return groups.map(g => {
        const to = g.tos.reduce((best, i) => (change(best, i) > 0 ? i : best));
        let from = g.base;
        for (let j = g.base; j < to; j++) if (change(from, j) < 0) from = j;
        const at = steepest(from, to);
        return { direction, timestamp: points[at].timestamp, value: v[at], from: v[from], to: v[to] };
    });
}

export const eventTime = (time: string): number => parseTimeExpression(time, new Date(0)).getTime();
export const formatEventTime = (timestamp: number): string => formatDataTimestamp(new Date(timestamp)).slice(0, 16);

/** Wynik przeszukania jednego wykresu */
export interface EventScan {
    chart: string;
    panel?: string;
    from: number;
    to: number;
    series: {
        label: string;
        /** Dopuszczalna różnica czasu względem zapisanego zdarzenia (kubełki zależą od zakresu raportu) */
        toleranceMs: number;
        detected: (DetectedEvent & { summary: string })[];
    }[];
}

export interface MergeResult {
    events: StoredEvent[];
    /** Zapisane zdarzenie odpowiadające wykrytemu */
    matched: Map<DetectedEvent, StoredEvent>;
    added: StoredEvent[];
}

const isDescribed = (e: StoredEvent) => e.description.trim() !== '';

function eventId(scan: EventScan, series: string, event: DetectedEvent): string {
    const day = formatDataTimestamp(new Date(event.timestamp)).slice(0, 10).replace(/-/g, '');
    const hash = createHash('sha256').update(JSON.stringify([scan.panel ?? '', series, event.timestamp])).digest('hex').slice(0, 6);
    return `${scan.chart}-${day}-${EVENT_TYPES[event.direction]}-${hash}`;
}

/**
 * Scala wykryte zdarzenia z zapisanymi. Opis, wykluczenie, id i czas zapisanych zostają, liczby są odświeżane.
 * Zapisane, których już nie widać w przeszukanym okresie (np. po zmianie progów), znikają tylko wtedy, gdy nie mają
 * opisu ani wykluczenia. Inne wykresy, serie i okresy zostają bez zmian.
 */
export function mergeEvents(stored: readonly StoredEvent[], scan: EventScan): MergeResult {
    const ofChart = (e: StoredEvent) => e.chart === scan.chart && (e.panel ?? '') === (scan.panel ?? '');
    const matched = new Map<DetectedEvent, StoredEvent>();
    const added: StoredEvent[] = [];
    const updates = new Map<StoredEvent, StoredEvent>();
    const removed = new Set<StoredEvent>();

    for (const series of scan.series) {
        const candidates = stored.filter(e => ofChart(e) && e.series === series.label);
        // pary od najbliższych w czasie - dwa zdarzenia obok siebie nie zamienią się opisami
        const pairs = series.detected.flatMap(d => candidates
            .filter(e => e.type === EVENT_TYPES[d.direction])
            .map(e => ({ d, e, distance: Math.abs(eventTime(e.time) - d.timestamp) })))
            .filter(p => p.distance <= series.toleranceMs)
            .sort((a, b) => a.distance - b.distance);
        for (const { d, e } of pairs) {
            if (matched.has(d) || updates.has(e)) continue;
            const updated = { ...e, from: d.from, to: d.to, summary: d.summary };
            updates.set(e, updated);
            matched.set(d, updated);
        }
        for (const d of series.detected) {
            if (matched.has(d)) continue;
            const event: StoredEvent = {
                id: eventId(scan, series.label, d), chart: scan.chart, ...(scan.panel ? { panel: scan.panel } : {}), series: series.label,
                type: EVENT_TYPES[d.direction], time: formatEventTime(d.timestamp), from: d.from, to: d.to, summary: d.summary,
                description: '', exclude: false,
            };
            matched.set(d, event);
            added.push(event);
        }
        for (const e of candidates) {
            const t = eventTime(e.time);
            // początek okresu: brak punktów przed zmianą, więc jej niewykrycie nic nie znaczy
            if (!updates.has(e) && !isDescribed(e) && !e.exclude && t > scan.from + series.toleranceMs && t <= scan.to) removed.add(e);
        }
    }
    return { events: [...stored.filter(e => !removed.has(e)).map(e => updates.get(e) ?? e), ...added], matched, added };
}

/** Zdarzenie do pokazania na wykresie i pod tabelą */
export interface VisibleEvent {
    event: StoredEvent;
    direction: EventDirection;
    timestamp: number;
    value: number;
    /** null - wykluczone z opisów (na wykresie bez numeru) */
    number: number | null;
}

/**
 * Zdarzenia wykresu w kolejności czasu, z numerami: wykryte teraz oraz opisane ręcznie / wcześniej, nawet gdy
 * progi już ich nie łapią. Wykluczone i niewykrywane nie są pokazywane.
 */
export function visibleEvents(
    merged: MergeResult, scan: EventScan, sources: readonly { label: string; points: readonly DataPoint[] }[],
): VisibleEvent[] {
    const detected = new Map([...merged.matched].map(([d, e]) => [e, d]));
    const found: Omit<VisibleEvent, 'number'>[] = [];
    for (const event of merged.events) {
        if (event.chart !== scan.chart || (event.panel ?? '') !== (scan.panel ?? '')) continue;
        const d = detected.get(event);
        if (d) {
            found.push({ event, direction: d.direction, timestamp: d.timestamp, value: d.value });
            continue;
        }
        const timestamp = eventTime(event.time);
        const points = sources.find(s => s.label === event.series)?.points;
        if (event.exclude || !isDescribed(event) || !points?.length || timestamp < scan.from || timestamp > scan.to) continue;
        const nearest = points.reduce((best, p) => (Math.abs(p.timestamp - timestamp) < Math.abs(best.timestamp - timestamp) ? p : best));
        found.push({ event, direction: event.type === 'wzrost' ? 'rise' : 'fall', timestamp: nearest.timestamp, value: nearest.value });
    }
    let number = 0;
    return found.sort((a, b) => a.timestamp - b.timestamp || a.event.series.localeCompare(b.event.series, 'pl', { numeric: true }))
        .map(e => ({ ...e, number: e.event.exclude ? null : ++number }));
}

/** Stan zdarzenia do listy w CLI */
export const eventStatus = (e: StoredEvent): 'wykluczone' | 'opisane' | 'bez wyjaśnienia' =>
    (e.exclude ? 'wykluczone' : isDescribed(e) ? 'opisane' : 'bez wyjaśnienia');
