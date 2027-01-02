import fs from 'node:fs';
import type AdmZip from 'adm-zip';
import type { DepartureExtras, FeederRow, ModeColors, RouteInfo, TripConnection, TripStop } from './lib/contract.ts';
import { modeColor } from './lib/route-types.ts';
import { nightFlag, STOP_TIMES_WINDOW, toTripRuns, TRIP_ALIAS_GENERATIONS_FILE } from './lib/contract.ts';
import { aliasGenerations, type CourseGeneration } from './lib/trip-aliases.ts';
import { fetchGtfs, readTable } from './lib/feed.ts';
import { getServiceDays, padTime, timeToOffsetMs, TODAY, type ServiceDay } from './lib/time.ts';
import { buildDepartures, gtfsBoardings, gtfsTripStop, gtfsTripWindows, readGtfsTimetable, stopPlaces, tripRoutesOf, type ActiveTrip, type Boarding } from './lib/timetable.ts';
import { readHeldConnections, tripStopKey } from './lib/connections.ts';
import { readBuildState, writeBuildState } from './lib/build-state.ts';
import { writeCity } from './lib/city.ts';
import { outputDir, safetyCheck, writeFeedIndex } from './lib/emit.ts';
import { fanOutPlatforms, gtfsStopFeatures, parentChildMapOf, readStops } from './lib/stops.ts';
import { writeDrawnShapes } from './lib/drawn-shapes.ts';
import type { NetworkMode } from './lib/network.ts';
import { stableStationIds } from './lib/station-ids.ts';
import { runBuild } from './lib/failure.ts';

/**
 * Brno (IDS JMK / KORDIS) static GTFS build.
 *
 * KORDIS renumbers every trip on each export while its realtime feed keeps sending an older numbering,
 * so trip aliases carry the ids forward. The feed ships no shapes; pfaedle draws them on OSM.
 */
const CONFIG = {
    CITY: 'brno',
    /** Published station id: the KORDIS node (`U1271`), as the `N…` part of `U1271N2879` is renumbered by re-exports. */
    STATION_ID: (feedId: string): string => /^(U\d+)N\d+$/.exec(feedId)?.[1] ?? feedId,
    TIMEZONE: 'Europe/Prague',
    GTFS_URL: 'https://kordis-jmk.cz/gtfs/gtfs.zip',

    /** Drawn on the map at all times: the tram tracks as one network, about 70 km. */
    NETWORK_MODES: [{ routeTypes: ['0'], style: 'merged', minKm: 40 }] satisfies NetworkMode[],
    /** The network's mode colours (`ModeColors`), as departs-app draws them; a route the feed gives no colour takes its mode's. */
    MODE_COLORS: { tram: '#D40000', trolleybus: '#008033', bus: '#1C7CC0', ferry: '#00224B' } satisfies ModeColors,
    DEFAULT_ROUTE_COLOR: '#007DA8',
    /** Night lines are numbered N<digit> (N89, N99). */
    NIGHT_LINE: /^N\d/,
    /** KORDIS run identifier per trip, the only id stable across exports. */
    COURSE_FILE: 'trip_courses.json',
    /**
     * Exports kept in that file, the current one included, so the feed can lag several publishes behind
     * without losing the mapping. Build state (`build-state.ts`), read only by the next build.
     */
    COURSE_GENERATIONS: 5,

    /** Abort thresholds guarding against an empty or truncated upstream feed. */
    MIN_DEPARTURE_STOPS: 1000,
    MIN_ACTIVE_TRIPS: 5000,
} as const;

const DATA_DIR = outputDir(CONFIG.CITY);

/** Columns this build depends on; anything absent aborts at the header rather than downstream. */
const TABLES = {
    routes: { required: ['route_id', 'route_type', 'route_short_name'], optional: ['route_color'] },
} as const;

