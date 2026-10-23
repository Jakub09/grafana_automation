import { Random } from './random';
import { mean, quantileSorted, sorted } from './stats';

/**
 * Teoria wartości ekstremalnych: Peaks Over Threshold (POT) z uogólnionym rozkładem Pareto (GPD).
 * Nadwyżki ponad wysoki próg u mają w przybliżeniu rozkład GPD(ξ, σ):
 *   F(x) = 1 - (1 + ξx/σ)^(-1/ξ)   (ξ = 0: rozkład wykładniczy).
 * ξ > 0 - ciężki ogon (możliwe bardzo duże skoki), ξ < 0 - ogon ograniczony z góry.
 */
export interface GpdFit {
    xi: number;
    sigma: number;
    /** mle - największa wiarygodność; pwm - metoda momentów ważonych (gdy MLE nie zbiegnie) */
    method: 'mle' | 'pwm';
    n: number;
    negLogLikelihood: number;
}

export function gpdNegLogLikelihood(excesses: ArrayLike<number>, xi: number, sigma: number): number {
    if (!(sigma > 0)) return Infinity;
    let nll = excesses.length * Math.log(sigma);
    for (let i = 0; i < excesses.length; i++) {
        const z = excesses[i] / sigma;
        if (Math.abs(xi) < 1e-9) {
            nll += z;
        } else {
            const a = 1 + xi * z;
            if (a <= 0) return Infinity;
            nll += (1 + 1 / xi) * Math.log(a);
        }
    }
    return nll;
}

/** Estymatory PWM (Hosking & Wallis) - punkt startowy MLE i wynik awaryjny */
export function gpdPwm(excesses: ArrayLike<number>): { xi: number; sigma: number } {
    const s = sorted(excesses);
    const n = s.length;
    const b0 = mean(s);
    let b1 = 0;
    for (let i = 0; i < n; i++) b1 += ((n - 1 - i) / (n - 1)) * s[i];
    b1 /= n;
    // parametryzacja Hoskinga: k = -ξ
    const k = b0 / (b0 - 2 * b1) - 2;
    const sigma = (2 * b0 * b1) / (b0 - 2 * b1);
    return { xi: -k, sigma: Math.max(sigma, 1e-12) };
}

/** Dopasowanie GPD do nadwyżek nad progiem: MLE (Nelder-Mead), start z PWM */
export function fitGpd(excesses: ArrayLike<number>): GpdFit {
    const n = excesses.length;
    const start = gpdPwm(excesses);
    const objective = ([xi, logSigma]: number[]) => gpdNegLogLikelihood(excesses, xi, Math.exp(logSigma));
    const startPoint = [Math.max(-0.45, Math.min(0.9, start.xi)), Math.log(start.sigma)];
    const result = nelderMead(objective, startPoint, { step: [0.1, 0.2], iterations: 2000 });
    const [xi, logSigma] = result.x;
    if (Number.isFinite(result.fx) && xi > -1 && xi < 1.5) {
        return { xi, sigma: Math.exp(logSigma), method: 'mle', n, negLogLikelihood: result.fx };
    }
    // ξ < -1: rozkład o dziwnym kształcie (gęstość rośnie ku końcowi) - ograniczamy do jednostajnego do największej nadwyżki
    let max = 0;
    for (let i = 0; i < n; i++) max = Math.max(max, excesses[i]);
    const fallback = start.xi < -1 ? { xi: -1, sigma: max } : start;
    return { ...fallback, method: 'pwm', n, negLogLikelihood: gpdNegLogLikelihood(excesses, fallback.xi, fallback.sigma) };
}

/** Kwantyl rozkładu GPD (nadwyżka nad progiem) */
export function gpdQuantile(p: number, xi: number, sigma: number): number {
    if (Math.abs(xi) < 1e-9) return -sigma * Math.log(1 - p);
    return (sigma / xi) * ((1 - p) ** -xi - 1);
}

export const sampleGpd = (rng: Random, xi: number, sigma: number): number => gpdQuantile(rng.next(), xi, sigma);

/**
 * Deklasteryzacja metodą przebiegów: przekroczenia oddzielone mniej niż `runLength` punktami tworzą jedno
 * zdarzenie (reprezentuje je maksimum) - ekstrema z jednego epizodu nie są liczone jako niezależne.
 */
export function declusterRuns(values: ArrayLike<number>, threshold: number, runLength: number): number[] {
    const clusters: number[] = [];
    let current = -1;
    let gap = Infinity;
    for (let i = 0; i < values.length; i++) {
        if (values[i] > threshold) {
            if (current >= 0 && gap < runLength) {
                if (values[i] > values[current]) current = i;
            } else {
                if (current >= 0) clusters.push(current);
                current = i;
            }
            gap = 0;
        } else {
            gap++;
        }
    }
    if (current >= 0) clusters.push(current);
    return clusters;
}

export interface PotResult {
    threshold: number;
    /** Odsetek wartości poniżej progu */
    thresholdQuantile: number;
    /** Największa zaobserwowana nadwyżka nad progiem */
    maxExcess: number;
    /** Indeksy maksimów klastrów (zdarzeń ekstremalnych) */
    events: number[];
    /** Liczba zdarzeń na dobę */
    rate: number;
    fit: GpdFit;
}

