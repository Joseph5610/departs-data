import type AdmZip from 'adm-zip';
import { CHUNKING, CONNECTION_BUCKETS_DIR, connectionBucketId, type ContinuationRow, type FeederRow, type LiveConnectionsFile, type LiveContinuationRow, type LiveTripConnections, type ParentChildMap, type StopDeparture } from './contract.ts';
import { readTable } from './feed.ts';
import { getServiceDays, timeToOffsetMs } from './time.ts';
import { readServiceDates } from './calendar.ts';
import { readHeldConnections, tripStopKey } from './connections.ts';
import { writeChunks } from './emit.ts';
import { writeDepartures } from './timetable.ts';
import path from 'node:path';
import { BuildFailure } from './failure.ts';

/**
 * Prague (PID) connections from the official PID GTFS.
 *
 * Departures and trip stop times come live from Golemio, whose trip and stop ids are the GTFS ones,
 * so this only emits what Golemio lacks: held connections (`transfers.txt`) and through-running
 * between lines (`block_id`). A trip detail reads them from `connection_buckets/`, hashed by trip id,
 * each a `LiveConnectionsFile` of its trips; every bucket is written, empty or not, so the Worker never
 * asks for a file that does not exist. A board reads them from `departure_buckets/`, the other networks'
 * departure rows, written only for the departures that wait for a feeder or continue as another trip.
 */
const CONFIG = {
    TIMEZONE: 'Europe/Prague',
    /** Today and tomorrow, matching the window of the other networks. */
    DAY_OFFSETS: [0, 1],
    /** Connections held for less than this are planned only and not emitted. */
    MIN_CONNECTION_WAIT_S: 1,
    /** Abort threshold guarding against an empty or truncated upstream feed. */
    MIN_ACTIVE_TRIPS: 10000,
} as const;

const TABLES = {
    routes: { required: ['route_id', 'route_short_name', 'route_type'] },
    trips: { required: ['trip_id', 'route_id', 'service_id', 'trip_headsign'], optional: ['block_id'] },
    stopTimes: { required: ['trip_id', 'stop_id', 'stop_sequence', 'arrival_time', 'departure_time'] },
} as const;

interface Trip { route_id: string; service_id: string; headsign: string; block_id: string }

/** `[from_trip_id, line, arrival_ms, min_transfer_s, max_wait_s]`, the arrival in epoch ms: one run of a feeder, on one day it runs. */
type FeederRun = [string, string, number, number, number];

