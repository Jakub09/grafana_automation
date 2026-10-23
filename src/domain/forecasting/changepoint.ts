import { mean, median, robustSd } from './stats';

/**
 * Punkty zmiany tempa wzrostu: segmentacja binarna przyrostów dzień do dnia (zmiana średniej przyrostu
 * = zmiana nachylenia trendu), z karą BIC. Przyrosty są przed analizą przycinane (winsoryzacja),
 * żeby pojedyncze duże skoki nie udawały zmiany tempa.
 */
export interface ChangePoint {
    /** Indeks pierwszego przyrostu nowego segmentu (w tablicy przyrostów) */
    index: number;
    /** Średni przyrost na dobę przed i po zmianie */
    before: number;
    after: number;
}

export interface Segment {
    start: number;
    end: number; // wyłącznie
    meanIncrement: number;
}

export interface ChangePointOptions {
    /** Najkrótszy segment (punkty), domyślnie 60 */
    minSegment?: number;
    /** Najwięcej punktów zmiany, domyślnie 8 */
    maxChanges?: number;
    /** Mnożnik kary (większy = mniej punktów zmiany), domyślnie 1 */
    penaltyFactor?: number;
}

export function detectChangePoints(increments: ArrayLike<number>, options: ChangePointOptions = {}): { changes: ChangePoint[]; segments: Segment[] } {
    const n = increments.length;
    const minSegment = options.minSegment ?? 60;
    const maxChanges = options.maxChanges ?? 8;
    // winsoryzacja: przyrosty dalej niż 3 odporne sd od mediany są przycinane
    const med = median(increments);
    const s = robustSd(increments) || 1e-9;
    const x = Float64Array.from(increments, v => Math.min(med + 3 * s, Math.max(med - 3 * s, v)));
    const prefix = new Float64Array(n + 1);
    const prefix2 = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
        prefix[i + 1] = prefix[i] + x[i];
        prefix2[i + 1] = prefix2[i] + x[i] * x[i];
    }
    const sse = (a: number, b: number) => {
        const m = b - a;
        if (m <= 0) return 0;
        const sm = prefix[b] - prefix[a];
        return prefix2[b] - prefix2[a] - (sm * sm) / m;
    };
    const variance = (sse(0, n) / Math.max(1, n - 1)) || s * s;
    const penalty = (options.penaltyFactor ?? 1) * 2 * Math.log(n) * variance;

    const cuts: number[] = [];
    const queue: [number, number][] = [[0, n]];
    while (queue.length && cuts.length < maxChanges) {
        // najlepszy podział spośród wszystkich segmentów w kolejce
        let best: { gain: number; at: number; seg: number } | null = null;
        queue.forEach(([a, b], seg) => {
            const total = sse(a, b);
            for (let k = a + minSegment; k <= b - minSegment; k++) {
                const gain = total - sse(a, k) - sse(k, b);
                if (!best || gain > best.gain) best = { gain, at: k, seg };
            }
        });
        if (!best || (best as { gain: number }).gain <= penalty) break;
        const { at, seg } = best as { gain: number; at: number; seg: number };
        const [a, b] = queue.splice(seg, 1)[0];
        cuts.push(at);
        queue.push([a, at], [at, b]);
    }

    cuts.sort((a, b) => a - b);
    const bounds = [0, ...cuts, n];
    const segments: Segment[] = bounds.slice(0, -1).map((start, i) => ({
        start, end: bounds[i + 1], meanIncrement: mean(Array.prototype.slice.call(increments, start, bounds[i + 1])),
    }));
    const changes = cuts.map((index, i) => ({ index, before: segments[i].meanIncrement, after: segments[i + 1].meanIncrement }));
    return { changes, segments };
}

export interface TrendChange {
    /** Dzień zmiany (początek tygodnia, od którego obowiązuje nowe tempo) */
    at: number;
    /** Tempo wzrostu na dobę przed i po zmianie */
    before: number;
    after: number;
}

/**
 * Zmiany tempa wzrostu poziomu (np. zajętości): segmentacja przyrostów TYGODNIOWYCH MEDIAN poziomu.
 * Mediana tygodnia tłumi chwilowe skoki (np. pliki tymczasowe, które znikają po kilku dniach), które na przyrostach
 * dziennych wyglądają jak krótkie zmiany tempa. Minimalny segment domyślnie pół roku.
 */
export function detectTrendChanges(
    t: ArrayLike<number>, y: ArrayLike<number>, options: { minSegmentWeeks?: number; maxChanges?: number; penaltyFactor?: number } = {},
): { changes: TrendChange[]; segments: { from: number; to: number; ratePerDay: number }[] } {
    const weeks = new Map<number, number[]>();
    for (let i = 0; i < t.length; i++) {
        const w = Math.floor(t[i] / 7);
        if (!weeks.has(w)) weeks.set(w, []);
        weeks.get(w)!.push(y[i]);
    }
    const ws = [...weeks.keys()].sort((a, b) => a - b).filter(w => weeks.get(w)!.length >= 4);
    const level = ws.map(w => median(weeks.get(w)!));
    const inc: number[] = [], at: number[] = [];
    for (let i = 1; i < ws.length; i++) {
        if (ws[i] - ws[i - 1] === 1) {
            inc.push(level[i] - level[i - 1]);
            at.push(ws[i]);
        }
    }
    if (inc.length < 2 * (options.minSegmentWeeks ?? 26)) {
        return { changes: [], segments: [{ from: t[0], to: t[t.length - 1], ratePerDay: inc.length ? mean(inc) / 7 : 0 }] };
    }
    const { changes, segments } = detectChangePoints(inc, {
        minSegment: options.minSegmentWeeks ?? 26, maxChanges: options.maxChanges ?? 6, penaltyFactor: options.penaltyFactor,
    });
    return {
        changes: changes.map(c => ({ at: at[c.index] * 7, before: c.before / 7, after: c.after / 7 })),
        segments: segments.map(s => ({ from: at[s.start] * 7, to: at[s.end - 1] * 7 + 6, ratePerDay: s.meanIncrement / 7 })),
    };
}
