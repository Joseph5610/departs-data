/** What leaves the stations networks share, read for `shared-trips.ts` from wherever each network tells its platforms. */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { BUCKET_STATIONS_KEY, DEPARTURE_BUCKETS_DIR, ROUTES_FILE, type DepartureBucketFile, type RouteInfo } from './contract.ts';
import { DUK_POST } from './duk-stops.ts';
import { fetchZip, readTable } from './feed.ts';
import { RAIL, type StationPoint } from './places.ts';
import type { Boarding } from './shared-trips.ts';
import { getServiceDays } from './time.ts';
import { gtfsBoardings, readGtfsTimetable } from './timetable.ts';

/** The boardings at each station, by its id. */
export type StationBoardings = Map<string, Boarding[]>;

const CONFIG = {
    TIMEZONE: 'Europe/Prague',
    PID_GTFS_URL: 'https://data.pid.cz/PID_GTFS.zip',
    /** The days a Portabo board can reach into, with last night's trips. */
    DAY_OFFSETS: [-1, 0, 1, 2],
    GTFS_RAIL_TYPE: '2',
    /** Post `0` is the whole station; 50 is the most departures Portabo gives. */
    PORTABO_BOARD_URL: (node: string) => `https://tabule.portabo.cz/api/v1-tabule/cis/GetStationDeparturesWCount/${node}/0/50/0`,
    PORTABO_TIMEOUT_MS: 9_000,
    PORTABO_PARALLEL: 6,
    /** Portabo often answers an empty board for a station that has departures, and the right one a while later. */
    PORTABO_ROUNDS: 3,
    PORTABO_ROUND_PAUSE_MS: 5_000,
} as const;

/** Networks write a train's line their own way (`Sp5`, `S5`), so a train is known by its minute alone. */
const lineKey = (name: string, isRail: boolean) => (isRail ? RAIL : name);

/** Each id of the stations' platforms, with the platform and its station. */
function platformIndex(stations: Iterable<StationPoint>): Map<string, { station: string; platform: string }> {
    const index = new Map<string, { station: string; platform: string }>();
    for (const s of stations) for (const p of s.platforms) for (const id of [p.id, ...p.aliases]) index.set(id, { station: s.id, platform: p.id });
    return index;
}

function collect(stations: Iterable<StationPoint>, rows: Iterable<{ stopId: string; line: string; atMs: number }>): StationBoardings {
    const index = platformIndex(stations);
    const boardings: StationBoardings = new Map();
    for (const { stopId, line, atMs } of rows) {
        const stop = index.get(stopId);
        if (!stop) continue;
        const list = boardings.get(stop.station) ?? [];
        list.push({ platform: stop.platform, line, minute: Math.floor(atMs / 60_000) });
        boardings.set(stop.station, list);
    }
    return boardings;
}

/** From the departures a city publishes (`departure_buckets/`). */
export function publishedBoardings(cityDir: string, stations: Iterable<StationPoint>): StationBoardings {
    const routes = JSON.parse(fs.readFileSync(path.join(cityDir, ROUTES_FILE), 'utf8')) as Record<string, RouteInfo>;
    const dir = path.join(cityDir, DEPARTURE_BUCKETS_DIR);
    function* rows() {
        for (const name of fs.readdirSync(dir)) {
            const { [BUCKET_STATIONS_KEY]: _stations, ...stops } = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as DepartureBucketFile;
            for (const [stopId, departures] of Object.entries(stops)) {
                for (const [, routeId, , atMs] of departures) {
                    const route = routes[routeId];
                    if (route) yield { stopId, line: lineKey(route.name, route.type === RAIL), atMs };
                }
            }
        }
    }
    return collect(stations, rows());
}

/** From the PID timetable, as the published PID data holds only connections. */
export async function pidBoardings(stations: Iterable<StationPoint>): Promise<StationBoardings> {
    const zip = await fetchZip(CONFIG.PID_GTFS_URL, 'PID_GTFS_ZIP');
    const lines = new Map(readTable(zip, 'routes.txt', { required: ['route_id', 'route_short_name', 'route_type'] }).map(r => [r.route_id, lineKey(r.route_short_name, r.route_type === CONFIG.GTFS_RAIL_TYPE)]));
    const timetable = readGtfsTimetable(zip, getServiceDays(CONFIG.TIMEZONE, CONFIG.DAY_OFFSETS));
    function* rows() {
        for (const { tripId, stopId, offsetMs } of gtfsBoardings(timetable)) {
            const trip = timetable.activeTrips.get(tripId)!;
            const line = lines.get(trip.routeId);
            if (line) for (const day of trip.dates) yield { stopId, line, atMs: day.midnight + offsetMs };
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

/** From DÚK's live boards: its timetable knows only the station, and Portabo alone names the platform. */
export async function dukBoardings(stations: Iterable<StationPoint>): Promise<StationBoardings> {
    const all = [...stations];
    const rows: Array<{ stopId: string; line: string; atMs: number }> = [];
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
                    rows.push({ stopId: `${node}-${post}`, line: lineKey(String(line).trim(), isRail), atMs: Date.parse(at) });
                }
            }
        }));
        nodes = empty;
    }
    return collect(all, rows);
}
