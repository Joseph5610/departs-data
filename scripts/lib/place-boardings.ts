/** What leaves the stations networks share, read for `shared-trips.ts` and `shared-lines.ts` from wherever each network tells its platforms. */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { DEPARTURE_BUCKETS_DIR, ROUTES_FILE, type DepartureBucketFile, type RouteInfo } from './contract.ts';
import { bucketDepartures } from './departure-buckets.ts';
import { DUK_POST } from './duk-stops.ts';
import { fetchZip } from './feed.ts';
import { RAIL, type StationPoint } from './places.ts';
import { lineNameKey, type StationTimes } from './shared-lines.ts';
import type { Boarding } from './shared-trips.ts';
import { getServiceDays } from './time.ts';
import { gtfsBoardings, readGtfsTimetable } from './timetable.ts';

/** The boardings at each station, by its id. */
export type StationBoardings = Map<string, Boarding[]>;

export interface CityDepartures { boardings: StationBoardings; times: StationTimes }

interface DepartureRow { stopId: string; name: string; type: RouteInfo['type']; atMs: number }

const CONFIG = {
    TIMEZONE: 'Europe/Prague',
    PID_GTFS_URL: 'https://data.pid.cz/PID_GTFS.zip',
    /** The days a Portabo board can reach into, with last night's trips. */
    DAY_OFFSETS: [-1, 0, 1, 2],
    /** Post `0` is the whole station; 50 is the most departures Portabo gives. */
    PORTABO_BOARD_URL: (node: string) => `https://tabule.portabo.cz/api/v1-tabule/cis/GetStationDeparturesWCount/${node}/0/50/0`,
    PORTABO_TIMEOUT_MS: 9_000,
    PORTABO_PARALLEL: 6,
    /** Portabo often answers an empty board for a station that has departures, and the right one a while later. */
    PORTABO_ROUNDS: 3,
    PORTABO_ROUND_PAUSE_MS: 5_000,
} as const;

/** Each id of the stations and their platforms, with the station and, for a platform's, the platform. */
function stopIndex(stations: Iterable<StationPoint>): Map<string, { station: string; platform: string | null }> {
    const index = new Map<string, { station: string; platform: string | null }>();
    for (const s of stations) index.set(s.id, { station: s.id, platform: null });
    for (const s of stations) for (const p of s.platforms) for (const id of [p.id, ...p.aliases]) index.set(id, { station: s.id, platform: p.id });
    return index;
}

function collect(stations: Iterable<StationPoint>, rows: Iterable<DepartureRow>): CityDepartures {
    const index = stopIndex(stations);
    const boardings: StationBoardings = new Map();
    const times: StationTimes = new Map();
    for (const { stopId, name, type, atMs } of rows) {
        const stop = index.get(stopId);
        if (!stop) continue;
        const minute = Math.floor(atMs / 60_000);
        const byLine = times.get(stop.station) ?? new Map<string, Set<number>>();
        const key = lineNameKey(type, name);
        byLine.set(key, (byLine.get(key) ?? new Set()).add(minute));
        times.set(stop.station, byLine);
        if (stop.platform === null) continue;
        const list = boardings.get(stop.station) ?? [];
        // Networks write a train's line their own way (`Sp5`, `S5`), so a train is known by its minute alone.
        list.push({ platform: stop.platform, line: type === RAIL ? RAIL : name, minute });
        boardings.set(stop.station, list);
    }
    return { boardings, times };
}

/** A bucket of a city not built since `DepartureBucketFile` had its own days: `[, routeId, , atMs]` rows by stop id. */
type OldDepartureBucket = Record<string, [string, string, string, number][]>;

function* oldBucketDepartures({ $stations: _stations, ...stops }: OldDepartureBucket): ReturnType<typeof bucketDepartures> {
    for (const [stopId, rows] of Object.entries(stops)) for (const [, routeId, , atMs] of rows) yield { stopId, routeId, atMs };
}

/** From the departures a city publishes (`departure_buckets/`). */
export function publishedDepartures(cityDir: string, stations: Iterable<StationPoint>): CityDepartures {
    const routes = JSON.parse(fs.readFileSync(path.join(cityDir, ROUTES_FILE), 'utf8')) as Record<string, RouteInfo>;
    const dir = path.join(cityDir, DEPARTURE_BUCKETS_DIR);
    function* rows() {
        for (const name of fs.readdirSync(dir)) {
            const bucket = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as DepartureBucketFile | OldDepartureBucket;
            for (const { stopId, routeId, atMs } of 'days' in bucket ? bucketDepartures(bucket as DepartureBucketFile) : oldBucketDepartures(bucket as OldDepartureBucket)) {
                const route = routes[routeId];
                if (route) yield { stopId, name: route.name, type: route.type, atMs };
            }
        }
    }
    return collect(stations, rows());
}

/** From the PID timetable, as the published PID data holds only connections. */
export async function pidDepartures(stations: Iterable<StationPoint>, routes: Readonly<Record<string, RouteInfo>>): Promise<CityDepartures> {
    const zip = await fetchZip(CONFIG.PID_GTFS_URL, 'PID_GTFS_ZIP');
    const timetable = readGtfsTimetable(zip, getServiceDays(CONFIG.TIMEZONE, CONFIG.DAY_OFFSETS));
    function* rows() {
        for (const { tripId, stopId, offsetMs } of gtfsBoardings(timetable)) {
            const trip = timetable.activeTrips.get(tripId)!;
            const route = routes[trip.routeId];
            if (route) for (const day of trip.dates) yield { stopId, name: route.name, type: route.type, atMs: day.midnight + offsetMs };
        }
    }
    return collect(stations, rows());
}

interface PortaboDeparture { LineName?: string | number; TODepartureDT?: string; StationPost?: number }

async function portaboBoard(node: string): Promise<PortaboDeparture[]> {
    try {
        const res = await fetch(CONFIG.PORTABO_BOARD_URL(node), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(CONFIG.PORTABO_TIMEOUT_MS) });
        return (await res.json() as { DeparturesList?: PortaboDeparture[] }).DeparturesList ?? [];
    } catch {
        // The trips earlier builds saw stand in for a board that does not answer.
        return [];
    }
}

/** DÚK's platforms come from its live boards, as its timetable knows only the station; which lines run when, from the timetable, which reaches further. */
export async function dukDepartures(cityDir: string, stations: Iterable<StationPoint>): Promise<CityDepartures> {
    const all = [...stations];
    const rows: DepartureRow[] = [];
    let nodes = all.map(s => s.id);
    for (let round = 1; round <= CONFIG.PORTABO_ROUNDS && nodes.length > 0; round++) {
        if (round > 1) await setTimeout(CONFIG.PORTABO_ROUND_PAUSE_MS);
        const [queue, empty] = [[...nodes], [] as string[]];
        await Promise.all(Array.from({ length: CONFIG.PORTABO_PARALLEL }, async () => {
            for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
                const board = await portaboBoard(node);
                if (board.length === 0) empty.push(node);
                for (const { LineName: line, TODepartureDT: at, StationPost: post } of board) {
                    if (line === undefined || !at || post === undefined) continue;
                    const isRail = post >= DUK_POST.FIRST_UNNUMBERED && post < DUK_POST.FERRY_START;
                    rows.push({ stopId: `${node}-${post}`, name: String(line).trim(), type: isRail ? RAIL : 'bus', atMs: Date.parse(at) });
                }
            }
        }));
        nodes = empty;
    }
    return { boardings: collect(all, rows).boardings, times: publishedDepartures(cityDir, all).times };
}
