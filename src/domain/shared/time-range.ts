import { ValidationError } from '../../shared/errors';
import { formatDisplayDay, formatIsoDay } from '../../shared/time-format';

/** Q - kwartał kalendarzowy (styczeń-marzec, kwiecień-czerwiec...) */
type TimeUnit = 's' | 'm' | 'h' | 'd' | 'w' | 'M' | 'Q' | 'y';

/** Zakres w konfiguracji: "7d" (ostatnie 7 dni) albo { from, to } jak w Grafanie */
export type TimeRangeSpec = string | { from: string; to?: string };

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const RELATIVE = /^now((?:[+-]\d+[smhdwMQy]|\/[smhdwMQy])*)$/;
const OPERATION = /([+-])(\d+)([smhdwMQy])|\/([smhdwMQy])/g;
const SHORTHAND = /^(\d+)([smhdwMQy])$/;
const QUARTER = /^(\d{4})-?Q([1-4])$/i;

/** Okres w plikach konfiguracyjnych, np. "6h", "7d", "1M", "1Q" */
export const PERIOD_PATTERN = /^\d+[smhdwMQy]$/;

function add(date: Date, amount: number, unit: TimeUnit): Date {
    const d = new Date(date);
    switch (unit) {
        case 's': d.setSeconds(d.getSeconds() + amount); break;
        case 'm': d.setMinutes(d.getMinutes() + amount); break;
        case 'h': d.setHours(d.getHours() + amount); break;
        case 'd': d.setDate(d.getDate() + amount); break;
        case 'w': d.setDate(d.getDate() + amount * 7); break;
        case 'M': return addMonths(d, amount);
        case 'Q': return addMonths(d, amount * 3);
        case 'y': return addMonths(d, amount * 12);
    }
    return d;
}

/** Miesiące z przycięciem dnia jak w Grafanie: 31.03 - 1M = 28.02 (a nie 03.03 jak w setMonth) */
function addMonths(date: Date, amount: number): Date {
    const d = new Date(date);
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + amount);
    const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, lastDay));
    return d;
}

/** Początek jednostki (czas lokalny; tydzień od poniedziałku) */
function startOf(date: Date, unit: TimeUnit): Date {
    const d = new Date(date);
    switch (unit) {
        case 'y': d.setMonth(0, 1); d.setHours(0, 0, 0, 0); break;
        case 'Q': d.setMonth(Math.floor(d.getMonth() / 3) * 3, 1); d.setHours(0, 0, 0, 0); break;
        case 'M': d.setDate(1); d.setHours(0, 0, 0, 0); break;
        case 'w': d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); d.setHours(0, 0, 0, 0); break;
        case 'd': d.setHours(0, 0, 0, 0); break;
        case 'h': d.setMinutes(0, 0, 0); break;
        case 'm': d.setSeconds(0, 0); break;
        case 's': d.setMilliseconds(0); break;
    }
    return d;
}

/**
 * Wyrażenie czasu jak w Grafanie: "now", "now-7d", "now-1M/M", "now/w", albo data "2026-09-01" / "2026-09-01 12:00".
 * Zaokrąglenie "/X" i sama data bez godziny dla końca zakresu (roundUp) oznaczają koniec jednostki:
 * { from: "now-1M/M", to: "now-1M/M" } to cały poprzedni miesiąc (kwartał: "now-1Q/Q"), { to: "2026-09-30" } - do końca tego dnia.
 */
