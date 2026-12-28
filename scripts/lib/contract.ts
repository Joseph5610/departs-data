import type { AppRouteType } from './route-types.ts';
import type { SharedTrips } from './shared-trips.ts';

/**
 * The chunk-addressing and output-format contract with departs-app.
 *
 * Every constant and type here has a counterpart in departs-app
 * `functions/_adapters/gtfs/core/`. Changing one side without the other makes the Worker request
 * files that do not exist, or read fields that are no longer there.
 */

/** Mirrors GTFS_CONFIG in departs-app `functions/_feeds/gtfs/config.ts`. */
export const CHUNKING = {
    /** Files a stop's departures are hashed across (`departure_buckets/`); keeps each near 100KB. */
    DEPARTURE_BUCKET_COUNT: 1024,
    /** Files a trip's stops are hashed across (`trip_buckets/`); keeps each near 100KB. */
    TRIP_BUCKET_COUNT: 2048,
    /** Files Prague's connections are hashed across by trip id (`connection_buckets/`); mirrors `CONNECTION_BUCKET_COUNT` in departs-app. */
    CONNECTION_BUCKET_COUNT: 256,
    /** Files the trip -> shape_id index is hashed across (`trip_shape_buckets/`); read by the app. */
    TRIP_SHAPE_BUCKET_COUNT: 512,
    /** Files shape geometry is hashed across (`shape_buckets/`); read by the app. */
    SHAPE_BUCKET_COUNT: 1024,
} as const;

export const DEPARTURE_BUCKETS_DIR = 'departure_buckets';

/**
 * One `departure_buckets/` file. `stations` lists the platforms of every station hashed into it, so a request naming
 * a station needs nothing but this file. Each stop's `StopRows` are a JSON string, parsed only when that stop is asked for.
 */
export interface DepartureBucketFile {
    /** Midnight each service day's times count from, in epoch ms; `dayFlags` are a bitmask over them. */
    days: number[];
    routes: string[];
    headsigns: string[];
    stations: Record<string, string[]>;
    stops: Record<string, string>;
}

/**
 * A stop's departures in time order: their trip ids joined by commas; five numbers for each, its indexes into `routes`
 * and `headsigns`, minutes after midnight, `dayFlags` and `wheelchair * 2 + isRequestStop`; and the extras of those
 * that have any, by their position. A feeder's route is an index and its arrival minutes after the same midnight.
 * Minutes carry `MINUTE_DECIMALS`, enough to round back to the second.
 */
export type StopRows = [string, number[]] | [string, number[], Record<string, PackedExtras>];
export interface PackedExtras { feeders?: [string, number, number, number, number][]; continues?: ContinuationRow }
export const MINUTE_DECIMALS = 3;

/**
 * Outputs no reader uses any more, deleted from a city's directory on every build: the workflows seed
 * staging from the published data, so a file a build merely stops writing would be published forever.
 */
export const RETIRED_OUTPUTS: readonly string[] = [];
export const TRIP_BUCKETS_DIR = 'trip_buckets';
export const CONNECTION_BUCKETS_DIR = 'connection_buckets';
/** Mirrors departs-app `TRIP_SHAPES_CONFIG` in `src/config/data.ts`. */
export const TRIP_SHAPE_BUCKETS_DIR = 'trip_shape_buckets';
export const SHAPE_BUCKETS_DIR = 'shape_buckets';

/** Mirrors `TripRunsFile` in departs-app `functions/_feeds/gtfs/TripRuns.ts` (`trip_alias_generations.json`). */
export interface TripRunsFile {
    /** Flat `[firstTripId, firstValue, count, ...]`, sorted by `firstTripId`. */
    runs: number[];
    /** Trips whose ids or values are not canonical integers, including null values. */
    other?: Record<string, string | null>;
}

const isCanonicalInt = (s: string | null): s is string => s !== null && Number.isSafeInteger(Number(s)) && String(Number(s)) === s;

/** A trip id -> trip id table as runs of consecutive ids mapping to consecutive ids; the rest stays listed. */
export function toTripRuns(table: Record<string, string | null>): TripRunsFile {
    const pairs: Array<[number, number]> = [];
    const other: Record<string, string | null> = {};
    for (const [tripId, value] of Object.entries(table)) {
        if (isCanonicalInt(tripId) && isCanonicalInt(value)) pairs.push([Number(tripId), Number(value)]);
        else other[tripId] = value;
    }
    pairs.sort((a, b) => a[0] - b[0]);

    const grouped: Array<[number, number, number]> = [];
    let last: [number, number, number] | undefined;
    for (const [tripId, value] of pairs) {
        if (last && tripId === last[0] + last[2] && value === last[1] + last[2]) last[2]++;
        else grouped.push(last = [tripId, value, 1]);
    }
    const runs = grouped.flat();
    return Object.keys(other).length ? { runs, other } : { runs };
}

