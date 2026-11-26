import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectEvents, EventScan, formatEventTime, mergeEvents, ReportEventRules, StoredEvent, visibleEvents } from '../../src/domain/reporting/events';
import { createRandom } from '../../src/domain/forecasting/random';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = new Date(2026, 8, 1).getTime();
const series = (values: number[], step = DAY) => values.map((value, i) => ({ timestamp: T0 + i * step, value }));
const flat = (n: number, v: number) => Array<number>(n).fill(v);
const detect = (values: number[], rules: Partial<ReportEventRules>, step = DAY) =>
    detectEvents(series(values, step), { window: '1d', ...rules }).map(e => [e.direction, (e.timestamp - T0) / step, e.from, e.to]);

test('Zdarzenia: skok w górę i w dół z osobnymi progami, brak progu = brak wykrywania', () => {
    const values = [...flat(10, 1000), ...flat(10, 1300), ...flat(10, 1200)];
    assert.deepEqual(detect(values, { rise: { percent: 20 }, fall: { percent: 5 } }), [['rise', 10, 1000, 1300], ['fall', 20, 1300, 1200]]);
    assert.deepEqual(detect(values, { rise: { percent: 20 } }), [['rise', 10, 1000, 1300]]);
    assert.deepEqual(detect(values, { fall: { value: 100 } }), [['fall', 20, 1300, 1200]]);
    assert.deepEqual(detect(values, { rise: { percent: 31 }, fall: { value: 101 } }), []);
});

test('Zdarzenia: podane warunki muszą być spełnione wszystkie; baza 0 spełnia procent', () => {
    const values = [...flat(5, 1000), ...flat(5, 1300)];
    assert.equal(detect(values, { rise: { percent: 20, value: 300 } }).length, 1);
    assert.equal(detect(values, { rise: { percent: 20, value: 301 } }).length, 0);
    assert.equal(detect(values, { rise: { percent: 31, value: 1 } }).length, 0);
    assert.deepEqual(detect([...flat(5, 0), ...flat(5, 50)], { rise: { percent: 500 } }), [['rise', 5, 0, 50]]);
});

test('Zdarzenia: powolny trend nie jest nagły, rampa w oknie tak; szpilka to wzrost i spadek', () => {
    const trend = Array.from({ length: 100 }, (_, i) => 1000 + 10 * i);
    assert.deepEqual(detect(trend, { rise: { value: 200 } }), []);
    // rampa 3 x 100 dzień po dniu: jedno zdarzenie o całej zmianie
    assert.deepEqual(detect([...flat(5, 1000), 1100, 1200, 1300, ...flat(5, 1300)], { rise: { value: 100 } }).map(e => [e[0], e[2], e[3]]), [['rise', 1000, 1300]]);
    assert.deepEqual(detect([...flat(10, 1000), ...flat(2, 1500), ...flat(10, 1000)], { rise: { value: 300 }, fall: { value: 300 } }),
        [['rise', 10, 1000, 1500], ['fall', 12, 1500, 1000]]);
});

test('Zdarzenia: dane godzinowe z szumem - jeden skok = jedno zdarzenie w chwili skoku, skoki dalej niż okno osobno', () => {
    const rng = createRandom(5);
    const values = Array.from({ length: 200 }, (_, i) => 1000 + (i >= 60 ? 300 : 0) + (i >= 100 ? 400 : 0) + rng.normal() * 5);
    const found = detect(values, { rise: { value: 200 } }, HOUR);
    assert.deepEqual(found.map(e => e.slice(0, 2)), [['rise', 60], ['rise', 100]]);
    assert.ok(Math.abs((found[0][3] as number) - (found[0][2] as number) - 300) < 60);
    // próg dopasowany do serii: zwykły szum nie jest zdarzeniem
    assert.deepEqual(detect(values, { rise: { sigmas: 15 }, fall: { sigmas: 15 } }, HOUR).map(e => e.slice(0, 2)), [['rise', 60], ['rise', 100]]);
});

test('Zdarzenia: skok po przerwie w danych nie jest nagły; za mało punktów', () => {
    const points = [...series(flat(10, 1000)), ...series(flat(10, 2000)).map(p => ({ ...p, timestamp: p.timestamp + 40 * DAY }))];
    assert.deepEqual(detectEvents(points, { rise: { percent: 10 }, window: '1d' }), []);
    assert.deepEqual(detectEvents(series([1]), { rise: { percent: 10 }, window: '1d' }), []);
    assert.deepEqual(detectEvents([], { rise: { percent: 10 }, window: '1d' }), []);
});