/** Writes `connection_buckets/` and `departure_buckets/` into `dir` from the PID GTFS `build-prague.ts` already downloaded. */
export function writePragueConnections(zip: AdmZip, dir: string, parentChildMap: ParentChildMap): void {
    const routes = new Map<string, { line: string; type: string }>();
    for (const r of readTable(zip, 'routes.txt', TABLES.routes)) routes.set(r.route_id, { line: r.route_short_name, type: r.route_type });

    const trips = new Map<string, Trip>();
    for (const t of readTable(zip, 'trips.txt', TABLES.trips)) {
        trips.set(t.trip_id, { route_id: t.route_id, service_id: t.service_id, headsign: t.trip_headsign, block_id: t.block_id ?? '' });
    }

    const days = getServiceDays(CONFIG.TIMEZONE, CONFIG.DAY_OFFSETS);
    const dayPos = new Map(days.map((d, i) => [d.str, i]));
    const serviceDates = readServiceDates(zip, days);
    const serviceFlags = new Map<string, number>();
    for (const [serviceId, dates] of serviceDates) {
        let flags = 0;
        for (const d of dates) flags |= 1 << dayPos.get(d.str)!;
        serviceFlags.set(serviceId, flags);
    }
    const flagsOf = (tripId: string): number => serviceFlags.get(trips.get(tripId)?.service_id ?? '') ?? 0;
    const isActive = (tripId: string): boolean => flagsOf(tripId) !== 0;

    let activeCount = 0;
    for (const tripId of trips.keys()) if (isActive(tripId)) activeCount++;
    console.log(`Found ${activeCount} active trips across ${days.map(d => d.str).join(', ')}`);
    if (activeCount < CONFIG.MIN_ACTIVE_TRIPS) throw new BuildFailure('suspicious_data', `Safety Check Failed: only ${activeCount} active trips. Aborting to prevent data wipeout.`);

    const { outgoing, incoming } = readHeldConnections(zip, isActive, CONFIG.MIN_CONNECTION_WAIT_S);

    // --- STOP TIMES: only the times at connection stops and each through-running trip's first departure ---
    const times = new Map<string, { arrival: string; departure: string; seq: string }>();
    const firstDeparture = new Map<string, { seq: number; time: string }>();
    // Calls a board may show with a feeder or a continuation: at a feeder's stop, and every call of a through-running trip.
    const boardCalls: { tripId: string; stopId: string; departure: string }[] = [];
    for (const st of readTable(zip, 'stop_times.txt', TABLES.stopTimes)) {
        const key = tripStopKey(st.trip_id, st.stop_id);
        if (outgoing.has(key) || incoming.has(key)) {
            times.set(key, { arrival: st.arrival_time || st.departure_time, departure: st.departure_time || st.arrival_time, seq: st.stop_sequence });
        }
        const throughRunning = !!trips.get(st.trip_id)?.block_id && isActive(st.trip_id);
        if (throughRunning) {
            const seq = Number(st.stop_sequence);
            const prev = firstDeparture.get(st.trip_id);
            if (!prev || seq < prev.seq) firstDeparture.set(st.trip_id, { seq, time: st.departure_time });
        }
        if ((throughRunning || incoming.has(key)) && st.departure_time) boardCalls.push({ tripId: st.trip_id, stopId: st.stop_id, departure: st.departure_time });
    }

    const out: Record<string, LiveTripConnections> = {};
    const entry = (tripId: string): LiveTripConnections => (out[tripId] ??= { d: flagsOf(tripId) });
    const lineOf = (tripId: string) => routes.get(trips.get(tripId)!.route_id) ?? { line: '?', type: '' };

    for (const list of outgoing.values()) {
        for (const c of list) {
            const departure = times.get(tripStopKey(c.toTrip, c.toStop))?.departure;
            const fromSeq = times.get(tripStopKey(c.fromTrip, c.fromStop))?.seq;
            if (!departure || !fromSeq) continue;
            const { line, type } = lineOf(c.toTrip);
            const bySequence = (entry(c.fromTrip).out ??= {});
            (bySequence[fromSeq] ??= []).push([c.toTrip, line, type, trips.get(c.toTrip)!.headsign, departure, c.minTransferS, c.maxWaitS, flagsOf(c.toTrip)]);
        }
    }
    // The feeders each departure waits for, by `tripStopKey`: one run per day the feeder runs, its time resolved to that day.
    const feederRuns = new Map<string, FeederRun[]>();
    for (const list of incoming.values()) {
        for (const c of list) {
            const arrival = times.get(tripStopKey(c.fromTrip, c.fromStop))?.arrival;
            if (!arrival) continue;
            const { line } = lineOf(c.fromTrip);
            const flags = flagsOf(c.fromTrip);
            const key = tripStopKey(c.toTrip, c.toStop);
            let runs = feederRuns.get(key);
            if (!runs) { runs = []; feederRuns.set(key, runs); }
            for (let i = 0; i < days.length; i++) {
                if (flags & (1 << i)) runs.push([c.fromTrip, line, days[i]!.midnight + timeToOffsetMs(arrival), c.minTransferS, c.maxWaitS]);
            }
        }
    }
    for (const trip of Object.values(out)) {
        for (const rows of Object.values(trip.out ?? {})) rows.sort((a, b) => timeToOffsetMs(a[4]) - timeToOffsetMs(b[4]));
    }

    // --- THROUGH-RUNNING: PID sets block_id only where the vehicle continues with its passengers ---
    const blocks = new Map<string, string[]>();
    for (const tripId of firstDeparture.keys()) {
        const blockId = trips.get(tripId)!.block_id;
        let list = blocks.get(blockId);
        if (!list) { list = []; blocks.set(blockId, list); }
        list.push(tripId);
    }
    let continuations = 0;
    for (const list of blocks.values()) {
        list.sort((a, b) => timeToOffsetMs(firstDeparture.get(a)!.time) - timeToOffsetMs(firstDeparture.get(b)!.time));
        for (let i = 0; i < list.length - 1; i++) {
            const next = list[i + 1]!;
            const { line, type } = lineOf(next);
            const row: LiveContinuationRow = [next, line, type, trips.get(next)!.headsign, firstDeparture.get(next)!.time];
            entry(list[i]!).continues = row;
            continuations++;
        }
    }

    writeDepartures(dir, boardRows(boardCalls, feederRuns, out, days, flagsOf, (tripId) => trips.get(tripId)), parentChildMap, days);

    const file: LiveConnectionsFile = { days: days.map(d => d.str), trips: out };
    console.log(`Built connections for ${Object.keys(out).length} trips, ${continuations} continuations`);

    const buckets = new Map<string, LiveConnectionsFile>();
    for (let i = 0; i < CHUNKING.CONNECTION_BUCKET_COUNT; i++) buckets.set(String(i), { days: file.days, trips: {} });
    for (const [tripId, connections] of Object.entries(out)) buckets.get(connectionBucketId(tripId))!.trips[tripId] = connections;
    const largest = writeChunks(path.join(dir, CONNECTION_BUCKETS_DIR), buckets);
    console.log(`Wrote ${buckets.size} connection buckets (largest ${(largest / 1024).toFixed(1)}KB)`);
}