const utf8 = new TextEncoder();

/** FNV-1a (32-bit) of the id's UTF-8 bytes, modulo `count`. The Worker computes the same to find a file. */
export function bucketOf(id: string, count: number): string {
    let hash = 0x811c9dc5;
    for (const byte of utf8.encode(id)) {
        hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    }
    return String(hash % count);
}

/** Each platform's parent station. */
export function parentIndex(parentChildMap: ParentChildMap): Map<string, string> {
    const parentOf = new Map<string, string>();
    for (const parent in parentChildMap) {
        for (const child of parentChildMap[parent]!) parentOf.set(child, parent);
    }
    return parentOf;
}

/**
 * departure_buckets/<bucket>.json, hashed by the stop's parent station (the stop itself when it has
 * none), so a station's platforms - which one board reads together - share a single file.
 */
export function departuresBucketId(stopId: string, parentOf: ReadonlyMap<string, string>): string {
    return bucketOf(parentOf.get(stopId) ?? stopId, CHUNKING.DEPARTURE_BUCKET_COUNT);
}

/** trip_buckets/<bucket>.json */
export function tripBucketId(tripId: string): string {
    return bucketOf(tripId, CHUNKING.TRIP_BUCKET_COUNT);
}

/** connection_buckets/<bucket>.json */
export function connectionBucketId(tripId: string): string {
    return bucketOf(tripId, CHUNKING.CONNECTION_BUCKET_COUNT);
}

/** trip_shape_buckets/<bucket>.json */
export function tripShapeBucketId(tripId: string): string {
    return bucketOf(tripId, CHUNKING.TRIP_SHAPE_BUCKET_COUNT);
}

/** shape_buckets/<bucket>.json */
export function shapeBucketId(shapeId: string): string {
    return bucketOf(shapeId, CHUNKING.SHAPE_BUCKET_COUNT);
}

/** `[lon, lat]`, or `[lon, lat, shape_dist_traveled]` for networks whose vehicles report progress along the shape (Prague). */
export type ShapePoint = [number, number] | [number, number, number];

export type ShapeGeometry = ShapePoint[];

/** Decimals of `shape_dist_traveled`. */
export const SHAPE_DIST_DECIMALS = 3;

/**
 * One `shape_buckets/` file: each shape as an encoded polyline (`polyline.ts`) of its `lon, lat` pairs in
 * `COORD_DECIMALS`, and where every point has one, of its distances in `SHAPE_DIST_DECIMALS`.
 */
export type ShapeBucketFile = Record<string, [string] | [string, string]>;

/** `<city>/network.json`: the backbone lines the app draws on the map at all times. */
export const NETWORK_FILE = 'network.json';

/**
 * A piece of the network. Lines drawn one by one (metro) carry their route's id, name and colour;
 * merged modes (trams, trolleybuses) carry only `route_type` and are coloured by mode in the app.
 */
export interface NetworkFeature {
    type: 'Feature';
    geometry: { type: 'LineString'; coordinates: [number, number][] };
    /** `route_type` is an app type (`tram`), never a GTFS code. */
    properties: { route_type: string; route_id?: string; name?: string; route_color?: string };
}

export interface NetworkFile {
    type: 'FeatureCollection';
    features: NetworkFeature[];
}

/**
 * A trip that a departure waits for: `[feeder_trip_id, feeder_route_id, feeder_arrival_ms, min_transfer_s,
 * max_wait_s]`, the arrival counted from midnight of the departure's service day. The variant running on that day is
 * resolved at build time.
 */
export type FeederRow = [string, string, number, number, number];

/**
 * The trip the same vehicle continues as after this one: `[trip_id | null, route_id | null, line,
 * headsign, departure_time | null]`. Ids are null when the feed names the line but no trip matches.
 */
export type ContinuationRow = [string | null, string | null, string, string, string | null];

/** Optional per-departure data; absent keys are omitted to keep chunks small. */
export interface DepartureExtras {
    feeders?: FeederRow[];
    continues?: ContinuationRow;
}

