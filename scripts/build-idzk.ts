import fs from 'node:fs';
import type AdmZip from 'adm-zip';
import type { ModeColors, RouteInfo, ShapeGeometry, TripStop } from './lib/contract.ts';
import { modeColor } from './lib/route-types.ts';
import { fetchZip, readTable } from './lib/feed.ts';
import { getServiceDays } from './lib/time.ts';
import { buildDepartures, gtfsBoardings, gtfsTripStop, gtfsTripWindows, readGtfsTimetable, tripRoutesOf, writeDepartures, writeTrips } from './lib/timetable.ts';
import { outputDir, safetyCheck, writeCityFiles } from './lib/emit.ts';
import { fanOutPlatforms, foldTwinPlatforms, gtfsStopFeatures, parentChildMapOf, readStops, twinPlatforms } from './lib/stops.ts';
import { feedTripShapes, readGtfsShapes, writeShapeBuckets } from './lib/shapes.ts';
import { drawTripShapes } from './lib/pfaedle.ts';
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
    /** The type pfaedle draws a trip of an unknown route as: only trains lack feed shapes. */
    RAIL_ROUTE_TYPE: '2',
    /** The network's mode colours (`ModeColors`), as departs-app draws them; a route the feed gives no colour takes its mode's. */
    MODE_COLORS: { train: '#6B4BA0', trolleybus: '#D9660B', bus: '#1C7CC0' } satisfies ModeColors,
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
    return own ? `#${own}` : (modeColor(CONFIG.MODE_COLORS, type) ?? CONFIG.DEFAULT_ROUTE_COLOR);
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
    // A merged station's id stays an alias of its host, so links and favorites naming it open the host whichever way a day's feed merges.
    const mergedInto = new Map<string, string[]>();
    for (const [guest, host] of hostOf) mergedInto.set(host, [...(mergedInto.get(host) ?? []), guest]);
    console.log(`Merged ${hostOf.size} of ${cityStations.length} city-line stations into the regional station beside them`);

    // City lines list some platforms twice (same spot and code): one platform, the other id its alias.
    const primaryOf = twinPlatforms(stops);
    const aliasesOf = foldTwinPlatforms(primaryOf, stopRoutes);
    console.log(`Folded ${primaryOf.size} platforms listed twice into their twin`);

    const features = gtfsStopFeatures(stops, stopRoutes, routes, {
        skip: s => hostOf.has(s.stop_id) || primaryOf.has(s.stop_id),
        nameOf: s => cisStopName(s.stop_name),
        parentOf: s => (s.parent_station ? survivorOf(s.parent_station) : null),
        aliasesOf: s => (s.location_type === 1 ? mergedInto.get(s.stop_id) : aliasesOf.get(s.stop_id)),
    });
    fanOutPlatforms(features, CONFIG.COLOCATED_OFFSET_DEG);
    const platformFeatures = features.filter(f => f.properties.location_type === 0);

    // --- DEPARTURES ---
    const departuresByStop = buildDepartures(gtfsBoardings(timetable), tripId => activeTrips.get(tripId)!);
    safetyCheck(departuresByStop.size, tripsData.size, CONFIG.MIN_DEPARTURE_STOPS, CONFIG.MIN_ACTIVE_TRIPS, feedValidity);

    const tripRoutes = tripRoutesOf(activeTrips);
    const windowsFile = gtfsTripWindows(timetable, days);

    writeCityFiles(DATA_DIR, { features, modeColors: CONFIG.MODE_COLORS, routes, tripRoutes, tripWindows: windowsFile, stopRoutes, tripCalls: [...tripsData.values()].map(calls => calls.map(call => call.stopId)) });
    console.log(`Wrote ${features.length - platformFeatures.length} stations over ${platformFeatures.length} platforms`);

    writeDepartures(DATA_DIR, departuresByStop, parentChildMapOf(features));

    // --- TRIPS ---
    const platformById = new Map(platformFeatures.map(f => [f.properties.stop_id, {
        name: f.properties.stop_name,
        lon: f.geometry.coordinates[0],
        lat: f.geometry.coordinates[1],
        zone_id: f.properties.zone_id,
    }]));
    const tripStops = new Map<string, TripStop[]>();
    const placeOf = (stopId: string) => platformById.get(primaryOf.get(stopId) ?? stopId);
    for (const [tripId, calls] of tripsData) tripStops.set(tripId, calls.map(call => gtfsTripStop(call, placeOf(call.stopId))));
    writeTrips(DATA_DIR, tripStops, windowsFile, tripRoutes);

    // --- SHAPES: the feed's own, and pfaedle's on OSM for the trains it ships none for ---
    const { tripShapes, needed } = feedTripShapes(activeTrips);
    const shapes: Map<string, ShapeGeometry> = readGtfsShapes(zip, needed, { coordDecimals: CONFIG.SHAPE_COORD_DECIMALS });
    const unshaped = new Map([...tripStops].filter(([tripId]) => !tripShapes[tripId]));
    const osmFile = process.env.SHAPES_OSM;
    if (osmFile && unshaped.size > 0) {
        const drawn = drawTripShapes(osmFile, unshaped, tripId => {
            const route = routes.get(tripRoutes[tripId]!);
            return { type: route?.type ?? CONFIG.RAIL_ROUTE_TYPE, line: route?.name ?? '' };
        }, CONFIG.SHAPE_COORD_DECIMALS);
        for (const [shapeId, geometry] of drawn.shapes) shapes.set(shapeId, geometry);
        Object.assign(tripShapes, drawn.tripShapes);
        console.log(`pfaedle drew ${drawn.shapes.size} of ${drawn.patterns} stop runs, shaping ${Object.keys(drawn.tripShapes).length} of ${unshaped.size} trips without a feed shape`);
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
