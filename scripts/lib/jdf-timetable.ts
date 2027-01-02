import path from 'node:path';
import AdmZip from 'adm-zip';
import { downloadLargeZip } from './feed.ts';
import type { ServiceDay } from './time.ts';
import type { PlacedCall, PlacedTrip } from './timetable.ts';
import {
    CALENDAR, LAYOUTS, NOT_VIA, PASSES, SYMBOL, TRIP_CODE_FIELDS, WEEKDAY_SYMBOLS,
    decodeJdf, jdfDate, jdfTime, parseRows,
} from './jdf.ts';

/**
 * CIS JŘ timetables (JDF) read into lines, trips and calendars, and the trips of them that run on a
 * service day. Which timetables a build keeps, and where their stops lie, is the build's own.
 */

export interface JdfStop { name: string; district: string }
export interface JdfTripStop { tariff: number; stopId: string; arrival: string; departure: string; symbols: Set<string> }
export interface JdfTrip { symbols: Set<string>; calendar: { type: string; from: string; to: string }[]; stops: JdfTripStop[] }
export interface Timetable {
    line: string;
    designation: string | null;
    lineType: string;
    routeType: string;
    isDetour: boolean;
    validFrom: string;
    validTo: string;
    variant: string;
    stops: Map<string, JdfStop>;
    lineStops: { tariff: number; stopId: string }[];
    trips: Map<string, JdfTrip>;
}

/** The parts of a timetable a build decides by whether to keep it, before the rest is parsed. */
export interface TimetableHeader {
    line: string;
    /** Linky.txt's row. */
    linky: string[];
    /** LinExt.txt's rows. */
    linext: string[][];
    /** Zastavky.txt's rows. */
    zastavky: string[][];
}

export interface TimetableOptions {
    accept: (header: TimetableHeader) => boolean;
    /** JDF `dopravní prostředek` to GTFS route_type. */
    routeTypes: Record<string, string | undefined>;
    /** The type of a timetable naming no known mode; 1.9 timetables carry none and are buses. */
    defaultRouteType: string;
}

/** Parses one JDF timetable, or returns null when the build does not keep it or it is unreadable. */
export function readTimetable(buffer: Buffer, opts: TimetableOptions): Timetable | null {
    const zip = new AdmZip(buffer);
    const files = new Map(zip.getEntries().map(e => [path.basename(e.entryName).toLowerCase(), e]));
    const read = (name: string): string[][] => {
        const entry = files.get(name);
        return entry ? parseRows(decodeJdf(entry.getData())) : [];
    };

    const linky = read('linky.txt')[0];
    if (!linky) return null;
    const line = linky[0]!;
    const linext = read('linext.txt');
    const zastavky = read('zastavky.txt');
    if (!opts.accept({ line, linky, linext, zastavky })) return null;
    const designation = linext.map(r => r[3]).find(d => d && d !== line && d !== String(Number(line))) ?? null;

    const version = read('verzejdf.txt')[0]?.[0];
    const layout = version ? LAYOUTS[version] : undefined;
    if (!layout) {
        console.warn(`Skipping line ${line}: unsupported JDF version ${version}`);
        return null;
    }

    const symbols = new Map(read('pevnykod.txt').map(r => [r[0]!, r[1]!]));
    const symbolsOf = (row: string[], fields: readonly number[]): Set<string> => {
        const out = new Set<string>();
        for (const f of fields) {
            const symbol = symbols.get(row[f]!);
            if (symbol) out.add(symbol);
        }
        return out;
    };

    const stops = new Map<string, JdfStop>();
    for (const r of zastavky) {
        stops.set(r[0]!, { name: [r[1], r[2], r[3]].filter(Boolean).join(','), district: r[4]! });
    }

    const lineStops: { tariff: number; stopId: string }[] = [];
    const lineStopSymbols = new Map<string, Set<string>>();
    for (const r of read('zaslinky.txt')) {
        lineStops.push({ tariff: Number(r[1]), stopId: r[3]! });
        lineStopSymbols.set(r[1]!, symbolsOf(r, layout.zaslinky.codes));
    }
    lineStops.sort((a, b) => a.tariff - b.tariff);

    const trips = new Map<string, JdfTrip>();
    for (const r of read('spoje.txt')) {
        trips.set(r[1]!, { symbols: symbolsOf(r, TRIP_CODE_FIELDS), calendar: [], stops: [] });
    }
    for (const r of read('caskody.txt')) {
        const trip = trips.get(r[1]!);
        if (!trip || !r[4]) continue;
        const from = jdfDate(r[5]);
        trip.calendar.push({ type: r[4], from, to: jdfDate(r[6]) || from });
    }
    const { arrival, departure, codes } = layout.zasspoje;
    for (const r of read('zasspoje.txt')) {
        const trip = trips.get(r[1]!);
        if (!trip) continue;
        const stopSymbols = symbolsOf(r, codes);
        for (const s of lineStopSymbols.get(r[2]!) ?? []) stopSymbols.add(s);
        trip.stops.push({ tariff: Number(r[2]), stopId: r[3]!, arrival: r[arrival]!, departure: r[departure]!, symbols: stopSymbols });
    }

    const { mode, detour, validFrom, validTo, variant } = layout.linky;
    return {
        line,
        designation,
        lineType: linky[3]!,
        routeType: opts.routeTypes[mode === null ? '' : linky[mode]!] ?? opts.defaultRouteType,
        isDetour: detour !== null && linky[detour] === '1',
        validFrom: jdfDate(linky[validFrom]),
        validTo: jdfDate(linky[validTo]),
        variant: variant === null ? '1' : linky[variant] || '1',
        stops,
        lineStops,
        trips,
    };
}

