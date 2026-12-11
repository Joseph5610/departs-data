import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import type { ModeColors, ParentChildMap, RouteInfo, ShapeGeometry, StopFeature, TripStop } from './lib/contract.ts';
import { STATION_NAMES_FILE, TRACKS_DIR } from './lib/contract.ts';
import { downloadLargeZip, fetchJson, parseCSV, readTable } from './lib/feed.ts';
import { czechHolidays, formatTime, getServiceDays, timeToMinutes, type ServiceDay } from './lib/time.ts';
import { distanceM, fanOutColocated, round6, type Point } from './lib/geo.ts';
import { readServiceDates } from './lib/calendar.ts';
import { buildDepartures, tripWindows, writeDepartures, writeTrips, type Boarding, type WindowedTrip } from './lib/timetable.ts';
import { linesOf, outputDir, safetyCheck, writeChunks, writeCityFiles, writeFeedIndex } from './lib/emit.ts';
import { buildTripTracks } from './lib/tracks.ts';
import { railLineName, trainTrips, type TrainCall, type TrainRun } from './lib/rail.ts';
import { drawTripShapes } from './lib/pfaedle.ts';
import { cisNameKey } from './lib/cis-names.ts';
import { writeShapeBuckets } from './lib/shapes.ts';
import { buildNetwork, writeNetwork, type NetworkMode } from './lib/network.ts';
import {
    CALENDAR, LAYOUTS, NOT_VIA, PASSES, SYMBOL, TRIP_CODE_FIELDS, WEEKDAY_SYMBOLS,
    decodeJdf, jdfDate, jdfTime, parseRows,
} from './lib/jdf.ts';

/**
 * Ústecký kraj (DÚK) static build from the national CIS JŘ timetable export (JDF).
 *
 * Emits the same file set and formats as build-presov.ts so the departs-app GtfsAdapter reads it
 * unchanged. JDF carries timetables but no stop positions, so stops are the Portabo network's nodes
 * (the ids the DÚK realtime feed reports), matched to JDF stops by name. Trip ids are
 * `<spoj>-<line>-<timetable>`, which departs-app `DukTripMatcher` parses to map a realtime
 * `CISLineID` + `RouteID` onto them.
 *
 * JDF has no trains, so they come from Spojenka's national GTFS (non-commercial use only) as trips
 * `<numbers>-rail-<variant>`, which departs-app matches by the train number the realtime feed reports.
 */
const CONFIG = {
    CITY: 'duk',
    TIMEZONE: 'Europe/Prague',
    /** Bus lines, and urban rail (trolleybuses, trams, funiculars) which CIS JŘ exports separately. */
    JDF_URLS: ['https://portal.cisjr.cz/pub/JDF/JDF.zip', 'https://portal.cisjr.cz/pub/draha/mestske/JDF.zip'],
    STATIONS_URL: 'https://tabule.portabo.cz/api/v1-tabule/cis/GetStations',
    /** Spojenka's merged national timetable; republished daily around 04:35 local time. */
    RAIL_GTFS_URL: 'https://www.spojenka.cz/jrdata/jizdnirady-gtfs.zip',
    RAIL_ROUTE_TYPE: '2',
    /** Zone ids of DÚK tariff stops, as Spojenka prefixes them. */
    RAIL_DUK_ZONE: /^U\d+$/,
    /** Portabo node zones outside the DÚK tariff: none, and unknown. */
    NON_DUK_ZONES: ['0', '999'],
    /** A rail post this close to a station is that station's platform. */
    RAIL_PLATFORM_RADIUS_M: 300,
    /** Drawn on the map at all times: the trolleybus wires (Ústí, Teplice, Chomutov–Jirkov) and the Most–Litvínov tram as one network each. */
    NETWORK_MODES: [
        { routeTypes: ['11'], style: 'merged', minKm: 40 },
        { routeTypes: ['0'], style: 'merged', minKm: 10 },
    ] satisfies NetworkMode[],
    /** A shape hop longer than this is pfaedle's straight line where it found no track (a tram stop placed at its node, Most,nádraží, 870 m off), cut out of the network. */
    NETWORK_MAX_HOP_M: 600,

    /** The network's mode colours (`ModeColors`), as departs-app draws them; a route the feed gives no colour takes its mode's. */
    MODE_COLORS: { train: '#004B90', tram: '#CF003D', trolleybus: '#00829B', bus: '#5E9E1F', funicular: '#C9A100' } satisfies ModeColors,
    DOWNLOAD_TIMEOUT_S: 600,
    DOWNLOAD_ATTEMPTS: 4,
    JDF_CACHE_MAX_AGE_MS: 12 * 3_600_000,

    /** Yesterday, today and tomorrow. */
    DAY_OFFSETS: [-1, 0, 1],

    /** Licensing-office prefixes of the kraj's line numbers: Děčín, Chomutov, Litoměřice, Louny, Most, Teplice, Ústí n.L. */
    LINE_PREFIXES: ['51', '52', '55', '56', '57', '58', '59'],
    /** LinExt transport-system code of DÚK, which also covers regional lines licensed outside the kraj. */
    DUK_SYSTEM_CODE: '30421',
    /** Public names JDF does not carry, by CIS line number; otherwise LinExt or the last three digits. */
    LINE_NAMES: { '595901': 'LD', '558001': 'MHD' } as Record<string, string>,
    /** JDF stop names that differ from Portabo's, as `district|match key` to the Portabo name. */
    STOP_ALIASES: {
        'UL|odkvet': 'Ústí n.L.,Neštěmice,Květ',
        'UL|strekovnadr': 'Ústí n.L.,Střekov,žel.st.',
        'CV|jirkovnoveervenice': 'Nové Ervěnice',
        'CV|duljzizka': 'Chomutov,Důl J.Žižky',
        'UL|svadovnadr': 'Svádov,žel.st.',
        'UL|chlumecprejezd': 'Chlumec,žel.přejezd',
        'CV|jirkovzelzast': 'Jirkov,žel.st.',
        'DC|arnolticeupajonku': 'Labská Stráň,u Pajonků',
    } as Record<string, string>,

    /** Portabo's catch-all platform, which only repeats another platform's position. */
    VIRTUAL_POST: 999,
    /** Code of the platform a node's city lines are published at, its post unknown; mirrors CITY_POST_CODE in departs-app. */
    CITY_POST_CODE: 'MHD',
    /** Posts from here on are Portabo's rail and ferry stops, not numbered bus platforms. */
    FIRST_UNNUMBERED_POST: 90,
    /** Posts from here on are ferry landings. */
    FERRY_POST_START: 200,
    /** Platforms Portabo puts on the exact same point are fanned out on a circle this wide, as for Brno. */
    STACKED_PLATFORM_OFFSET_DEG: 0.00012,
    /** [w, s, e, n] around the kraj and its cross-border termini; Portabo parks unknown platforms in Tallinn. */
    POST_BOUNDS: [12.0, 49.8, 15.5, 51.3],
    /** Node positions from OSM for nodes Portabo lists with no position or the Tallinn one; all their posts stack on it. */
    NODE_POSITIONS_FILE: path.join(import.meta.dirname, 'duk-node-positions.json'),
    /** Same-named nodes this close are one stop listed twice (a bus stop and its station, an old node and its copy). */
    NAMESAKE_RADIUS_M: 2_000,
    /** Portabo's newer node ids; one without a zone duplicates an older node and has no departures of its own. */
    NODE_COPY_ID_FROM: 100_000,
    /** A name match further than this from the rest of its line is a namesake elsewhere. */
    MAX_STOP_MATCH_DISTANCE_M: 30_000,
    /** A stop tagged with one of DISTRICT_CENTERS only matches nodes within this radius of it. */
    DISTRICT_RADIUS_M: 45_000,
    /** A town-less city stop name only matches nodes this close to its line's neighbours or district town. */
    TOWNLESS_MATCH_RADIUS_M: 10_000,
    /** A matched stop forcing a detour longer than this, driven faster than this, is a namesake. */
    MAX_PLAUSIBLE_DETOUR_M: 3_000,
    MAX_PLAUSIBLE_SPEED_KMH: 100,
    /** JDF `typ linky` of city lines (městská, městská s přesahem), whose bare stop names are streets. */
    CITY_LINE_TYPES: ['A', 'B'],
    /** Rounds of rejecting implausible matches and re-resolving without them. */
    STOP_RESOLVE_PASSES: 4,
    UNMATCHED_REPORT_COUNT: 15,
    /** Words JDF and Portabo abbreviate inconsistently, as they appear in a diacritics-free match key. */
    NAME_ABBREVIATIONS: [['namesti', 'nam'], ['nadrazi', 'nadr'], ['hlavni', 'hl'], ['nemocnice', 'nem'], ['sanatorium', 'sanat'], ['sidliste', 'sidl']],
    /** Centre per JDF district code, bounding matches and anchoring city lines whose stop names omit the town. */
    DISTRICT_CENTERS: {
        DC: { lat: 50.7736, lon: 14.1953 },
        CV: { lat: 50.4605, lon: 13.4178 },
        LT: { lat: 50.5335, lon: 14.1318 },
        LN: { lat: 50.3570, lon: 13.7967 },
        MO: { lat: 50.5030, lon: 13.6362 },
        TP: { lat: 50.6404, lon: 13.8245 },
        UL: { lat: 50.6607, lon: 14.0322 },
    } as Record<string, Point | undefined>,

    /** JDF `dopravní prostředek` to GTFS route_type; 1.9 timetables carry none and are buses. */
    ROUTE_TYPES: { A: '3', T: '11', E: '0', L: '7', P: '4', M: '1' } as Record<string, string | undefined>,
    DEFAULT_ROUTE_TYPE: '3',
    /** DÚK branding, matching `functions/_adapters/duk/utils/colors.ts`. */
    ROUTE_COLORS: { '3': '#7BBA2E', '11': '#00829B', '0': '#CF003D', '4': '#00B3CB' } as Record<string, string | undefined>,
    DEFAULT_ROUTE_COLOR: '#5A5A5A',
    /** DPmÚL (Ústí n.L. city transport) colours by line category, as on dpmul.cz. */
    USTI_CITY: {
        LINE_PREFIX: '595',
        NIGHT_LINES: ['41', '42', '43', '46'],
        TOURIST_LINES: ['LD', '20', '21'],
        COLORS: { bus: '#4AB280', trolleybus: '#212855', night: '#D10C15', tourist: '#F7C914' },
    },

    /** Decimals kept on shape coordinates, as for the other cities (about a metre). */
    SHAPE_COORD_DECIMALS: 5,

    /** Abort thresholds guarding against an empty or truncated upstream export. */
    MIN_DEPARTURE_STOPS: 1500,
    MIN_ACTIVE_TRIPS: 5000,
} as const;