/**
 * The departures of the calls a board shows with connections, by the days they have the same: the feeders it waits
 * for there (per line, the run arriving closest to it) and the trip it continues as. Rows without either are left out.
 */
function boardRows(
    calls: readonly { tripId: string; stopId: string; departure: string }[],
    feederRuns: ReadonlyMap<string, FeederRun[]>,
    connections: Record<string, LiveTripConnections>,
    days: readonly { midnight: number }[],
    flagsOf: (tripId: string) => number,
    tripOf: (tripId: string) => Trip | undefined,
): Map<string, StopDeparture[]> {
    const rows = new Map<string, StopDeparture[]>();
    for (const { tripId, stopId, departure } of calls) {
        const gtfsTrip = tripOf(tripId);
        if (!gtfsTrip) continue;
        const runs = feederRuns.get(tripStopKey(tripId, stopId));
        const continues = connections[tripId]?.continues;
        const continuation = continues && continuationRow(continues, tripOf);
        if (!runs && !continuation) continue;
        const flags = flagsOf(tripId);
        const offsetMs = timeToOffsetMs(departure);
        const byExtras = new Map<string, StopDeparture>();
        for (let i = 0; i < days.length; i++) {
            if (!(flags & (1 << i))) continue;
            const feeders = runs ? feedersAt(runs, days[i]!.midnight, offsetMs, tripOf) : [];
            if (feeders.length === 0 && !continuation) continue;
            const extras = { ...(feeders.length > 0 ? { feeders } : {}), ...(continuation ? { continues: continuation } : {}) };
            const key = JSON.stringify(extras);
            const same = byExtras.get(key);
            if (same) { same.dayFlags |= 1 << i; continue; }
            let list = rows.get(stopId);
            if (!list) { list = []; rows.set(stopId, list); }
            const row: StopDeparture = { tripId, routeId: gtfsTrip.route_id, headsign: gtfsTrip.headsign, offsetMs, dayFlags: 1 << i, wheelchair: 0, isRequestStop: false, extras };
            byExtras.set(key, row);
            list.push(row);
        }
    }
    return rows;
}

/** Per feeder line, the run arriving closest to the departure, in arrival order. */
function feedersAt(runs: readonly FeederRun[], midnight: number, offsetMs: number, tripOf: (tripId: string) => Trip | undefined): FeederRow[] {
    const timestamp = midnight + offsetMs;
    const byLine = new Map<string, FeederRun>();
    for (const run of runs) {
        const known = byLine.get(run[1]);
        if (!known || Math.abs(run[2] - timestamp) < Math.abs(known[2] - timestamp)) byLine.set(run[1], run);
    }
    return [...byLine.values()]
        .sort((a, b) => a[2] - b[2])
        .map(([fromTrip, line, arrivalMs, minTransferS, maxWaitS]): FeederRow => [fromTrip, tripOf(fromTrip)?.route_id ?? line, arrivalMs - midnight, minTransferS, maxWaitS]);
}

/** A continuation in the other networks' shape, its time on the clock (`24:40` reads `00:40`). */
function continuationRow([tripId, line, , headsign, departure]: LiveContinuationRow, tripOf: (tripId: string) => Trip | undefined): ContinuationRow {
    const [h, ...rest] = departure.split(':');
    const clock = [String(Number(h) % 24).padStart(2, '0'), ...rest].join(':');
    return [tripId, tripOf(tripId)?.route_id ?? null, line, headsign, clock];
}
