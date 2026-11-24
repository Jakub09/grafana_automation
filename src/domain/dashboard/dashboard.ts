import { createHash } from 'node:crypto';
import { NotFoundError, ValidationError } from '../../shared/errors';
import { GRID_COLUMNS, GridPosition, nextGridPosition } from './grid-layout';
import { Panel, PanelChanges, PanelQuery, PanelThreshold } from './panel';

/** Element układu, który nie jest panelem domenowym (np. wiersz "row") - zajmuje id i miejsce w siatce */
export interface LayoutItem {
    id: number;
    gridPos: GridPosition;
}

export interface DashboardProps {
    uid: string;
    title: string;
    folderUid?: string;
    tags: string[];
    panels: Panel[];
    layoutItems: LayoutItem[];
    timeFrom: string;
    timeTo: string;
    refresh?: string;
    version?: string; // wersja zasobu (optimistic locking)
    passthrough?: unknown;
}

export interface NewPanel {
    title: string;
    type?: string;
    description?: string;
    gridPos?: GridPosition;
    datasourceUid?: string;
    unit?: string;
    axisLabel?: string;
    fixedColor?: string;
    min?: number;
    max?: number;
    thresholds?: PanelThreshold[];
    /** Łączenie linii nad brakami danych (Grafana "Connect null values"): true - zawsze, false - nigdy, liczba - poniżej tylu ms */
    spanNulls?: boolean | number;
    /** Grafana "Min interval": najmniejszy $__interval panelu, np. "1d" przy danych dziennych (mniej pustych kubełków) */
    minInterval?: string;
    queries: PanelQuery[];
}

export interface NewDashboard {
    title: string;
    uid?: string;
    folderUid?: string;
    tags?: string[];
    timeFrom?: string;
    timeTo?: string;
    refresh?: string;
    /** Blueprint, który generuje dashboard - tag "blueprint:<nazwa>" */
    blueprint?: string;
}

const UID_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/;
const BLUEPRINT_TAG = 'blueprint:';

/**
 * Tag dashboardu wygenerowanego z blueprintu. Po przeniesieniu do innego folderu UID nie wynika już z folderu
 * i tytułu - dashboard jest rozpoznawany po tym tagu (tagi zostają też po edycji dashboardu w Grafanie).
 */
export const blueprintTag = (name: string) => `${BLUEPRINT_TAG}${name}`;
export const blueprintOfTags = (tags: readonly string[]): string | undefined =>
    tags.find(t => t.startsWith(BLUEPRINT_TAG))?.slice(BLUEPRINT_TAG.length);

/**
 * Agregat: dashboard wraz z panelami. Wszystkie zmiany paneli przechodzą przez dashboard,
 * który pilnuje unikalności id i układu siatki.
 */
export class Dashboard {
    private constructor(private props: DashboardProps) {}

    public static create(input: NewDashboard): Dashboard {
        if (!input.title?.trim()) {
            throw new ValidationError('Dashboard musi mieć tytuł');
        }
        const uid = input.uid ?? Dashboard.uidFor(input.folderUid, input.title);
        if (!UID_PATTERN.test(uid)) {
            throw new ValidationError(`Niepoprawny UID dashboardu: ${uid}`);
        }
        return new Dashboard({
            uid,
            title: input.title.trim(),
            folderUid: input.folderUid,
            tags: [...new Set([...input.tags ?? [], ...(input.blueprint ? [blueprintTag(input.blueprint)] : [])])],
            panels: [],
            layoutItems: [],
            timeFrom: input.timeFrom ?? 'now-7d',
            timeTo: input.timeTo ?? 'now',
            refresh: input.refresh ?? '5m',
        });
    }

    public static restore(props: DashboardProps): Dashboard {
        return new Dashboard({ ...props, panels: [...props.panels], layoutItems: [...props.layoutItems] });
    }

    /**
     * Deterministyczny UID z folderu i tytułu - ponowne wygenerowanie tego samego
     * dashboardu daje konflikt zamiast duplikatu.
     */
    public static uidFor(folderUid: string | undefined, title: string): string {
        return createHash('sha256').update(`${folderUid ?? ''}/${title.trim()}`).digest('hex').substring(0, 14);
    }

