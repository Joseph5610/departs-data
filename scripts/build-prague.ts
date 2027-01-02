import type AdmZip from 'adm-zip';
import { writeStopsAndRoutes } from './lib/city.ts';
import { outputDir } from './lib/emit.ts';
import { nightFlag, type ModeColors, type RouteInfo } from './lib/contract.ts';
import { modeColor } from './lib/route-types.ts';
import { fetchGtfs, fetchJson, PID_GTFS_URL, readTable } from './lib/feed.ts';
import { parentChildMapOf, readStops, type GtfsStop } from './lib/stops.ts';
import { feedTripShapes } from './lib/shapes.ts';
import { writeShapesAndNetwork, type NetworkMode } from './lib/network.ts';
import { buildPragueStops, type GtfsStopFeature, type PidEnrichment } from './lib/pid-stops.ts';
import { gtfsStopsFile } from './lib/stops-file.ts';
import { writePragueConnections } from './lib/prague-connections.ts';
import { writeMetroExits } from './lib/pid-metro.ts';
import { BuildFailure, runBuild } from './lib/failure.ts';

/**
 * Prague (PID) static data.
 *
 * Departures and vehicles come live from Golemio, so this publishes what it lacks: stops (the PID GTFS's, with the
 * lines and names of PID's stop list), routes, shapes, metro exits, held connections and through-running.
 */
const CONFIG = {
    CITY: 'prague',
    SOURCE_URL: 'https://data.pid.cz/stops/json/stops.json',
    /** Abort threshold guarding against an empty or truncated upstream feed. */
    MIN_ENTRIES: 1000,
    /** Abort threshold for the GTFS stop list, which currently holds about 20,000 stops. */
    MIN_GTFS_STOPS: 10000,
    /** Abort threshold for trips with a shape, currently about 87,000. */
    MIN_SHAPED_TRIPS: 10000,
    /** Abort threshold for routes, currently about 900. */
    MIN_ROUTES: 500,
    /** The network's mode colours (`ModeColors`), as departs-app draws them; a route the feed gives no colour takes its mode's. */
    MODE_COLORS: { train: '#251E62', tram: '#7A0603', trolleybus: '#80166F', bus: '#007DA8', ferry: '#00B3CB', funicular: '#B2B943' } satisfies ModeColors,
    /** For a route of an unknown type the feed gives no colour. */
    DEFAULT_ROUTE_COLOR: '#888888',
    /** Drawn on the map at all times: each metro line in its colour; the three lines total about 65 km. */
    NETWORK_MODES: [{ routeTypes: ['1'], style: 'lines', minKm: 40 }] satisfies NetworkMode[],
} as const;

interface PidLine { id: number; name: string; type: string; exitOnly?: boolean }
interface PidStop { gtfsIds?: string[]; lines?: PidLine[]; mainTrafficType?: string }
interface PidGroup { stops?: PidStop[]; fullName?: string; name?: string; mainTrafficType?: string; avgLat?: number; avgLon?: number }

async function main(): Promise<void> {
    const dataDir = outputDir(CONFIG.CITY);
    console.log(`[SYNC] Fetching PID stops from ${CONFIG.SOURCE_URL}...`);

    const data = await fetchJson<{ stopGroups?: PidGroup[] }>(CONFIG.SOURCE_URL);
    console.log(`[SYNC] Received ${data.stopGroups?.length ?? 0} stop groups.`);

    const enrichmentMap: Record<string, PidEnrichment & Record<string, unknown>> = {};
    const routeIdsOf = new Map<string, string[]>();
    for (const g of data.stopGroups ?? []) {
        for (const s of g.stops ?? []) {
            for (const id of s.gtfsIds ?? []) {
                // PID line ids are the PID GTFS route ids `routes.json` is keyed by, without their `L`.
                routeIdsOf.set(id, (s.lines ?? []).map(l => `L${l.id}`));
                enrichmentMap[id] = {
                    l: (s.lines ?? []).map(l => ({ n: l.name, t: l.type, e: l.exitOnly ? 1 : 0 })),
                    n: g.fullName || g.name,
                    mtt: s.mainTrafficType || g.mainTrafficType,
                    alat: g.avgLat,
                    alon: g.avgLon,
                };
            }
        }
    }

    const count = Object.keys(enrichmentMap).length;
    console.log(`[SYNC] Processed ${count} GTFS IDs.`);
    if (count < CONFIG.MIN_ENTRIES) {
        throw new BuildFailure('suspicious_data', `Suspiciously low number of entries (${count}). Aborting save to protect existing data.`);
    }

    const zip = await fetchGtfs(PID_GTFS_URL);
    const routes = readPragueRoutes(zip);

    const stopRows = readStops(zip);
    const gtfsStops = toGtfsStopFeatures(stopRows);
    const { features, stopRoutes } = buildPragueStops(gtfsStops, enrichmentMap, readStopInterchanges(zip), routeIdsOf);
    writeStopsAndRoutes(dataDir, gtfsStopsFile(features, stopRoutes, new Map(), routes), routes, CONFIG.MODE_COLORS, { stationsByPlatforms: true });

    writePragueShapes(zip, dataDir, routes);
    writePragueConnections(zip, dataDir, parentChildMapOf(features));
    writeMetroExits(zip, stopRows, dataDir);
}

const isDigit = (c: string) => c >= '0' && c <= '9';

/**
 * The order Golemio lists stops in (letters before digits, case ignored, then case), which decides
 * the order of merged stop ids and the member a station is named after. Published ids are stored in
 * users' favorites and links, so this must not change.
 */