/**
 * POT: próg = max(kwantyl `thresholdQuantile`, mediana + minSigmas · odporne sd) - zawsze ponad typową zmiennością,
 * także gdy skoki zdarzają się rzadziej niż (1 - kwantyl) dni; deklasteryzacja, dopasowanie GPD do nadwyżek.
 */
export function peaksOverThreshold(values: ArrayLike<number>, thresholdQuantile: number, runLength: number, minSigmas = 0): PotResult | null {
    const s = sorted(values);
    const med = quantileSorted(s, 0.5);
    const robust = 1.4826 * quantileSorted(sorted(Array.from(s, v => Math.abs(v - med))), 0.5);
    const threshold = Math.max(quantileSorted(s, thresholdQuantile), med + minSigmas * robust);
    const events = declusterRuns(values, threshold, runLength);
    if (events.length < 10) return null;
    const excesses = events.map(i => values[i] - threshold);
    let below = 0;
    for (const v of s) if (v <= threshold) below++;
    return {
        threshold, thresholdQuantile: below / s.length, maxExcess: Math.max(...excesses),
        events, rate: events.length / values.length, fit: fitGpd(excesses),
    };
}

export interface ThresholdDiagnostic {
    quantile: number;
    threshold: number;
    events: number;
    meanExcess: number;
    xi: number | null;
    sigma: number | null;
}

/**
 * Dobór progu: dla kilku kwantyli liczba zdarzeń, średnia nadwyżka (wykres średniej nadwyżki) i parametry GPD.
 * Dobry próg: ξ stabilne dla wyższych progów, a zdarzeń wciąż kilkadziesiąt.
 */
export function thresholdDiagnostics(values: ArrayLike<number>, quantiles: number[], runLength: number): ThresholdDiagnostic[] {
    const s = sorted(values);
    return quantiles.map(q => {
        const threshold = quantileSorted(s, q);
        const events = declusterRuns(values, threshold, runLength);
        const excesses = events.map(i => values[i] - threshold);
        const fit = events.length >= 10 ? fitGpd(excesses) : null;
        return { quantile: q, threshold, events: events.length, meanExcess: mean(excesses), xi: fit?.xi ?? null, sigma: fit?.sigma ?? null };
    });
}

/**
 * Poziom zwrotu: wartość przekraczana średnio raz na `periodDays` dni (np. raz na 5 lat),
 * przy częstości zdarzeń `rate` na dobę.
 */
export function returnLevel(pot: Pick<PotResult, 'threshold' | 'rate' | 'fit'>, periodDays: number): number {
    const m = periodDays * pot.rate; // oczekiwana liczba zdarzeń w okresie
    if (m <= 1) return pot.threshold;
    return pot.threshold + gpdQuantile(1 - 1 / m, pot.fit.xi, pot.fit.sigma);
}

/** Minimalizacja Nelder-Mead (simpleks) - bez pochodnych, wystarczająca dla 2 parametrów */
export function nelderMead(
    f: (x: number[]) => number, x0: number[], options: { step?: number[]; iterations?: number; tolerance?: number } = {},
): { x: number[]; fx: number } {
    const dim = x0.length;
    const step = options.step ?? x0.map(() => 0.1);
    const tolerance = options.tolerance ?? 1e-10;
    let simplex = [x0, ...x0.map((_, i) => x0.map((v, j) => (i === j ? v + step[i] : v)))].map(x => ({ x, fx: f(x) }));
    for (let it = 0; it < (options.iterations ?? 1000); it++) {
        simplex.sort((a, b) => a.fx - b.fx);
        const best = simplex[0], worst = simplex[dim], second = simplex[dim - 1];
        if (Math.abs(worst.fx - best.fx) < tolerance && Number.isFinite(best.fx)) break;
        const centroid = x0.map((_, j) => simplex.slice(0, dim).reduce((s, p) => s + p.x[j], 0) / dim);
        const point = (t: number) => centroid.map((c, j) => c + t * (worst.x[j] - c));
        const reflected = point(-1);
        const fr = f(reflected);
        if (fr < best.fx) {
            const expanded = point(-2);
            const fe = f(expanded);
            simplex[dim] = fe < fr ? { x: expanded, fx: fe } : { x: reflected, fx: fr };
        } else if (fr < second.fx) {
            simplex[dim] = { x: reflected, fx: fr };
        } else {
            const contracted = point(fr < worst.fx ? -0.5 : 0.5);
            const fc = f(contracted);
            if (fc < Math.min(fr, worst.fx)) {
                simplex[dim] = { x: contracted, fx: fc };
            } else {
                simplex = simplex.map((p, i) => (i === 0 ? p : (() => {
                    const x = p.x.map((v, j) => best.x[j] + 0.5 * (v - best.x[j]));
                    return { x, fx: f(x) };
                })()));
            }
        }
    }
    simplex.sort((a, b) => a.fx - b.fx);
    return simplex[0];
}
