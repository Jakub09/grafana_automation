import { ValidationError } from '../../shared/errors';
import { DataPoint } from '../metrics/time-series';
import { CLASSIC_PALETTE, resolveColor } from './palette';
import { displayUnitsFor, isRateUnit, UNIT_DIVIDERS, unitLabel, Units } from './units';

export interface SeriesStyle {
    fill: boolean; // wypełnienie pod linią
    dashed: boolean; // linia przerywana
    width: number; // grubość linii
}

export interface ChartSeries {
    label: string;
    color: string; // zawsze hex
    points: readonly DataPoint[];
    style: SeriesStyle;
    /** Seria wyliczona przez analizę (trend, średnia...), a nie pobrana z bazy */
    derived: boolean;
    /** Nie rysowana (np. zastąpiona średnią kroczącą), ale nadal liczona w statystykach */
    hidden: boolean;
    /** right - seria w jednostce prawej osi (rightUnit), np. procent przy wykresie w GB */
    axis: 'left' | 'right';
}

/** Pionowy znacznik chwili na osi czasu (np. moment przekroczenia progu) */
export interface ChartMarker {
    timestamp: number;
    label: string;
    color: string; // hex
}

/** Oznaczenie nagłej zmiany na serii: trójkąt w punkcie i pionowa linia z numerem (opis pod tabelą raportu) */
export interface ChartEvent {
    timestamp: number;
    value: number; // jednostki danych
    axis: 'left' | 'right';
    direction: 'rise' | 'fall';
    /** null - bez opisu pod tabelą: pusty trójkąt bez numeru i linii */
    number: number | null;
}

export const EVENT_COLORS = { rise: '#2f6db0', fall: '#257a78', excluded: '#6B7280' };

export interface ChartOptions {
    title: string;
    yLabel?: string;
    baseUnits?: Units;
    width?: number;
    height?: number;
    /** Zakres osi X (ms) - wykres pokazuje cały wybrany okres, także bez danych na brzegach */
    xRange?: { from: number; to: number };
    /** Stały zakres osi Y w jednostkach danych (np. 0-100 dla procentów) */
    yMin?: number;
    yMax?: number;
    /** Jednostka Grafany prawej osi Y (serie z axis "right") */
    rightUnit?: string;
    /** Jednostka Grafany lewej osi Y - procenty (percent, percentunit 0-1 -> 0-100%); bajty przez baseUnits */
    unit?: string;
}

const SOURCE_STYLE: SeriesStyle = { fill: true, dashed: false, width: 2 };
const DERIVED_STYLE: SeriesStyle = { fill: false, dashed: false, width: 2 };

/**
 * Niezależny od silnika opis wykresu - renderowany przez gnuplot albo canvas.
 */
export class Chart {
    readonly title: string;
    readonly yLabel: string;
    readonly baseUnits: Units;
    readonly width: number;
    readonly height: number;
    readonly yMin?: number;
    readonly yMax?: number;
    readonly rightUnit?: string;
    readonly unit?: string;
    private _xRange?: { from: number; to: number };
    private readonly _series: ChartSeries[] = [];
    private readonly _notes: string[] = [];
    private readonly _markers: ChartMarker[] = [];
    private readonly _events: ChartEvent[] = [];

    constructor(options: ChartOptions) {
        if (!options.title?.trim()) {
            throw new ValidationError('Wykres musi mieć tytuł');
        }
        this.title = options.title;
        this.yLabel = options.yLabel ?? '';
        this.baseUnits = options.baseUnits ?? 'none';
        this.width = options.width ?? 1200;
        this.height = options.height ?? 600;
        this._xRange = options.xRange && { ...options.xRange };
        this.yMin = options.yMin;
        this.yMax = options.yMax;
        this.rightUnit = options.rightUnit;
        this.unit = options.unit;
    }

    /** Dodaje serię; bez koloru (lub z nieznanym) dostaje kolejny kolor palety */
    public addSeries(
        label: string,
        points: readonly DataPoint[],
        color?: string | null,
        options: { style?: Partial<SeriesStyle>; derived?: boolean; axis?: 'left' | 'right' } = {},
    ): void {
        const resolved = resolveColor(color) ?? CLASSIC_PALETTE[this._series.length % CLASSIC_PALETTE.length];
        const derived = options.derived ?? false;
        this._series.push({
            label,
            color: resolved,
            points,
            style: { ...(derived ? DERIVED_STYLE : SOURCE_STYLE), ...options.style },
            derived,
            hidden: false,
            axis: options.axis ?? 'left',
        });
    }

