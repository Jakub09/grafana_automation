import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { ChartService } from '../../src/application/charting/chart.service';
import { ReportService } from '../../src/application/reporting/report.service';
import { loadHistory } from '../../src/application/reporting/series-history';
import { createRandom } from '../../src/domain/forecasting/random';
import { quantile, quantileSorted, sorted } from '../../src/domain/forecasting/stats';
import { MeasurementSchema, MetricsRepository } from '../../src/domain/metrics/metrics.repository';
import { TimeSeries } from '../../src/domain/metrics/time-series';
import { ReportDefinition } from '../../src/domain/reporting/report-definition';
import { TimeRange } from '../../src/domain/shared/time-range';
import { SqliteSeriesHistoryCache } from '../../src/infrastructure/cache/sqlite-series-history.cache';
import { logger } from '../../src/shared/logger';
import { CpuPacer, RateLimiter, sleep } from '../../src/shared/pacing';
import { FakeMail, FakeRenderer, FakeReportWriter, InMemoryDashboards, StaticTemplates } from './fakes';

logger.initialize({ consoleLevel: 'error' });

const DAY = 86_400_000;

test('Kwantyl przez quickselect = kwantyl z posortowanej tablicy (R-7), także dla powtórzeń i danych posortowanych', () => {
    const rng = createRandom(3);
    for (let k = 0; k < 3000; k++) {
        const n = 1 + rng.int(80);
        const xs = Array.from({ length: n }, (_, i) => (k % 3 === 0 ? rng.int(4) : k % 3 === 1 ? i : rng.normal() * 10));
        for (const p of [0, 0.05, 0.5, 0.95, 1, rng.next()]) {
            assert.ok(Math.abs(quantile(xs, p) - quantileSorted(sorted(xs), p)) < 1e-9);
        }
    }
    const input = [5, 1, 4];
    quantile(input, 0.5);
    assert.deepEqual(input, [5, 1, 4], 'tablica wejściowa nie jest zmieniana');
});

test('RateLimiter: najwyżej N zadań naraz, odstęp między startami, kolejność FIFO', async () => {
    const limiter = new RateLimiter(2, 20);
    let active = 0, maxActive = 0;
    const starts: number[] = [];
    const order: number[] = [];
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 6 }, (_, i) => limiter.run(async () => {
        starts.push(Date.now() - t0);
        order.push(i);
        maxActive = Math.max(maxActive, ++active);
        await sleep(50);
        active--;
    })));
    assert.equal(maxActive, 2);
    assert.deepEqual(order, [0, 1, 2, 3, 4, 5]);
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 18, `odstęp ${starts[i] - starts[i - 1]} ms`);
    // błąd zadania zwalnia miejsce
    await assert.rejects(limiter.run(async () => { throw new Error('x'); }));
    assert.equal(await limiter.run(async () => 'ok'), 'ok');
});

test('CpuPacer: przy limicie 50% przerwa ≈ czas obliczeń; czekanie (I/O) nie jest liczone', async () => {
    // obliczenia mierzone czasem CPU (przy równoległych testach czas zegarowy byłby dłuższy niż zużyty CPU)
    const busy = (ms: number) => {
        const start = process.cpuUsage();
        while (true) {
            const used = process.cpuUsage(start);
            if ((used.user + used.system) / 1000 >= ms) break;
        }
    };
    const pacer = new CpuPacer(50);
    await pacer.pace();
    pacer.pausedMs = 0;
    busy(40);
    await pacer.pace();
    assert.ok(pacer.pausedMs >= 38 && pacer.pausedMs < 80, `przerwa ${pacer.pausedMs} ms`);
    pacer.pausedMs = 0;
    await sleep(40); // czekanie bez CPU
    await pacer.pace();
    assert.ok(pacer.pausedMs < 15, `przerwa po czekaniu ${pacer.pausedMs} ms`);
    const free = new CpuPacer(100);
    busy(20);
    await free.pace();
    assert.equal(free.pausedMs, 0);
});

/** Dane dzienne zależne tylko od czasu - pobranie częściowe + zapis = pobranie całości */
const valueAt = (label: string, t: number) => (label === 'SG1' ? 1000 : 50) + (t / DAY) % 97;
const fakeFetch = (labels: string[], calls: { from: number; to: number }[]) => async (r: TimeRange) => {
    calls.push({ from: r.from.getTime(), to: r.to.getTime() });
    return labels.map(label => {
        const points = [];
        for (let t = Math.ceil(r.from.getTime() / DAY) * DAY; t <= r.to.getTime(); t += DAY) points.push({ timestamp: t, value: valueAt(label, t) });
        return { label, points };
    });
};