const scanOf = (values: number[], rules: Partial<ReportEventRules>, overrides: Partial<EventScan> = {}): EventScan => {
    const points = series(values);
    return {
        chart: 'sg', from: T0, to: points.at(-1)!.timestamp,
        series: [{ label: 'SG1', toleranceMs: 2 * DAY, detected: detectEvents(points, { window: '1d', ...rules }).map(d => ({ ...d, summary: `${d.from}->${d.to}` })) }],
        ...overrides,
    };
};
const VALUES = [...flat(10, 1000), ...flat(10, 1300), ...flat(10, 1200)];
const BOTH = { rise: { percent: 5 }, fall: { percent: 5 } };
const stored = (overrides: Partial<StoredEvent> = {}): StoredEvent => ({
    id: 'x', chart: 'sg', series: 'SG1', type: 'wzrost', time: formatEventTime(T0 + 10 * DAY), description: '', exclude: false, ...overrides });

test('Scalanie: nowe zdarzenia dopisane, ponowny przebieg nic nie zmienia, opis i czas zostają mimo przesunięcia kubełka', () => {
    const first = mergeEvents([], scanOf(VALUES, BOTH));
    assert.deepEqual(first.added.map(e => [e.type, e.time, e.summary, e.description, e.exclude]), [
        ['wzrost', formatEventTime(T0 + 10 * DAY), '1000->1300', '', false], ['spadek', formatEventTime(T0 + 20 * DAY), '1300->1200', '', false]]);
    assert.equal(new Set(first.events.map(e => e.id)).size, 2);
    const again = mergeEvents(first.events, scanOf(VALUES, BOTH));
    assert.deepEqual([again.events, again.added], [first.events, []]);

    const edited = first.events.map((e, i) => (i ? { ...e, exclude: true } : { ...e, description: 'Migracja', time: formatEventTime(T0 + 9 * DAY) }));
    const third = mergeEvents(edited, scanOf(VALUES, BOTH));
    assert.deepEqual(third.events, edited);
    // kierunek musi się zgadzać: zapisany spadek w tym samym czasie to inne zdarzenie
    assert.equal(mergeEvents([stored({ type: 'spadek', description: 'd' })], scanOf(VALUES, { rise: { percent: 5 } })).added.length, 1);
});

test('Scalanie: po zmianie progów znikają tylko zdarzenia bez opisu i wykluczenia, z tego wykresu i okresu', () => {
    const keep = [
        stored({ id: 'opis', description: 'Migracja' }), stored({ id: 'wykl', exclude: true }), stored({ id: 'inny-wykres', chart: 'b' }),
        stored({ id: 'inna-seria', series: 'SG2' }), stored({ id: 'panel', panel: 'P' }), stored({ id: 'dawne', time: '2025-01-01 00:00' }),
        stored({ id: 'przyszle', time: '2027-01-01 00:00' }),
    ];
    const merged = mergeEvents([...keep, stored({ id: 'znika' })], scanOf(VALUES, { rise: { percent: 99 } }));
    assert.deepEqual(merged.events.map(e => e.id), keep.map(e => e.id));
});

test('Widoczne: numery wg czasu bez wykluczonych, opisane zostają mimo progów, wpis ręczny na najbliższym punkcie', () => {
    const sources = [{ label: 'SG1', points: series(VALUES) }];
    const scan = scanOf(VALUES, BOTH);
    const merged = mergeEvents([stored({ exclude: true }), stored({ id: 'r', type: 'spadek', time: formatEventTime(T0 + 25 * DAY + 5 * HOUR), description: 'ręczny' })], scan);
    assert.deepEqual(visibleEvents(merged, scan, sources).map(e => [e.event.type, e.number, (e.timestamp - T0) / DAY, e.value]),
        [['wzrost', null, 10, 1300], ['spadek', 1, 20, 1200], ['spadek', 2, 25, 1200]]);

    const strict = scanOf(VALUES, { rise: { percent: 99 } });
    const kept = mergeEvents([stored({ description: 'Migracja' }), stored({ id: 'w', exclude: true, description: 'x' })], strict);
    assert.deepEqual(visibleEvents(kept, strict, sources).map(e => [e.event.description, e.number]), [['Migracja', 1]]);
});