/** A trip's departure from a stop, on every service day it leaves with the same extras. */
export interface StopDeparture {
    tripId: string;
    routeId: string;
    headsign: string;
    /** From the service day's midnight. */
    offsetMs: number;
    /** Bitmask over the published service days. */
    dayFlags: number;
    wheelchair: number;
    isRequestStop: boolean;
    extras?: DepartureExtras;
}

/**
 * An onward trip that waits for this trip at this stop: `[to_trip_id, to_route_id, headsign,
 * departure_time, min_transfer_s, max_wait_s]`, plus the onward trip's `dayFlags` over the bucket's
 * `days` once written (`buildTripBuckets`). Every calendar variant is listed; readers keep the one
 * operating on the viewed trip's service day.
 */
export type TripConnection = [string, string, string, string, number, number] | [string, string, string, string, number, number, number];

/**
 * `[start_mins, end_mins, dayFlags]`, plus `direction_id` for networks whose realtime feed is
 * matched to trips by schedule (Prešov). `dayFlags` is a bitmask over `TripWindowsFile.days`.
 */
export type TripWindow = [number, number, number] | [number, number, number, number];

export interface TripWindowsFile {
    days: string[];
    trips: Record<string, TripWindow>;
}

/** `<city>/routes.json`: each route id's line name, vehicle type and colour. */
export const ROUTES_FILE = 'routes.json';

export interface RouteInfo {
    name: string;
    type: string;
    route_color: string;
    /** A night line: the app lists it after the day lines and leaves it off stop badges by day. */
    night?: true;
}

/** The night flag for a `RouteInfo`, spread in so a day line carries no key. */
export const nightFlag = (isNight: boolean): { night?: true } => (isNight ? { night: true } : {});

/** A call of a trip. */
export interface TripStop {
    stop_id: string;
    name: string;
    arrival_time: string;
    departure_time: string;
    lat?: number;
    lon?: number;
    zone_id: string | null;
    is_request_stop: boolean;
    connections?: TripConnection[];
    /** Set on the last stop when the vehicle continues as another trip. */
    continues_as?: ContinuationRow;
}

export interface StopFeature {
    type: 'Feature';
    geometry: { type: 'Point'; coordinates: [number, number] };
    properties: {
        stop_id: string;
        stop_name: string;
        platform_code: string | null;
        location_type: 0 | 1 | 2;
        parent_station: string | null;
        zone_id: string | null;
        is_drop_off_only?: true | undefined;
        lines: RouteInfo[];
        /** Further ids the network uses for this same platform (PID). */
        aliases?: string[] | undefined;
        /** PID `stop_icons` codes of the modes a rider can change to here. */
        interchanges?: string[] | undefined;
    };
}

export type ParentChildMap = Record<string, string[]>;

/** `<city>/stops.json`: every city's stations, platforms and entrances in one shape (see `StopsFile`). */
export const STOPS_FILE = 'stops.json';
export const STOPS_FILE_VERSION = 1;

/** Decimals of every published coordinate, about ten centimetres (`roundCoord`); a metre would bend the walls of floor plans. */
export const COORD_DECIMALS = 6;

/** `[lon, lat]`, rounded to `COORD_DECIMALS`. */
export type Position = [number, number];

export interface Station {
    /** Opaque and stable across the feed's re-exports (`stableStationIds`), so links and favorites keep resolving. */
    id: string;
    /** Ids of stations merged into this one (IDZK city-line stations), which links and favorites may still name. */
    aliases?: string[];
    name: string;
    pos: Position;
}

export interface Platform {
    id: string;
    /** Further stop ids the network uses for this same platform (PID `U1000Z1P` beside `U1000Z1`). */
    aliases?: string[];
    station: string;
    pos: Position;
    code?: string;
    /** For a platform without a code: the stop most of its trips call at next. */
    direction?: string;
    /** Fare zones; a pole on a zone boundary belongs to several. */
    zones?: string[];
    /** Keys into the city's `routes.json` of the routes riders can board here. */
    routes: string[];
    /** No route picks up here. */
    alightOnly?: true;
    /** PID `stop_icons` codes of the modes a rider can change to here (`Ma`, `Ra`, `Ap`, ...). */
    interchanges?: string[];
}

export interface Entrance {
    id: string;
    station: string;
    name: string;
    pos: Position;
}

