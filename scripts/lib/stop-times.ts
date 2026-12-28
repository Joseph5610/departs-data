import path from 'node:path';
import type { StopTimesFile, StopTimesWindow, TripStop, TripWindowsFile } from './contract.ts';
import { HOURS_PER_DAY, STOP_TIMES_DIR } from './contract.ts';
import { writeChunks } from './emit.ts';
import { roundCoord } from './geo.ts';
import { timeToMinutes } from './time.ts';

/**
 * `stop_times/<HH>.json` files: every trip running on one of the published service days, written to each hour
 * from `EARLY_MINS` before its start until `LATE_MINS` after its end, with its located calls.
 */
export function buildStopTimes(tripStops: ReadonlyMap<string, readonly TripStop[]>, windows: TripWindowsFile, { EARLY_MINS, LATE_MINS }: StopTimesWindow): Map<string, StopTimesFile> {
    const hours = new Map<string, { file: StopTimesFile; stopIndex: Map<string, number> }>();
    const hourOf = (hour: number) => {
        const key = String(hour % HOURS_PER_DAY).padStart(2, '0');
        let entry = hours.get(key);
        if (!entry) {
            entry = { file: { stops: [], coords: [], trips: {} }, stopIndex: new Map() };
            hours.set(key, entry);
        }
        return entry;
    };

    for (const [tripId, stops] of tripStops) {
        const window = windows.trips[tripId];
        if (!window || window[2] === 0) continue;
        const calls = locatedCalls(stops);
        if (calls.length === 0) continue;
        const fromHour = Math.floor(Math.max(0, window[0] - EARLY_MINS) / 60);
        const toHour = Math.floor((window[1] + LATE_MINS) / 60);

        for (let hour = fromHour; hour <= toHour; hour++) {
            const { file, stopIndex } = hourOf(hour);
            const row: number[] = [];
            let previousDeparture = 0;
            for (const { id, position, arrival, departure } of calls) {
                const key = `${id}|${position.join()}`;
                let index = stopIndex.get(key);
                if (index === undefined) {
                    index = file.stops.push(id) - 1;
                    stopIndex.set(key, index);
                    file.coords.push(position);
                }
                row.push(index, arrival - previousDeparture, departure - arrival);
                previousDeparture = departure;
            }
            file.trips[tripId] = JSON.stringify(row);
        }
    }
    return new Map([...hours].map(([key, { file }]) => [key, file]));
}

/** Writes `stop_times/`. */
export function writeStopTimes(dir: string, tripStops: ReadonlyMap<string, readonly TripStop[]>, windows: TripWindowsFile, window: StopTimesWindow): void {
    const files = buildStopTimes(tripStops, windows, window);
    const largest = writeChunks(path.join(dir, STOP_TIMES_DIR), files);
    console.log(`Wrote ${files.size} stop time files, largest ${(largest / 1024).toFixed(0)}KB`);
}

interface LocatedCall { id: string; position: [number, number]; arrival: number; departure: number }

const locatedCalls = (stops: readonly TripStop[]): LocatedCall[] => stops.flatMap(stop => stop.lat === undefined || stop.lon === undefined ? [] : [{
    id: stop.stop_id,
    position: [roundCoord(stop.lon), roundCoord(stop.lat)],
    arrival: timeToMinutes(stop.arrival_time || stop.departure_time),
    departure: timeToMinutes(stop.departure_time || stop.arrival_time),
}]);
