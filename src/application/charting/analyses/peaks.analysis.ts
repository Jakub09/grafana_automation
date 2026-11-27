import { z } from 'zod';
import { findPeaks } from '../../../domain/forecasting/peaks';
import { median, robustSd } from '../../../domain/forecasting/stats';
import { parseDurationMs, PERIOD_PATTERN } from '../../../domain/shared/time-range';
import { formatDisplayDay } from '../../../shared/time-format';
import { AnalysisResult, defineAnalysis, labelFor } from '../analysis';

/**
 * Detekcja szczytów (jak scipy.signal.find_peaks): najistotniejsze lokalne maksima serii jako pionowe znaczniki
 * na wykresie i notatka z datami i wartościami. Istotność (prominence) = wysokość szczytu ponad wyższą z podstaw
 * po bokach - odróżnia prawdziwe zdarzenia od codziennych wahań także przy rosnącym trendzie.
 *   { "type": "peaks", "input": "A", "limit": 5, "distance": "7d" }
 */
export const peaksAnalysis = defineAnalysis({
    type: 'peaks',
    description: 'Wykrywanie szczytów: najistotniejsze lokalne maksima jako znaczniki na wykresie i notatka z datami',
    options: {
        prominence: z.number().positive().optional()
            .describe('Minimalna istotność szczytu w jednostkach danych (np. GB); domyślnie automatycznie: minSigmas · typowa zmiana dzień do dnia'),
        minSigmas: z.number().positive().default(3)
            .describe('Automatyczny próg istotności: tyle odpornych odchyleń standardowych zmian między punktami (gdy brak "prominence")'),
        distance: z.string().regex(PERIOD_PATTERN, 'Okres, np. "7d"').default('7d')
            .describe('Minimalny odstęp między szczytami - z bliższych zostaje wyższy'),
        limit: z.number().int().min(1).max(20).default(5).describe('Najwięcej szczytów (najbardziej istotne)'),
        markers: z.boolean().default(true).describe('Pionowe znaczniki szczytów na wykresie'),
    },
    create: options => ({
        type: 'peaks',
        apply(sources, ctx): AnalysisResult {
            const result: Required<Pick<AnalysisResult, 'markers' | 'notes'>> = { markers: [], notes: [] };
            for (const source of sources) {
                const points = source.points;
                if (points.length < 3) continue;
                const values = points.map(p => p.value);
                const steps = points.slice(1).map((p, i) => p.timestamp - points[i].timestamp);
                const changes = values.slice(1).map((v, i) => v - values[i]);
                const prominence = options.prominence ?? options.minSigmas * (robustSd(changes) || 0);
                const distance = Math.max(1, Math.round(parseDurationMs(options.distance) / (median(steps) || 1)));
                const peaks = findPeaks(values, { prominence: prominence > 0 ? prominence : undefined, distance, limit: options.limit });
                const name = labelFor(options.label, '{series}', source);
                if (!peaks.length) {
                    result.notes.push(`${name}: brak istotnych szczytów (próg istotności ${ctx.formatValue(prominence)})`);
                    continue;
                }
                const color = options.color ?? '#FF9830';
                for (const p of peaks) {
                    if (options.markers) {
                        result.markers.push({ timestamp: points[p.index].timestamp, label: `${ctx.formatValue(p.value)}`, color });
                    }
                }
                // od najistotniejszego; każdy szczyt w osobnym wierszu - w raporcie podpunkty
                const list = [...peaks].sort((a, b) => b.prominence - a.prominence)
                    .map(p => `${formatDisplayDay(new Date(points[p.index].timestamp))}: ${ctx.formatValue(p.value)} (+${ctx.formatValue(p.prominence)} ponad tło)`);
                result.notes.push(`${name}: szczyty (${peaks.length}), od najistotniejszego:\n${list.join('\n')}`);
            }
            return result;
        },
    }),
});
