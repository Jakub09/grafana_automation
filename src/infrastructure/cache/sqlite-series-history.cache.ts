import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { CachedSeries, SeriesHistoryCache, SeriesHistoryEntry } from '../../application/reporting/series-history';
import { loadSqlite } from '../sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS series_history (
    key TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    range_from INTEGER NOT NULL,
    range_to INTEGER NOT NULL,
    full_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    data TEXT NOT NULL
);
`;

/** Zapis serii: czasy jako różnice od poprzedniego punktu (dane dzienne - same "86400000"), wartości osobno */
interface StoredSeries {
    l: string;
    t: number[];
    v: number[];
}

const encode = (series: CachedSeries[]): string => JSON.stringify(series.map(s => {
    let prev = 0;
    return { l: s.label, t: s.points.map(p => { const d = p.timestamp - prev; prev = p.timestamp; return d; }), v: s.points.map(p => p.value) };
}));

const decode = (data: string): CachedSeries[] => (JSON.parse(data) as StoredSeries[]).map(s => {
    let t = 0;
    return { label: s.l, points: s.t.map((d, i) => ({ timestamp: (t += d), value: s.v[i] })) };
});

/** Pamięć podręczna historii serii w pliku SQLite (REPORT_CACHE_PATH); ":memory:" - testy */
export class SqliteSeriesHistoryCache implements SeriesHistoryCache {
    private readonly db: DatabaseSync;

    constructor(readonly filePath: string) {
        if (filePath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
        const { DatabaseSync } = loadSqlite();
        this.db = new DatabaseSync(filePath);
        this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
        this.db.exec(SCHEMA);
    }

    public get(key: string): SeriesHistoryEntry | null {
        const row = this.db.prepare('SELECT range_from, range_to, full_at, data FROM series_history WHERE key = ?').get(key) as
            { range_from: number; range_to: number; full_at: number; data: string } | undefined;
        if (!row) return null;
        return { from: Number(row.range_from), to: Number(row.range_to), fullAt: Number(row.full_at), series: decode(row.data) };
    }

    public put(key: string, entry: SeriesHistoryEntry, description: string): void {
        this.db.prepare(
            `INSERT INTO series_history (key, description, range_from, range_to, full_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET description = excluded.description, range_from = excluded.range_from,
               range_to = excluded.range_to, full_at = excluded.full_at, updated_at = excluded.updated_at, data = excluded.data`,
        ).run(key, description, entry.from, entry.to, entry.fullAt, Date.now(), encode(entry.series));
    }

    public close(): void {
        this.db.close();
    }
}
