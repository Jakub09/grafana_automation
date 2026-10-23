import { createRandom } from './random';
import { median, quantileSorted } from './stats';

/**
 * Modele trendu długoterminowego. Czas t w dniach od początku historii, wartości w jednostkach danych.
 * Każdy model umie przewidzieć wartość także poza historią (prognoza).
 */
export type TrendModelName = 'linear' | 'theil-sen' | 'loess' | 'quantile';

export interface TrendModel {
    name: TrendModelName;
    label: string;
    predict(t: number): number;
    /** Przyrost na dobę w chwili t */
    slopeAt(t: number): number;
    params: Record<string, number>;
}

/** Regresja liniowa metodą najmniejszych kwadratów */
export function fitLinear(t: ArrayLike<number>, y: ArrayLike<number>): TrendModel {
    const { slope, intercept } = ols(t, y);
    return {
        name: 'linear',
        label: 'Regresja liniowa',
        predict: x => intercept + slope * x,
        slopeAt: () => slope,
        params: { slope, intercept },
    };
}

function ols(t: ArrayLike<number>, y: ArrayLike<number>, w?: ArrayLike<number>): { slope: number; intercept: number } {
    let sw = 0, st = 0, sy = 0, stt = 0, sty = 0;
    for (let i = 0; i < t.length; i++) {
        const wi = w ? w[i] : 1;
        sw += wi;
        st += wi * t[i];
        sy += wi * y[i];
        stt += wi * t[i] * t[i];
        sty += wi * t[i] * y[i];
    }
    const denom = sw * stt - st * st;
    const slope = denom !== 0 ? (sw * sty - st * sy) / denom : 0;
    return { slope, intercept: (sy - slope * st) / (sw || 1) };
}

/**
 * Estymator Theila-Sena: mediana nachyleń wszystkich par punktów - odporny na wartości odstające
 * (do ok. 29% punktów może być dowolnie złych). Przy dużej liczbie punktów - losowa próbka par (z ziarnem).
 */
export function fitTheilSen(t: ArrayLike<number>, y: ArrayLike<number>, maxPairs = 100_000): TrendModel {
    const n = t.length;
    const totalPairs = (n * (n - 1)) / 2;
    // dla długich historii losowa próbka par: mediana ze 100 tys. nachyleń praktycznie nie różni się od pełnej
    const slopes = new Float64Array(Math.min(totalPairs, maxPairs));
    let count = 0;
    if (totalPairs <= maxPairs) {
        for (let i = 0; i < n; i++) {
            for (let j = i + 1; j < n; j++) if (t[j] !== t[i]) slopes[count++] = (y[j] - y[i]) / (t[j] - t[i]);
        }
    } else {
        const rng = createRandom(n);
        for (let attempts = 0; count < maxPairs && attempts < 4 * maxPairs; attempts++) {
            const i = rng.int(n);
            const j = rng.int(n);
            if (t[j] !== t[i]) slopes[count++] = (y[j] - y[i]) / (t[j] - t[i]);
        }
    }
    const slope = count ? median(slopes.subarray(0, count)) : 0;
    const intercept = median(Array.from({ length: n }, (_, i) => y[i] - slope * t[i]));
    return {
        name: 'theil-sen',
        label: 'Theil-Sen (odporna)',
        predict: x => intercept + slope * x,
        slopeAt: () => slope,
        params: { slope, intercept },
    };
}

/**
 * LOESS: lokalna regresja liniowa z wagami trikubicznymi; span - ułamek punktów w oknie.
 * Śledzi zmiany tempa wzrostu; poza historią przedłużany liniowo nachyleniem z końca danych.
 */
