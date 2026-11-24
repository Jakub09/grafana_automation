export type Units = 'none' | 'B' | 'KB' | 'MB' | 'GB' | 'TB' | 'PB';

// Mnożnik przeliczający jednostkę na GB
export const UNIT_DIVIDERS: Record<Units, number> = {
    none: 1,
    B: 1 / Math.pow(1024, 3),
    KB: 1 / Math.pow(1024, 2),
    MB: 1 / 1024,
    GB: 1,
    TB: 1024,
    PB: Math.pow(1024, 2),
};

const BYTE_LADDER: Units[] = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/**
 * Jednostka bazowa danych na podstawie jednostki panelu Grafany: rozmiary (decgbytes, bytes, decmbytes...)
 * i przepływy (Bps, MBs...) - te same stopnie B -> KB -> MB -> GB -> TB -> PB.
 */
export function baseUnitsFromGrafana(unit?: string): Units {
    const u = (unit ?? '').toLowerCase();
    if (u.includes('pbytes') || u === 'pbs') return 'PB';
    if (u.includes('tbytes') || u === 'tbs') return 'TB';
    if (u.includes('gbytes') || u === 'gbs') return 'GB';
    if (u.includes('mbytes') || u === 'mbs') return 'MB';
    if (u.includes('kbytes') || u === 'kbs') return 'KB';
    if (u === 'bytes' || u === 'decbytes' || u === 'bps' || u === 'binbps' || u === 'decbps') return 'B';
    return 'none';
}

/** Przepływ (na sekundę): Bps, KBs, MBs... - wartości z dopiskiem "/s" */
export const isRateUnit = (unit?: string): boolean => /^(bps|binbps|decbps|[kmgtp]bs)$/i.test(unit ?? '');

/**
 * Czytelna jednostka dla największej wartości wyrażonej w jednostce bazowej: najwyższy stopień, w którym wartość >= 1,
 * ale nie niższy niż bazowa (dane w GB pokazywane od GB w górę, w bajtach - od B).
 */
export function displayUnitsFor(base: Units, maxValue: number): Units {
    if (base === 'none') return 'none';
    const maxGb = maxValue * UNIT_DIVIDERS[base];
    let chosen: Units = base;
    for (const u of BYTE_LADDER.slice(BYTE_LADDER.indexOf(base))) {
        if (maxGb / UNIT_DIVIDERS[u] >= 1) chosen = u;
    }
    return chosen;
}

const formatNumber = (value: number) =>
    value.toLocaleString('pl-PL', { maximumFractionDigits: Math.abs(value) >= 100 ? 0 : 2 });

/** Jednostki bez skalowania - liczba z dopiskiem (jak w Grafanie) */
const SUFFIXES: Record<string, string> = {
    ms: ' ms', s: ' s', ns: ' ns', ops: ' op/s', reqps: ' req/s', rps: ' odczytów/s', wps: ' zapisów/s',
};

/** Opis jednostki do osi i nagłówków tabel (np. "ms", "op/s"), pusty dla liczb bez jednostki */
export function unitLabel(grafanaUnit?: string): string {
    return SUFFIXES[grafanaUnit ?? '']?.trim() ?? '';
}

/** Wartość z jednostką do wyświetlenia, np. "1,82 TB", "93,5%", "312 MB/s", "4,2 ms" */
export function formatValue(value: number, grafanaUnit?: string): string {
    const base = baseUnitsFromGrafana(grafanaUnit);
    if (base !== 'none') {
        const units = displayUnitsFor(base, Math.abs(value));
        return `${formatNumber((value * UNIT_DIVIDERS[base]) / UNIT_DIVIDERS[units])} ${units}${isRateUnit(grafanaUnit) ? '/s' : ''}`;
    }
    if (grafanaUnit === 'percent') return `${formatNumber(value)}%`;
    if (grafanaUnit === 'percentunit') return `${formatNumber(value * 100)}%`;
    const suffix = SUFFIXES[grafanaUnit ?? ''];
    return suffix ? `${formatNumber(value)}${suffix}` : formatNumber(value);
}
