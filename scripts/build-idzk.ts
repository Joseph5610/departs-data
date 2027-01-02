import fs from 'node:fs';
import type AdmZip from 'adm-zip';
import type { ModeColors, RouteInfo, TripStop } from './lib/contract.ts';
import { modeColor } from './lib/route-types.ts';
import { fetchGtfs, readTable } from './lib/feed.ts';
import { getServiceDays } from './lib/time.ts';
import { buildDepartures, gtfsBoardings, gtfsTripStop, gtfsTripWindows, readGtfsTimetable, stopPlaces, tripRoutesOf } from './lib/timetable.ts';
import { writeCity } from './lib/city.ts';
import { outputDir, safetyCheck } from './lib/emit.ts';
import { fanOutPlatforms, foldTwinPlatforms, gtfsStopFeatures, readStops, twinPlatforms } from './lib/stops.ts';
import { feedTripShapes } from './lib/shapes.ts';
import { drawShapes } from './lib/drawn-shapes.ts';
import { writeShapesAndNetwork, type NetworkMode } from './lib/network.ts';
import { cisSameStop, cisStopName } from './lib/cis-names.ts';
import { attachStations } from './lib/station-merge.ts';
import { runBuild } from './lib/failure.ts';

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

    /** City-line stations, listed apart from the regional station at the same place. */
    CITY_STATION_PREFIX: 'mhd_',
    /** A city-line station joins a regional namesake this close. */
    STATION_MERGE_RADIUS_M: 150,
    /** A city-line station joins a regional one this close whatever the names (`Hranická` and `Jednota` share coordinates). */
    STATION_COINCIDENT_M: 10,
    /** Drawn on the map at all times: the Zlín-Otrokovice trolleybus wires as one network. */
    NETWORK_MODES: [{ routeTypes: ['11'], style: 'merged', minKm: 25 }] satisfies NetworkMode[],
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

    const zip: AdmZip = await fetchGtfs(CONFIG.GTFS_URL);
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
    const days = getServiceDays(CONFIG.TIMEZONE);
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
    for (const [guest, host] of hostOf) mergedInto.getOrInsertComputed(host, () => []).push(guest);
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
    fanOutPlatforms(features);

    // --- DEPARTURES ---
    const departuresByStop = buildDepartures(gtfsBoardings(timetable), tripId => activeTrips.get(tripId)!, days);
    safetyCheck(departuresByStop.size, tripsData.size, CONFIG.MIN_DEPARTURE_STOPS, CONFIG.MIN_ACTIVE_TRIPS, feedValidity);

    // --- TRIPS ---
    const platformById = stopPlaces(features);
    const tripStops = new Map<string, TripStop[]>();
    const placeOf = (stopId: string) => platformById.get(primaryOf.get(stopId) ?? stopId);
    for (const [tripId, calls] of tripsData) tripStops.set(tripId, calls.map(call => gtfsTripStop(call, placeOf(call.stopId))));

    const tripRoutes = tripRoutesOf(activeTrips);
    writeCity(DATA_DIR, { features, routes, modeColors: CONFIG.MODE_COLORS, stopRoutes, days, departuresByStop, tripStops, tripRoutes, windows: gtfsTripWindows(timetable, days) });

    // --- SHAPES: the feed's own, and pfaedle's for the trains it ships none for ---
    const { tripShapes, shapes } = feedTripShapes(zip, activeTrips);
    const drawn = drawShapes(new Map([...tripStops].filter(([tripId]) => !tripShapes[tripId])), routes, tripRoutes);
    writeShapesAndNetwork(DATA_DIR, {
        tripShapes: { ...tripShapes, ...drawn?.tripShapes },
        shapes: new Map([...shapes, ...drawn?.shapes ?? []]),
    }, tripRoutes, routes, CONFIG.NETWORK_MODES);

    console.log('Done!');
}

runBuild(main);
