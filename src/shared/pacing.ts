/**
 * Rozkładanie pracy w czasie: ograniczenie równoległości i tempa (zapytania do bazy) oraz udziału CPU (obliczenia).
 */

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Najwyżej `maxConcurrent` zadań naraz, a kolejne starty co najmniej `minIntervalMs` od poprzedniego.
 * Kolejność FIFO - żadne zadanie nie czeka w nieskończoność.
 */
export class RateLimiter {
    private active = 0;
    private lastStart = 0;
    private readonly waiting: (() => void)[] = [];

    constructor(readonly maxConcurrent: number, readonly minIntervalMs = 0) {
        if (!(maxConcurrent >= 1)) throw new Error('RateLimiter: maxConcurrent musi być >= 1');
    }

    /** Liczba zadań czekających na swoją kolej */
    public get queued(): number {
        return this.waiting.length;
    }

    public async run<T>(task: () => Promise<T>): Promise<T> {
        await this.acquire();
        try {
            return await task();
        } finally {
            this.release();
        }
    }

    private async acquire(): Promise<void> {
        if (this.active >= this.maxConcurrent || this.waiting.length > 0) {
            await new Promise<void>(resolve => this.waiting.push(resolve));
        } else {
            this.active++;
        }
        // odstęp między startami (sloty zajmowane po kolei, więc wystarczy znacznik ostatniego startu)
        if (this.minIntervalMs > 0) {
            const start = Math.max(Date.now(), this.lastStart + this.minIntervalMs);
            this.lastStart = start;
            const wait = start - Date.now();
            if (wait > 0) await sleep(wait);
        }
    }

    private release(): void {
        const next = this.waiting.shift();
        if (next) next(); // slot przechodzi na następne zadanie, `active` bez zmian
        else this.active--;
    }
}

/**
 * Limit udziału CPU: po każdej porcji pracy przerwa proporcjonalna do zużytego w niej czasu procesora
 * (nie czasu zegarowego - czekanie na InfluxDB się nie liczy).
 * limitPercent 50 = przerwa tak długa jak obliczenia (proces liczy średnio połowę czasu jednego rdzenia).
 * Zawsze oddaje pętlę zdarzeń - serwer obsługuje w tym czasie webhooki i API.
 */
export class CpuPacer {
    private sliceStart = process.cpuUsage();
    /** Łączny czas przerw (ms) - do logu */
    public pausedMs = 0;

    constructor(readonly limitPercent = 100) {
        if (!(limitPercent > 0 && limitPercent <= 100)) throw new Error('CpuPacer: limitPercent musi być w zakresie 1-100');
    }

    /** Wywoływane między porcjami pracy (np. po każdej serii prognozy, każdym wykresie) */
    public async pace(): Promise<void> {
        const used = process.cpuUsage(this.sliceStart);
        const worked = (used.user + used.system) / 1000;
        const pause = this.limitPercent >= 100 ? 0 : worked * (100 / this.limitPercent - 1);
        if (pause >= 1) {
            this.pausedMs += pause;
            await sleep(pause);
        } else {
            await new Promise(resolve => setImmediate(resolve));
        }
        this.sliceStart = process.cpuUsage();
    }
}
