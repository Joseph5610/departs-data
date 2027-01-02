import type { StopTimesFile, StopTimesWindow, TripStop, TripWindowsFile } from './contract.ts';
import { roundCoord } from './geo.ts';
import { clockHours, timeToMinutes } from './time.ts';

/**
 * `stop_times/<HH>.json` files: every trip running on one of the published service days, written to each hour
 * from `EARLY_MINS` before its start until `LATE_MINS` after its end, with its located calls.
 */
export function buildStopTimes(tripStops: ReadonlyMap<string, readonly TripStop[]>, windows: TripWindowsFile, { EARLY_MINS, LATE_MINS }: StopTimesWindow): Map<string, StopTimesFile> {
    const hours = new Map<string, { file: StopTimesFile; stopIndex: Map<string, number> }>();
    for (const [tripId, stops] of tripStops) {
        const window = windows.trips[tripId];
        if (!window || window[2] === 0) continue;
        const calls = locatedCalls(stops);
        if (calls.length === 0) continue;

        for (const hour of clockHours(window[0] - EARLY_MINS, window[1] + LATE_MINS)) {
            const { file, stopIndex } = hours.getOrInsertComputed(hour, () => ({ file: { stops: [], coords: [], trips: {} }, stopIndex: new Map() }));
            const row: number[] = [];
            let previousDeparture = 0;
            for (const { id, position, arrival, departure } of calls) {
                const index = stopIndex.getOrInsertComputed(`${id}|${position.join()}`, () => {
                    file.coords.push(position);
                    return file.stops.push(id) - 1;
                });
                row.push(index, arrival - previousDeparture, departure - arrival);
                previousDeparture = departure;
            }
            file.trips[tripId] = JSON.stringify(row);
        }
    }
    return new Map([...hours].map(([hour, { file }]) => [hour, file]));
}

interface LocatedCall { id: string; position: [number, number]; arrival: number; departure: number }

const locatedCalls = (stops: readonly TripStop[]): LocatedCall[] => stops.flatMap(stop => stop.lat === undefined || stop.lon === undefined ? [] : [{
    id: stop.stop_id,
    position: [roundCoord(stop.lon), roundCoord(stop.lat)],
    arrival: timeToMinutes(stop.arrival_time || stop.departure_time),
    departure: timeToMinutes(stop.departure_time || stop.arrival_time),
}]);