/** `api.txt` maps each trip to its KORDIS run: `Linka/CVlaku = trip_id: 78/1052 = 35274`. */
function readCourses(zip: AdmZip): Map<string, string> {
    const entry = zip.getEntry('api.txt');
    const out = new Map<string, string>();
    if (!entry) {
        console.warn('api.txt not found in GTFS zip; realtime trip matching will degrade.');
        return out;
    }
    const buf = entry.getData();
    const isUtf16Le = (buf[0] === 0xFF && buf[1] === 0xFE) || (buf.length > 2 && buf[1] === 0 && buf[3] === 0);
    for (const line of (isUtf16Le ? buf.toString('utf16le') : buf.toString('utf8')).split('\n')) {
        const m = line.match(/:\s*([^/]+)\/([^=\s]+)\s*=\s*(\d+)/);
        if (m) out.set(m[3]!.trim(), `${m[1]!.trim()}/${m[2]!.trim()}`);
    }
    return out;
}

/**
 * Maps the trip ids the realtime feed still broadcasts onto the current export's ids.
 *
 * The run id from `api.txt` is the only key the exports share. Older exports' maps are carried forward
 * because KORDIS serves only its latest zip. Only real mappings are emitted: a null would make the app
 * discard that vehicle entirely.
 */
function generateAliases(
    dataDir: string,
    courseOf: Map<string, string>,
    activeTrips: ReadonlyMap<string, ActiveTrip>,
    todayStr: string,
): void {
    const previousGenerations = readBuildState<CourseGeneration[]>(dataDir, CONFIG.COURSE_FILE) ?? [];

    // The file also holds the generation this build is reproducing; decoding with it would map every
    // id onto itself and leave a lagging feed pointing at the wrong trip.
    const current = Object.fromEntries(courseOf);
    const currentKey = JSON.stringify(current);
    const olderGenerations = previousGenerations
        .filter(g => JSON.stringify(g) !== currentKey)
        .slice(0, CONFIG.COURSE_GENERATIONS - 1);

    // Prefer the trip running today where a run has variants across service days.
    const currentByCourse = new Map<string, string>();
    for (const tripId of activeTrips.keys()) {
        const course = courseOf.get(tripId);
        if (!course) continue;
        const runsToday = activeTrips.get(tripId)!.dates.some(d => d.str === todayStr);
        if (runsToday || !currentByCourse.has(course)) currentByCourse.set(course, tripId);
    }

    const generations = aliasGenerations(olderGenerations, currentByCourse);
    writeFeedIndex(dataDir, TRIP_ALIAS_GENERATIONS_FILE, generations.map(toTripRuns));
    writeBuildState(dataDir, CONFIG.COURSE_FILE, [current, ...olderGenerations]);
    const counts = generations.map(g => Object.keys(g).length).join(', ');
    console.log(`Mapped legacy trip ids onto current trips via ${currentByCourse.size} runs, per older export newest first: ${counts || 'none'}.`);
}