const DATA_DIR = outputDir(CONFIG.CITY);

function routeColorFor(line: string, name: string, type: string): string {
    const city = CONFIG.USTI_CITY;
    if (line.startsWith(city.LINE_PREFIX)) {
        if ((city.NIGHT_LINES as readonly string[]).includes(name)) return city.COLORS.night;
        if ((city.TOURIST_LINES as readonly string[]).includes(name)) return city.COLORS.tourist;
        return type === '11' ? city.COLORS.trolleybus : city.COLORS.bus;
    }
    return CONFIG.ROUTE_COLORS[type] ?? CONFIG.DEFAULT_ROUTE_COLOR;
}

/** Match key tolerant of JDF and Portabo spacing, abbreviations and comma-versus-space separators. */
function normalizeName(name: string): string {
    // JDF writes some streets as `ul.28.října` where Portabo has `28.října`.
    let key = cisNameKey(name.replace(/(^|,)\s*ul\.\s*/g, '$1'));
    for (const [full, short] of CONFIG.NAME_ABBREVIATIONS) key = key.replaceAll(full!, short!);
    return key;
}

/** A node's name: the one most of its bus posts carry, else its virtual post's, else its first post's. */
function displayName(posts: readonly PortaboPost[], virtual: PortaboPost | undefined): string {
    const counts = new Map<string, number>();
    for (const p of posts) {
        if (p.Post === CONFIG.VIRTUAL_POST || p.Post >= CONFIG.FIRST_UNNUMBERED_POST) continue;
        const name = p.Name!.trim();
        counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    let best: string | null = null;
    for (const [name, n] of counts) if (best === null || n > counts.get(best)!) best = name;
    return best ?? (virtual ?? posts[0]!).Name!.trim();
}

/** Only rail and ferry posts: a station, never where a JDF bus stops while a bus node shares its name. */
const isRailOnly = (node: Node) => node.platforms.every(p => Number(p.post) >= CONFIG.FIRST_UNNUMBERED_POST && Number(p.post) !== CONFIG.VIRTUAL_POST);
/** Portabo's later zone-less copy of an older node, which carries none of its departures. */
const isZonelessCopy = (node: Node) => !node.zone_id && Number(node.id) >= CONFIG.NODE_COPY_ID_FROM;
/** Whether `key` is the node's own name or a tail of it, not just a name one of its posts carries. */
const isOwnName = (node: Node, key: string) => {
    const parts = node.name.split(',');
    return parts.some((_, i) => normalizeName(parts.slice(i).join(',')) === key);
};

/**
 * Drops a candidate when a better one stands within NAMESAKE_RADIUS_M, the same stop listed twice: a node
 * named `key` beats one with only a post of that name, a bus node a station, an original node its copy.
 */
function preferred(candidates: Node[], key: string): Node[] {
    const rank = (node: Node) => (isOwnName(node, key) ? 0 : 4) + (isRailOnly(node) ? 2 : 0) + (isZonelessCopy(node) ? 1 : 0);
    return candidates.filter(c => !candidates.some(o => rank(o) < rank(c) && distanceM(o, c) <= CONFIG.NAMESAKE_RADIUS_M));
}

interface PortaboPost { Name?: string; Node: number | string; Post: number; Latitude: number; Longitude: number; Zone?: unknown }
interface NodePlatform { post: string; lat: number; lon: number }
interface Node { id: string; name: string; lat: number; lon: number; zone_id: string | null; platforms: NodePlatform[]; hasVirtualPost: boolean }
interface NodeIndex {
    nodes: Map<string, Node>;
    byName: Map<string, Node[]>;
    bySuffix: Map<string, Node[]>;
    /** Every node's name as its first post gives it, wherever it lies: a vehicle may be bound for a node no trip here serves. */
    names: Record<string, string>;
}

/** Portabo nodes with a usable position, plus exact-name, alternate-name and town-less-suffix indexes over them. */
async function fetchNodes(): Promise<NodeIndex> {
    const payload = await fetchJson<{ ItemList?: PortaboPost[] }>(CONFIG.STATIONS_URL, 'STATIONS_JSON');
    const posts = payload.ItemList ?? [];

    const [west, south, east, north] = CONFIG.POST_BOUNDS;
    const postsByNode = new Map<string | number, PortaboPost[]>();
    const names: Record<string, string> = {};
    const fallbacks = JSON.parse(fs.readFileSync(CONFIG.NODE_POSITIONS_FILE, 'utf8')) as Record<string, { lat: number; lon: number }>;
    const unlocated: PortaboPost[] = [];
    const add = (p: PortaboPost) => {
        let list = postsByNode.get(p.Node);
        if (!list) { list = []; postsByNode.set(p.Node, list); }
        // GetStations lists some posts twice; a repeat would publish two platforms under one id.
        if (list.some(known => known.Post === p.Post)) return;
        list.push(p);
    };
    for (const listed of posts) {
        const inBounds = listed.Longitude >= west! && listed.Longitude <= east! && listed.Latitude >= south! && listed.Latitude <= north!;
        const fallback = inBounds ? undefined : fallbacks[String(listed.Node)];
        const p = fallback ? { ...listed, Latitude: fallback.lat, Longitude: fallback.lon } : listed;
        if (typeof p.Node === 'number' && p.Name && !(p.Node in names)) names[p.Node] = p.Name;
        if (!p.Name) continue;
        if (inBounds || fallback) add(p);
        else unlocated.push(p);
    }
    // A post without a position keeps its departures on the board: it stands at a located sibling.
    for (const p of unlocated) {
        const sibling = postsByNode.get(p.Node)?.find(known => known.Post !== CONFIG.VIRTUAL_POST);
        if (sibling && p.Post !== CONFIG.VIRTUAL_POST) add({ ...p, Latitude: sibling.Latitude, Longitude: sibling.Longitude });
    }

    const nodes = new Map<string, Node>();
    const byName = new Map<string, Node[]>();
    const bySuffix = new Map<string, Node[]>();
    const addTo = (index: Map<string, Node[]>, key: string, node: Node) => {
        let list = index.get(key);
        if (!list) { list = []; index.set(key, list); }
        list.push(node);
    };

    for (const [nodeId, nodePosts] of postsByNode) {
        const real = nodePosts.filter(p => p.Post !== CONFIG.VIRTUAL_POST);
        const located = real.length > 0 ? real : nodePosts;
        const virtual = nodePosts.find(p => p.Post === CONFIG.VIRTUAL_POST);
        const node: Node = {
            id: String(nodeId),
            name: displayName(nodePosts, virtual),
            lat: located.reduce((s, p) => s + p.Latitude, 0) / located.length,
            lon: located.reduce((s, p) => s + p.Longitude, 0) / located.length,
            zone_id: located[0]!.Zone ? String(located[0]!.Zone) : null,
            platforms: located.map(p => ({ post: String(p.Post), lat: p.Latitude, lon: p.Longitude })),
            hasVirtualPost: virtual !== undefined,
        };
        nodes.set(node.id, node);
        const indexName = (name: string, nameIndex: Map<string, Node[]>, suffixIndex: Map<string, Node[]>) => {
            addTo(nameIndex, normalizeName(name), node);
            const parts = name.split(',');
            for (let i = 1; i < parts.length; i++) addTo(suffixIndex, normalizeName(parts.slice(i).join(',')), node);
        };
        // A node's posts may carry different names (a bus stop and its pier); JDF may use any of them.
        const postNames = new Map(nodePosts.map(p => [normalizeName(p.Name!), p.Name!.trim()]));
        for (const name of postNames.values()) indexName(name, byName, bySuffix);
    }

    return { nodes, byName, bySuffix, names };
}

interface RailPost { node: Node; platform: NodePlatform }

/**
 * The rail post nearest a station, within `RAIL_PLATFORM_RADIUS_M`, of a Portabo node in a DÚK tariff
 * zone: where the station's trains are boarded. Stations further afield stay in timelines only.
 */
function railPostFinder(nodes: Iterable<Node>, platformsOf: Map<string, NodePlatform[]>): (station: Point) => RailPost | null {
    const posts: RailPost[] = [];
    for (const node of nodes) {
        if (!node.zone_id || (CONFIG.NON_DUK_ZONES as readonly string[]).includes(node.zone_id)) continue;
        for (const platform of platformsOf.get(node.id) ?? []) {
            const post = Number(platform.post);
            if (post >= CONFIG.FIRST_UNNUMBERED_POST && post < CONFIG.FERRY_POST_START) posts.push({ node, platform });
        }
    }
    return (station) => {
        let best: RailPost | null = null;
        let bestDistance: number = CONFIG.RAIL_PLATFORM_RADIUS_M;
        for (const post of posts) {
            if (Math.abs(post.platform.lat - station.lat) > 0.01 || Math.abs(post.platform.lon - station.lon) > 0.015) continue;
            const d = distanceM(station, post.platform);
            if (d < bestDistance) { bestDistance = d; best = post; }
        }
        return best;
    };
}

/** A Spojenka call resolved to the station it stops at. */
/** Spojenka lists some stations abroad at 0,0. */
const isLocated = (p: Point) => Number.isFinite(p.lat) && Number.isFinite(p.lon) && (p.lat !== 0 || p.lon !== 0);

interface StationCall extends TrainCall { station: { name: string; lat: number; lon: number }; isRequestStop: boolean; alightOnly: boolean }

/**
 * Trains calling at a DÚK tariff stop or station on `days`, as timetable trips with their routes, boarded
 * at the Portabo rail post of each station. stop_times is too large to parse whole, so only the rows of
 * the trains kept are; Spojenka puts trip_id first.
 */
function readTrains(zip: AdmZip, days: ServiceDay[], railPostAt: (station: Point) => RailPost | null): { trips: Map<string, ActiveTrip>; routes: Record<string, RouteInfo> } {
    const railRoutes = new Map(readTable(zip, 'routes.txt', { required: ['route_id', 'route_type', 'route_short_name'] })
        .filter(r => r.route_type === CONFIG.RAIL_ROUTE_TYPE).map(r => [r.route_id, railLineName(r.route_short_name)]));

    if (!zip.getEntry('calendar.txt')) throw new Error('calendar.txt missing from rail GTFS');
    const serviceDates = readServiceDates(zip, days);

    const trains = new Map<string, { numbers: string[]; line: string; headsign: string; wheelchair: number; dates: ServiceDay[] }>();
    for (const t of readTable(zip, 'trips.txt', { required: ['route_id', 'trip_id', 'service_id', 'trip_short_name'], optional: ['trip_headsign', 'wheelchair_accessible'] })) {
        const line = railRoutes.get(t.route_id);
        const numbers = t.trip_short_name.split('/').filter(n => /^\d+$/.test(n));
        if (line === undefined || numbers.length === 0) continue;
        const dates = days.filter(day => serviceDates.get(t.service_id)?.has(day));
        if (dates.length > 0) trains.set(t.trip_id, { numbers, line: line || numbers[0]!, headsign: t.trip_headsign ?? '', wheelchair: Number(t.wheelchair_accessible || 0), dates });
    }

    const stopRows = readTable(zip, 'stops.txt', { required: ['stop_id', 'stop_name', 'stop_lat', 'stop_lon'], optional: ['parent_station', 'zone_id'] });
    const stopById = new Map(stopRows.map(r => [r.stop_id, r]));
    const stationOf = (stopId: string) => {
        const stop = stopById.get(stopId);
        return stop?.parent_station && stopById.has(stop.parent_station) ? stopById.get(stop.parent_station)! : stop;
    };
    const isDukStop = (stopId: string) => (stopById.get(stopId)?.zone_id ?? '').split(',').some(z => CONFIG.RAIL_DUK_ZONE.test(z));

    const entry = zip.getEntry('stop_times.txt');
    if (!entry) throw new Error('stop_times.txt missing from rail GTFS');
    const data = entry.getData();
    let pos = data.indexOf(0x0a) + 1;
    const header = data.toString('utf8', 0, pos).replace(/^\uFEFF/, '').trim().split(',');
    if (header[0] !== 'trip_id') throw new Error(`stop_times.txt must start with trip_id, found ${header.join(',')}`);
    const col = (name: string) => {
        const i = header.indexOf(name);
        if (i < 0) throw new Error(`stop_times.txt is missing ${name}`);
        return i;
    };
    const [stopCol, arrivalCol, departureCol, sequenceCol] = ['stop_id', 'arrival_time', 'departure_time', 'stop_sequence'].map(col) as [number, number, number, number];
    const pickupCol = header.indexOf('pickup_type');
    const dropOffCol = header.indexOf('drop_off_type');
    const rowsOf = new Map<string, string[][]>();
    while (pos < data.length) {
        let end = data.indexOf(0x0a, pos);
        if (end < 0) end = data.length;
        const comma = data.indexOf(0x2c, pos);
        if (comma > pos && comma < end && trains.has(data.toString('utf8', pos, comma))) {
            const line = data.toString('utf8', pos, end).trim();
            const fields = line.includes('"') ? Object.values(parseCSV(Buffer.from(`${header.join(',')}\n${line}`))[0] ?? {}) : line.split(',');
            let rows = rowsOf.get(fields[0]!);
            if (!rows) { rows = []; rowsOf.set(fields[0]!, rows); }
            rows.push(fields);
        }
        pos = end + 1;
    }

    const postOf = new Map<string, RailPost | null>();
    const railPostOf = (station: { stop_id: string; stop_lat: string; stop_lon: string }) => {
        if (!postOf.has(station.stop_id)) postOf.set(station.stop_id, railPostAt({ lat: Number(station.stop_lat), lon: Number(station.stop_lon) }));
        return postOf.get(station.stop_id)!;
    };

    const runs: (TrainRun<StationCall> & { line: string; headsign: string; wheelchair: number })[] = [];
    for (const [tripId, train] of trains) {
        const rows = (rowsOf.get(tripId) ?? []).sort((a, b) => Number(a[sequenceCol]) - Number(b[sequenceCol]));
        const stations = rows.map(r => stationOf(r[stopCol]!));
        if (rows.length < 2 || stations.some(s => !s)) continue;
        if (!rows.some((r, i) => isDukStop(r[stopCol]!) || railPostOf(stations[i]!))) continue;
        const isFlagged = (r: string[], c: number) => c >= 0 && (r[c] === '2' || r[c] === '3');
        runs.push({
            ...train,
            calls: rows.map((r, i) => ({
                stationId: stations[i]!.stop_id,
                station: { name: stations[i]!.stop_name, lat: Number(stations[i]!.stop_lat), lon: Number(stations[i]!.stop_lon) },
                arrival: timeToMinutes(r[arrivalCol] || r[departureCol]!),
                departure: timeToMinutes(r[departureCol] || r[arrivalCol]!),
                isRequestStop: isFlagged(r, pickupCol) || isFlagged(r, dropOffCol),
                alightOnly: pickupCol >= 0 && r[pickupCol] === '1',
            })),
        });
    }

    const trips = new Map<string, ActiveTrip>();
    const routes: Record<string, RouteInfo> = {};
    for (const [tripId, run] of trainTrips(runs)) {
        const { line, headsign, wheelchair } = run as (typeof runs)[number];
        routes[line] ??= { name: line, type: CONFIG.RAIL_ROUTE_TYPE, route_color: CONFIG.MODE_COLORS.train };
        const stopTimes = run.calls.map((call): ResolvedStopTime => {
            const post = railPostOf({ stop_id: call.stationId, stop_lat: String(call.station.lat), stop_lon: String(call.station.lon) });
            return {
                stopId: call.stationId,
                arrival: call.arrival,
                departure: call.departure,
                symbols: new Set(call.isRequestStop ? [SYMBOL.REQUEST_STOP] : []),
                node: post?.node ?? null,
                name: call.station.name,
                platform: post?.platform ?? null,
                ...(isLocated(call.station) ? { pos: call.station } : {}),
                alightOnly: call.alightOnly,
            };
        });
        trips.set(tripId, { routeId: line, headsign: headsign || stopTimes[stopTimes.length - 1]!.name, wheelchair, stopTimes, dates: run.dates });
    }
    return { trips, routes };
}

interface JdfStop { name: string; district: string }
interface JdfTripStop { tariff: number; stopId: string; arrival: string; departure: string; symbols: Set<string> }
interface JdfTrip { symbols: Set<string>; calendar: { type: string; from: string; to: string }[]; stops: JdfTripStop[] }
interface Timetable {
    line: string;
    designation: string | null;
    lineType: string;
    routeType: string;
    isDetour: boolean;
    validFrom: string;
    validTo: string;
    variant: string;
    stops: Map<string, JdfStop>;
    lineStops: { tariff: number; stopId: string }[];
    trips: Map<string, JdfTrip>;
}

/** Parses one JDF timetable, or returns null when it is outside the kraj or unreadable. */
function readTimetable(buffer: Buffer): Timetable | null {
    const zip = new AdmZip(buffer);
    const files = new Map(zip.getEntries().map(e => [path.basename(e.entryName).toLowerCase(), e]));
    const read = (name: string): string[][] => {
        const entry = files.get(name);
        return entry ? parseRows(decodeJdf(entry.getData())) : [];
    };

    const linky = read('linky.txt')[0];
    if (!linky) return null;
    const line = linky[0]!;
    const linext = read('linext.txt');
    const zastavky = read('zastavky.txt');
    // Lines licensed elsewhere (PID, Liberec, …) still count when they call anywhere in the kraj.
    const isInKraj = (CONFIG.LINE_PREFIXES as readonly string[]).includes(line.slice(0, 2))
        || linext.some(r => r[2] === CONFIG.DUK_SYSTEM_CODE)
        || zastavky.some(r => CONFIG.DISTRICT_CENTERS[r[4]!]);
    if (!isInKraj) return null;
    const designation = linext.map(r => r[3]).find(d => d && d !== line && d !== String(Number(line))) ?? null;

    const version = read('verzejdf.txt')[0]?.[0];
    const layout = version ? LAYOUTS[version] : undefined;
    if (!layout) {
        console.warn(`Skipping line ${line}: unsupported JDF version ${version}`);
        return null;
    }

    const symbols = new Map(read('pevnykod.txt').map(r => [r[0]!, r[1]!]));
    const symbolsOf = (row: string[], fields: readonly number[]): Set<string> => {
        const out = new Set<string>();
        for (const f of fields) {
            const symbol = symbols.get(row[f]!);
            if (symbol) out.add(symbol);
        }
        return out;
    };

    const stops = new Map<string, JdfStop>();
    for (const r of zastavky) {
        stops.set(r[0]!, { name: [r[1], r[2], r[3]].filter(Boolean).join(','), district: r[4]! });
    }

    const lineStops: { tariff: number; stopId: string }[] = [];
    const lineStopSymbols = new Map<string, Set<string>>();
    for (const r of read('zaslinky.txt')) {
        lineStops.push({ tariff: Number(r[1]), stopId: r[3]! });
        lineStopSymbols.set(r[1]!, symbolsOf(r, layout.zaslinky.codes));
    }
    lineStops.sort((a, b) => a.tariff - b.tariff);

    const trips = new Map<string, JdfTrip>();
    for (const r of read('spoje.txt')) {
        trips.set(r[1]!, { symbols: symbolsOf(r, TRIP_CODE_FIELDS), calendar: [], stops: [] });
    }
    for (const r of read('caskody.txt')) {
        const trip = trips.get(r[1]!);
        if (!trip || !r[4]) continue;
        const from = jdfDate(r[5]);
        trip.calendar.push({ type: r[4], from, to: jdfDate(r[6]) || from });
    }
    const { arrival, departure, codes } = layout.zasspoje;
    for (const r of read('zasspoje.txt')) {
        const trip = trips.get(r[1]!);
        if (!trip) continue;
        const stopSymbols = symbolsOf(r, codes);
        for (const s of lineStopSymbols.get(r[2]!) ?? []) stopSymbols.add(s);
        trip.stops.push({ tariff: Number(r[2]), stopId: r[3]!, arrival: r[arrival]!, departure: r[departure]!, symbols: stopSymbols });
    }

    const { mode, detour, validFrom, validTo, variant } = layout.linky;
    return {
        line,
        designation,
        lineType: linky[3]!,
        routeType: CONFIG.ROUTE_TYPES[mode === null ? '' : linky[mode]!] ?? CONFIG.DEFAULT_ROUTE_TYPE,
        isDetour: detour !== null && linky[detour] === '1',
        validFrom: jdfDate(linky[validFrom]),
        validTo: jdfDate(linky[validTo]),
        variant: variant === null ? '1' : linky[variant] || '1',
        stops,
        lineStops,
        trips,
    };
}

/** Whether a trip's pevné and časové kódy let it run on `day`. */
function runsOn(trip: JdfTrip, day: ServiceDay): boolean {
    const inRange = (c: { from: string; to: string }) => day.str >= c.from && day.str <= c.to;
    const only = trip.calendar.filter(c => c.type === CALENDAR.ONLY_RUNS);
    const excluded = trip.calendar.some(c => c.type === CALENDAR.DOES_NOT_RUN && inRange(c));
    if (only.length > 0) return !excluded && only.some(inRange);
    if (excluded) return false;
    if (trip.calendar.some(c => c.type === CALENDAR.ALSO_RUNS && inRange(c))) return true;

    const periods = trip.calendar.filter(c => c.type === CALENDAR.RUNS);
    if (periods.length > 0 && !periods.some(inRange)) return false;

    const weekdaySymbol = WEEKDAY_SYMBOLS[day.weekday]!;
    const hasDayRule = trip.symbols.has(SYMBOL.WORKDAYS) || trip.symbols.has(SYMBOL.SUNDAYS_AND_HOLIDAYS)
        || WEEKDAY_SYMBOLS.some(s => trip.symbols.has(s));
    if (!hasDayRule) return true;

    const isWorkday = day.weekday >= 1 && day.weekday <= 5 && !day.isHoliday;
    return (trip.symbols.has(SYMBOL.WORKDAYS) && isWorkday)
        || (trip.symbols.has(SYMBOL.SUNDAYS_AND_HOLIDAYS) && (day.weekday === 0 || day.isHoliday))
        || trip.symbols.has(weekdaySymbol);
}

interface StopOption { stopId: string; stop: JdfStop; candidates: Node[]; maxDistance: number }

/**
 * Maps a timetable's JDF stops to Portabo nodes. A name unique in Portabo anchors the line.
 * Namesakes and town-less city stop names are then resolved to the candidate lying best between
 * the closest anchored stops before and after them on the line, or nearest the district centre
 * when the line has no anchor; a town-less name only within a city-sized radius, so a stop
 * missing from Portabo cannot borrow a same-named one in a neighbouring town.
 *
 * Matches that make a trip detour implausibly are rejected and the rest re-resolved without them,
 * so one namesake anchor cannot drag the stops around it away as well.
 */
function resolveStops(timetable: Timetable, index: NodeIndex): Map<string, Node> {
    const order = new Map<string, number>();
    timetable.lineStops.forEach((s, i) => { if (!order.has(s.stopId)) order.set(s.stopId, i); });

    const isCityLine = (CONFIG.CITY_LINE_TYPES as readonly string[]).includes(timetable.lineType);
    const options: StopOption[] = [];
    for (const [stopId, stop] of timetable.stops) {
        const alias = CONFIG.STOP_ALIASES[`${stop.district}|${normalizeName(stop.name)}`];
        const key = normalizeName(alias ?? stop.name);
        const center = CONFIG.DISTRICT_CENTERS[stop.district];
        const inDistrict = (node: Node) => !center || distanceM(center, node) <= CONFIG.DISTRICT_RADIUS_M;
        // "Town,Place" is specific anywhere. A bare name is a village on a regional line but a street
        // of the served town on a city line, where a same-named village elsewhere must not match.
        const isTownQualified = Boolean(alias) || stop.name.includes(',');
        const exact = preferred((index.byName.get(key) ?? []).filter(node => isTownQualified || inDistrict(node)), key);
        if (exact.length > 0 && (isTownQualified || !isCityLine)) {
            options.push({ stopId, stop, candidates: exact, maxDistance: CONFIG.MAX_STOP_MATCH_DISTANCE_M });
        } else {
            const townless = preferred([...new Set([...exact, ...(index.bySuffix.get(key) ?? []).filter(inDistrict)])], key);
            if (townless.length > 0) options.push({ stopId, stop, candidates: townless, maxDistance: CONFIG.TOWNLESS_MATCH_RADIUS_M });
        }
    }

    const lineTown = isCityLine ? lineTownCentre(options) : null;
    const rejected = new Map<string, Set<string>>();
    const isAllowed = (stopId: string, node: Node) => !rejected.get(stopId)?.has(node.id);
    let resolved = new Map<string, Node>();
    for (let pass = 0; pass < CONFIG.STOP_RESOLVE_PASSES; pass++) {
        resolved = assignStops(options, order, isAllowed, lineTown);
        const implausible = findImplausibleStops(timetable, resolved);
        if (implausible.size === 0) return resolved;
        for (const stopId of implausible) {
            let set = rejected.get(stopId);
            if (!set) { set = new Set(); rejected.set(stopId, set); }
            set.add(resolved.get(stopId)!.id);
        }
    }
    for (const stopId of findImplausibleStops(timetable, resolved)) resolved.delete(stopId);
    return resolved;
}

/**
 * Centre of the town a city line serves: the town most of its town-less stop names match in,
 * which may be any town of the district (Kadaň, Žatec), not just its seat.
 */
function lineTownCentre(options: readonly StopOption[]): Point | null {
    const votes = new Map<string, Node[]>();
    for (const { candidates, maxDistance } of options) {
        if (maxDistance !== CONFIG.TOWNLESS_MATCH_RADIUS_M) continue;
        const byTown = new Map<string, Node>();
        for (const node of candidates) {
            const town = node.name.split(',')[0]!;
            if (!byTown.has(town)) byTown.set(town, node);
        }
        for (const [town, node] of byTown) {
            let list = votes.get(town);
            if (!list) { list = []; votes.set(town, list); }
            list.push(node);
        }
    }
    let best: Node[] | null = null;
    for (const nodes of votes.values()) if (!best || nodes.length > best.length) best = nodes;
    if (!best) return null;
    return { lat: best.reduce((s, n) => s + n.lat, 0) / best.length, lon: best.reduce((s, n) => s + n.lon, 0) / best.length };
}

/** One resolution pass over `options`, skipping candidates `isAllowed` rules out. */
function assignStops(
    options: readonly StopOption[],
    order: Map<string, number>,
    isAllowed: (stopId: string, node: Node) => boolean,
    lineTown: Point | null,
): Map<string, Node> {
    const resolved = new Map<string, Node>();
    const pending: StopOption[] = [];
    for (const option of options) {
        const candidates = option.candidates.filter(node => isAllowed(option.stopId, node));
        if (candidates.length === 1 && option.maxDistance === CONFIG.MAX_STOP_MATCH_DISTANCE_M) resolved.set(option.stopId, candidates[0]!);
        else if (candidates.length > 0) pending.push({ ...option, candidates });
    }

    const anchored = [...resolved.entries()]
        .filter(([stopId]) => order.has(stopId))
        .map(([stopId, node]) => ({ pos: order.get(stopId)!, node }));

    /** The closest anchored stops before and after `pos` along the line, else the line's town or district centre. */
    const referencesFor = (pos: number | undefined, district: string): Point[] => {
        let before: { pos: number; node: Node } | null = null;
        let after: { pos: number; node: Node } | null = null;
        if (pos !== undefined) {
            for (const a of anchored) {
                if (a.pos < pos && (!before || a.pos > before.pos)) before = a;
                if (a.pos > pos && (!after || a.pos < after.pos)) after = a;
            }
        }
        const refs: Point[] = [before?.node, after?.node].filter((n): n is Node => Boolean(n));
        const fallback = lineTown ?? CONFIG.DISTRICT_CENTERS[district];
        if (refs.length === 0 && fallback) refs.push(fallback);
        return refs;
    };

    for (const { stopId, stop, candidates, maxDistance } of pending) {
        const pos = order.get(stopId);
        const refs = referencesFor(pos, stop.district);
        if (refs.length === 0) continue;

        // The candidate that lies best between both neighbours, i.e. the smallest detour.
        let pick: Node | null = null;
        let pickScore = Infinity;
        for (const c of candidates) {
            const score = refs.reduce((sum, r) => sum + distanceM(r, c), 0);
            if (score < pickScore) { pickScore = score; pick = c; }
        }
        const town = lineTown ?? CONFIG.DISTRICT_CENTERS[stop.district];
        const nearest = pick ? Math.min(...refs.map(r => distanceM(r, pick!)), town ? distanceM(town, pick) : Infinity) : Infinity;
        if (nearest <= maxDistance) {
            resolved.set(stopId, pick!);
            if (pos !== undefined) anchored.push({ pos, node: pick! });
        }
    }
    return resolved;
}

/**
 * Stops whose match sends a trip on an implausible detour: more than MAX_PLAUSIBLE_DETOUR_M off the
 * line between its located neighbours, driven faster than MAX_PLAUSIBLE_SPEED_KMH. A trip end, with
 * one neighbour, is only blamed when that neighbour is not itself the culprit.
 */
function findImplausibleStops(timetable: Timetable, resolved: Map<string, Node>): Set<string> {
    const maxMetresPerMin = CONFIG.MAX_PLAUSIBLE_SPEED_KMH * 1000 / 60;
    const dist = (a: { stopId: string }, b: { stopId: string }) => distanceM(resolved.get(a.stopId)!, resolved.get(b.stopId)!);
    const isImplausible = (detour: number, path: number, mins: number) =>
        detour > CONFIG.MAX_PLAUSIBLE_DETOUR_M && path / Math.max(mins, 1) > maxMetresPerMin;

    const suspects = new Set<string>();
    const endSuspects: { stopId: string; neighbourId: string }[] = [];
    for (const [spoj, trip] of timetable.trips) {
        const located = tripStopTimes(trip, Number(spoj) % 2 === 0).filter(st => resolved.has(st.stopId));
        for (let i = 0; i < located.length; i++) {
            const prev = located[i - 1];
            const stop = located[i]!;
            const next = located[i + 1];
            if (prev && next) {
                const path = dist(prev, stop) + dist(stop, next);
                if (isImplausible(path - dist(prev, next), path, next.arrival - prev.departure)) suspects.add(stop.stopId);
            } else if (prev || next) {
                const neighbour = prev ?? next!;
                const d = dist(neighbour, stop);
                if (isImplausible(d, d, prev ? stop.arrival - prev.departure : next!.arrival - stop.departure)) {
                    endSuspects.push({ stopId: stop.stopId, neighbourId: neighbour.stopId });
                }
            }
        }
    }
    for (const { stopId, neighbourId } of endSuspects) {
        if (!suspects.has(neighbourId)) suspects.add(stopId);
    }
    return suspects;
}

interface ResolvedStopTime {
    stopId: string;
    arrival: number;
    departure: number;
    symbols: Set<string>;
    node: Node | null;
    name: string;
    platform?: NodePlatform | null;
    /** Where the stop is when no platform places it (trains outside the kraj). */
    pos?: Point;
    alightOnly?: boolean;
}
interface ActiveTrip { routeId: string; headsign: string; wheelchair: number; stopTimes: ResolvedStopTime[]; dates: ServiceDay[] }

/** A JDF trip's window, in the shared rule: from leaving its first stop until leaving its last. */
const jdfWindow = (t: ActiveTrip): WindowedTrip =>
    ({ dates: t.dates, startMin: t.stopTimes[0]!.departure, endMin: t.stopTimes[t.stopTimes.length - 1]!.departure });

/** Served stops of a trip in travel order, with times made monotonic across midnight. */
function tripStopTimes(trip: JdfTrip, isReversed: boolean): { stopId: string; arrival: number; departure: number; symbols: Set<string> }[] {
    const ordered = [...trip.stops].sort((a, b) => (isReversed ? b.tariff - a.tariff : a.tariff - b.tariff));
    const out: { stopId: string; arrival: number; departure: number; symbols: Set<string> }[] = [];
    let prev = -Infinity;
    let dayShift = 0;
    for (const s of ordered) {
        if (s.arrival === NOT_VIA || s.departure === NOT_VIA || s.arrival === PASSES || s.departure === PASSES) continue;
        let arr = jdfTime(s.arrival);
        let dep = jdfTime(s.departure);
        if (arr === null && dep === null) continue;
        arr ??= dep!;
        dep ??= arr;
        if (arr + dayShift < prev) dayShift += 1440;
        arr += dayShift;
        dep += dayShift;
        if (dep < arr) dep += 1440;
        prev = dep;
        out.push({ stopId: s.stopId, arrival: arr, departure: dep, symbols: s.symbols });
    }
    return out;
}

async function main(): Promise<void> {
    console.log(`[${CONFIG.CITY}] Starting JDF preprocess...`);
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const index = await fetchNodes();
    console.log(`Portabo: ${index.nodes.size} located nodes`);

    const timetablesByLine = new Map<string, Timetable[]>();
    let timetableCount = 0;
    for (const [n, url] of CONFIG.JDF_URLS.entries()) {
        const zip = downloadLargeZip(url, `jdf-${n}`, {
            timeoutS: CONFIG.DOWNLOAD_TIMEOUT_S,
            attempts: CONFIG.DOWNLOAD_ATTEMPTS,
            cacheDir: process.env.JDF_CACHE_DIR,
            cacheMaxAgeMs: CONFIG.JDF_CACHE_MAX_AGE_MS,
        });
        for (const entry of zip.getEntries()) {
            const timetable = readTimetable(entry.getData());
            if (!timetable) continue;
            timetableCount++;
            let list = timetablesByLine.get(timetable.line);
            if (!list) { list = []; timetablesByLine.set(timetable.line, list); }
            list.push(timetable);
        }
    }
    console.log(`JDF: ${timetableCount} timetables for ${timetablesByLine.size} lines`);

    // CIS JŘ files every change as a new timetable valid to the end of the licence, so on a given
    // day only a line's most recently started timetables apply (e.g. the 3.1. one, not the 24.12.
    // holiday one still nominally valid). Where those share a trip number, a detour wins.
    const byPrecedence = (a: Timetable, b: Timetable) => Number(b.isDetour) - Number(a.isDetour)
        || b.validFrom.localeCompare(a.validFrom)
        || Number(b.variant) - Number(a.variant);
    for (const timetables of timetablesByLine.values()) timetables.sort(byPrecedence);

    // --- ROUTES: typed by the regular timetable, since a detour may substitute buses for rail ---
    const routes: Record<string, RouteInfo> = {};
    for (const [line, timetables] of timetablesByLine) {
        const regular = timetables.find(t => !t.isDetour) ?? timetables[0]!;
        const name = CONFIG.LINE_NAMES[line] ?? timetables.find(t => t.designation)?.designation ?? String(Number(line.slice(-3)));
        routes[line] = { name, type: regular.routeType, route_color: routeColorFor(line, name, regular.routeType) };
    }

    /** Lines JDF types as city lines (městská, městská s přesahem): Portabo places none of them on a post. */
    const cityLines = new Set([...timetablesByLine].filter(([, timetables]) =>
        (CONFIG.CITY_LINE_TYPES as readonly string[]).includes((timetables.find(t => !t.isDetour) ?? timetables[0]!).lineType)).map(([line]) => line));

    // --- ACTIVE TRIPS ---
    const days = getServiceDays(CONFIG.TIMEZONE, CONFIG.DAY_OFFSETS, czechHolidays);
    const resolvedStops = new Map<Timetable, Map<string, Node>>();
    const activeTrips = new Map<string, ActiveTrip>();
    const unmatchedNames = new Map<string, number>();
    let keptStops = 0;

    for (const [line, timetables] of timetablesByLine) {
        for (const day of days) {
            const isValid = (t: Timetable) => t.validFrom <= day.str && (!t.validTo || day.str <= t.validTo);
            let latestFrom = '';
            for (const t of timetables) if (isValid(t) && t.validFrom > latestFrom) latestFrom = t.validFrom;

            const claimedTrips = new Set<string>();
            for (const [timetableIdx, timetable] of timetables.entries()) {
                if (!isValid(timetable) || timetable.validFrom !== latestFrom) continue;

                let nodeOf = resolvedStops.get(timetable);
                if (!nodeOf) { nodeOf = resolveStops(timetable, index); resolvedStops.set(timetable, nodeOf); }

                for (const [spoj, trip] of timetable.trips) {
                    if (claimedTrips.has(spoj)) continue;
                    claimedTrips.add(spoj);
                    if (!runsOn(trip, day)) continue;

                    const tripId = `${spoj}-${line}-${timetableIdx + 1}`;
                    const existing = activeTrips.get(tripId);
                    if (existing) {
                        existing.dates.push(day);
                        continue;
                    }

                    // A stop without a Portabo position stays in the timeline; it only has no map point or board.
                    const stopTimes: ResolvedStopTime[] = [];
                    for (const st of tripStopTimes(trip, Number(spoj) % 2 === 0)) {
                        const node = nodeOf.get(st.stopId) ?? null;
                        const stop = timetable.stops.get(st.stopId);
                        if (node) {
                            keptStops++;
                        } else {
                            const label = `${stop?.name ?? st.stopId} [${stop?.district ?? '?'}]`;
                            unmatchedNames.set(label, (unmatchedNames.get(label) ?? 0) + 1);
                        }
                        stopTimes.push({ ...st, node, name: node?.name ?? stop?.name ?? '' });
                    }
                    if (stopTimes.length < 2) continue;

                    activeTrips.set(tripId, {
                        routeId: line,
                        headsign: stopTimes[stopTimes.length - 1]!.name,
                        wheelchair: trip.symbols.has(SYMBOL.WHEELCHAIR) ? 1 : 0,
                        stopTimes,
                        dates: [day],
                    });
                }
            }
        }
    }
    const droppedStops = [...unmatchedNames.values()].reduce((s, n) => s + n, 0);
    console.log(`Found ${activeTrips.size} active trips across ${days.map(d => d.str).join(', ')}; ${droppedStops} of ${droppedStops + keptStops} stop calls have no Portabo position`);
    const topUnmatched = [...unmatchedNames].sort((a, b) => b[1] - a[1]).slice(0, CONFIG.UNMATCHED_REPORT_COUNT);
    console.log(`Most frequent unmatched stops: ${topUnmatched.map(([name, n]) => `${name} ×${n}`).join(', ')}`);

    // --- PLATFORMS: one per Portabo post, as GetStations lists them ---
    const platformsOf = new Map<string, NodePlatform[]>();
    for (const node of index.nodes.values()) {
        const fanned = fanOutColocated(node.platforms, CONFIG.STACKED_PLATFORM_OFFSET_DEG);
        platformsOf.set(node.id, node.platforms.map((p, i) => ({ post: p.post, lon: fanned[i]![0], lat: fanned[i]![1] })));
    }

    // --- TRAINS: Spojenka's, boarded at each station's Portabo rail post ---
    const railZip = downloadLargeZip(CONFIG.RAIL_GTFS_URL, 'spojenka-gtfs', {
        timeoutS: CONFIG.DOWNLOAD_TIMEOUT_S,
        attempts: CONFIG.DOWNLOAD_ATTEMPTS,
        cacheDir: process.env.JDF_CACHE_DIR,
        cacheMaxAgeMs: CONFIG.JDF_CACHE_MAX_AGE_MS,
    });
    const rail = readTrains(railZip, days, railPostFinder(index.nodes.values(), platformsOf));
    for (const [tripId, t] of rail.trips) activeTrips.set(tripId, t);
    Object.assign(routes, rail.routes);
    console.log(`Rail: ${rail.trips.size} trains on ${Object.keys(rail.routes).length} lines`);

    // --- DEPARTURES, TRIPS, WINDOWS ---
    const boardings: Boarding[] = [];
    const stopRoutes = new Map<string, Set<string>>();
    const tripStops = new Map<string, TripStop[]>();
    const tripRoutes: Record<string, string> = {};

    for (const [tripId, t] of activeTrips) {
        tripRoutes[tripId] = t.routeId;

        t.stopTimes.forEach((st, i) => {
            if (i === t.stopTimes.length - 1 || !st.node || st.alightOnly) return;
            let set = stopRoutes.get(st.node.id);
            if (!set) { set = new Set(); stopRoutes.set(st.node.id, set); }
            set.add(t.routeId);
            boardings.push({ tripId, stopId: st.node.id, offsetMs: st.departure * 60_000, isRequestStop: st.symbols.has(SYMBOL.REQUEST_STOP) });
        });

        // A bus call is at its node, JDF naming no post; a train's at its rail post. An empty stop_id marks an
        // unlocated stop, which the app renders without a map point or link.
        tripStops.set(tripId, t.stopTimes.map((st): TripStop => ({
            stop_id: st.platform ? `${st.node!.id}-${st.platform.post}` : st.node?.id ?? '',
            name: st.name,
            arrival_time: formatTime(st.arrival),
            departure_time: formatTime(st.departure),
            ...(st.platform ? { lat: round6(st.platform.lat), lon: round6(st.platform.lon) }
                : st.node ? { lat: round6(st.node.lat), lon: round6(st.node.lon) }
                : st.pos ? { lat: round6(st.pos.lat), lon: round6(st.pos.lon) } : {}),
            is_passed: false,
            zone_id: st.node?.zone_id ?? null,
            is_request_stop: st.symbols.has(SYMBOL.REQUEST_STOP),
        })));
    }

    const departuresByStop = buildDepartures(boardings, tripId => activeTrips.get(tripId)!);
    const windowsFile = tripWindows([...activeTrips].map(([tripId, t]) => [tripId, jdfWindow(t)]), days);

    // --- STOPS: one station per Portabo node that any active trip serves ---
    const servedNodes = new Map<string, Node>();
    for (const t of activeTrips.values()) {
        for (const st of t.stopTimes) if (st.node) servedNodes.set(st.node.id, st.node);
    }

    const features: StopFeature[] = [];
    const parentChildMap: ParentChildMap = {};
    /**
     * Which post a trip uses is unknown (JDF names the node), so a node's posts serve its lines; where Portabo lists
     * the node's virtual post, its city lines also get a platform there (`CITY_POST_CODE`, at the posts' centre).
     */
    const platformRoutes = new Map<string, Set<string>>();
    for (const node of servedNodes.values()) {
        // A station is its bare CIS node (`952`), which its platforms `<node>-<post>` and the departures chunks share.
        const parentId = node.id;
        features.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [round6(node.lon), round6(node.lat)] },
            properties: { stop_id: parentId, stop_name: node.name, platform_code: null, location_type: 1, parent_station: null, zone_id: node.zone_id, lines: [] },
        });
        parentChildMap[parentId] = [];
        const nodeRoutes = [...stopRoutes.get(node.id) ?? []];
        const posts = platformsOf.get(node.id)!;
        const hasRealPosts = posts.some(p => Number(p.post) !== CONFIG.VIRTUAL_POST);
        const cityRoutes = new Set(hasRealPosts && node.hasVirtualPost ? nodeRoutes.filter(r => cityLines.has(r)) : []);
        const addPlatform = (post: string, code: string | null, at: Point, served: Set<string>) => {
            const id = `${node.id}-${post}`;
            const lines = linesOf(served, routes);
            features.push({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [round6(at.lon), round6(at.lat)] },
                properties: { stop_id: id, stop_name: node.name, platform_code: code, location_type: 0, parent_station: parentId, zone_id: node.zone_id, is_drop_off_only: lines.length === 0 || undefined, lines },
            });
            parentChildMap[parentId]!.push(id);
            platformRoutes.set(id, served);
        };
        // Which post a line stops at is unknown, so every post carries all the node's lines; Portabo's board tells them apart.
        const allLines = new Set(nodeRoutes);
        for (const platform of posts) {
            addPlatform(platform.post, Number(platform.post) < CONFIG.FIRST_UNNUMBERED_POST ? platform.post : null, platform, allLines);
        }
        if (cityRoutes.size > 0) addPlatform(String(CONFIG.VIRTUAL_POST), CONFIG.CITY_POST_CODE, node, cityRoutes);
    }

    // --- SAFETY CHECK ---
    safetyCheck(departuresByStop.size, activeTrips.size, CONFIG.MIN_DEPARTURE_STOPS, CONFIG.MIN_ACTIVE_TRIPS);

    writeCityFiles(DATA_DIR, { features, modeColors: CONFIG.MODE_COLORS, routes, tripRoutes, tripWindows: windowsFile, stopRoutes: platformRoutes, tripCalls: [...tripStops.values()].map(stops => stops.map(stop => stop.stop_id)) });
    writeFeedIndex(DATA_DIR, STATION_NAMES_FILE, index.names);
    console.log(`Wrote ${servedNodes.size} stations and ${Object.keys(routes).length} routes`);

    writeDepartures(DATA_DIR, departuresByStop, parentChildMap);
    writeTrips(DATA_DIR, tripStops, windowsFile, tripRoutes);

    // --- SHAPES: JDF and Spojenka carry none, so pfaedle draws them on OSM where the workflow provides it ---
    const osmFile = process.env.SHAPES_OSM;
    if (osmFile) {
        const { shapes, tripShapes: shaped, patterns } = drawTripShapes(osmFile, tripStops, tripId => routes[tripRoutes[tripId]!]?.type ?? CONFIG.DEFAULT_ROUTE_TYPE, CONFIG.SHAPE_COORD_DECIMALS);
        const largest = writeShapeBuckets(DATA_DIR, shaped, shapes);
        console.log(`Wrote shapes for ${Object.keys(shaped).length} of ${tripStops.size} trips (${shapes.size} of ${patterns} stop runs), largest ${(largest / 1024).toFixed(0)}KB`);
        const shapedTrips = Object.entries(shaped).map(([tripId, shapeId]) => ({ routeId: tripRoutes[tripId]!, shapeId }));
        const onTrack = new Map([...shapes].map(([id, shape]) => [id, withoutLongHops(shape, CONFIG.NETWORK_MAX_HOP_M)]));
        writeNetwork(DATA_DIR, buildNetwork(shapedTrips, routes, onTrack, CONFIG.NETWORK_MODES));
    } else {
        console.log('SHAPES_OSM unset: route shapes and network left as published');
    }

    const tracks = buildTripTracks(tripStops, windowsFile.trips);
    const largestTrack = writeChunks(path.join(DATA_DIR, TRACKS_DIR), tracks);
    console.log(`Wrote ${tracks.size} track files, largest ${(largestTrack / 1024).toFixed(0)}KB`);
    console.log('Done!');
}

/** `shape` split at every hop between its points longer than `maxHopM`, the hops left out. */
function withoutLongHops(shape: ShapeGeometry, maxHopM: number): ShapeGeometry {
    return shape.flatMap(line => {
        const pieces: (typeof line)[] = [[]];
        line.forEach((p, i) => {
            const prev = line[i - 1];
            if (prev && distanceM({ lat: prev[1], lon: prev[0] }, { lat: p[1], lon: p[0] }) > maxHopM) pieces.push([]);
            pieces.at(-1)!.push(p);
        });
        return pieces.filter(piece => piece.length >= 2);
    });
}

main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
});