test('Historia z pamięci podręcznej: pierwsze pobranie całe, potem tylko ostatnie dni; wynik = pełne pobranie; okresowo całość', async () => {
    const cache = new SqliteSeriesHistoryCache(':memory:');
    const opts = { refreshDays: 7, fullRefreshDays: 30 };
    const now0 = Date.UTC(2026, 9, 20, 6, 0);
    const range = (now: number, years = 5) => TimeRange.of(new Date(now - years * 365 * DAY), new Date(now));
    const calls: { from: number; to: number }[] = [];

    const first = await loadHistory(cache, 'k', 'r/f', range(now0), fakeFetch(['SG1', 'SG2'], calls), { ...opts, now: now0 });
    assert.equal(first.mode, 'full');
    assert.equal(calls[0].from, range(now0).from.getTime());

    // następny dzień: z bazy tylko od (koniec zapisu - 7 dni), od północy; nowa seria SG3 dochodzi
    const now1 = now0 + DAY;
    const second = await loadHistory(cache, 'k', 'r/f', range(now1), fakeFetch(['SG1', 'SG2', 'SG3'], calls), { ...opts, now: now1 });
    assert.equal(second.mode, 'incremental');
    assert.equal(calls[1].from, Math.floor((now0 - 7 * DAY) / DAY) * DAY);
    const full = await fakeFetch(['SG1', 'SG2'], [])(range(now1));
    for (const s of full) {
        assert.deepEqual(second.series.find(x => x.label === s.label)!.points, s.points, `${s.label}: scalone = pełne pobranie`);
    }
    assert.equal(second.series.find(x => x.label === 'SG3')!.points.length, 9, 'nowa seria - dni z ostatniego pobrania');

    // po 30 dniach od pełnego pobrania - znowu całość; dłuższy zakres niż w zapisie - też całość
    const now2 = now0 + 31 * DAY;
    assert.equal((await loadHistory(cache, 'k', 'r/f', range(now2), fakeFetch(['SG1'], calls), { ...opts, now: now2 })).mode, 'full');
    assert.equal((await loadHistory(cache, 'k', 'r/f', range(now2, 6), fakeFetch(['SG1'], calls), { ...opts, now: now2 })).mode, 'full');
    assert.equal((await loadHistory(cache, 'k', 'r/f', range(now2, 6), fakeFetch(['SG1'], calls), { ...opts, now: now2 })).mode, 'incremental');
    cache.close();
});

class DailyMetrics implements MetricsRepository {
    readonly queries: string[] = [];
    async listMeasurements() { return []; }
    async describeMeasurement(measurement: string): Promise<MeasurementSchema> { return { measurement, tags: [], fields: [] }; }
    async listSeriesKeys() { return []; }
    async listActiveSeries() { return []; }
    async query(q: string) {
        this.queries.push(q);
        const [, from, to] = q.match(/time >= (\d+)ms AND time <= (\d+)ms/)!.map(Number);
        return ['SG1', 'SG2'].map(label => {
            const points = [];
            for (let t = Math.ceil(from / DAY) * DAY; t <= to; t += DAY) points.push({ timestamp: t, value: valueAt(label, t) + (t / DAY) * 0.5 });
            return new TimeSeries('m', { SGN: label }, points);
        });
    }
}

test('Raport z prognozą: drugi raport pobiera z InfluxDB tylko ostatnie dni, wynik ten sam; kolejka - raporty po kolei', async () => {
    const forecastDef = {
        id: 'f', unit: 'decgbytes', timeRange: '3y', horizon: '1y', simulations: 200, seed: 1,
        trendModel: 'linear' as const, loessSpan: 0.3, quantileTau: 0.95, trendFromLastChange: false,
        evt: { thresholdQuantile: 0.95, runLength: 3, minSigmas: 3, maxJumpFactor: 3 }, backtest: { enabled: false, origins: 3, simulations: 100 },
        maxGapDays: 7, cache: true, details: 0,
        queries: [{ alias: '$tag_SGN', query: 'SELECT max(VAL) WHERE $timeFilter GROUP BY time($__interval), "SGN"' }],
    };
    const def = new ReportDefinition({
        id: 'r', title: 'Raport', templatePath: 't.html', timeRange: '7d', charts: [], rankings: [], forecasts: [forecastDef],
        output: { formats: [], fileName: '{id}', pdf: { format: 'A4', landscape: false } },
        email: { enabled: false, recipients: [], subject: '{title}', attachPdf: false, onlyIfAttention: false },
    });
    const metrics = new DailyMetrics();
    const cache = new SqliteSeriesHistoryCache(':memory:');
    const service = new ReportService(
        { list: async () => [def], findById: async () => def }, new InMemoryDashboards(),
        new ChartService(metrics, new FakeRenderer(), path.join(os.tmpdir(), 'grafana-automation-test')),
        new StaticTemplates('{{FORECASTS}}'), new FakeMail(), new FakeReportWriter(),
        { outputPath: '/out', cpuLimitPercent: 50, maxConcurrent: 1, history: { cache, refreshDays: 7, fullRefreshDays: 30 } },
    );
    // dwa raporty naraz - kolejka wykonuje je po kolei (drugi korzysta już z zapisu)
    const [a, b] = await Promise.all([service.run('r'), service.run('r')]);
    const fromOf = (q: string) => Number(q.match(/time >= (\d+)ms/)![1]);
    assert.equal(metrics.queries.length, 2);
    assert.ok(Date.now() - fromOf(metrics.queries[0]) > 3 * 360 * DAY, 'pierwszy: cała historia');
    assert.ok(Date.now() - fromOf(metrics.queries[1]) < 9 * DAY, 'drugi: tylko ostatnie dni');
    assert.deepEqual(b.forecasts[0].series.map(s => [s.label, s.max?.p50]), a.forecasts[0].series.map(s => [s.label, s.max?.p50]));
    cache.close();
});
