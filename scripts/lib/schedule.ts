import type { ScheduleFile, TripWindowsFile } from './contract.ts';
import { SCHEDULE_MATCH_WINDOW } from './contract.ts';
import { indexed } from './departure-buckets.ts';
import { clockHours } from './time.ts';

/**
 * The trips a vehicle may be matched to, one file per clock hour: a fresh isolate parses the trips of
 * the hour it is serving instead of the whole day's timetable.
 */
export function buildScheduleFiles(windows: TripWindowsFile, tripRoutes: Readonly<Record<string, string>>): Map<string, ScheduleFile> {
    const hours = new Map<string, { file: ScheduleFile; routeIndex: (id: string) => number }>();
    for (const [tripId, [startMins, endMins, dayFlags, ...extra]] of Object.entries(windows.trips)) {
        const routeId = tripRoutes[tripId];
        for (const hour of clockHours(startMins - SCHEDULE_MATCH_WINDOW.BEFORE_MINS, endMins + SCHEDULE_MATCH_WINDOW.AFTER_MINS)) {
            const { file, routeIndex } = hours.getOrInsertComputed(hour, () => {
                const routes: string[] = [];
                return { file: { days: windows.days, routes, trips: {} }, routeIndex: indexed(routes) };
            });
            file.trips[tripId] = [startMins, endMins, dayFlags, routeId === undefined ? -1 : routeIndex(routeId), ...extra];
        }
    }
    return new Map([...hours].map(([hour, { file }]) => [hour, file]));
}
