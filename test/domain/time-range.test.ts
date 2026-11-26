import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDurationMs, parseTimeExpression, TimeRange } from '../../src/domain/shared/time-range';
import { ValidationError } from '../../src/shared/errors';

// Środa 15.10.2026, 14:30:00 czasu lokalnego
const NOW = new Date(2026, 9, 15, 14, 30, 0);
const local = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} `
    + `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;

test('Wyrażenia czasu jak w Grafanie', () => {
    const cases: [string, boolean, string][] = [
        ['now', false, '2026-10-15 14:30:00'],
        ['now-7d', false, '2026-10-08 14:30:00'],
        ['now-2h', false, '2026-10-15 12:30:00'],
        ['now/d', false, '2026-10-15 00:00:00'],
        ['now/d', true, '2026-10-15 23:59:59'],
        ['now/w', false, '2026-10-12 00:00:00'], // tydzień od poniedziałku
        ['now-1M/M', false, '2026-09-01 00:00:00'],
        ['now-1M/M', true, '2026-09-30 23:59:59'],
        ['now-1y/y', false, '2025-01-01 00:00:00'],
        ['2026-09-01', false, '2026-09-01 00:00:00'],
        ['2026-09-30', true, '2026-09-30 23:59:59'], // data bez godziny jako koniec = do końca dnia
        ['2026-09-30 12:15', true, '2026-09-30 12:15:00'],
    ];
    for (const [expr, roundUp, expected] of cases) {
        assert.equal(local(parseTimeExpression(expr, NOW, roundUp)), expected, `${expr} (roundUp=${roundUp})`);
    }
});

test('Zakresy: skrót, poprzedni miesiąc, błędy', () => {
    const week = TimeRange.fromSpec('7d', NOW);
    assert.equal(local(week.from), '2026-10-08 14:30:00');
    assert.equal(week.to.getTime(), NOW.getTime());

    const lastMonth = TimeRange.fromSpec({ from: 'now-1M/M', to: 'now-1M/M' }, NOW);
    assert.equal(local(lastMonth.from), '2026-09-01 00:00:00');
    assert.equal(local(lastMonth.to), '2026-09-30 23:59:59');

    for (const bad of ['tydzień', 'now-7x', '2026-13-01']) {
        assert.throws(() => parseTimeExpression(bad, NOW), ValidationError, bad);
    }
    assert.throws(() => TimeRange.fromSpec({ from: 'now', to: 'now-1d' }, NOW), ValidationError);
});

test('Okres porównawczy: poprzedni tej samej długości albo przesunięcie kalendarzowe (cały miesiąc -> cały miesiąc)', () => {
    const now = new Date(2026, 9, 14, 12, 0);
    const week = TimeRange.fromSpec('7d', now).shiftedBack();
    assert.deepEqual([week.from, week.to], [new Date(2026, 8, 30, 12, 0), new Date(2026, 9, 7, 12, 0)]);

    const september = TimeRange.fromSpec({ from: 'now-1M/M', to: 'now-1M/M' }, now);
    const august = september.shiftedBack('1M');
    assert.deepEqual([august.from, august.to], [new Date(2026, 7, 1), new Date(2026, 7, 31, 23, 59, 59, 999)]);
    assert.throws(() => september.shiftedBack('wczoraj'), ValidationError);
});

test('Ten sam okres w poprzednich latach: te same daty, 29 lutego, opis roku, przesunięcie punktów na bieżącą oś', () => {
    const now = new Date(2028, 2, 14, 12, 0);
    // luty 2028 (29 dni) -> luty 2027 (28 dni) i luty 2024 (29 dni)
    const february = TimeRange.fromSpec({ from: 'now-1M/M', to: 'now-1M/M' }, now);
    assert.deepEqual([february.yearsBack(1).from, february.yearsBack(1).to], [new Date(2027, 1, 1), new Date(2027, 1, 28, 23, 59, 59, 999)]);
    assert.equal(february.yearsBack(4).to.getTime(), new Date(2024, 1, 29, 23, 59, 59, 999).getTime());
    assert.deepEqual([february.yearLabel, february.yearsBack(1).yearLabel], ['2028', '2027']);
    assert.equal(TimeRange.of(new Date(2026, 11, 1), new Date(2027, 1, 1)).yearLabel, '2026/2027');
    // ostatnia doba uruchomiona 29.02 - zakres nie może się zapaść
    const day = TimeRange.fromSpec('24h', new Date(2028, 1, 29, 10, 0)).yearsBack(1);
    assert.equal(day.durationSeconds, 86_400);
    assert.deepEqual(day.to, new Date(2027, 1, 28, 10, 0));
    // ta sama data mimo 29.02 między nimi; 29.02 bez odpowiednika jest pomijany
    assert.equal(TimeRange.yearsForward(new Date(2027, 5, 1, 8).getTime(), 1), new Date(2028, 5, 1, 8).getTime());
    assert.equal(TimeRange.yearsForward(new Date(2028, 1, 29, 8).getTime(), 1), null);
});