/** The one relation is `Platform.station` / `Entrance.station`; a station's platforms and lines are derived from it. */
export interface StopsFile {
    version: typeof STOPS_FILE_VERSION;
    stations: Station[];
    platforms: Platform[];
    entrances: Entrance[];
}

/**
 * `<city>/coverage.json`: where the network has stops, as stop counts per grid cell keyed
 * `<floor(lng / cell)>|<floor(lat / cell)>`, and the network's mode colours. departs-app picks the networks to show
 * on a map view by it.
 */
export const COVERAGE_FILE = 'coverage.json';
/** Cell size in degrees; departs-app reads it from the file. */
export const COVERAGE_CELL_DEG = 0.05;
export interface CoverageFile {
    cell: number;
    cells: Record<string, number>;
    mode_colors: ModeColors;
}

/** A network's colour per app vehicle type: its stop badges' tiles, and the colour of a line the feed gives none. */
export type ModeColors = Partial<Record<AppRouteType, string>>;

/** `<city>/stop_search.txt` and `.bin`: the stop index departs-app's MCP tools search (see `writeStopSearch`). */
export const STOP_SEARCH_TEXT_FILE = 'stop_search.txt';
export const STOP_SEARCH_BIN_FILE = 'stop_search.bin';
/** `<city>/stop_details/<block>.json`: the stops of one block of indexes into the search index. */
export const STOP_DETAILS_DIR = 'stop_details';
/** Stops per `stop_details` file; mirrors `STOP_SEARCH_CONFIG.DETAILS_BLOCK` in departs-app. */
export const STOP_DETAILS_BLOCK = 256;
/** `[stop_id, stop_name, platform_code, location_type, lon, lat, lines]`, a platform's followed by its station's index in the search index. */
export type StopDetail = [string, string, string | null, number, number, number, RouteInfo[]] | [string, string, string | null, number, number, number, RouteInfo[], number];
/** `<city>/sitemap_stops.txt`: the stop ids departs-app's sitemap links. */
export const SITEMAP_STOPS_FILE = 'sitemap_stops.txt';

/**
 * One `prague/connection_buckets/` file: held connections and through-running for a network whose
 * timetable is served live by another API, so there are no trip or departure chunks to embed them in.
 */
export interface LiveConnectionsFile {
    /** YYYYMMDD service days the `dayFlags` bitmasks refer to. */
    days: string[];
    trips: Record<string, LiveTripConnections>;
}

export interface LiveTripConnections {
    /** Days this trip runs, as a bitmask over `days`. */
    d: number;
    /** Trips waiting for this one, by the `stop_sequence` it arrives at (live trip detail carries no stop ids). */
    out?: Record<string, LiveOnwardRow[]>;
    /** The trip the same vehicle continues as. */
    continues?: LiveContinuationRow;
}

/** `[to_trip_id, line, route_type, headsign, departure_time, min_transfer_s, max_wait_s, dayFlags]` */
export type LiveOnwardRow = [string, string, string, string, string, number, number, number];
/** `[trip_id, line, route_type, headsign, departure_time]` */
export type LiveContinuationRow = [string, string, string, string, string];

/**
 * `feed_index/`: lookups from one network's realtime feed identifiers to the timetable, read only by
 * that network's vehicle mapping: Brno's `trip_alias_generations.json`, DÚK's `station_names.json`, Jihlava's `elp_stations.json`.
 */
export const FEED_INDEX_DIR = 'feed_index';

/** Trip ids of older timetable exports -> the current trip, per older export, newest first, as `TripRunsFile[]` (Brno): the realtime feed may lag several exports behind. */
export const TRIP_ALIAS_GENERATIONS_FILE = 'trip_alias_generations.json';

/** Realtime node id -> stop name, for naming a vehicle's destination without the network's whole stop list. */
export const STATION_NAMES_FILE = 'station_names.json';

/** Jihlava's ELP stop id (the live layer's `finalstopid`) -> the station its platforms belong to, where a terminus's arrival stop was merged into its departure stop. */
export const ELP_STATIONS_FILE = 'elp_stations.json';

/**
 * DÚK trains are timetable trips `<numbers>-rail-<variant>`, numbers joined by `_`: the line part a
 * realtime train number is matched under. Mirrors `TRAIN_TRIP_LINE` and `TRIP_NUMBER_SEPARATOR` in
 * departs-app `functions/_feeds/duk/config.ts`.
 */
export const RAIL_TRIP_LINE = 'rail';
export const RAIL_TRIP_NUMBER_SEPARATOR = '_';