/** CIS JŘ's national export: bus lines, and urban rail (trolleybuses, trams, funiculars) exported apart. */
export const CIS_JR = {
    URLS: ['https://portal.cisjr.cz/pub/JDF/JDF.zip', 'https://portal.cisjr.cz/pub/draha/mestske/JDF.zip'],
    /** JDF `dopravní prostředek` to GTFS route_type. */
    ROUTE_TYPES: { A: '3', T: '11', E: '0', L: '7', P: '4', M: '1' } as Record<string, string | undefined>,
    /** 1.9 timetables carry no mode and are buses. */
    DEFAULT_ROUTE_TYPE: '3',
} as const;

/**
 * The timetables `accept` keeps from CIS JŘ's exports, by line, each line's in precedence order: CIS JŘ
 * files every change as a new timetable valid to the end of the licence, so on a given day only a line's
 * most recently started timetables apply (the 3.1. one, not the 24.12. holiday one still nominally
 * valid). Where those share a trip number, a detour wins. `JDF_CACHE_DIR` keeps the downloads.
 */
export function loadCisTimetables(accept: TimetableOptions['accept']): Map<string, Timetable[]> {
    const opts: TimetableOptions = { accept, routeTypes: CIS_JR.ROUTE_TYPES, defaultRouteType: CIS_JR.DEFAULT_ROUTE_TYPE };
    const byLine = new Map<string, Timetable[]>();
    for (const [n, url] of CIS_JR.URLS.entries()) {
        const zip = downloadLargeZip(url, `jdf-${n}`);
        for (const entry of zip.getEntries()) {
            const timetable = readTimetable(entry.getData(), opts);
            if (!timetable) continue;
            byLine.getOrInsertComputed(timetable.line, () => []).push(timetable);
        }
    }
    for (const timetables of byLine.values()) timetables.sort(byPrecedence);
    return byLine;
}

const byPrecedence = (a: Timetable, b: Timetable) => Number(b.isDetour) - Number(a.isDetour)
    || b.validFrom.localeCompare(a.validFrom)
    || Number(b.variant) - Number(a.variant);

/** A line's regular timetable: the first that is no detour, since a detour may substitute buses for rail. */
export const regularTimetable = (timetables: readonly Timetable[]): Timetable => timetables.find(t => !t.isDetour) ?? timetables[0]!;

