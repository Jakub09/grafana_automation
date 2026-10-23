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