/**
 * One `trip_buckets/` file, so a detail needs no whole-network table. Each trip's `TripCalls` are a JSON string,
 * parsed only when that trip is asked for.
 */
export interface TripBucketFile {
    /** YYYYMMDD service days the `dayFlags` bitmasks refer to. */
    days: string[];
    /** `[stop_id, name, zone_id, lon, lat]` of the bucket's calls, the position left out for a stop without one. */
    stops: PackedStop[];
    trips: Record<string, string>;
}
export type PackedStop = [string, string, string | null] | [string, string, string | null, number, number];

/**
 * `[start_mins, end_mins, dayFlags, route_id, calls, request_stops?, extras?]`. `route_id` is empty when unknown.
 * `calls` repeats `[stopIndex, arrMin, dwellMin]` as `StopTimesFile` does, in `MINUTE_DECIMALS`, each rounded back
 * to the second before the next is added. `request_stops` are positions in `calls`, and `extras` are by position.
 */
export type TripCalls = [number, number, number, string, number[], number[]?, Record<string, CallExtras>?];
export type CallExtras = Pick<TripStop, 'connections' | 'continues_as'>;

/**
 * `schedule/<HH>.json`: every trip a vehicle may be matched to during that hour. Mirrors `GTFS_CONFIG.SCHEDULE_MATCH_WINDOW`
 * in departs-app `functions/_feeds/gtfs/config.ts`: a trip is a match from `BEFORE_MINS` before its start
 * until `AFTER_MINS` after its end, so it is written to every hour that span touches. Hours past midnight
 * fold onto the clock hour, as in `stop_times/`.
 */
export const SCHEDULE_DIR = 'schedule';

export const SCHEDULE_MATCH_WINDOW = { BEFORE_MINS: 240, AFTER_MINS: 240 } as const;

/** `[start_mins, end_mins, dayFlags, routeIndex]`, plus `direction_id` where `TripWindow` carries one; `routeIndex` is -1 for a trip without a route. */
export type ScheduleTrip = [number, number, number, number] | [number, number, number, number, number];

export interface ScheduleFile {
    /** YYYYMMDD service days the `dayFlags` bitmasks refer to. */
    days: string[];
    /** Route ids, referenced by index. */
    routes: string[];
    trips: Record<string, ScheduleTrip>;
}

/**
 * `stop_times/<HH>.json`: when and where each trip a vehicle may be running in that hour calls. departs-app matches
 * vehicles to trips by it (DÚK, Jihlava) and estimates delays the feed does not report (Brno); its reader is
 * `shared/stopTimes.ts` there. Hours past midnight fold onto the clock hour.
 */
export const STOP_TIMES_DIR = 'stop_times';

/** A trip is in an hour's file when it runs in it, starts up to `EARLY_MINS` after it, or ended up to `LATE_MINS` before it. */
export interface StopTimesWindow { EARLY_MINS: number; LATE_MINS: number }

/** For delays: a vehicle keeps its trip however late it runs. */
export const STOP_TIMES_WINDOW: StopTimesWindow = { EARLY_MINS: 30, LATE_MINS: 90 };

/** For matching: departs-app reads the trips running now, and the few beyond these from their trip buckets. */
export const STOP_TIMES_MATCH_WINDOW: StopTimesWindow = { EARLY_MINS: 15, LATE_MINS: 15 };

export interface StopTimesFile {
    /** Stop ids, referenced by index; an id is empty for a stop outside the network, and repeats when it is called at in several places. */
    stops: string[];
    /** `[lon, lat]` of each entry of `stops`. */
    coords: [number, number][];
    /**
     * Each trip's located calls as `[stopIndex, arrMin, dwellMin]` repeated; `arrMin` is service-day minutes for the first
     * call and minutes since the previous departure after it. Written as a JSON string: a reader needs a few of an
     * hour's trips, and a string costs almost nothing to parse until its trip is asked for.
     */
    trips: Record<string, string>;
}

export const HOURS_PER_DAY = 24;

/**
 * `indoor/`: OpenStreetMap floor plans of metro and rail stations, one `<station>.json` FeatureCollection per
 * station listed in `index.json`; a station networks share has one, under the first network's id. Published under ODbL, not CC BY.
 */
export const INDOOR_DIR = 'indoor';
export const INDOOR_INDEX_FILE = 'index.json';

