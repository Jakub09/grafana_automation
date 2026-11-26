import { z } from 'zod';
import { refIdFor } from '../../domain/dashboard/panel';
import { ValidationError } from '../../shared/errors';

export function parseBody<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
    const result = schema.safeParse(data ?? {});
    if (!result.success) {
        const details = result.error.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
        throw new ValidationError(`Niepoprawne dane: ${details}`);
    }
    return result.data;
}

export function parseId(value: string, name = 'id'): number {
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0) throw new ValidationError(`Parametr ${name} musi być dodatnią liczbą całkowitą`);
    return id;
}

const duration = z.string().regex(/^(\d+(ms|s|m|h|d|w))+$/, 'np. "5m", "1h"');
const gridPos = z.object({ x: z.number().int().min(0), y: z.number().int().min(0), w: z.number().int().min(1).max(24), h: z.number().int().min(1) });

// --- Dashboardy ---

export const createDashboardSchema = z.object({
    title: z.string().min(1),
    folderUid: z.string().min(1).optional(),
    tags: z.array(z.string()).optional(),
}).strict();

export const updateDashboardSchema = z.object({
    title: z.string().min(1).optional(),
    tags: z.array(z.string()).optional(),
}).strict();

// --- Panele ---

const panelQuerySchema = z.object({
    refId: z.string().min(1).optional(),
    query: z.string().min(1).describe('InfluxQL albo, przy type "math", wyrażenie Grafany, np. "$A / $B"'),
    type: z.enum(['math', 'threshold']).optional()
        .describe('math - wyrażenie z innych zapytań ("query": "$A / $B"); threshold - 1/0 wg warunku ("query": refId wejścia, np. "B")'),
    condition: z.object({
        evaluator: z.enum(['gt', 'lt', 'within_range', 'outside_range']),
        params: z.array(z.number()).min(1).max(2),
    }).strict().optional().describe('Warunek wyrażenia threshold, np. { "evaluator": "gt", "params": [90] }'),
    alias: z.string().optional(),
    color: z.string().optional(),
    dashed: z.boolean().optional(),
    unit: z.string().optional().describe('Jednostka serii, gdy inna niż panelu - prawa oś Y'),
    hidden: z.boolean().optional(),
});

const alertNodes = z.array(z.object({
    refId: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    query: z.string().min(1).describe('InfluxQL albo, przy type "math", wyrażenie, np. "$A / $B"'),
    type: z.literal('math').optional(),
}).strict()).min(1);

/** Zapytania bez refId dostają kolejne litery A, B, C... */
const queriesSchema = z.array(panelQuerySchema).min(1).transform(queries =>
    queries.map((q, i) => ({ ...q, refId: q.refId ?? refIdFor(i) }))
);

const panelFields = {
    title: z.string().min(1),
    type: z.string().min(1).optional(),
    description: z.string().optional(),
    gridPos: gridPos.optional(),
    datasourceUid: z.string().min(1).optional(),
    unit: z.string().optional(),
    axisLabel: z.string().optional(),
    fixedColor: z.string().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    thresholds: z.array(z.object({ value: z.number(), color: z.string() })).optional(),
    spanNulls: z.union([z.boolean(), z.number().int().positive()]).optional()
        .describe('Łączenie linii nad brakami danych: true - zawsze, false - nigdy, liczba - przerwy krótsze niż tyle ms'),
    queries: queriesSchema,
};

export const createPanelSchema = z.object(panelFields).strict();
export const updatePanelSchema = z.object(panelFields).partial().strict();

export const chartQuerySchema = z.object({
    hours: z.coerce.number().positive().max(24 * 366).default(24),
});

// --- Reguły alertów ---

const evaluator = z.enum(['gt', 'lt']);
const reducer = z.enum(['last', 'mean', 'max', 'min', 'sum', 'count']);

export const createAlertRuleSchema = z.object({
    threshold: z.number(),
    evaluator: evaluator.optional(),
    reducer: reducer.optional(),
    pendingPeriod: duration.optional(),
    lookbackSeconds: z.number().int().positive().optional(),
    ruleGroup: z.string().min(1).optional(),
    severity: z.string().min(1).optional(),
    labels: z.record(z.string(), z.string()).optional(),
    receiver: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
    summary: z.string().optional(),
    refId: z.string().min(1).optional(),
    query: z.string().min(1).optional(),
    showOnChart: z.boolean().optional(),
    nodes: alertNodes.optional().describe('Własne węzły: zapytania i wyrażenia, np. A, B, C = "$A / $B"'),
    nodesFromPanel: z.boolean().optional().describe('Węzły = wszystkie zapytania panelu (także wyrażenia)'),
    conditionRefId: z.string().optional().describe('Węzeł warunku (domyślnie ostatni)'),
}).strict();

