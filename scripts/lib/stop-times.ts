import type { StopTimesFile, StopTimesWindow, TripStop, TripWindowsFile } from './contract.ts';
import { HOURS_PER_DAY } from './contract.ts';
import { timeToMinutes } from './time.ts';

const COORD_DECIMALS = 5;

/** `asArrays` writes trips as plain arrays, the only form departs-app before 0.116.2 reads. */
export interface StopTimesOptions { window: StopTimesWindow; asArrays?: boolean }

/**
 * `stop_times/<HH>.json` files: every trip running on one of the published service days, written to each hour
 * from `EARLY_MINS` before its start until `LATE_MINS` after its end, with its located calls.
 */
export function buildStopTimes(tripStops: ReadonlyMap<string, readonly TripStop[]>, windows: TripWindowsFile, { window: { EARLY_MINS, LATE_MINS }, asArrays = false }: StopTimesOptions): Map<string, StopTimesFile> {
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
            file.trips[tripId] = asArrays ? row : JSON.stringify(row);
        }
    }
    return new Map([...hours].map(([key, { file }]) => [key, file]));
}

interface LocatedCall { id: string; position: [number, number]; arrival: number; departure: number }

const locatedCalls = (stops: readonly TripStop[]): LocatedCall[] => stops.flatMap(stop => stop.lat === undefined || stop.lon === undefined ? [] : [{
    id: stop.stop_id,
    position: [Number(stop.lon.toFixed(COORD_DECIMALS)), Number(stop.lat.toFixed(COORD_DECIMALS))],
    arrival: timeToMinutes(stop.arrival_time || stop.departure_time),
    departure: timeToMinutes(stop.departure_time || stop.arrival_time),
}]);
