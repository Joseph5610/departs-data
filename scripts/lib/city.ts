import fs from 'node:fs';
import path from 'node:path';
import { COVERAGE_CELL_DEG, COVERAGE_FILE, DEPARTURE_BUCKETS_DIR, RETIRED_OUTPUTS, ROUTES_FILE, SCHEDULE_DIR, STOP_TIMES_DIR, STOPS_FILE, TRIP_BUCKETS_DIR, type CoverageFile, type ModeColors, type ParentChildMap, type StopDeparture, type StopFeature, type StopsFile, type StopTimesWindow, type TripStop, type TripWindowsFile } from './contract.ts';
import { coverageCells } from './coverage.ts';
import { buildDepartureBuckets } from './departure-buckets.ts';
import { platformDirections } from './directions.ts';
import { writeChunks, writeJson } from './emit.ts';
import { publishedRoutes } from './route-types.ts';
import { buildScheduleFiles } from './schedule.ts';
import { withStationIds } from './station-ids.ts';
import { writeStopSearch, type StopSearchOptions } from './stop-search.ts';
import { buildStopTimes } from './stop-times.ts';
import { parentChildMapOf } from './stops.ts';
import { gtfsStopsFile, validateStopsFile, type RouteLookup } from './stops-file.ts';
import type { ServiceDay } from './time.ts';
import { buildTripBuckets } from './trip-buckets.ts';

/** What a build knows of a city with its own timetable. */
export interface City {
    features: StopFeature[];
    routes: RouteLookup;
    /** The network's mode colours, published in `coverage.json`. */
    modeColors: ModeColors;
    /** Each platform's boardable route ids. */
    stopRoutes: ReadonlyMap<string, Iterable<string>>;
    /** Each station's published id where it is not its feed id (`stableStationIds`). */
    stationIds?: ReadonlyMap<string, string>;
    days: readonly ServiceDay[];
    departuresByStop: ReadonlyMap<string, readonly StopDeparture[]>;
    tripStops: ReadonlyMap<string, readonly TripStop[]>;
    tripRoutes: Readonly<Record<string, string>>;
    windows: TripWindowsFile;
    /** Also write `stop_times/`, for a feed whose vehicles need matching or whose delays are estimated. */
    stopTimes?: StopTimesWindow;
}

/** Writes everything a city with its own timetable publishes but its shapes and network. */
export function writeCity(dir: string, city: City): void {
    const { features, routes, tripStops, tripRoutes, windows, days } = city;
    const calls = [...tripStops.values()].map(stops => stops.map(stop => stop.stop_id));
    const stops = gtfsStopsFile(features, city.stopRoutes, platformDirections(features, calls), routes, city.stationIds);
    writeStopsAndRoutes(dir, stops, routes, city.modeColors);

    writeDepartures(dir, city.departuresByStop, withStationIds(parentChildMapOf(features), city.stationIds), days);
    writeDir(dir, TRIP_BUCKETS_DIR, buildTripBuckets(tripStops, windows, tripRoutes));
    writeDir(dir, SCHEDULE_DIR, buildScheduleFiles(windows, tripRoutes));
    if (city.stopTimes) writeDir(dir, STOP_TIMES_DIR, buildStopTimes(tripStops, windows, city.stopTimes));
}

/** What every city publishes about its stops and routes: `stops.json`, the coverage grid, the stop search index, the sitemap and `routes.json`. */
export function writeStopsAndRoutes(dir: string, stops: StopsFile, routes: RouteLookup, modeColors: ModeColors, search?: StopSearchOptions): void {
    validateStopsFile(stops, routes);
    fs.mkdirSync(dir, { recursive: true });
    for (const name of RETIRED_OUTPUTS) fs.rmSync(path.join(dir, name), { recursive: true, force: true });

    writeJson(dir, STOPS_FILE, stops);
    console.log(`Wrote ${STOPS_FILE}: ${stops.stations.length} stations, ${stops.platforms.length} platforms, ${stops.entrances.length} entrances`);
    writeJson(dir, COVERAGE_FILE, { cell: COVERAGE_CELL_DEG, cells: coverageCells(stops.platforms), mode_colors: modeColors } satisfies CoverageFile);
    const published = publishedRoutes(routes);
    writeJson(dir, ROUTES_FILE, published);
    writeStopSearch(dir, stops, published, search);
}

/** Writes `departure_buckets/`. */
export function writeDepartures(dir: string, departuresByStop: ReadonlyMap<string, readonly StopDeparture[]>, parentChildMap: ParentChildMap, days: readonly ServiceDay[]): void {
    writeDir(dir, DEPARTURE_BUCKETS_DIR, buildDepartureBuckets(departuresByStop, parentChildMap, days));
}

function writeDir(dir: string, name: string, files: ReadonlyMap<string, unknown>): void {
    const largest = writeChunks(path.join(dir, name), files);
    console.log(`Wrote ${name}/: ${files.size} files, largest ${(largest / 1024).toFixed(0)}KB`);
}