async function main(): Promise<void> {
    console.log(`[${CONFIG.CITY}] Starting GTFS preprocess...`);
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const zip: AdmZip = await fetchGtfs(CONFIG.GTFS_URL);

    // --- ROUTES ---
    const routes = new Map<string, RouteInfo>();
    for (const r of readTable(zip, 'routes.txt', TABLES.routes)) {
        routes.set(r.route_id, {
            name: r.route_short_name,
            type: r.route_type,
            route_color: r.route_color ? `#${r.route_color}` : (modeColor(CONFIG.MODE_COLORS, r.route_type) ?? CONFIG.DEFAULT_ROUTE_COLOR),
            ...nightFlag(CONFIG.NIGHT_LINE.test(r.route_short_name)),
        });
    }

    // --- TIMETABLE ---
    const days = getServiceDays(CONFIG.TIMEZONE);
    /** Scheduled times at the stops that take part in a connection, active trip or not. */
    const connectionTimes = new Map<string, { arrival: string; departure: string }>();
    let connections: ReturnType<typeof readHeldConnections> | null = null;
    const timetable = readGtfsTimetable(zip, days, {
        onStopTime: (tripId, st) => {
            const key = tripStopKey(tripId, st.stop_id);
            if (connections && (connections.outgoing.has(key) || connections.incoming.has(key))) {
                connectionTimes.set(key, { arrival: padTime(st.arrival_time || st.departure_time), departure: padTime(st.departure_time || st.arrival_time) });
            }
        },
        beforeStopTimes: (active) => { connections = readHeldConnections(zip, tripId => active.has(tripId)); },
    });
    const { activeTrips, calls: tripsData, stopRoutes } = timetable;
    const { outgoing, incoming } = connections!;
    console.log(`Found ${activeTrips.size} active trips across ${days.map(d => d.str).join(', ')}`);

    const courseOf = readCourses(zip);

    // --- STOPS ---
    const stops = readStops(zip);

    const features = gtfsStopFeatures(stops, stopRoutes, routes);
    fanOutPlatforms(features);

    // --- DEPARTURES ---
    // A connection lists every calendar variant of the feeder run; keep the one running that day.
    const feedersOf = (b: Boarding, day: ServiceDay): DepartureExtras | undefined => {
        const held = incoming.get(tripStopKey(b.tripId, b.stopId));
        if (!held) return undefined;
        const feeders: FeederRow[] = [];
        const seenRuns = new Set<string>();
        for (const c of held) {
            const feeder = activeTrips.get(c.fromTrip)!;
            const arrival = connectionTimes.get(tripStopKey(c.fromTrip, c.fromStop))?.arrival;
            if (!arrival || !feeder.dates.includes(day)) continue;
            const run = courseOf.get(c.fromTrip) ?? c.fromTrip;
            if (seenRuns.has(run)) continue;
            seenRuns.add(run);
            feeders.push([c.fromTrip, feeder.routeId, timeToOffsetMs(arrival), c.minTransferS, c.maxWaitS]);
        }
        if (feeders.length === 0) return undefined;
        feeders.sort((x, y) => x[2] - y[2]);
        return { feeders };
    };
    const departuresByStop = buildDepartures(gtfsBoardings(timetable), tripId => activeTrips.get(tripId)!, days, feedersOf);

    safetyCheck(departuresByStop.size, tripsData.size, CONFIG.MIN_DEPARTURE_STOPS, CONFIG.MIN_ACTIVE_TRIPS);

    // --- TRIPS ---
    const stopNodes = stopPlaces(features);

    const connectionsAt = (tripId: string, stopId: string): TripConnection[] | undefined => {
        const list = outgoing.get(tripStopKey(tripId, stopId));
        if (!list) return undefined;
        const out: TripConnection[] = [];
        for (const c of list) {
            const departure = connectionTimes.get(tripStopKey(c.toTrip, c.toStop))?.departure;
            const onward = activeTrips.get(c.toTrip)!;
            if (departure) out.push([c.toTrip, onward.routeId, onward.headsign, departure, c.minTransferS, c.maxWaitS]);
        }
        out.sort((a, b) => timeToOffsetMs(a[3]) - timeToOffsetMs(b[3]));
        return out.length > 0 ? out : undefined;
    };

    let tripConnections = 0;
    const tripStops = new Map<string, TripStop[]>();
    for (const [tripId, calls] of tripsData) {
        tripStops.set(tripId, calls.map((call): TripStop => {
            const connections = connectionsAt(tripId, call.stopId);
            if (connections) tripConnections += connections.length;
            return gtfsTripStop(call, stopNodes.get(call.stopId), connections ? { connections } : {});
        }));
    }
    console.log(`Attached ${tripConnections} onward connections to trip stops`);

    const tripRoutes = tripRoutesOf(activeTrips);
    writeCity(DATA_DIR, {
        features, routes, modeColors: CONFIG.MODE_COLORS, stopRoutes, stationIds: stableStationIds(parentChildMapOf(features), CONFIG.STATION_ID),
        days, departuresByStop, tripStops, tripRoutes, windows: gtfsTripWindows(timetable, days),
        // The realtime feed reports no delay; the app estimates it from these and the vehicle positions.
        stopTimes: STOP_TIMES_WINDOW,
    });
    generateAliases(DATA_DIR, courseOf, activeTrips, days[TODAY]!.str);
    writeDrawnShapes(DATA_DIR, tripStops, routes, tripRoutes, CONFIG.NETWORK_MODES);

    console.log('Done!');
}

runBuild(main);
