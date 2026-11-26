import fs from 'node:fs/promises';
import path from 'node:path';
import { ReportEventRepository } from '../../application/ports';
import { eventTime, StoredEvent } from '../../domain/reporting/events';
import { ValidationError } from '../../shared/errors';
import { logger } from '../../shared/logger';
import { parseWithSchema, reportEventsFileSchema } from './file-schemas';

const EVENTS_FILE = 'events.json';

/** Zdarzenia raportów w plikach <reportsDir>/<id>/events.json - edytowanych też przez użytkownika (wyjaśnienia) */
export class JsonReportEventRepository implements ReportEventRepository {
    constructor(private readonly reportsDir: string, private readonly schemasDir: string) {}

    private fileOf(reportId: string): string {
        if (!/^[\w.-]+$/.test(reportId)) throw new ValidationError(`Niepoprawny identyfikator raportu: ${reportId}`);
        return path.resolve(this.reportsDir, reportId, EVENTS_FILE);
    }

    public async load(reportId: string): Promise<StoredEvent[]> {
        const file = this.fileOf(reportId);
        let content: string;
        try {
            content = await fs.readFile(file, 'utf-8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
        let json: unknown;
        try {
            json = JSON.parse(content);
        } catch (error) {
            throw new ValidationError(`Niepoprawny JSON w ${file}: ${(error as Error).message}`);
        }
        return parseWithSchema(reportEventsFileSchema, json, file).events
            .map((e, i) => ({ ...e, id: e.id ?? `${e.chart}-${e.time.slice(0, 10).replace(/-/g, '')}-${e.type}-recznie${i + 1}` }))
            .map(({ id, ...rest }) => ({ id, ...rest }));
    }

    public async update(reportId: string, change: (current: StoredEvent[]) => StoredEvent[]): Promise<string> {
        const file = this.fileOf(reportId);
        const current = await this.load(reportId);
        const next = change(current);
        if (JSON.stringify(next) === JSON.stringify(current)) return file;

        const content = `${JSON.stringify({
            $schema: path.relative(path.dirname(file), path.resolve(this.schemasDir, 'report-events.schema.json')).split(path.sep).join('/'),
            // najnowsze na górze - to je zwykle trzeba opisać
            events: [...next].sort((a, b) => eventTime(b.time) - eventTime(a.time)),
        }, null, 2)}\n`;
        // plik tymczasowy + rename: przerwany zapis nie zostawi uciętego pliku z wyjaśnieniami
        const temporary = `${file}.${process.pid}.tmp`;
        try {
            await fs.writeFile(temporary, content, 'utf-8');
            await fs.rename(temporary, file);
        } catch (error) {
            await fs.rm(temporary, { force: true }).catch(() => undefined);
            throw error;
        }
        logger.info(`Zdarzenia raportu ${reportId}: zapisano ${file} (${next.length})`, { events: { report: reportId, file, before: current.length, after: next.length } });
        return file;
    }
}
