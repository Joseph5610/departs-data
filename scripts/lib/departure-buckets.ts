import type { DepartureBucketFile, PackedExtras, ParentChildMap, StopDeparture, StopRows } from './contract.ts';
import { departuresBucketId, parentIndex } from './contract.ts';
import { toMinutes, type ServiceDay } from './time.ts';

/** A list of distinct values, each written once and named by its index. */
export function indexed<T>(values: T[], keyOf: (value: T) => unknown = value => value): (value: T) => number {
    const indexes = new Map<unknown, number>();
    return (value) => {
        const key = keyOf(value);
        let index = indexes.get(key);
        if (index === undefined) { index = values.push(value) - 1; indexes.set(key, index); }
        return index;
    };
}

/** `departure_buckets/` files: each stop's departures in time order, a station's platforms in their station's bucket. */
export function buildDepartureBuckets(
    departuresByStop: ReadonlyMap<string, readonly StopDeparture[]>,
    parentChildMap: ParentChildMap,
    days: readonly ServiceDay[],
): Map<string, DepartureBucketFile> {
    const parentOf = parentIndex(parentChildMap);
    const buckets = new Map<string, { file: DepartureBucketFile; route: (id: string) => number; headsign: (text: string) => number }>();
    const bucketFor = (stopId: string) => {
        const bucketId = departuresBucketId(stopId, parentOf);
        let bucket = buckets.get(bucketId);
        if (!bucket) {
            const file: DepartureBucketFile = { days: days.map(d => d.midnight), routes: [], headsigns: [], stations: {}, stops: {} };
            bucket = { file, route: indexed(file.routes), headsign: indexed(file.headsigns) };
            buckets.set(bucketId, bucket);
        }
        return bucket;
    };

    for (const [station, platforms] of Object.entries(parentChildMap)) bucketFor(station).file.stations[station] = platforms;
    for (const [stopId, departures] of departuresByStop) {
        const { file, route, headsign } = bucketFor(stopId);
        file.stops[stopId] = JSON.stringify(stopRows(departures, route, headsign));
    }
    return new Map([...buckets].map(([id, { file }]) => [id, file]));
}

function stopRows(departures: readonly StopDeparture[], route: (id: string) => number, headsign: (text: string) => number): StopRows {
    const sorted = [...departures].sort((a, b) => a.offsetMs - b.offsetMs);
    const numbers: number[] = [];
    const extrasAt: Record<string, PackedExtras> = {};
    sorted.forEach((d, i) => {
        if (d.tripId.includes(',')) throw new Error(`Trip id ${d.tripId} contains the separator of departure rows`);
        numbers.push(route(d.routeId), headsign(d.headsign), toMinutes(d.offsetMs), d.dayFlags, d.wheelchair * 2 + (d.isRequestStop ? 1 : 0));
        if (!d.extras) return;
        const { feeders, continues } = d.extras;
        extrasAt[i] = {
            ...(feeders ? { feeders: feeders.map(([trip, routeId, arrivalMs, minTransferS, maxWaitS]) => [trip, route(routeId), toMinutes(arrivalMs), minTransferS, maxWaitS]) } : {}),
            ...(continues ? { continues } : {}),
        };
    });
    const ids = sorted.map(d => d.tripId).join(',');
    return Object.keys(extrasAt).length > 0 ? [ids, numbers, extrasAt] : [ids, numbers];
}

/** The route and time of every departure in a bucket, by stop. */
export function* bucketDepartures(bucket: DepartureBucketFile): Generator<{ stopId: string; routeId: string; atMs: number }> {
    for (const [stopId, packed] of Object.entries(bucket.stops)) {
        const [, numbers] = JSON.parse(packed) as StopRows;
        for (let i = 0; i < numbers.length; i += 5) {
            const offsetMs = Math.round(numbers[i + 2]! * 60) * 1000;
            for (const [day, midnight] of bucket.days.entries()) {
                if (numbers[i + 3]! & (1 << day)) yield { stopId, routeId: bucket.routes[numbers[i]!]!, atMs: midnight + offsetMs };
            }
        }
    }
}
