import { z } from 'zod';
import { darken } from '../../../domain/charting/series-math';
import { DAY_MS, forecast } from '../../../domain/forecasting/forecast';
import { parseDurationMs } from '../../../domain/shared/time-range';
import { AnalysisResult, defineAnalysis, labelFor } from '../analysis';

const QUANTILES = ['p05', 'p50', 'p95', 'p99'] as const;
const QUANTILE_LABELS: Record<typeof QUANTILES[number], string> = { p05: 'P5', p50: 'P50', p95: 'P95', p99: 'P99' };

/**
 * Prognoza (Monte Carlo: trend + odchylenia AR(1) + skoki z EVT + zmiany tempa) - linie kwantyli poziomu
 * w przyszłości i notatka z rozkładem maksimum. Pełna analiza (tabele, backtest) - sekcja "forecasts" raportu.
 *   { "type": "forecast", "horizon": "1y", "quantiles": ["p50", "p95"], "capacity": 2048 }
 */
export const forecastAnalysis = defineAnalysis({
    type: 'forecast',
    description: 'Prognoza: linie kwantyli przyszłych wartości (Monte Carlo z trendem, skokami EVT i zmianami tempa)',
    options: {
        horizon: z.string().regex(/^\d+[dwMQy]$/, 'Okres, np. "90d", "1y", "5y"').default('1y').describe('Horyzont prognozy'),
        quantiles: z.array(z.enum(QUANTILES)).min(1).default(['p50', 'p95'])
            .describe('Linie kwantyli: p05, p50 (mediana), p95, p99'),
        simulations: z.number().int().min(100).max(10000).default(1000).describe('Liczba scenariuszy Monte Carlo'),
        trendModel: z.enum(['auto', 'linear', 'theil-sen', 'loess', 'quantile']).default('theil-sen')
            .describe('Model trendu (auto - wybór backtestem, wolniej)'),
        capacity: z.number().optional().describe('Pojemność (jednostki danych) - notatka z prawdopodobieństwem przekroczenia'),
        seed: z.number().int().default(20261020),
    },
    create: options => ({
        type: 'forecast',
        apply(sources, ctx): AnalysisResult {
            const horizonDays = Math.round(parseDurationMs(options.horizon) / DAY_MS);
            const result: Required<Pick<AnalysisResult, 'series' | 'notes'>> = { series: [], notes: [] };
            let extendTo = 0;
            for (const source of sources) {
                try {
                    const f = forecast(source.points, {
                        horizonDays, simulations: options.simulations, seed: options.seed, trendModel: options.trendModel,
                        capacity: options.capacity, backtest: { enabled: options.trendModel === 'auto', origins: 3, simulations: 100 },
                    });
                    const last = source.points[source.points.length - 1];
                    const at = (t: number) => f.series.startMs + t * DAY_MS;
                    for (const q of options.quantiles) {
                        result.series.push({
                            // własna etykieta: {quantile} = P50/P95..., bez niego przy kilku kwantylach - dopisany na końcu
                            label: options.label
                                ? labelFor(options.label.includes('{quantile}') || options.quantiles.length === 1 ? options.label : `${options.label} {quantile}`, '', source)
                                    .replace('{quantile}', QUANTILE_LABELS[q])
                                : labelFor(undefined, `{series} – prognoza ${QUANTILE_LABELS[q]}`, source),
                            // od ostatniego pomiaru - linia prognozy łączy się z historią
                            points: [{ timestamp: last.timestamp, value: last.value }, ...f.simulation.fan.map(p => ({ timestamp: at(p.t), value: p[q] }))],
                            color: options.color ?? darken(source.color, q === 'p50' ? 0.2 : 0.45),
                            style: { dashed: q !== 'p95', width: q === 'p50' ? 2 : 1.5, fill: false },
                        });
                    }
                    extendTo = Math.max(extendTo, at(f.series.t[f.series.t.length - 1] + horizonDays));
                    const m = f.simulation.max;
                    const cap = f.simulation.capacity;
                    result.notes.push(`${source.label}: maksimum w ${options.horizon} - P50 ${ctx.formatValue(m.p50)}, P95 ${ctx.formatValue(m.p95)}`
                        + (cap ? `; P(przekroczenia ${ctx.formatValue(cap.value)}) = ${(cap.probability * 100).toLocaleString('pl-PL', { maximumFractionDigits: 1 })}%` : ''));
                } catch (error) {
                    result.notes.push(`${source.label}: prognoza niemożliwa - ${(error as Error).message}`);
                }
            }
            return { ...result, ...(extendTo ? { extendXRangeTo: extendTo } : {}) };
        },
    }),
});