    public get uid(): string { return this.props.uid; }
    public get title(): string { return this.props.title; }
    public get folderUid(): string | undefined { return this.props.folderUid; }
    public get tags(): readonly string[] { return this.props.tags; }
    public get panels(): readonly Panel[] { return this.props.panels; }
    public get layoutItems(): readonly LayoutItem[] { return this.props.layoutItems; }
    public get timeFrom(): string { return this.props.timeFrom; }
    public get timeTo(): string { return this.props.timeTo; }
    public get refresh(): string | undefined { return this.props.refresh; }
    public get blueprint(): string | undefined { return blueprintOfTags(this.props.tags); }
    public get version(): string | undefined { return this.props.version; }
    public get passthrough(): unknown { return this.props.passthrough; }

    public rename(title: string): void {
        if (!title?.trim()) throw new ValidationError('Dashboard musi mieć tytuł');
        this.props.title = title.trim();
    }

    /** Zakres czasu i odświeżanie dashboardu (refresh "" - bez automatycznego odświeżania) */
    public setTimeSettings(settings: { timeFrom?: string; refresh?: string }): void {
        if (settings.timeFrom !== undefined) this.props.timeFrom = settings.timeFrom;
        if (settings.refresh !== undefined) this.props.refresh = settings.refresh;
    }

    /** Przeniesienie do innego folderu - UID zostaje (linki do dashboardu działają dalej) */
    public moveTo(folderUid: string, blueprint?: string): void {
        if (!folderUid.trim()) throw new ValidationError('Folder docelowy nie może być pusty');
        this.props.folderUid = folderUid;
        if (blueprint && !this.props.tags.includes(blueprintTag(blueprint))) this.props.tags = [...this.props.tags, blueprintTag(blueprint)];
    }

    public setTags(tags: string[]): void {
        this.props.tags = [...new Set(tags)];
    }

    public getPanel(panelId: number): Panel {
        const panel = this.props.panels.find(p => p.id === panelId);
        if (!panel) {
            throw new NotFoundError(`Panel o id ${panelId} nie istnieje w dashboardzie "${this.title}"`);
        }
        return panel;
    }

    public findPanelByTitle(title: string): Panel | undefined {
        return this.props.panels.find(p => p.title === title);
    }

    /** @param size rozmiar panelu dokładanego na koniec układu (domyślnie 12 × 8 - dwa w wierszu) */
    public addPanel(input: NewPanel, size?: { w: number; h: number }): Panel {
        const occupied = [...this.props.panels.map(p => p.gridPos), ...this.props.layoutItems.map(l => l.gridPos)];
        const usedIds = [...this.props.panels.map(p => p.id), ...this.props.layoutItems.map(l => l.id)];

        const panel = Panel.create({
            id: Math.max(0, ...usedIds) + 1,
            title: input.title,
            type: input.type ?? 'timeseries',
            description: input.description ?? '',
            gridPos: input.gridPos ?? nextGridPosition(occupied, size?.w, size?.h),
            datasourceUid: input.datasourceUid,
            unit: input.unit,
            axisLabel: input.axisLabel,
            fixedColor: input.fixedColor,
            min: input.min,
            max: input.max,
            thresholds: input.thresholds,
            spanNulls: input.spanNulls,
            minInterval: input.minInterval,
            queries: input.queries,
        });
        this.props.panels.push(panel);
        return panel;
    }

    /**
     * Panel na całą szerokość na samej górze dashboardu; pozostałe panele i wiersze przesuwają się w dół.
     */
    public addPanelAtTop(input: Omit<NewPanel, 'gridPos'>, height = 9): Panel {
        this.props.panels.forEach(panel => panel.moveDown(height));
        this.props.layoutItems = this.props.layoutItems.map(item => ({ ...item, gridPos: { ...item.gridPos, y: item.gridPos.y + height } }));
        return this.addPanel({ ...input, gridPos: { x: 0, y: 0, w: GRID_COLUMNS, h: height } });
    }

    public updatePanel(panelId: number, changes: PanelChanges): Panel {
        const panel = this.getPanel(panelId);
        panel.update(changes);
        return panel;
    }

    /** Układ dashboardu bez wierszy (rows) - tylko taki może być przestawiany automatycznie */
    public get hasRows(): boolean {
        return this.props.layoutItems.length > 0;
    }

    public removePanel(panelId: number): void {
        this.getPanel(panelId);
        this.props.panels = this.props.panels.filter(p => p.id !== panelId);
    }
}