export const updateAlertRuleSchema = z.object({
    title: z.string().min(1).optional(),
    query: z.string().min(1).optional(),
    lookbackSeconds: z.number().int().positive().optional(),
    threshold: z.number().optional(),
    evaluator: evaluator.optional(),
    reducer: reducer.optional(),
    pendingPeriod: duration.optional(),
    ruleGroup: z.string().min(1).optional(),
    labels: z.record(z.string(), z.string()).optional(),
    summary: z.string().optional(),
    receiver: z.string().min(1).optional(),
    showOnChart: z.boolean().optional(),
    nodes: alertNodes.optional(),
    conditionRefId: z.string().optional(),
}).strict();

export const groupIntervalSchema = z.object({
    interval: z.string().regex(/^\d+[smh]$/, 'Np. "30s", "1m", "5m"').describe('Interwał ewaluacji, np. "1m"'),
}).strict();

export const alertRuleFilterSchema = z.object({
    dashboardUid: z.string().min(1).optional(),
    panelId: z.coerce.number().int().positive().optional(),
});

// --- Provisioning i raporty ---

export const provisioningApplySchema = z.object({
    dryRun: z.boolean().default(false).describe('Tylko plan zmian (pełny diff), bez zapisu'),
    update: z.boolean().default(false).describe('Dociągnij istniejące panele i reguły do blueprintu (zapytania, jednostki, progi)'),
    prune: z.boolean().default(false).describe('Usuń panele i dashboardy nieaktywnych serii (zamiast pauzować reguły)'),
    adopt: z.boolean().default(false).describe('Szablon dashboardu: przejmij dashboard o tym samym UID spoza blueprintu (np. import ręczny)'),
}).strict();

export const provisioningRemoveSchema = z.object({
    dryRun: z.boolean().default(false).describe('Tylko lista akcji, bez usuwania'),
}).strict();

const flag = z.enum(['true', 'false']).optional().transform(v => v === 'true');

export const provisioningPlanQuerySchema = z.object({
    update: flag.describe('true - zmiany istniejących paneli i reguł nie są oznaczane jako pominięte'),
    prune: flag.describe('true - usunięcia nieaktywnych paneli i dashboardów nie są oznaczane jako pominięte'),
    adopt: flag.describe('true - przejęcie dashboardów spoza blueprintu (szablon dashboardu) nie jest oznaczane jako pominięte'),
});

export const queueFilterSchema = z.object({
    status: z.enum(['pending', 'processing', 'done', 'failed', 'duplicate']).optional().describe('Tylko zadania o tym statusie'),
    limit: z.coerce.number().int().min(1).max(500).default(50).describe('Liczba zadań (najnowsze)'),
});

export const databaseQuerySchema = z.object({
    database: z.string().min(1).optional().describe('Baza InfluxDB (domyślnie INFLUXDB_DATABASE)'),
});

export const cascadeQuerySchema = z.object({
    cascade: z.enum(['true', 'false']).optional().describe('false - nie usuwaj powiązanych reguł alertów'),
});

const formats = z.array(z.enum(['html', 'pdf', 'package']));

const quarter = z.string().regex(/^\d{4}-?Q[1-4]$/i, 'Kwartał, np. "2026Q3"')
    .describe('Raport za kwartał, np. 2026Q3 (zamiast from / to); wykresy z własnym zakresem - jak zaraz po kwartale');

export const runReportSchema = z.object({
    email: z.boolean().optional().describe('Wysyłka e-mail (domyślnie wg definicji)'),
    recipients: z.array(z.string()).optional().describe('Odbiorcy zamiast tych z definicji'),
    formats: formats.optional().describe('Formaty plików (domyślnie wg definicji)'),
    from: z.string().optional().describe('Początek zakresu, np. now-1M/M, 2026-09-01'),
    to: z.string().optional().describe('Koniec zakresu, np. now-1M/M, 2026-09-30'),
    quarter: quarter.optional(),
}).strict();

export const renderReportSchema = z.object({
    format: z.enum(['html', 'pdf']).default('pdf'),
    from: z.string().optional().describe('Początek zakresu, np. now-3d/d'),
    to: z.string().optional().describe('Koniec zakresu'),
    quarter: quarter.optional(),
});