export function fitLoess(t: ArrayLike<number>, y: ArrayLike<number>, span = 0.3): TrendModel {
    const n = t.length;
    const k = Math.max(3, Math.min(n, Math.round(span * n)));
    const local = (x: number): { value: number; slope: number } => {
        // najbliższe k punktów (t posortowane) - okno przesuwane od pozycji x
        let lo = lowerBound(t, x) - Math.floor(k / 2);
        lo = Math.max(0, Math.min(n - k, lo));
        let hi = lo + k - 1;
        while (hi + 1 < n && Math.abs(t[hi + 1] - x) < Math.abs(x - t[lo])) { lo++; hi++; }
        while (lo > 0 && Math.abs(x - t[lo - 1]) < Math.abs(t[hi] - x)) { lo--; hi--; }
        const h = Math.max(Math.abs(x - t[lo]), Math.abs(t[hi] - x)) * 1.000001 || 1;
        const tt: number[] = [], yy: number[] = [], ww: number[] = [];
        for (let i = lo; i <= hi; i++) {
            const u = Math.abs(t[i] - x) / h;
            tt.push(t[i] - x);
            yy.push(y[i]);
            ww.push((1 - u ** 3) ** 3);
        }
        const { slope, intercept } = ols(tt, yy, ww);
        return { value: intercept, slope };
    };
    const tLast = t[n - 1];
    const end = local(tLast);
    // dopasowanie w punkcie liczone raz - reszty, błędy dopasowania i wykres pytają o te same dni
    const memo = new Map<number, { value: number; slope: number }>();
    const at = (x: number) => {
        let r = memo.get(x);
        if (!r) memo.set(x, (r = local(x)));
        return r;
    };
    return {
        name: 'loess',
        label: `LOESS (okno ${Math.round(span * 100)}%)`,
        predict: x => (x <= tLast ? at(x).value : end.value + end.slope * (x - tLast)),
        slopeAt: x => (x <= tLast ? at(x).slope : end.slope),
        params: { span, endSlope: end.slope, endValue: end.value },
    };
}

function lowerBound(t: ArrayLike<number>, x: number): number {
    let lo = 0, hi = t.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (t[mid] < x) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/**
 * Regresja kwantylowa (liniowa) dla kwantyla tau, np. 0,95 - linia, poniżej której leży 95% obserwacji
 * w danym czasie. Iteracyjnie ważone najmniejsze kwadraty (IRLS).
 */
export function fitQuantile(t: ArrayLike<number>, y: ArrayLike<number>, tau = 0.95, iterations = 200): TrendModel {
    let { slope, intercept } = ols(t, y);
    const n = t.length;
    const w = new Float64Array(n);
    const scale = Math.max(1e-9, quantileSorted(Float64Array.from(y).sort(), 0.75) - quantileSorted(Float64Array.from(y).sort(), 0.25)) * 1e-6;
    for (let it = 0; it < iterations; it++) {
        for (let i = 0; i < n; i++) {
            const r = y[i] - (intercept + slope * t[i]);
            w[i] = (r >= 0 ? tau : 1 - tau) / Math.max(Math.abs(r), scale);
        }
        const next = ols(t, y, w);
        const converged = Math.abs(next.slope - slope) < 1e-12 && Math.abs(next.intercept - intercept) < 1e-9;
        slope = next.slope;
        intercept = next.intercept;
        if (converged) break;
    }
    return {
        name: 'quantile',
        label: `Regresja kwantylowa (P${Math.round(tau * 100)})`,
        predict: x => intercept + slope * x,
        slopeAt: () => slope,
        params: { slope, intercept, tau },
    };
}

export function fitTrend(name: TrendModelName, t: ArrayLike<number>, y: ArrayLike<number>, options: { span?: number; tau?: number } = {}): TrendModel {
    switch (name) {
        case 'linear': return fitLinear(t, y);
        case 'theil-sen': return fitTheilSen(t, y);
        case 'loess': return fitLoess(t, y, options.span);
        case 'quantile': return fitQuantile(t, y, options.tau);
    }
}

/** Dopasowanie w próbie: MAE i RMSE reszt */
export function fitErrors(model: TrendModel, t: ArrayLike<number>, y: ArrayLike<number>): { mae: number; rmse: number } {
    let a = 0, s = 0;
    for (let i = 0; i < t.length; i++) {
        const r = y[i] - model.predict(t[i]);
        a += Math.abs(r);
        s += r * r;
    }
    return { mae: a / t.length, rmse: Math.sqrt(s / t.length) };
}
