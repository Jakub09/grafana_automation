import { ChartRenderer } from '../../application/ports';
import { Chart, ChartSeries, EVENT_COLORS, timeAxisFormat } from '../../domain/charting/chart';
import { formatDataTimestamp } from '../../shared/time-format';
import { GnuplotWrapper } from './gnuplot.wrapper';

const TIME_FORMAT = '%Y-%m-%d %H:%M:%S';

/**
 * Łańcuch gnuplota w APOSTROFACH: w cudzysłowach gnuplot wykonuje `polecenia` w odwrotnych apostrofach (podstawienie
 * wyniku polecenia powłoki), a tytuły i etykiety pochodzą z danych (wartości tagów InfluxDB, tytuły paneli).
 * W apostrofach nie ma podstawień ani sekwencji ze znakiem \; apostrof zapisuje się podwójnie.
 * Znak nowej linii zakończyłby polecenie - zamieniany na spację.
 */
export const gnuplotString = (value: string) => `'${value.replace(/[\r\n]+/g, ' ').replace(/'/g, "''")}'`;
const q = gnuplotString;

export class GnuplotChartRenderer implements ChartRenderer {
    public readonly fileExtension = 'svg';

    constructor(private readonly gnuplot: GnuplotWrapper) {}

    public async render(chart: Chart, outputPath: string): Promise<void> {
        const series = chart.visibleSeries;

        // Serie z wypełnieniem mają dane podwojone: filledcurves + linia na wierzchu
        const dataBlocks = series.flatMap(s => {
            const block = s.points.map(p => `${formatDataTimestamp(new Date(p.timestamp))},${p.value}`).join('\n') + '\ne\n';
            return s.style.fill ? [block, block] : [block];
        });

        await this.gnuplot.execute(this.buildScript(chart, series, outputPath), dataBlocks);
    }

    private buildScript(chart: Chart, series: readonly ChartSeries[], outputPath: string): string {
        const divider = chart.valueDivider;
        const plotSpecs = series.flatMap(s => {
            // prawa oś: wartości w jednostce rightUnit (bez przeliczania GB -> TB), np. percentunit * 100
            const right = s.axis === 'right';
            const value = right ? `($2*${chart.rightScale})` : `($2/${divider})`;
            const axes = right ? ' axes x1y2' : '';
            // jak w rendererze canvas: przy niewielu punktach znaczniki (pojedynczy punkt bez nich jest niewidoczny)
            const style = !s.derived && s.points.length <= 60 ? 'linespoints pt 7 ps 0.6' : 'lines';
            const line = `'-' using 1:${value}${axes} with ${style} lw ${s.style.width} dt ${s.style.dashed ? 2 : 1} lc rgb "${s.color}" title ${q(s.label)}`;
            return s.style.fill
                ? [`'-' using 1:${value}${axes} with filledcurves y1=0 fs transparent solid 0.25 noborder lc rgb "${s.color}" notitle`, line]
                : [line];
        }).join(', \\\n     ');

        return [
            `set terminal svg size ${chart.width},${chart.height} dynamic noenhanced background rgb "#FFFFFF" font "Arial,12"`,
            `set output ${q(outputPath)}`,
            `set title ${q(chart.title)} font ",16"`,
            'set datafile separator ","',
            'set xdata time',
            `set timefmt "${TIME_FORMAT}"`,
            ...(chart.xRange
                ? [`set xrange ["${formatDataTimestamp(new Date(chart.xRange.from))}":"${formatDataTimestamp(new Date(chart.xRange.to))}"]`]
                : []),
            `set format x "${{ datetime: '%d.%m\\n%H:%M', date: '%d.%m\\n%Y', month: '%m.%Y' }[timeAxisFormat(chart.xRange ? chart.xRange.to - chart.xRange.from : 0)]}"`,
            ...(chart.yMin !== undefined || chart.yMax !== undefined
                ? [`set yrange [${chart.yMin !== undefined ? chart.yMin / divider : '*'}:${chart.yMax !== undefined ? chart.yMax / divider : '*'}]`]
                : []),
            `set ylabel ${q(chart.yAxisTitle)}`,
            ...(chart.hasRightAxis ? ['set y2tics', `set y2label ${q(chart.rightAxisTitle)}`, 'set y2range [0:*]'] : []),
            'set grid xtics ytics lc rgb "#E5E7EB" lw 1 lt 1',
            ...chart.markers.flatMap((m, i) => {
                const t = formatDataTimestamp(new Date(m.timestamp));
                // znacznik w prawej połowie - etykieta po lewej stronie linii (nie wyjdzie poza wykres)
                const range = chart.xRange;
                const rightHalf = range ? (m.timestamp - range.from) / (range.to - range.from) > 0.5 : false;
                const align = rightHalf ? 'right offset -0.5,0' : 'left offset 0.5,0';
                return [
                    `set arrow ${i + 1} from "${t}", graph 0 to "${t}", graph 1 nohead front dt 2 lw 1.5 lc rgb "${m.color}"`,
                    `set label ${i + 1} ${q(m.label)} at "${t}", graph ${(0.96 - i * 0.05).toFixed(2)} ${align} front tc rgb "${m.color}" font ",10"`,
                ];
            }),
            ...chart.events.flatMap((e, i) => {
                const t = formatDataTimestamp(new Date(e.timestamp));
                const excluded = e.number === null;
                const color = excluded ? EVENT_COLORS.excluded : EVENT_COLORS[e.direction];
                const y = e.axis === 'right' ? `second ${e.value * chart.rightScale}` : `first ${e.value / divider}`;
                // typy punktów gnuplot: 8 / 9 - trójkąt w górę pusty / pełny, 10 / 11 - w dół
                const point = (e.direction === 'rise' ? 8 : 10) + (excluded ? 0 : 1);
                return [
                    ...(excluded ? [] : [`set arrow ${1001 + i} from "${t}", graph 0 to "${t}", graph 1 nohead front dt 3 lw 1 lc rgb "${color}"`]),
                    `set label ${1001 + i} ${q(excluded ? '' : String(e.number))} at first "${t}", ${y} front point pt ${point} ps ${excluded ? 1 : 1.4} `
                        + `lc rgb "${color}" left offset 0.8,0.6 tc rgb "${color}" font ",12"`,
                ];
            }),
            `set border ${chart.hasRightAxis ? 11 : 3} lc rgb "#9CA3AF"`,
            'set tics nomirror',
            'set key outside bottom center horizontal',
            `plot ${plotSpecs}`,
        ].join('\n');
    }
}
