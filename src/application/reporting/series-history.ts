import { DataPoint } from '../../domain/metrics/time-series';
import { TimeRange } from '../../domain/shared/time-range';

/**
 * Pamięć podręczna długiej historii dziennej (np. 5 lat do prognozy). Dane dzienne się nie zmieniają,
 * więc kolejne raporty pobierają z InfluxDB tylko ostatnie dni, a resztę biorą z pliku.
 */
export interface CachedSeries {
    label: string;
    points: DataPoint[];
}

export interface SeriesHistoryEntry {
    /** Zakres, który pokrywają zapisane serie (ms) */
    from: number;
    to: number;
    /** Ostatnie pełne pobranie (ms) */
    fullAt: number;
    series: CachedSeries[];
}

export interface SeriesHistoryCache {
    get(key: string): SeriesHistoryEntry | null;
    /** `description` - czytelny opis klucza (raport / prognoza), do diagnostyki pliku */
    put(key: string, entry: SeriesHistoryEntry, description: string): void;
}

export interface HistoryLoadOptions {
    /** Ile ostatnich dni zawsze pobierać ponownie */
    refreshDays: number;
    /** Co ile dni pobrać całość od nowa */
    fullRefreshDays: number;
    now?: number;
}

export interface HistoryLoadResult {
    series: CachedSeries[];
    /** full - cała historia z bazy; incremental - tylko końcówka; zakres faktycznie pobrany */
    mode: 'full' | 'incremental';
    fetched: { from: number; to: number };
}

const DAY_MS = 86_400_000;
const startOfDay = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;

/**
 * Pobiera historię z użyciem pamięci podręcznej: przy trafieniu tylko od (koniec zapisu - refreshDays),
 * dni wcześniejsze z zapisu. Całość od nowa, gdy zapis nie obejmuje początku zakresu albo jest starszy niż fullRefreshDays.
 */
export async function loadHistory(
    cache: SeriesHistoryCache,
    key: string,
    description: string,
    range: TimeRange,
    fetch: (range: TimeRange) => Promise<CachedSeries[]>,
    options: HistoryLoadOptions,
): Promise<HistoryLoadResult> {
    const now = options.now ?? Date.now();
    const from = range.from.getTime();
    const to = range.to.getTime();
    const entry = cache.get(key);
    const incremental = entry !== null
        && entry.from <= from
        && entry.to > from
        && now - entry.fullAt < options.fullRefreshDays * DAY_MS;

    // od początku dnia - kubełki GROUP BY time(1d) zaczynają się o północy UTC, pierwszy pobrany dzień jest pełny
    const fetchFrom = incremental ? Math.max(from, startOfDay(entry.to - options.refreshDays * DAY_MS)) : from;
    const fresh = await fetch(TimeRange.of(new Date(fetchFrom), range.to));

    let series: CachedSeries[];
    if (incremental) {
        const byLabel = new Map(fresh.map(s => [s.label, s.points]));
        // serie z zapisu (także te, które w ostatnich dniach nie mają danych) + nowe serie
        series = entry.series.map(s => ({
            label: s.label,
            points: [...s.points.filter(p => p.timestamp >= from && p.timestamp < fetchFrom), ...(byLabel.get(s.label) ?? [])],
        }));
        const known = new Set(entry.series.map(s => s.label));
        series.push(...fresh.filter(s => !known.has(s.label)));
        // seria bez punktów w zakresie (przestała raportować dawno) - jak przy pełnym pobraniu, nie ma jej w wyniku
        series = series.filter(s => s.points.length > 0);
    } else {
        series = fresh;
    }
    cache.put(key, { from, to, fullAt: incremental ? entry.fullAt : now, series }, description);
    return { series, mode: incremental ? 'incremental' : 'full', fetched: { from: fetchFrom, to } };
}