/** A line's name as riders know it: LinExt's, else the number its last three digits make. */
export const jdfLineName = (line: string, timetables: readonly Timetable[]): string =>
    timetables.find(t => t.designation)?.designation ?? String(Number(line.slice(-3)));

interface RunningTrip {
    line: string;
    timetable: Timetable;
    /** Position of `timetable` among its line's, in precedence order: the trip id's `<timetable>` part less one. */
    timetableIdx: number;
    spoj: string;
    trip: JdfTrip;
    day: ServiceDay;
}

/** A JDF trip's static id, `<spoj>-<line>-<timetable>`, which departs-app parses to match live vehicles by line. */
const jdfTripId = (spoj: string, line: string, timetableIdx: number): string => `${spoj}-${line}-${timetableIdx + 1}`;

/**
 * Every trip that runs on one of `days`, once per day it runs. Of a line's timetables only the most
 * recently started valid ones apply on a day, and a trip number the first of them claims is not taken
 * from a later one, even where the first does not run it that day.
 */
function forEachRunningTrip(timetablesByLine: Map<string, Timetable[]>, days: readonly ServiceDay[], visit: (run: RunningTrip) => void): void {
    for (const [line, timetables] of timetablesByLine) {
        for (const day of days) {
            const isValid = (t: Timetable) => t.validFrom <= day.str && (!t.validTo || day.str <= t.validTo);
            let latestFrom = '';
            for (const t of timetables) if (isValid(t) && t.validFrom > latestFrom) latestFrom = t.validFrom;

            const claimedTrips = new Set<string>();
            for (const [timetableIdx, timetable] of timetables.entries()) {
                if (!isValid(timetable) || timetable.validFrom !== latestFrom) continue;
                for (const [spoj, trip] of timetable.trips) {
                    if (claimedTrips.has(spoj)) continue;
                    claimedTrips.add(spoj);
                    if (!runsOn(trip, day)) continue;
                    visit({ line, timetable, timetableIdx, spoj, trip, day });
                }
            }
        }
    }
}

/** Whether a trip's pevné and časové kódy let it run on `day`. */
export function runsOn(trip: JdfTrip, day: ServiceDay): boolean {
    const inRange = (c: { from: string; to: string }) => day.str >= c.from && day.str <= c.to;
    const only = trip.calendar.filter(c => c.type === CALENDAR.ONLY_RUNS);
    const excluded = trip.calendar.some(c => c.type === CALENDAR.DOES_NOT_RUN && inRange(c));
    if (only.length > 0) return !excluded && only.some(inRange);
    if (excluded) return false;
    if (trip.calendar.some(c => c.type === CALENDAR.ALSO_RUNS && inRange(c))) return true;

    const periods = trip.calendar.filter(c => c.type === CALENDAR.RUNS);
    if (periods.length > 0 && !periods.some(inRange)) return false;

    const weekdaySymbol = WEEKDAY_SYMBOLS[day.weekday]!;
    const hasDayRule = trip.symbols.has(SYMBOL.WORKDAYS) || trip.symbols.has(SYMBOL.SUNDAYS_AND_HOLIDAYS)
        || WEEKDAY_SYMBOLS.some(s => trip.symbols.has(s));
    if (!hasDayRule) return true;

    const isWorkday = day.weekday >= 1 && day.weekday <= 5 && !day.isHoliday;
    return (trip.symbols.has(SYMBOL.WORKDAYS) && isWorkday)
        || (trip.symbols.has(SYMBOL.SUNDAYS_AND_HOLIDAYS) && (day.weekday === 0 || day.isHoliday))
        || trip.symbols.has(weekdaySymbol);
}

export interface JdfStopTime { stopId: string; arrival: number; departure: number; symbols: Set<string> }

/** Whether JDF lists the trip against the line's stop order: even trip numbers run back. */
export const isReversed = (spoj: string): boolean => Number(spoj) % 2 === 0;

