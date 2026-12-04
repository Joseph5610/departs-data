import fs from 'node:fs';
import path from 'node:path';
import type AdmZip from 'adm-zip';
import { STOP_TIMES_DIR, type ParentChildMap, type RouteInfo, type ShapeGeometry, type StopFeature, type TripStop } from './lib/contract.ts';
import { fetchZip, readTable } from './lib/feed.ts';
import { getServiceDays } from './lib/time.ts';
import { buildDepartures, gtfsBoardings, gtfsTripStop, gtfsWindow, readGtfsTimetable, tripWindows, writeDepartures, writeTrips } from './lib/timetable.ts';
import { buildStopTimeSlices } from './lib/stop-times.ts';
import { fanOutColocated } from './lib/geo.ts';
import { linesOf, outputDir, safetyCheck, writeChunks, writeCityFiles } from './lib/emit.ts';
import { readStops } from './lib/stops.ts';
import { readGtfsShapes, writeShapeBuckets } from './lib/shapes.ts';
import { shapePatterns, shapesFromOsm } from './lib/pfaedle.ts';
import { buildNetwork, writeNetwork, type NetworkMode } from './lib/network.ts';
import { cisSameStop, cisStopName } from './lib/cis-names.ts';
import { attachStations } from './lib/station-merge.ts';

/**
 * Zlínský kraj (IDZK) static GTFS build.
 *
 * The feed is complete (parent stations, colours, shapes) and its GTFS-RT reports these trip ids, so
 * the build mostly passes it through. It differs in three ways: city lines (`mhd_…` ids) list their
 * stations apart from the regional ones at the same place, which are merged here; names keep the CIS
 * JŘ empty parts (`Zlín,,aut.nádr.`); and trains carry no shapes, which pfaedle draws on OSM.
 */
const CONFIG = {
    CITY: 'idzk',
    TIMEZONE: 'Europe/Prague',
    GTFS_URL: 'https://datahub.idzk.cz/IDZK_GTFS.zip',

    /** Yesterday, today and tomorrow: trips run past midnight (`24:…`). */
    DAY_OFFSETS: [-1, 0, 1],

    /** City-line stations, listed apart from the regional station at the same place. */
    CITY_STATION_PREFIX: 'mhd_',
    /** A city-line station joins a regional namesake this close (measured: twins lie 0-60 m apart). */
    STATION_MERGE_RADIUS_M: 150,
    /** A city-line station joins a regional one this close whatever the names (`Hranická` and `Jednota` share coordinates). */
    STATION_COINCIDENT_M: 10,
    /** Radial separation for platforms sharing exact coordinates (~12 m). */
    COLOCATED_OFFSET_DEG: 0.00012,
    SHAPE_COORD_DECIMALS: 5,
    /** Drawn on the map at all times: the Zlín-Otrokovice trolleybus wires as one network. */
    NETWORK_MODES: [{ routeTypes: ['11'], style: 'merged', minKm: 25 }] satisfies NetworkMode[],
    /** Mode colours for routes without one (most trains). */
    DEFAULT_ROUTE_COLORS: { '2': '#102D69', '3': '#102D69', '11': '#EB2432' } as Record<string, string>,
    DEFAULT_ROUTE_COLOR: '#102D69',
    /** White, the background of the lines the feed draws inverted; their text colour is the line's colour. */
    INVERTED_ROUTE_COLOR: 'FFFFFF',

    /** Abort thresholds guarding against an empty or truncated upstream feed. */
    MIN_DEPARTURE_STOPS: 2000,
    MIN_ACTIVE_TRIPS: 3000,
} as const;

const DATA_DIR = outputDir(CONFIG.CITY);

/** Columns this build depends on; anything absent aborts at the header rather than downstream. */
const TABLES = {
    feedInfo: { required: [], optional: ['feed_version', 'feed_start_date', 'feed_end_date'], fileOptional: true },
    routes: { required: ['route_id', 'route_type', 'route_short_name'], optional: ['route_color', 'route_text_color'] },
} as const;

function routeColor(type: string, color: string | undefined, textColor: string | undefined): string {
    const own = color?.toUpperCase() === CONFIG.INVERTED_ROUTE_COLOR ? textColor : color;
    return own ? `#${own}` : (CONFIG.DEFAULT_ROUTE_COLORS[type] ?? CONFIG.DEFAULT_ROUTE_COLOR);
}