function compareStopIds(a: string, b: string): number {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        const ca = a[i]!, cb = b[i]!;
        if (isDigit(ca) !== isDigit(cb)) return isDigit(ca) ? 1 : -1;
        const la = ca.toLowerCase(), lb = cb.toLowerCase();
        if (la !== lb) return la < lb ? -1 : 1;
    }
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
}

/** Every stop in the PID GTFS as a point feature. */
function toGtfsStopFeatures(stopRows: readonly GtfsStop[]): GtfsStopFeature[] {
    const rows = [...stopRows].sort((a, b) => compareStopIds(a.stop_id, b.stop_id));
    const stops = rows.map((s): GtfsStopFeature => ({
        type: 'Feature',
        geometry: { coordinates: [s.lon ?? 0, s.lat ?? 0], type: 'Point' },
        properties: {
            stop_id: s.stop_id,
            stop_name: s.stop_name || null,
            location_type: s.location_type,
            parent_station: s.parent_station,
            platform_code: s.platform_code,
            zone_id: s.zone_id,
        },
    }));

    console.log(`[SYNC] Read ${stops.length} GTFS stops.`);
    if (stops.length < CONFIG.MIN_GTFS_STOPS) {
        throw new BuildFailure('suspicious_data', `Suspiciously low number of GTFS stops (${stops.length}). Aborting save to protect existing data.`);
    }
    return stops;
}

const ROUTES_TABLE = { required: ['route_id', 'route_type', 'route_short_name'], optional: ['route_color', 'is_night', 'is_substitute_transport'] } as const;

/** PID's colours of substitute and night lines, which its feed colours as any other; the same as `SUBSTITUTE` and `NIGHT` in departs-app's `golemio/vehicles/colors.ts`. */
const SUBSTITUTE_COLOR = '#FF4500';
const NIGHT_COLOR = '#262050';

/** Night trams are numbered 90-99, night buses 900-999 - Prague's numbering never reuses those ranges for a day route. */
function isNightRoute(name: string): boolean {
    const n = Number(name);
    if (!Number.isInteger(n)) return false;
    if (name.length === 2 && n >= 90 && n <= 99) return true;
    if (name.length === 3 && n >= 900 && n <= 999) return true;
    return false;
}

/**
 * Every route's branding (name, GTFS type, colour), published by `writeStopsAndRoutes` like every city's.
 * PID's feed has a colour per route except for substitute and night lines, which get their own.
 */
function readPragueRoutes(zip: AdmZip): Record<string, RouteInfo> {
    const routes: Record<string, RouteInfo> = {};
    for (const r of readTable(zip, 'routes.txt', ROUTES_TABLE)) {
        const isSubstitute = r.is_substitute_transport === '1' || r.route_short_name.toUpperCase().startsWith('X');
        const routeColor = isSubstitute ? SUBSTITUTE_COLOR
            : isNightRoute(r.route_short_name) ? NIGHT_COLOR
            : r.route_color ? `#${r.route_color}` : (modeColor(CONFIG.MODE_COLORS, r.route_type) ?? CONFIG.DEFAULT_ROUTE_COLOR);
        routes[r.route_id] = {
            name: r.route_short_name,
            type: r.route_type,
            route_color: routeColor,
            ...nightFlag(r.is_night === '1'),
        };
    }
    const count = Object.keys(routes).length;
    if (count < CONFIG.MIN_ROUTES) {
        throw new BuildFailure('suspicious_data', `Suspiciously low number of routes (${count}). Aborting save to protect existing data.`);
    }
    console.log(`[SYNC] Read ${count} routes.`);
    return routes;
}

const STOP_ICONS_TABLE = { required: ['stop_id'], optional: ['stop_icons'] } as const;

/** PID's `stop_icons` per stop across all trips: the modes a rider can change to there (`MaMc` -> Ma, Mc). */
function readStopInterchanges(zip: AdmZip): Map<string, Set<string>> {
    const interchanges = new Map<string, Set<string>>();
    for (const st of readTable(zip, 'stop_times.txt', STOP_ICONS_TABLE)) {
        if (!st.stop_icons) continue;
        const codes = interchanges.getOrInsertComputed(st.stop_id, () => new Set());
        for (const code of st.stop_icons.match(/[A-Z][a-z]/g) ?? []) codes.add(code);
    }
    console.log(`[SYNC] Read interchanges for ${interchanges.size} stops.`);
    return interchanges;
}

const TRIPS_TABLE = { required: ['trip_id', 'route_id', 'shape_id'] } as const;

/** Every trip's shape, with distances along it so the app can split the line at the vehicle, and the network drawn from them. */
function writePragueShapes(zip: AdmZip, dataDir: string, routes: Readonly<Record<string, RouteInfo>>): void {
    const trips = new Map<string, { shapeId: string }>();
    const tripRoutes: Record<string, string> = {};
    for (const t of readTable(zip, 'trips.txt', TRIPS_TABLE)) {
        if (!t.shape_id) continue;
        trips.set(t.trip_id, { shapeId: t.shape_id });
        tripRoutes[t.trip_id] = t.route_id;
    }
    if (trips.size < CONFIG.MIN_SHAPED_TRIPS) {
        throw new BuildFailure('suspicious_data', `Suspiciously low number of trips with a shape (${trips.size}). Aborting save to protect existing data.`);
    }
    writeShapesAndNetwork(dataDir, feedTripShapes(zip, trips, { withDistances: true }), tripRoutes, routes, CONFIG.NETWORK_MODES);
}

runBuild(main, '[SYNC]');