export type IndoorKind =
    | 'area' | 'room' | 'corridor' | 'wall' | 'platform' | 'footway' | 'steps' | 'escalator'
    | 'elevator' | 'entrance' | 'shop' | 'toilets' | 'tickets';

export type IndoorPosition = [number, number];
export type IndoorGeometry =
    | { type: 'Point'; coordinates: IndoorPosition }
    | { type: 'LineString'; coordinates: IndoorPosition[] }
    | { type: 'Polygon'; coordinates: IndoorPosition[][] }
    | { type: 'MultiPolygon'; coordinates: IndoorPosition[][][] };

export interface IndoorProperties {
    k: IndoorKind;
    /** Whole floors the feature is on, ascending; OSM half levels (`-0.7`) are rounded to the nearest floor. */
    lv: number[];
    name?: string;
    ref?: string;
}

export interface IndoorFeature {
    type: 'Feature';
    geometry: IndoorGeometry;
    properties: IndoorProperties;
}

export interface IndoorStationSummary {
    name: string;
    /** Every floor of the plan's features, ascending. */
    levels: number[];
    /** `[west, south, east, north]` of the plan. */
    bbox: [number, number, number, number];
    /** A hash of the station file, which departs-app adds to its URL so a CDN never serves an older copy. */
    v: string;
}

export interface IndoorIndexFile {
    version: 4;
    /** Keyed by station id (the lowest of a node's stations); its plan is `<id>.json`. */
    stations: Record<string, IndoorStationSummary>;
}

/**
 * `platforms/<city>.json`: the platforms on street level (an OpenStreetMap platform with no level, or
 * level 0) at the city's stops, drawn by departs-app without floors; `platforms/index.json` gives each
 * city's file hash. Published under ODbL, not CC BY.
 */
export const PLATFORMS_DIR = 'platforms';
export const PLATFORMS_INDEX_FILE = 'index.json';

export interface PlatformsIndexFile {
    version: 1;
    /** A hash of each city's file, which departs-app adds to its URL so a CDN never serves an older copy. */
    cities: Record<string, { v: string }>;
}

/**
 * `places/places.json`: the stops two networks share, which departs-app draws once and shows on one board.
 * A stop id the app's copy of a network does not know is ignored, so the file may lag the networks' builds.
 */
export const PLACES_DIR = 'places';
export const PLACES_FILE = 'places.json';
export const PLACES_FILE_VERSION = 1;

export interface PlacesFile {
    version: typeof PLACES_FILE_VERSION;
    links: PlaceLinks[];
}

/** `places/shared_trips.json.gz` (`build-state.ts`): the trips each two networks' platforms were seen to share (`shared-trips.ts`); only the next build reads it. */
export const SHARED_TRIPS_FILE = 'shared_trips.json';
export type SharedTripsFile = Array<{ networks: [string, string]; trips: SharedTrips }>;

/** What two networks share, each pair in `networks` order. A station may pair with several of the other network's. */
export interface PlaceLinks {
    networks: [string, string];
    stations: Array<[string, string]>;
    /** Platforms standing on one spot, only of paired stations; a platform in several pairs is best matched by its first. */
    platforms: Array<[string, string]>;
    /** Lines both run at a station they share: `[mode, name, name]` (`shared-lines.ts`). A line may pair with several of the other network's. */
    lines: Array<[RouteInfo['type'], string, string]>;
    /** Where each network has nothing the other lacks, so departs-app, showing the other, need not load it for the map. */
    covered: [CoveredCells, CoveredCells];
}

/**
 * Cells of a network's coverage grid (`COVERAGE_CELL_DEG`) in which all its stations, and all its platforms, are the
 * other network's too, each with its count in the `coverage.json` this was told from: another count there means the
 * network has been rebuilt since and the cell may hold more.
 */
export interface CoveredCells {
    stations: Record<string, number>;
    platforms: Record<string, number>;
}

/** `metro_exits.json` (Prague): the metro car nearest to the way out, keyed by platform stop id. */
export const METRO_EXITS_FILE = 'metro_exits.json';
export type MetroExitsFile = Record<string, MetroPlatformExits>;

export interface MetroPlatformExits {
    /** `[exit name, signposted destination | null, cars for which it is the nearest exit]`; car 1 rides at the front. */
    exits: Array<[string, string | null, number[]]>;
    /** `[exit name, cars]` with the shortest way out avoiding stairs and escalators. */
    stepFree?: [string, number[]];
}
