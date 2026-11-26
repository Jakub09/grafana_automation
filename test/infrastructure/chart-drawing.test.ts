import { test } from 'node:test';
import assert from 'node:assert/strict';
import { niceStep } from '../../src/infrastructure/charting/chart-drawing';

test('niceStep: okrągłe podziałki osi', () => {
    assert.equal(niceStep(2.13), 0.5);
    assert.equal(niceStep(100), 20);
    assert.equal(niceStep(11), 2.5);
    assert.equal(niceStep(2300), 500);
    assert.equal(niceStep(0.07), 0.02);
});

test('gnuplot: tytuły i etykiety z danych w apostrofach - bez wykonania `poleceń`, bez nowych linii (wstrzyknięcie)', async () => {
    const { gnuplotString, GnuplotChartRenderer } = await import('../../src/infrastructure/charting/gnuplot.renderer.js');
    const { GnuplotWrapper } = await import('../../src/infrastructure/charting/gnuplot.wrapper.js');
    const { Chart } = await import('../../src/domain/charting/chart.js');
    assert.equal(gnuplotString("it's `id` \"x\" \\n"), "'it''s `id` \"x\" \\n'");
    assert.equal(gnuplotString('a\nsystem "id"\r\nb'), "'a system \"id\" b'");

    const evil = 'SG1 `touch /tmp/pwn` "; system("id"); "\nsystem "id"';
    const chart = new Chart({ title: evil, yLabel: evil, xRange: { from: 0, to: 86_400_000 } });
    chart.addSeries(evil, [{ timestamp: 0, value: 1 }, { timestamp: 86_400_000, value: 2 }]);
    chart.addMarker(43_200_000, evil);
    let script = '';
    const wrapper = new GnuplotWrapper();
    wrapper.execute = async (commands: string) => { script = commands; };
    await new GnuplotChartRenderer(wrapper).render(chart, "/tmp/o'ut.svg");
    const lines = script.split('\n');
    assert.ok(!lines.some(l => /^\s*system\b/.test(l)), 'nowa linia z danych nie tworzy polecenia');
    // każdy backquote jest wewnątrz łańcucha w apostrofach
    for (const line of lines.filter(l => l.includes('`'))) {
        const outside = line.replace(/'(?:[^']|'')*'/g, '');
        assert.ok(!outside.includes('`') && !outside.includes('system('), `poza apostrofami: ${line}`);
    }
    assert.ok(script.includes("set output '/tmp/o''ut.svg'"));
});

test('gnuplot: zdarzenia - trójkąt na serii (pełny / pusty), pionowa linia i numer; prawa oś', async () => {
    const { GnuplotChartRenderer } = await import('../../src/infrastructure/charting/gnuplot.renderer.js');
    const { Chart } = await import('../../src/domain/charting/chart.js');
    let script = '';
    const t = new Date(2026, 8, 1).getTime();
    const chart = new Chart({ title: 'T', baseUnits: 'GB', rightUnit: 'percentunit', xRange: { from: t, to: t + 10 } });
    chart.addSeries('A', [{ timestamp: t, value: 2048 }, { timestamp: t + 10, value: 2048 }]);
    chart.addEvent({ timestamp: t, value: 2048, axis: 'left', direction: 'rise', number: 1 });
    chart.addEvent({ timestamp: t, value: 0.5, axis: 'right', direction: 'fall', number: 2 });
    chart.addEvent({ timestamp: t, value: 1024, axis: 'left', direction: 'fall', number: null });
    chart.addEvent({ timestamp: t + 99, value: 1, axis: 'left', direction: 'rise', number: 3 });
    await new GnuplotChartRenderer({ execute: async (s: string) => { script = s; } } as never).render(chart, '/tmp/x.svg');
    assert.match(script, /set label 1001 '1' at first "2026-09-01 00:00:00", first 2 front point pt 9 /);
    assert.match(script, /set label 1002 '2' at first "2026-09-01 00:00:00", second 50 front point pt 11 /);
    assert.match(script, /set label 1003 '' at first "2026-09-01 00:00:00", first 1 front point pt 10 /);
    assert.equal(script.match(/set arrow 100\d/g)!.length, 2, 'wykluczone bez linii, poza osią pominięte');
    assert.ok(!script.includes("'3'"));
});