export function parseTimeExpression(expression: string, now: Date, roundUp = false): Date {
    const expr = expression.trim();

    const iso = expr.match(ISO_DATE);
    if (iso) {
        const [, y, mo, d, h, mi, s] = iso;
        const date = new Date(+y, +mo - 1, +d, h ? +h : 0, mi ? +mi : 0, s ? +s : 0);
        if (isNaN(date.getTime()) || date.getMonth() !== +mo - 1) throw new ValidationError(`Niepoprawna data: "${expression}"`);
        return roundUp && !h ? new Date(add(date, 1, 'd').getTime() - 1) : date;
    }

    const rel = expr.match(RELATIVE);
    if (!rel) {
        throw new ValidationError(`Niepoprawne wyrażenie czasu: "${expression}" (np. "now-7d", "now-1M/M", "2026-09-01")`);
    }
    let date = new Date(now);
    for (const op of rel[1].matchAll(OPERATION)) {
        if (op[4]) {
            const unit = op[4] as TimeUnit;
            date = startOf(date, unit);
            if (roundUp) date = new Date(add(date, 1, unit).getTime() - 1);
        } else {
            date = add(date, (op[1] === '-' ? -1 : 1) * Number(op[2]), op[3] as TimeUnit);
        }
    }
    return date;
}

const APPROX_MS: Record<TimeUnit, number> = {
    s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000, M: 30 * 86_400_000, Q: 90 * 86_400_000, y: 365 * 86_400_000,
};

/** Długość okresu w ms, np. "24h", "30d" (miesiąc = 30 dni, kwartał = 90 dni, rok = 365 dni) */
export function parseDurationMs(duration: string): number {
    const m = duration.trim().match(SHORTHAND);
    if (!m) throw new ValidationError(`Niepoprawny okres "${duration}" (np. "6h", "7d", "1M")`);
    return Number(m[1]) * APPROX_MS[m[2] as TimeUnit];
}

export function validateTimeRangeSpec(spec: TimeRangeSpec): void {
    TimeRange.fromSpec(spec, new Date());
}

export class TimeRange {
    private constructor(readonly from: Date, readonly to: Date) {}

    public static of(from: Date, to: Date): TimeRange {
        if (!(from.getTime() < to.getTime())) {
            throw new ValidationError('Początek zakresu czasu musi być wcześniejszy niż koniec');
        }
        return new TimeRange(from, to);
    }

    public static lastHours(hours: number, now: Date = new Date()): TimeRange {
        if (!(hours > 0)) {
            throw new ValidationError(`Zakres czasu musi być dodatni (podano ${hours}h)`);
        }
        return TimeRange.of(new Date(now.getTime() - hours * 3600_000), now);
    }

    /** "7d" -> ostatnie 7 dni; { from, to } -> wyrażenia czasu (to domyślnie "now") */
    public static fromSpec(spec: TimeRangeSpec, now: Date = new Date()): TimeRange {
        if (typeof spec === 'string') {
            const short = spec.trim().match(SHORTHAND);
            if (!short) throw new ValidationError(`Niepoprawny zakres "${spec}" (np. "24h", "7d", "1M")`);
            return TimeRange.of(add(now, -Number(short[1]), short[2] as TimeUnit), now);
        }
        return TimeRange.of(parseTimeExpression(spec.from, now), parseTimeExpression(spec.to ?? 'now', now, true));
    }

    /**
     * Okres do porównania: "previous" - tej samej długości tuż przed, albo przesunięcie kalendarzowe, np. "1M", "7d", "1y".
     * Zakres "do końca jednostki" (np. cały wrzesień) przesunięty o "1M" daje cały sierpień.
     */
    public shiftedBack(period: string = 'previous'): TimeRange {
        if (period === 'previous') {
            const length = this.to.getTime() - this.from.getTime();
            return TimeRange.of(new Date(this.from.getTime() - length), new Date(this.to.getTime() - length));
        }
        const m = period.trim().match(SHORTHAND);
        if (!m) throw new ValidationError(`Niepoprawny okres porównania "${period}" (np. "previous", "7d", "1M")`);
        const amount = -Number(m[1]);
        const unit = m[2] as TimeUnit;
        // koniec liczony od chwili tuż po zakresie: 30.09 23:59:59.999 + 1 ms - 1M = 01.09, minus 1 ms = 31.08 23:59:59.999
        const to = new Date(add(new Date(this.to.getTime() + 1), amount, unit).getTime() - 1);
        return TimeRange.of(add(this.from, amount, unit), to);
    }

