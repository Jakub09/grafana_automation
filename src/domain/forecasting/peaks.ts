/**
 * Detekcja szczytów (jak scipy.signal.find_peaks): lokalne maksima, ich istotność (prominence)
 * i minimalny odstęp między zdarzeniami - odróżnia duże zdarzenia od codziennych wahań.
 */
export interface Peak {
    index: number;
    value: number;
    /** Wysokość szczytu ponad wyższą z dwóch "podstaw" po bokach */
    prominence: number;
    leftBase: number;
    rightBase: number;
}

export interface PeakOptions {
    /** Minimalna istotność (w jednostkach danych) */
    prominence?: number;
    /** Minimalny odstęp między szczytami (w punktach); przy kolizji zostaje wyższy */
    distance?: number;
    /** Maksymalna liczba zwracanych szczytów (najbardziej istotne) */
    limit?: number;
}

export function findPeaks(values: ArrayLike<number>, options: PeakOptions = {}): Peak[] {
    const n = values.length;
    const candidates: number[] = [];
    // lokalne maksima; płaskie szczyty - środek plateau
    for (let i = 1; i < n - 1; i++) {
        if (values[i] > values[i - 1]) {
            let j = i;
            while (j + 1 < n && values[j + 1] === values[i]) j++;
            if (j + 1 < n && values[j + 1] < values[i]) candidates.push(Math.floor((i + j) / 2));
            i = j;
        }
    }

    let peaks: Peak[] = candidates.map(index => {
        const value = values[index];
        // podstawa lewa: minimum między szczytem a najbliższym wyższym punktem po lewej (albo początkiem)
        let leftMin = value, i = index - 1;
        while (i >= 0 && values[i] <= value) { leftMin = Math.min(leftMin, values[i]); i--; }
        let rightMin = value, j = index + 1;
        while (j < n && values[j] <= value) { rightMin = Math.min(rightMin, values[j]); j++; }
        const base = Math.max(leftMin, rightMin);
        return { index, value, prominence: value - base, leftBase: leftMin, rightBase: rightMin };
    });

    if (options.prominence !== undefined) peaks = peaks.filter(p => p.prominence >= options.prominence!);
    if (options.distance && options.distance > 1) {
        const kept: Peak[] = [];
        for (const p of [...peaks].sort((a, b) => b.value - a.value)) {
            if (kept.every(k => Math.abs(k.index - p.index) >= options.distance!)) kept.push(p);
        }
        peaks = kept.sort((a, b) => a.index - b.index);
    }
    if (options.limit !== undefined) {
        peaks = [...peaks].sort((a, b) => b.prominence - a.prominence).slice(0, options.limit).sort((a, b) => a.index - b.index);
    }
    return peaks;
}
