import { Dashboard } from './dashboard';
import { DashboardDocument } from './dashboard-document';

export interface DashboardSummary {
    uid: string;
    title: string;
    folderUid?: string;
    tags: string[];
}

export interface DashboardRepository {
    list(): Promise<DashboardSummary[]>;
    findByUid(uid: string): Promise<Dashboard | null>;
    /** @throws ConflictError gdy dashboard o tym UID już istnieje */
    create(dashboard: Dashboard): Promise<Dashboard>;
    update(dashboard: Dashboard): Promise<Dashboard>;
    delete(uid: string): Promise<void>;
    /** Dashboard jako dokument JSON (szablony) - bez mapowania paneli na model domeny */
    findDocument(uid: string): Promise<DashboardDocument | null>;
    /** Zapis dokumentu: nowy (create) albo nadpisanie istniejącego (z wersją) */
    saveDocument(document: DashboardDocument, existing: boolean): Promise<void>;
}