    /** Ukrywa serie źródłowe o tych etykietach (serie pochodne o tej samej etykiecie zostają) */
    public hideSeries(labels: readonly string[]): void {
        for (const s of this._series) {
            if (!s.derived && labels.includes(s.label)) s.hidden = true;
        }
    }

    /** Poszerza oś X w przód (np. prognoza trendu) */
    public extendXRange(to: number): void {
        if (this._xRange && to > this._xRange.to) this._xRange = { ...this._xRange, to };
    }

    public addNote(note: string): void {
        this._notes.push(note);
    }

    public addMarker(timestamp: number, label: string, color?: string | null): void {
        this._markers.push({ timestamp, label, color: resolveColor(color) ?? '#C4162A' });
    }

    public addEvent(event: ChartEvent): void {
        this._events.push(event);
    }

    /** Zdarzenia w zakresie osi X */
    public get events(): readonly ChartEvent[] {
        const range = this._xRange;
        return range ? this._events.filter(e => e.timestamp >= range.from && e.timestamp <= range.to) : this._events;
    }

    /** Znaczniki w zakresie osi X */
    public get markers(): readonly ChartMarker[] {
        const range = this._xRange;
        return range ? this._markers.filter(m => m.timestamp >= range.from && m.timestamp <= range.to) : this._markers;
    }

    public get series(): readonly ChartSeries[] {
        return this._series;
    }

    /** Serie do narysowania */
    public get visibleSeries(): readonly ChartSeries[] {
        return this._series.filter(s => !s.hidden && s.points.length > 0);
    }

    /** Serie pobrane z bazy (bez wyliczonych przez analizy) */
    public get sourceSeries(): readonly ChartSeries[] {
        return this._series.filter(s => !s.derived);
    }

    public get notes(): readonly string[] {
        return this._notes;
    }

    public get xRange(): { from: number; to: number } | undefined {
        return this._xRange;
    }

    public get isEmpty(): boolean {
        return this.sourceSeries.every(s => s.points.length === 0);
    }

    /** Czy wykres ma prawą oś Y */
    public get hasRightAxis(): boolean {
        return this.visibleSeries.some(s => s.axis === 'right');
    }

    /** Mnożnik wartości prawej osi do wyświetlenia (percentunit 0-1 -> 0-100%) */
    public get rightScale(): number {
        return this.rightUnit === 'percentunit' ? 100 : 1;
    }

    public get rightAxisTitle(): string {
        if (this.rightUnit === 'percent' || this.rightUnit === 'percentunit') return '[%]';
        if (this.rightUnit === 'bool') return '[0/1]';
        const label = unitLabel(this.rightUnit);
        if (label) return `[${label}]`;
        return this.rightUnit && this.rightUnit !== 'short' && this.rightUnit !== 'none' ? `[${this.rightUnit}]` : '';
    }

    /** Jednostka wyświetlana lewej osi, dobrana do największej wartości (GB -> TB -> PB) */
    public get displayUnits(): Units {
        let max = 0;
        for (const s of this.visibleSeries.filter(x => x.axis === 'left')) {
            for (const p of s.points) max = Math.max(max, p.value);
        }
        return displayUnitsFor(this.baseUnits, max);
    }

    /** Dzielnik przeliczający wartości z jednostki bazowej na wyświetlaną */
    public get valueDivider(): number {
        if (this.unit === 'percentunit') return 0.01;
        return UNIT_DIVIDERS[this.displayUnits] / UNIT_DIVIDERS[this.baseUnits];
    }

    /** Jednostka wartości lewej osi do opisów (TB, MB/s, %, ms), pusta dla liczb bez jednostki */
    public get displayUnitLabel(): string {
        if (this.displayUnits !== 'none') return `${this.displayUnits}${isRateUnit(this.unit) ? '/s' : ''}`;
        if (this.unit === 'percent' || this.unit === 'percentunit') return '%';
        return unitLabel(this.unit);
    }

    public get yAxisTitle(): string {
        const units = this.displayUnitLabel;
        return [this.yLabel, units ? `[${units}]` : ''].filter(Boolean).join(' ');
    }
}

/** Format etykiet osi czasu wg długości zakresu: godziny (do 3 dni), daty z rokiem (do 2 lat), miesiące */
export type TimeAxisFormat = 'datetime' | 'date' | 'month';

export function timeAxisFormat(rangeMs: number): TimeAxisFormat {
    const day = 86_400_000;
    return rangeMs <= 3 * day ? 'datetime' : rangeMs <= 730 * day ? 'date' : 'month';
}
