/**
 * Podstawowe narzędzia statystyczne (czyste funkcje, bez zależności).
 * Kwantyle: metoda R-7 (jak w Excelu / NumPy domyślnie) - interpolacja liniowa między obserwacjami.
 */

export const sum = (xs: ArrayLike<number>): number => {
    let s = 0;
    for (let i = 0; i < xs.length; i++) s += xs[i];
    return s;
};

export const mean = (xs: ArrayLike<number>): number => (xs.length ? sum(xs) / xs.length : NaN);

/** Wariancja z próby (n - 1) */
export function variance(xs: ArrayLike<number>): number {
    if (xs.length < 2) return NaN;
    const m = mean(xs);
    let s = 0;
    for (let i = 0; i < xs.length; i++) s += (xs[i] - m) ** 2;
    return s / (xs.length - 1);
}

export const sd = (xs: ArrayLike<number>): number => Math.sqrt(variance(xs));

export const sorted = (xs: ArrayLike<number>): Float64Array => Float64Array.from(xs).sort();

/** Kwantyl p (0..1) z posortowanej tablicy, metoda R-7 */
export function quantileSorted(s: ArrayLike<number>, p: number): number {
    if (s.length === 0) return NaN;
    const h = (s.length - 1) * Math.min(1, Math.max(0, p));
    const lo = Math.floor(h);
    const hi = Math.min(s.length - 1, lo + 1);
    return s[lo] + (h - lo) * (s[hi] - s[lo]);
}

/**
 * k-ty najmniejszy element (od 0) - quickselect (Hoare, mediana z trzech), średnio O(n) zamiast O(n log n) sortowania.
 * Przestawia elementy tablicy `a`.
 */
function selectInPlace(a: Float64Array, k: number, from = 0, to = a.length - 1): number {
    let lo = from, hi = to;
    while (hi > lo) {
        const mid = (lo + hi) >>> 1;
        // mediana z trzech jako pivot - odporna na dane już posortowane (szeregi czasowe często rosną)
        if (a[mid] < a[lo]) swap(a, mid, lo);
        if (a[hi] < a[lo]) swap(a, hi, lo);
        if (a[hi] < a[mid]) swap(a, hi, mid);
        const pivot = a[mid];
        let i = lo, j = hi;
        while (i <= j) {
            while (a[i] < pivot) i++;
            while (a[j] > pivot) j--;
            if (i <= j) swap(a, i++, j--);
        }
        if (k <= j) hi = j;
        else if (k >= i) lo = i;
        else return a[k];
    }
    return a[k];
}

function swap(a: Float64Array, i: number, j: number): void {
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
}

/** Kwantyl p (0..1), metoda R-7 - bez sortowania całej tablicy (quickselect); wynik jak quantileSorted(sorted(xs), p) */
export function quantile(xs: ArrayLike<number>, p: number): number {
    const n = xs.length;
    if (n === 0) return NaN;
    const a = Float64Array.from(xs);
    if (a.some(Number.isNaN)) return quantileSorted(a.sort(), p);
    const h = (n - 1) * Math.min(1, Math.max(0, p));
    const lo = Math.floor(h);
    const low = selectInPlace(a, lo);
    if (h === lo || lo + 1 >= n) return low;
    // po selekcji elementy za `lo` są >= a[lo] - następny w porządku to ich minimum
    let next = Infinity;
    for (let i = lo + 1; i < n; i++) if (a[i] < next) next = a[i];
    return low + (h - lo) * (next - low);
}

export const median = (xs: ArrayLike<number>): number => quantile(xs, 0.5);

/** Mediana odchyleń bezwzględnych od mediany */
export function mad(xs: ArrayLike<number>): number {
    const m = median(xs);
    return median(Array.from(xs, x => Math.abs(x - m)));
}

/** Odporne odchylenie standardowe: 1,4826 * MAD (zgodne z sd dla rozkładu normalnego) */
export const robustSd = (xs: ArrayLike<number>): number => 1.4826 * mad(xs);

export function skewness(xs: ArrayLike<number>): number {
    const n = xs.length;
    if (n < 3) return NaN;
    const m = mean(xs);
    const s = sd(xs);
    if (!(s > 0)) return 0;
    let acc = 0;
    for (let i = 0; i < n; i++) acc += ((xs[i] - m) / s) ** 3;
    return (n / ((n - 1) * (n - 2))) * acc;
}

export interface Description {
    count: number;
    mean: number;
    sd: number;
    min: number;
    p01: number;
    p05: number;
    p25: number;
    median: number;
    p75: number;
    p95: number;
    p99: number;
    max: number;
    mad: number;
    skewness: number;
}

export function describe(xs: ArrayLike<number>): Description {
    const s = sorted(xs);
    const q = (p: number) => quantileSorted(s, p);
    return {
        count: s.length,
        mean: mean(s),
        sd: sd(s),
        min: s[0] ?? NaN,
        p01: q(0.01),
        p05: q(0.05),
        p25: q(0.25),
        median: q(0.5),
        p75: q(0.75),
        p95: q(0.95),
        p99: q(0.99),
        max: s[s.length - 1] ?? NaN,
        mad: mad(s),
        skewness: skewness(s),
    };
}

export interface Histogram {
    edges: number[];
    counts: number[];
}

/** Histogram o równych przedziałach; liczba przedziałów domyślnie wg reguły Freedmana-Diaconisa (5..40) */
export function histogram(xs: ArrayLike<number>, bins?: number): Histogram {
    const s = sorted(xs);
    if (s.length === 0) return { edges: [], counts: [] };
    const min = s[0];
    const max = s[s.length - 1];
    if (min === max) return { edges: [min, max], counts: [s.length] };
    let k = bins;
    if (!k) {
        const iqr = quantileSorted(s, 0.75) - quantileSorted(s, 0.25);
        const width = iqr > 0 ? 2 * iqr / Math.cbrt(s.length) : (max - min) / 10;
        k = Math.min(40, Math.max(5, Math.ceil((max - min) / width)));
    }
    const width = (max - min) / k;
    const counts = new Array<number>(k).fill(0);
    for (const x of s) counts[Math.min(k - 1, Math.floor((x - min) / width))]++;
    return { edges: Array.from({ length: k + 1 }, (_, i) => min + i * width), counts };
}

/** Funkcja autokorelacji dla opóźnień 1..maxLag */
export function acf(xs: ArrayLike<number>, maxLag: number): number[] {
    const n = xs.length;
    const m = mean(xs);
    let denom = 0;
    for (let i = 0; i < n; i++) denom += (xs[i] - m) ** 2;
    const result: number[] = [];
    for (let lag = 1; lag <= maxLag; lag++) {
        if (lag >= n || denom === 0) {
            result.push(NaN);
            continue;
        }
        let num = 0;
        for (let i = lag; i < n; i++) num += (xs[i] - m) * (xs[i - lag] - m);
        result.push(num / denom);
    }
    return result;
}

/** Różnice kolejnych wartości (przyrosty dzień do dnia) */
export function diff(xs: ArrayLike<number>): number[] {
    const result: number[] = [];
    for (let i = 1; i < xs.length; i++) result.push(xs[i] - xs[i - 1]);
    return result;
}
