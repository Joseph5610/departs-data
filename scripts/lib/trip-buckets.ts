import type { CallExtras, PackedStop, TripBucketFile, TripCalls, TripStop, TripWindow, TripWindowsFile } from './contract.ts';
import { tripBucketId } from './contract.ts';
import { indexed } from './departure-buckets.ts';
import { timeToOffsetMs, toMinutes } from './time.ts';

/**
 * `trip_buckets/` files: each trip's calls, its window, days and route, and the days each onward
 * connection runs on, so a vehicle detail reads one bucket and no whole-network table.
 */
export function buildTripBuckets(
    tripStops: ReadonlyMap<string, readonly TripStop[]>,
    windows: TripWindowsFile,
    tripRoutes: Readonly<Record<string, string>>
): Map<string, TripBucketFile> {
    const buckets = new Map<string, { file: TripBucketFile; stopIndex: (stop: PackedStop) => number }>();
    for (const [tripId, stops] of tripStops) {
        const window = windows.trips[tripId];
        if (!window) throw new Error(`Trip ${tripId} has no window`);
        const { file, stopIndex } = buckets.getOrInsertComputed(tripBucketId(tripId), () => {
            const bucket: TripBucketFile = { days: windows.days, stops: [], trips: {} };
            return { file: bucket, stopIndex: indexed(bucket.stops, stop => JSON.stringify(stop)) };
        });
        file.trips[tripId] = JSON.stringify(packCalls(stops, window, tripRoutes[tripId] ?? '', stopIndex, toTripId => windows.trips[toTripId]?.[2] ?? 0));
    }
    return new Map([...buckets].map(([id, { file }]) => [id, file]));
}

const packedStop = ({ stop_id, name, zone_id, lon, lat }: TripStop): PackedStop =>
    (lon === undefined || lat === undefined ? [stop_id, name, zone_id] : [stop_id, name, zone_id, lon, lat]);

function packCalls(
    stops: readonly TripStop[],
    [startMin, endMin, dayFlags]: TripWindow,
    routeId: string,
    stopIndex: (stop: PackedStop) => number,
    daysOf: (tripId: string) => number,
): TripCalls {
    const calls: number[] = [];
    const requestStops: number[] = [];
    const extrasAt: Record<string, CallExtras> = {};
    let previousMs = 0;
    stops.forEach((stop, i) => {
        const arrivalMs = timeToOffsetMs(stop.arrival_time || stop.departure_time);
        const departureMs = timeToOffsetMs(stop.departure_time || stop.arrival_time);
        calls.push(stopIndex(packedStop(stop)), toMinutes(arrivalMs - previousMs), toMinutes(departureMs - arrivalMs));
        previousMs = departureMs;
        if (stop.is_request_stop) requestStops.push(i);
        const { connections, continues_as } = stop;
        if (!connections && !continues_as) return;
        extrasAt[i] = {
            ...(connections ? { connections: connections.map(([toTripId, toRouteId, headsign, time, minTransfer, maxWait]) => [toTripId, toRouteId, headsign, time, minTransfer, maxWait, daysOf(toTripId)]) } : {}),
            ...(continues_as ? { continues_as } : {}),
        };
    });
    if (Object.keys(extrasAt).length > 0) return [startMin, endMin, dayFlags, routeId, calls, requestStops, extrasAt];
    return requestStops.length > 0 ? [startMin, endMin, dayFlags, routeId, calls, requestStops] : [startMin, endMin, dayFlags, routeId, calls];
}