    /** Ten sam okres n lat wcześniej (te same daty), np. wrzesień 2026 -> wrzesień 2025; 29.02 -> 28.02 */
    public yearsBack(years: number): TimeRange {
        const to = new Date(add(new Date(this.to.getTime() + 1), -years, 'y').getTime() - 1);
        const from = add(this.from, -years, 'y');
        // doba kończąca się 29.02: oba końce trafiają na 28.02 - zostaje ta sama długość
        return from < to ? TimeRange.of(from, to) : TimeRange.of(new Date(to.getTime() - (this.to.getTime() - this.from.getTime())), to);
    }

    /** Chwila sprzed n lat na osi bieżącego okresu (ta sama data i godzina); null - 29.02 bez odpowiednika */
    public static yearsForward(timestamp: number, years: number): number | null {
        const date = new Date(timestamp);
        const shifted = add(date, years, 'y');
        return shifted.getDate() === date.getDate() ? shifted.getTime() : null;
    }

    /**
     * Kwartał "2026Q3" / "2026-Q3" jako zakres raportu. asOf - chwila, względem której liczyć pozostałe zakresy raportu
     * (np. trend roczny), tak jak przy uruchomieniu zaraz po kwartale. Trwający kwartał kończy się teraz.
     */
    public static quarter(spec: string, now: Date = new Date()): { range: TimeRange; asOf: Date } {
        const m = spec.trim().match(QUARTER);
        if (!m) throw new ValidationError(`Niepoprawny kwartał "${spec}" (np. "2026Q3")`);
        const from = new Date(Number(m[1]), (Number(m[2]) - 1) * 3, 1);
        const next = add(from, 1, 'Q');
        if (from >= now) throw new ValidationError(`Kwartał ${spec} jeszcze się nie zaczął`);
        return next <= now ? { range: TimeRange.of(from, new Date(next.getTime() - 1)), asOf: next } : { range: TimeRange.of(from, now), asOf: now };
    }

    /** Czy zakres to dokładnie jedna jednostka kalendarzowa (cały kwartał, miesiąc, rok, doba) */
    private isWhole(unit: TimeUnit): boolean {
        return startOf(this.from, unit).getTime() === this.from.getTime() && add(this.from, 1, unit).getTime() === this.to.getTime() + 1;
    }

    /** "Q3 2026", "09.2026", "2026" - gdy zakres to cały kwartał / miesiąc / rok kalendarzowy; inaczej null */
    public get calendarLabel(): string | null {
        const year = this.from.getFullYear(), month = this.from.getMonth();
        if (this.isWhole('y')) return String(year);
        if (this.isWhole('Q')) return `Q${month / 3 + 1} ${year}`;
        if (this.isWhole('M')) return `${String(month + 1).padStart(2, '0')}.${year}`;
        return null;
    }

    /** Opis okresu: jak calendarLabel, a dla innych zakresów daty, np. "01.10.2026–25.11.2026" */
    public get periodLabel(): string {
        const [from, to] = [formatDisplayDay(this.from), formatDisplayDay(this.to)];
        return this.calendarLabel ?? (from === to ? from : `${from}–${to}`);
    }

    /** Okres do nazw plików (układa się chronologicznie): "2026-Q3", "2026-09", "2026", "2026-10-01_2026-11-25" */
    public get periodSlug(): string {
        const year = this.from.getFullYear(), month = this.from.getMonth();
        if (this.isWhole('y')) return String(year);
        if (this.isWhole('Q')) return `${year}-Q${month / 3 + 1}`;
        if (this.isWhole('M')) return `${year}-${String(month + 1).padStart(2, '0')}`;
        const [from, to] = [formatIsoDay(this.from), formatIsoDay(this.to)];
        return from === to ? from : `${from}_${to}`;
    }

    /** Rok zakresu do opisów: "2026", a gdy zakres obejmuje przełom roku - "2025/2026" */
    public get yearLabel(): string {
        const from = this.from.getFullYear(), to = this.to.getFullYear();
        return from === to ? String(to) : `${from}/${to}`;
    }

    public get durationSeconds(): number {
        return (this.to.getTime() - this.from.getTime()) / 1000;
    }
}