test('Miesiące z przycięciem dnia jak w Grafanie: now-1M/M 31 marca to luty, nie marzec', () => {
    const local = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h);
    const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    for (const day of [28, 29, 30, 31]) {
        const range = TimeRange.fromSpec({ from: 'now-1M/M', to: 'now-1M/M' }, local(2026, 3, day));
        assert.deepEqual([fmt(range.from), fmt(range.to)], ['2026-02-01', '2026-02-28'], `uruchomienie ${day}.03`);
    }
    assert.equal(fmt(parseTimeExpression('now-1M', local(2026, 3, 31))), '2026-02-28');
    assert.equal(fmt(parseTimeExpression('now-1y', local(2028, 2, 29))), '2027-02-28');
    assert.equal(fmt(parseTimeExpression('now+1M', local(2026, 1, 31))), '2026-02-28');
    assert.equal(fmt(TimeRange.fromSpec('1M', local(2026, 5, 31)).from), '2026-04-30');
});

test('Kwartały: now-1Q/Q niezależnie od dnia uruchomienia, od początku kwartału, przesunięcie o kwartał, skrót 1Q', () => {
    const iso = (r: { from: Date; to: Date }) => [r.from, r.to].map(d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    const previous = { from: 'now-1Q/Q', to: 'now-1Q/Q' };
    for (const [run, expected] of [
        [new Date(2027, 0, 1, 6), ['2026-10-01', '2026-12-31']], [new Date(2027, 1, 1, 6), ['2026-10-01', '2026-12-31']],
        [new Date(2027, 2, 31, 23), ['2026-10-01', '2026-12-31']], [new Date(2027, 3, 1), ['2027-01-01', '2027-03-31']],
        [new Date(2026, 4, 31), ['2026-01-01', '2026-03-31']], [new Date(2026, 10, 30), ['2026-07-01', '2026-09-30']],
        [new Date(2026, 11, 31), ['2026-07-01', '2026-09-30']],
    ] as [Date, string[]][]) assert.deepEqual(iso(TimeRange.fromSpec(previous, run)), expected, String(run));

    const q1 = TimeRange.fromSpec(previous, new Date(2028, 4, 10));
    assert.equal(q1.to.getTime(), new Date(2028, 3, 1).getTime() - 1);
    assert.deepEqual(iso(q1.shiftedBack('1Q')), ['2027-10-01', '2027-12-31']);
    assert.deepEqual(iso(q1.yearsBack(1)), ['2027-01-01', '2027-03-31']);
    assert.deepEqual(iso(TimeRange.fromSpec({ from: 'now/Q' }, new Date(2026, 10, 25, 12))), ['2026-10-01', '2026-11-25']);
    assert.deepEqual(iso(TimeRange.fromSpec('1Q', new Date(2026, 10, 25, 12))), ['2026-08-25', '2026-11-25']);
    assert.equal(parseDurationMs('2Q'), 180 * 86_400_000);
});

test('Opis okresu: kwartał, miesiąc, rok, daty; nazwa do pliku; raport za kwartał "2026Q3"', () => {
    const spec = (from: string, to: string) => TimeRange.fromSpec({ from, to }, new Date(2026, 10, 25));
    const labels = (from: string, to: string) => { const r = spec(from, to); return [r.calendarLabel, r.periodLabel, r.periodSlug]; };
    assert.deepEqual(labels('2026-07-01', '2026-09-30'), ['Q3 2026', 'Q3 2026', '2026-Q3']);
    assert.deepEqual(labels('2026-09-01', '2026-09-30'), ['09.2026', '09.2026', '2026-09']);
    assert.deepEqual(labels('2026-01-01', '2026-12-31'), ['2026', '2026', '2026']);
    assert.deepEqual(labels('2026-08-01', '2026-10-31'), [null, '01.08.2026–31.10.2026', '2026-08-01_2026-10-31']);
    assert.deepEqual(labels('2026-09-05', '2026-09-05'), [null, '05.09.2026', '2026-09-05']);
    assert.equal(TimeRange.fromSpec({ from: 'now/Q' }, new Date(2026, 10, 25, 12)).calendarLabel, null, 'niepełny kwartał - daty');

    const now = new Date(2026, 10, 25, 12);
    for (const q of ['2026Q3', '2026-Q3', '2026q3']) {
        const { range, asOf } = TimeRange.quarter(q, now);
        assert.deepEqual([range.periodLabel, asOf], ['Q3 2026', new Date(2026, 9, 1)]);
    }
    const current = TimeRange.quarter('2026Q4', now);
    assert.deepEqual([current.range.from, current.range.to, current.asOf], [new Date(2026, 9, 1), now, now]);
    assert.throws(() => TimeRange.quarter('2027Q1', now), /nie zaczął/);
    assert.throws(() => TimeRange.quarter('2026Q5', now), ValidationError);
    assert.throws(() => TimeRange.quarter('Q3 2026', now), ValidationError);
});
