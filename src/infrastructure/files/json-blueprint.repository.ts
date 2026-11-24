import fs from 'node:fs/promises';
import path from 'node:path';
import { Blueprint, ExtraQuery } from '../../domain/provisioning/blueprint';
import { BlueprintRepository } from '../../domain/provisioning/blueprint.repository';
import { ConflictError, ValidationError } from '../../shared/errors';
import { logger } from '../../shared/logger';
import { parseDurationMs } from '../../domain/shared/time-range';
import { ThresholdCondition } from '../../domain/metrics/expression';
import { blueprintFileSchema, parseWithSchema } from './file-schemas';

/** Blueprinty z plików <blueprintsDir>/<name>.json - jeden plik na schemat danych */
export class JsonBlueprintRepository implements BlueprintRepository {
    constructor(private readonly blueprintsDir: string, private readonly schemasDir: string) {}

    public async list(): Promise<Blueprint[]> {
        let files: string[];
        try {
            files = (await fs.readdir(path.resolve(this.blueprintsDir))).filter(f => f.endsWith('.json')).sort();
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
        const blueprints: Blueprint[] = [];
        for (const file of files) {
            try {
                blueprints.push(await this.load(path.basename(file, '.json')));
            } catch (error) {
                logger.error(`[Blueprints] Pominięto niepoprawny blueprint "${file}":`, (error as Error).message);
            }
        }
        return blueprints;
    }

    public async findByName(name: string): Promise<Blueprint | null> {
        this.checkName(name);
        try {
            return await this.load(name);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
        }
    }

    public async saveDraft(name: string, draft: Record<string, unknown>, overwrite = false): Promise<string> {
        this.checkName(name);
        const file = this.fileOf(name);
        const schema = path.relative(path.dirname(file), path.resolve(this.schemasDir, 'blueprint.schema.json')).split(path.sep).join('/');
        await fs.mkdir(path.dirname(file), { recursive: true });
        try {
            await fs.writeFile(file, JSON.stringify({ $schema: schema, ...draft }, null, 2) + '\n', { flag: overwrite ? 'w' : 'wx' });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                throw new ConflictError(`Blueprint ${file} już istnieje (użyj --force, żeby nadpisać)`);
            }
            throw error;
        }
        return file;
    }

    private checkName(name: string): void {
        if (!/^[\w.-]+$/.test(name)) throw new ValidationError(`Niepoprawna nazwa blueprintu: ${name}`);
    }

    private fileOf(name: string): string {
        return path.resolve(this.blueprintsDir, `${name}.json`);
    }

    /** Szablon dashboardu (JSON Grafany) - błąd odczytu nie jest "brakiem blueprintu" (ENOENT) */
    private async loadTemplate(file: string): Promise<Record<string, unknown>> {
        let raw: string;
        try {
            raw = await fs.readFile(file, 'utf-8');
        } catch (error) {
            throw new ValidationError(`dashboardTemplate: nie można odczytać ${file}: ${(error as Error).message}`);
        }
        try {
            const json: unknown = JSON.parse(raw);
            if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('to nie jest obiekt JSON dashboardu');
            return json as Record<string, unknown>;
        } catch (error) {
            throw new ValidationError(`dashboardTemplate: niepoprawny JSON w ${file}: ${(error as Error).message}`);
        }
    }

    private async load(name: string): Promise<Blueprint> {
        const file = this.fileOf(name);
        const raw = await fs.readFile(file, 'utf-8');
        let json: unknown;
        try {
            json = JSON.parse(raw);
        } catch (error) {
            throw new ValidationError(`Niepoprawny JSON w ${file}: ${(error as Error).message}`);
        }
        const { $schema: _schema, alert, field, fields, connectNulls, panelQueries, extraQueries, panels, dashboardTemplate, grouping, ...rest }
            = parseWithSchema(blueprintFileSchema, json, file);
        const template = dashboardTemplate ? await this.loadTemplate(path.resolve(path.dirname(file), dashboardTemplate)) : undefined;
        // "expression" w pliku -> zapytanie typu math w domenie
        type FileQuery = { expression?: string; query?: string; threshold?: { input: string; evaluator: ThresholdCondition['evaluator']; value?: number; range?: [number, number] } }
            & Omit<ExtraQuery, 'query' | 'type' | 'condition'>;
        const toQuery = ({ expression, query, threshold, ...q }: FileQuery): ExtraQuery =>
            threshold ? {
                ...q, query: threshold.input, type: 'threshold',
                condition: { evaluator: threshold.evaluator, params: threshold.value !== undefined ? [threshold.value] : [...threshold.range!] },
            }
            : expression ? { ...q, query: expression, type: 'math' } : { ...q, query: query! };

        return new Blueprint({
            ...rest,
            name,
            // przy szablonie panel = dashboard (aktywność liczona na wartość dashboardTag)
            grouping: { ...grouping, panelTag: grouping.panelTag ?? grouping.dashboardTag ?? '' },
            ...(template ? { dashboardTemplate: template, dashboardTemplateFile: dashboardTemplate } : {}),
            fields: fields ?? [field!],
            ...(panelQueries ? { panelQueries: panelQueries.map(toQuery) } : {}),
            ...(extraQueries ? { extraQueries: extraQueries.map(toQuery) } : {}),
            ...(panels ? { panels: panels.map(p => ({ ...p, queries: p.queries.map(toQuery) })) } : {}),
            connectNulls: typeof connectNulls === 'string' ? parseDurationMs(connectNulls) : connectNulls,
            alert: alert && {
                condition: { threshold: alert.threshold, evaluator: alert.evaluator, reducer: alert.reducer },
                field: alert.field,
                showOnChart: alert.showOnChart,
                unit: alert.unit,
                pendingPeriod: alert.pendingPeriod,
                ...(alert.noDataState ? { noDataState: alert.noDataState } : {}),
                ...(alert.execErrState ? { execErrState: alert.execErrState } : {}),
                lookbackSeconds: alert.lookbackSeconds,
                interval: alert.interval,
                ruleGroup: alert.ruleGroup,
                labels: { severity: alert.severity, ...alert.labels },
                receiver: alert.receiver,
                ...(alert.notification ? { notification: alert.notification } : {}),
                ...(alert.evaluationInterval ? { evaluationInterval: alert.evaluationInterval } : {}),
                scope: alert.scope,
                ...(alert.panelTitle ? { panelTitle: alert.panelTitle } : {}),
                ...(alert.queries ? {
                    queries: alert.queries.map(n => (n.expression
                        ? { refId: n.refId, query: n.expression, type: 'math' as const }
                        : { refId: n.refId, query: n.query! })),
                    conditionRefId: alert.conditionRefId,
                } : {}),
            },
        });
    }
}
