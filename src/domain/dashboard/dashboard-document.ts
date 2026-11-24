/**
 * Dashboard jako dokument JSON Grafany (spec), bez modelu paneli domeny - dla dashboardów z szablonu
 * (panele stat, tabele, state-timeline, transformacje, zmienne), których aplikacja nie modeluje.
 */
export interface DashboardDocument {
    uid: string;
    folderUid?: string;
    spec: Record<string, unknown>;
    /** Wersja zasobu (optimistic locking) - przy zapisie istniejącego dashboardu */
    version?: string;
}

type Json = unknown;
const isObject = (v: Json): v is Record<string, Json> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Grafana przy zapisie usuwa null, puste listy / obiekty / teksty - porównujemy bez nich */
function prune(value: Json): Json {
    if (Array.isArray(value)) {
        const items = value.map(prune).filter(v => v !== undefined);
        return items.length ? items : undefined;
    }
    if (isObject(value)) {
        const entries = Object.entries(value).map(([k, v]) => [k, prune(v)] as const).filter(([, v]) => v !== undefined);
        return entries.length ? Object.fromEntries(entries) : undefined;
    }
    return value === null || value === '' ? undefined : value;
}

/**
 * Czy wartość z Grafany zawiera wszystko z szablonu: obiekty - klucze szablonu (pola dodane przez Grafanę, np.
 * "weekStart", "timepicker", nie są różnicą), listy - ta sama długość i elementy po kolei, reszta - równość.
 */
function covers(current: Json, desired: Json): boolean {
    if (desired === undefined) return true;
    if (Array.isArray(desired)) {
        return Array.isArray(current) && current.length === desired.length && desired.every((d, i) => covers(current[i], d));
    }
    if (isObject(desired)) {
        return isObject(current) && Object.entries(desired).every(([k, d]) => covers(current[k], d));
    }
    return current === desired;
}

/** Pola specyfikacji, które ustala Grafana (UID z metadanych, wersje, migracja schematu) */
const IGNORED_KEYS = new Set(['id', 'uid', 'version', 'iteration', 'schemaVersion', 'panels']);

/** Panele po tytule, łącznie z panelami zwiniętych wierszy (duplikaty tytułu - z numerem) */
function panelsByTitle(spec: Record<string, Json>): Map<string, Record<string, Json>> {
    const result = new Map<string, Record<string, Json>>();
    const walk = (list: Json) => {
        for (const panel of Array.isArray(list) ? list : []) {
            if (!isObject(panel)) continue;
            const base = `${String(panel.title ?? '')} [${String(panel.type ?? '')}]`;
            let key = base;
            for (let n = 2; result.has(key); n++) key = `${base} #${n}`;
            const { panels, ...rest } = panel;
            result.set(key, rest);
            walk(panels);
        }
    };
    walk(spec.panels);
    return result;
}

export interface DocumentChange {
    field: string;
    before: unknown;
    after: unknown;
}

/**
 * Różnice między dashboardem w Grafanie a dokumentem z szablonu: ustawienia dashboardu (zmienne, adnotacje, czas...)
 * i panele (nowe, usunięte, zmienione pola panelu). Pusty wynik - dashboard zgodny z szablonem.
 */
export function diffDashboardDocument(current: Record<string, unknown>, desired: Record<string, unknown>): DocumentChange[] {
    const cur = (prune(current) ?? {}) as Record<string, Json>;
    const want = (prune(desired) ?? {}) as Record<string, Json>;
    const changes: DocumentChange[] = [];
    for (const [key, value] of Object.entries(want)) {
        if (IGNORED_KEYS.has(key) || covers(cur[key], value)) continue;
        changes.push({ field: key, before: cur[key] ?? null, after: value });
    }
    const curPanels = panelsByTitle(cur);
    const wantPanels = panelsByTitle(want);
    for (const [key, panel] of wantPanels) {
        const existing = curPanels.get(key);
        if (!existing) {
            changes.push({ field: `panel "${key}"`, before: null, after: '(nowy)' });
            continue;
        }
        for (const [field, value] of Object.entries(panel)) {
            if (!covers(existing[field], value)) changes.push({ field: `panel "${key}": ${field}`, before: existing[field] ?? null, after: value });
        }
    }
    for (const key of curPanels.keys()) {
        if (!wantPanels.has(key)) changes.push({ field: `panel "${key}"`, before: '(jest)', after: null });
    }
    return changes;
}