/** Served stops of a trip in travel order, with times made monotonic across midnight. */
export function tripStopTimes(trip: JdfTrip, reversed: boolean): JdfStopTime[] {
    const ordered = [...trip.stops].sort((a, b) => (reversed ? b.tariff - a.tariff : a.tariff - b.tariff));
    const out: JdfStopTime[] = [];
    let prev = -Infinity;
    let dayShift = 0;
    for (const s of ordered) {
        if (s.arrival === NOT_VIA || s.departure === NOT_VIA || s.arrival === PASSES || s.departure === PASSES) continue;
        let arr = jdfTime(s.arrival);
        let dep = jdfTime(s.departure);
        if (arr === null && dep === null) continue;
        arr ??= dep!;
        dep ??= arr;
        if (arr + dayShift < prev) dayShift += 1440;
        arr += dayShift;
        dep += dayShift;
        if (dep < arr) dep += 1440;
        prev = dep;
        out.push({ stopId: s.stopId, arrival: arr, departure: dep, symbols: s.symbols });
    }
    return out;
}

/** Most frequent unplaced stops named in the build's log. */
const UNPLACED_REPORT_COUNT = 15;

/** How a build places a timetable's stops on its network's stations. */
export interface StopPlacer<Station extends { name: string }> {
    /** The station of each JDF stop id of a timetable; a stop it cannot place is null or left out. */
    stationsOf: (timetable: Timetable) => ReadonlyMap<string, Station | null>;
    /** Where a trip of `line` calls at `station`, given the stations it calls at later (null where unplaced). */
    callAt: (station: Station, line: string, later: readonly (Station | null)[]) => Pick<PlacedCall, 'boardAt' | 'stopId' | 'at' | 'zoneId'>;
}

/**
 * The trips running on `days` as timetable trips, by static id, each with the days it runs. A stop without a
 * station stays in the timeline; it only has no map point or board.
 */
export function placeTrips<Station extends { name: string }>(
    timetablesByLine: Map<string, Timetable[]>,
    days: readonly ServiceDay[],
    { stationsOf, callAt }: StopPlacer<Station>,
): Map<string, PlacedTrip> {
    const trips = new Map<string, PlacedTrip & { dates: ServiceDay[] }>();
    const stationsByTimetable = new Map<Timetable, ReadonlyMap<string, Station | null>>();
    const unplaced = new Map<string, number>();
    forEachRunningTrip(timetablesByLine, days, ({ line, timetable, timetableIdx, spoj, trip, day }) => {
        const tripId = jdfTripId(spoj, line, timetableIdx);
        const known = trips.get(tripId);
        if (known) {
            known.dates.push(day);
            return;
        }

        const stationOf = stationsByTimetable.getOrInsertComputed(timetable, () => stationsOf(timetable));
        const stopTimes = tripStopTimes(trip, isReversed(spoj));
        if (stopTimes.length < 2) return;
        const stations = stopTimes.map(st => stationOf.get(st.stopId) ?? null);
        const calls = stopTimes.map(({ stopId, arrival, departure, symbols }, i): PlacedCall => {
            const station = stations[i]!;
            const stop = timetable.stops.get(stopId);
            if (!station) {
                const label = `${stop?.name ?? stopId} [${stop?.district ?? '?'}]`;
                unplaced.set(label, (unplaced.get(label) ?? 0) + 1);
            }
            return {
                arrival,
                departure,
                name: station?.name ?? stop?.name ?? '',
                isRequestStop: symbols.has(SYMBOL.REQUEST_STOP),
                ...(station ? callAt(station, line, stations.slice(i + 1)) : { boardAt: null, stopId: '', at: null, zoneId: null }),
            };
        });
        trips.set(tripId, { routeId: line, headsign: calls.at(-1)!.name, wheelchair: trip.symbols.has(SYMBOL.WHEELCHAIR) ? 1 : 0, dates: [day], calls });
    });

    console.log(`Found ${trips.size} active trips across ${days.map(d => d.str).join(', ')}`);
    const mostUnplaced = [...unplaced].sort((a, b) => b[1] - a[1]).slice(0, UNPLACED_REPORT_COUNT);
    if (mostUnplaced.length > 0) console.log(`Calls at ${unplaced.size} stops without a place, most at ${mostUnplaced.map(([name, n]) => `${name} ×${n}`).join(', ')}`);
    return trips;
}