async function main(): Promise<void> {
    console.log(`[${CONFIG.CITY}] Starting GTFS preprocess...`);
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const zip: AdmZip = await fetchZip(CONFIG.GTFS_URL, 'GTFS_ZIP');
    const feedInfo = readTable(zip, 'feed_info.txt', TABLES.feedInfo)[0];
    const feedValidity = `feed valid ${feedInfo?.feed_start_date ?? '?'}–${feedInfo?.feed_end_date ?? '?'}`;
    console.log(`Feed version ${feedInfo?.feed_version ?? 'n/a'}, ${feedValidity}`);

    // --- ROUTES ---
    const routes = new Map<string, RouteInfo>();
    for (const r of readTable(zip, 'routes.txt', TABLES.routes)) {
        routes.set(r.route_id, {
            name: r.route_short_name,
            type: r.route_type,
            route_color: routeColor(r.route_type, r.route_color, r.route_text_color),
        });
    }

    // --- TIMETABLE ---
    const days = getServiceDays(CONFIG.TIMEZONE, CONFIG.DAY_OFFSETS);
    const timetable = readGtfsTimetable(zip, days);
    const { activeTrips, calls: tripsData, stopRoutes } = timetable;
    for (const trip of activeTrips.values()) trip.headsign = cisStopName(trip.headsign);
    console.log(`Found ${activeTrips.size} active trips across ${days.map(d => d.str).join(', ')}`);

    // --- STATIONS: one per place, a city line's station merged into the regional one beside it ---
    // A merged station takes the regional name, which names the town as well.
    const stops = readStops(zip);
    const located = stops.filter(s => s.lat !== null && s.lon !== null);
    const stations = located.filter(s => s.location_type === 1);
    const asPoint = (s: typeof stations[number]) => ({ id: s.stop_id, name: s.stop_name, lat: s.lat!, lon: s.lon! });
    const isCityStation = (s: typeof stations[number]) => s.stop_id.startsWith(CONFIG.CITY_STATION_PREFIX);
    const cityStations = stations.filter(isCityStation);
    const hostOf = attachStations(
        stations.filter(s => !isCityStation(s)).map(asPoint),
        cityStations.map(asPoint),
        { radiusM: CONFIG.STATION_MERGE_RADIUS_M, coincidentM: CONFIG.STATION_COINCIDENT_M, sameName: cisSameStop },
    );
    const survivorOf = (stationId: string) => hostOf.get(stationId) ?? stationId;
    console.log(`Merged ${hostOf.size} of ${cityStations.length} city-line stations into the regional station beside them`);

    const features: StopFeature[] = [];
    const parentChildMap: ParentChildMap = {};
    for (const s of stations) {
        if (hostOf.has(s.stop_id)) continue;
        features.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [s.lon!, s.lat!] },
            properties: { stop_id: s.stop_id, stop_name: cisStopName(s.stop_name), platform_code: null, location_type: 1, parent_station: null, zone_id: s.zone_id, lines: [] },
        });
        parentChildMap[s.stop_id] = [];
    }
    for (const s of located) {
        if (s.location_type !== 0) continue;
        const parent = s.parent_station ? survivorOf(s.parent_station) : null;
        const lines = linesOf(stopRoutes.get(s.stop_id), routes);
        features.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [s.lon!, s.lat!] },
            properties: {
                stop_id: s.stop_id,
                stop_name: cisStopName(s.stop_name),
                platform_code: s.platform_code,
                location_type: 0,
                parent_station: parent,
                zone_id: s.zone_id,
                is_drop_off_only: lines.length === 0 || undefined,
                lines,
            },
        });
        if (parent) parentChildMap[parent]?.push(s.stop_id);
    }

    const platformFeatures = features.filter(f => f.properties.location_type === 0);
    const fanned = fanOutColocated(platformFeatures.map(f => ({ lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] })), CONFIG.COLOCATED_OFFSET_DEG);
    platformFeatures.forEach((f, i) => { f.geometry.coordinates = fanned[i]!; });

    // --- DEPARTURES ---
    const departuresByStop = buildDepartures(gtfsBoardings(timetable), tripId => activeTrips.get(tripId)!);
    safetyCheck(departuresByStop.size, tripsData.size, CONFIG.MIN_DEPARTURE_STOPS, CONFIG.MIN_ACTIVE_TRIPS, feedValidity);

    const tripRoutes: Record<string, string> = {};
    for (const [tripId, t] of activeTrips) tripRoutes[tripId] = t.routeId;
    const windowsFile = tripWindows([...tripsData].map(([tripId, calls]) => [tripId, gtfsWindow(activeTrips.get(tripId)!, calls)]), days);

    writeCityFiles(DATA_DIR, { features, routes, tripRoutes, tripWindows: windowsFile, stopRoutes, tripCalls: [...tripsData.values()].map(calls => calls.map(call => call.stopId)) });
    console.log(`Wrote ${features.length - platformFeatures.length} stations over ${platformFeatures.length} platforms`);

    writeDepartures(DATA_DIR, departuresByStop, parentChildMap);

    // --- TRIPS ---
    const platformById = new Map(platformFeatures.map(f => [f.properties.stop_id, {
        name: f.properties.stop_name,
        lon: f.geometry.coordinates[0],
        lat: f.geometry.coordinates[1],
        zone_id: f.properties.zone_id,
    }]));
    const tripStops = new Map<string, TripStop[]>();
    for (const [tripId, calls] of tripsData) tripStops.set(tripId, calls.map(call => gtfsTripStop(call, platformById.get(call.stopId))));
    writeTrips(DATA_DIR, tripStops, windowsFile, tripRoutes);

    // The vehicle positions carry no delay; the app estimates it from these and the positions.
    const stopTimeSlices = buildStopTimeSlices(tripStops, windowsFile);
    const largestSlice = writeChunks(path.join(DATA_DIR, STOP_TIMES_DIR), stopTimeSlices);
    console.log(`Wrote ${stopTimeSlices.size} stop time slices, largest ${(largestSlice / 1024).toFixed(0)}KB`);

    // --- SHAPES: the feed's own, and pfaedle's on OSM for the trains it ships none for ---
    const tripShapes: Record<string, string> = {};
    const neededShapes = new Set<string>();
    const unshaped = new Map<string, TripStop[]>();
    for (const [tripId, t] of activeTrips) {
        if (t.shapeId) {
            tripShapes[tripId] = t.shapeId;
            neededShapes.add(t.shapeId);
        } else if (tripStops.has(tripId)) {
            unshaped.set(tripId, tripStops.get(tripId)!);
        }
    }
    const shapes: Map<string, ShapeGeometry> = readGtfsShapes(zip, neededShapes, { coordDecimals: CONFIG.SHAPE_COORD_DECIMALS });

    const osmFile = process.env.SHAPES_OSM;
    if (osmFile && unshaped.size > 0) {
        const { patterns, tripShapes: drawn } = shapePatterns(unshaped, tripId => routes.get(tripRoutes[tripId]!)?.type ?? '2');
        const osmShapes = shapesFromOsm(osmFile, patterns, CONFIG.SHAPE_COORD_DECIMALS);
        for (const [shapeId, geometry] of osmShapes) shapes.set(shapeId, geometry);
        let shaped = 0;
        for (const [tripId, shapeId] of Object.entries(drawn)) {
            if (!osmShapes.has(shapeId)) continue;
            tripShapes[tripId] = shapeId;
            shaped++;
        }
        console.log(`pfaedle drew ${osmShapes.size} of ${patterns.size} stop runs, shaping ${shaped} of ${unshaped.size} trips without a feed shape`);
    } else {
        console.log(`SHAPES_OSM unset: ${unshaped.size} trips without a feed shape stay straight`);
    }

    const largestShapeFile = writeShapeBuckets(DATA_DIR, tripShapes, shapes);
    console.log(`Wrote ${shapes.size} shapes for ${Object.keys(tripShapes).length} trips (largest bucket ${(largestShapeFile / 1024).toFixed(0)}KB)`);
    const shapedTrips = Object.entries(tripShapes).map(([tripId, shapeId]) => ({ routeId: activeTrips.get(tripId)!.routeId, shapeId }));
    writeNetwork(DATA_DIR, buildNetwork(shapedTrips, routes, shapes, CONFIG.NETWORK_MODES));

    console.log('Done!');
}

main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
});
