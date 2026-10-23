/**
 * Generator liczb losowych z ziarnem (mulberry32) - symulacje i bootstrap dają powtarzalne wyniki:
 * ten sam raport z tymi samymi danymi i ziarnem daje te same liczby.
 */
export interface Random {
    /** Liczba z [0, 1) */
    next(): number;
    /** Liczba całkowita z [0, n) */
    int(n: number): number;
    /** Rozkład normalny N(0, 1) (Box-Muller) */
    normal(): number;
}

export function createRandom(seed = 12345): Random {
    let state = seed >>> 0;
    let spare: number | null = null;
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
        next,
        int: n => Math.floor(next() * n),
        normal: () => {
            if (spare !== null) {
                const value = spare;
                spare = null;
                return value;
            }
            let u = 0;
            while (u === 0) u = next();
            const v = next();
            const r = Math.sqrt(-2 * Math.log(u));
            spare = r * Math.sin(2 * Math.PI * v);
            return r * Math.cos(2 * Math.PI * v);
        },
    };
}

/**
 * Bootstrap blokowy (moving block bootstrap): nowa seria długości n sklejona z losowych bloków
 * kolejnych obserwacji - zachowuje zależność między sąsiednimi dniami (zwykły bootstrap by ją zgubił).
 */
export function blockBootstrap(xs: ArrayLike<number>, n: number, blockLength: number, rng: Random): Float64Array {
    const result = new Float64Array(n);
    const L = Math.max(1, Math.min(blockLength, xs.length));
    let i = 0;
    while (i < n) {
        const start = rng.int(xs.length - L + 1);
        for (let j = 0; j < L && i < n; j++) result[i++] = xs[start + j];
    }
    return result;
}

/** Długość bloku bootstrapu: ok. n^(1/3), co najmniej 2 (reguła praktyczna dla szeregów zależnych) */
export const defaultBlockLength = (n: number) => Math.max(2, Math.round(Math.cbrt(n)));
