import fs from 'node:fs';
import path from 'node:path';
import { ELP_STATIONS_FILE, STOP_TIMES_DIR, STOP_TIMES_MATCH_WINDOW, TRACKS_DIR, type ModeColors, type RouteInfo } from './lib/contract.ts';
import { fetchJson } from './lib/feed.ts';
import { czechHolidays, getServiceDays, type ServiceDay } from './lib/time.ts';
import { placedTripTables, writeDepartures, writeTrips, type PlacedCall, type PlacedTrip } from './lib/timetable.ts';
import { outputDir, safetyCheck, writeChunks, writeCityFiles, writeFeedIndex } from './lib/emit.ts';
import { buildStopTimes } from './lib/stop-times.ts';
import { buildTripTracks } from './lib/tracks.ts';
import { writeDrawnShapes } from './lib/drawn-shapes.ts';
import type { NetworkMode } from './lib/network.ts';
import { fanOutPlatforms, gtfsStopFeatures, parentChildMapOf, type GtfsStop } from './lib/stops.ts';
import { modeColor } from './lib/route-types.ts';
import { SYMBOL } from './lib/jdf.ts';
import { CIS_JR, forEachRunningTrip, isReversed, jdfTripId, loadCisTimetables, regularTimetable, tripStopTimes, type Timetable } from './lib/jdf-timetable.ts';
import { callPlatform, elpPlatformCodes, elpStationIds, elpStations, stationLines, stationNamed, type ElpStation, type ElpStopRow } from './lib/jihlava-stops.ts';
import { BuildFailure, runBuild } from './lib/failure.ts';

/**
 * Jihlava (DPMJ) static build: timetables from the national CIS JŘ export (JDF), stops from the city's
 * ArcGIS layer of MHD stops (CC BY-SA 4.0, opendata.jihlava.cz), whose ELP ids the live vehicle layer
 * reports. A station is an ELP stop and a platform `<elp_id>-<elp_post>`; JDF names stops without their
 * platform, so a call is at its station and every platform of it lists the station's lines. Trip ids are
 * `<spoj>-<line>-<timetable>`, as DÚK's.
 */
const CONFIG = {
    CITY: 'jihlava',
    TIMEZONE: 'Europe/Prague',
    STOPS_URL: 'https://gis.jihlava-city.cz/server1/rest/services/verejnost/Ji_MHD_aktualni/MapServer/3/query?where=1%3D1&outFields=elp_id,elp_post,nazev,smer,linky&outSR=4326&f=json',
    /** The stops layer as last fetched; the city's server refuses GitHub's runners, so CI builds from this. A local build refreshes it. */
    STOPS_SNAPSHOT_FILE: path.join(import.meta.dirname, 'jihlava-stops.json'),
    /** IČ of Dopravní podnik města Jihlavy, which runs every city line. */
    OPERATOR_ID: '25512897',

    /** Yesterday, today and tomorrow. */
    DAY_OFFSETS: [-1, 0, 1],
    /** JDF stop names the ArcGIS layer spells otherwise. */
    STOP_ALIASES: { 'Velký Beranov,Obec': 'V.Beranov,Obec', 'Vysoká škola polytechnická': 'VŠPJ' } as Record<string, string>,
    /** Platforms on the exact same point are fanned out on a circle this wide, as elsewhere. */
    STACKED_PLATFORM_OFFSET_DEG: 0.00012,
    UNMATCHED_REPORT_COUNT: 15,

    /** The network's mode colours (`ModeColors`), as departs-app draws them: the app's own, as for Prešov. */
    MODE_COLORS: { trolleybus: '#13856B', bus: '#1C7CC0' } satisfies ModeColors,
    DEFAULT_ROUTE_COLOR: '#5A5A5A',
    /** Each line's colour on DPMJ's network map (from 15 Sep 2025); lines it lacks take their mode's. */
    LINE_COLORS: {
        A: '#1E8400', B: '#EA0000', C: '#A8EA6C', D: '#A8A8A8', E: '#FC8A00', F: '#9048C6', G: '#00AEF0', H: '#AE4E06',
        2: '#545454', 4: '#D85AD8', 7: '#D2D806', 8: '#D2E48A', 9: '#90EAD2', 10: '#1ED8AE', 12: '#545454',
        31: '#B4C0EA', 32: '#BABAC6', 41: '#DEC6D8', 42: '#FCC0EA',
    } as Readonly<Record<string, string>>,

    SHAPE_COORD_DECIMALS: 5,
    /** The trolleybus wires, drawn on the map at all times. */
    NETWORK_MODES: [{ routeTypes: ['11'], style: 'merged', minKm: 10 }] satisfies NetworkMode[],
    /** A shape hop longer than this is pfaedle's straight line where it found no road, cut out of the network. */
    NETWORK_MAX_HOP_M: 600,

    /** Abort thresholds guarding against an empty or truncated upstream export. */
    MIN_DEPARTURE_STOPS: 80,
    MIN_ACTIVE_TRIPS: 500,
} as const;

const DATA_DIR = outputDir(CONFIG.CITY);

/** The layer's query answer, read field by field: its writer is the city, not us. */
interface StopsLayer { features?: { attributes?: Record<string, unknown>; geometry?: { x?: unknown; y?: unknown } }[] }

/** The live layer, saved as the snapshot; the snapshot when the city's server cannot be reached. */
async function fetchStopFeatures(): Promise<NonNullable<StopsLayer['features']>> {
    try {
        const layer = await fetchJson<StopsLayer>(CONFIG.STOPS_URL, 'STOPS_JSON');
        if (!Array.isArray(layer.features)) throw new BuildFailure('source_broken', 'ArcGIS stops layer answered without features');
        fs.writeFileSync(CONFIG.STOPS_SNAPSHOT_FILE, JSON.stringify(layer) + '\n');
        return layer.features;
    } catch (err) {
        if (!fs.existsSync(CONFIG.STOPS_SNAPSHOT_FILE)) throw err;
        console.log(`::warning::ArcGIS stops layer unreachable (${err instanceof Error ? err.message : String(err)}); building from ${path.basename(CONFIG.STOPS_SNAPSHOT_FILE)}`);
        return (JSON.parse(fs.readFileSync(CONFIG.STOPS_SNAPSHOT_FILE, 'utf8')) as Required<StopsLayer>).features;
    }
}

async function fetchStopRows(): Promise<ElpStopRow[]> {
    const features = await fetchStopFeatures();
    const rows: ElpStopRow[] = [];
    for (const { attributes: a = {}, geometry: g } of features) {
        if (typeof g?.x !== 'number' || typeof g.y !== 'number' || typeof a.nazev !== 'string') continue;
        rows.push({
            elpId: typeof a.elp_id === 'number' ? a.elp_id : null,
            elpPost: typeof a.elp_post === 'number' ? a.elp_post : null,
            name: a.nazev,
            direction: typeof a.smer === 'string' ? a.smer : '',
            lines: typeof a.linky === 'string' ? a.linky : '',
            lat: g.y,
            lon: g.x,
        });
    }
    return rows;
}

async function main(): Promise<void> {
    console.log(`[${CONFIG.CITY}] Starting JDF preprocess...`);
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const stations = elpStations(await fetchStopRows());
    console.log(`ArcGIS: ${stations.length} ELP stations over ${stations.reduce((n, s) => n + s.platforms.length, 0)} platforms`);

    const timetablesByLine = loadCisTimetables(({ linky }) => linky[2] === CONFIG.OPERATOR_ID);
    console.log(`JDF: ${[...timetablesByLine.values()].reduce((n, t) => n + t.length, 0)} timetables for ${timetablesByLine.size} lines`);

    // --- ROUTES: named as on the vehicles (`A`, `4`, `Š1`); JDF writes school lines in lower case ---
    const routes: Record<string, RouteInfo> = {};
    const cityLines = stationLines(stations);
    const dropped: string[] = [];
    for (const [line, timetables] of timetablesByLine) {
        const { routeType } = regularTimetable(timetables);
        const name = (timetables.find(t => t.designation)?.designation ?? String(Number(line.slice(-3)))).toUpperCase();
        // A layer that lists no lines at all says nothing about which run, so then every line is kept.
        if (cityLines.size > 0 && !cityLines.has(name)) {
            timetablesByLine.delete(line);
            dropped.push(`${name} (${line})`);
            continue;
        }
        routes[line] = { name, type: routeType, route_color: CONFIG.LINE_COLORS[name] ?? modeColor(CONFIG.MODE_COLORS, routeType) ?? CONFIG.DEFAULT_ROUTE_COLOR };
    }

    if (dropped.length) console.log(`Dropped lines no stop of the city's layer lists: ${dropped.join(', ')}`);

    // --- ACTIVE TRIPS ---
    const days = getServiceDays(CONFIG.TIMEZONE, CONFIG.DAY_OFFSETS, czechHolidays);
    const stationsOf = new Map<Timetable, Map<string, ElpStation | null>>();
    const activeTrips = new Map<string, PlacedTrip & { dates: ServiceDay[] }>();
    const unmatched = new Map<string, number>();
    forEachRunningTrip(timetablesByLine, days, ({ line, timetable, timetableIdx, spoj, trip, day }) => {
        let stationOf = stationsOf.get(timetable);
        if (!stationOf) {
            stationOf = new Map([...timetable.stops].map(([id, stop]) => [id, stationNamed(CONFIG.STOP_ALIASES[stop.name] ?? stop.name, stations)]));
            stationsOf.set(timetable, stationOf);
        }

        const tripId = jdfTripId(spoj, line, timetableIdx);
        const existing = activeTrips.get(tripId);
        if (existing) {
            existing.dates.push(day);
            return;
        }

        // A stop the layer does not list stays in the timeline; it only has no map point or board.
        const stopTimes = tripStopTimes(trip, isReversed(spoj));
        const callStations = stopTimes.map(st => stationOf.get(st.stopId) ?? null);
        const lineName = routes[line]!.name;
        const calls = stopTimes.map((st, i): PlacedCall => {
            const station = callStations[i]!;
            const name = station?.name ?? timetable.stops.get(st.stopId)?.name ?? '';
            if (!station) unmatched.set(name, (unmatched.get(name) ?? 0) + 1);
            const later = new Set(callStations.slice(i + 1).flatMap(s => (s ? [s.id] : [])));
            const platform = station ? callPlatform(station, lineName, later, callStations.slice(i + 1).find(s => s !== null) ?? null) : null;
            return {
                arrival: st.arrival,
                departure: st.departure,
                boardAt: platform?.id ?? null,
                stopId: platform?.id ?? '',
                name,
                at: platform,
                zoneId: null,
                isRequestStop: st.symbols.has(SYMBOL.REQUEST_STOP),
            };
        });
        if (calls.length < 2) return;
        activeTrips.set(tripId, {
            routeId: line,
            headsign: calls[calls.length - 1]!.name,
            wheelchair: trip.symbols.has(SYMBOL.WHEELCHAIR) ? 1 : 0,
            dates: [day],
            calls,
        });
    });
    const topUnmatched = [...unmatched].sort((a, b) => b[1] - a[1]).slice(0, CONFIG.UNMATCHED_REPORT_COUNT);
    console.log(`Found ${activeTrips.size} active trips across ${days.map(d => d.str).join(', ')}; stops the layer lacks: ${topUnmatched.map(([name, n]) => `${name} ×${n}`).join(', ') || 'none'}`);

    const { departuresByStop, stopRoutes, tripStops, tripRoutes, windows } = placedTripTables(activeTrips, days);
    safetyCheck(departuresByStop.size, activeTrips.size, CONFIG.MIN_DEPARTURE_STOPS, CONFIG.MIN_ACTIVE_TRIPS);

    // --- STOPS: the stations a trip serves, each platform carrying the lines that call at it ---
    const servedIds = new Set([...tripStops.values()].flatMap(stops => stops.map(stop => stop.stop_id)));
    const served = stations.filter(s => s.platforms.some(p => servedIds.has(p.id)));
    const codes = elpPlatformCodes(served);
    const stopRows: GtfsStop[] = served.flatMap(s => [
        { stop_id: s.id, stop_name: s.name, lat: s.lat, lon: s.lon, location_type: 1, parent_station: null, platform_code: null, zone_id: null },
        ...s.platforms.map((p): GtfsStop => ({ stop_id: p.id, stop_name: s.name, lat: p.lat, lon: p.lon, location_type: 0, parent_station: s.id, platform_code: codes.get(p.id) ?? null, zone_id: null })),
    ]);
    const platformRoutes = new Map(served.flatMap(s => s.platforms.map(p => [p.id, stopRoutes.get(p.id) ?? new Set<string>()] as const)));
    const features = gtfsStopFeatures(stopRows, platformRoutes, routes);
    fanOutPlatforms(features, CONFIG.STACKED_PLATFORM_OFFSET_DEG);

    writeCityFiles(DATA_DIR, { features, modeColors: CONFIG.MODE_COLORS, routes, tripRoutes, tripWindows: windows, stopRoutes: platformRoutes, tripCalls: [...tripStops.values()].map(stops => stops.map(stop => stop.stop_id)) });
    console.log(`Wrote ${served.length} stations and ${Object.keys(routes).length} routes`);
    writeDepartures(DATA_DIR, departuresByStop, parentChildMapOf(features));
    writeTrips(DATA_DIR, tripStops, windows, tripRoutes);
    writeFeedIndex(DATA_DIR, ELP_STATIONS_FILE, elpStationIds(served));

    // --- SHAPES: JDF carries none, so pfaedle draws them on OSM where the workflow provides it ---
    writeDrawnShapes(DATA_DIR, tripStops, routes, tripRoutes, {
        defaultRouteType: CIS_JR.DEFAULT_ROUTE_TYPE,
        coordDecimals: CONFIG.SHAPE_COORD_DECIMALS,
        networkModes: CONFIG.NETWORK_MODES,
        networkMaxHopM: CONFIG.NETWORK_MAX_HOP_M,
    });

    // Vehicles the feed names no trip, or a wrong one, are matched by where these put each trip.
    const stopTimes = buildStopTimes(tripStops, windows, { window: STOP_TIMES_MATCH_WINDOW });
    const largestHour = writeChunks(path.join(DATA_DIR, STOP_TIMES_DIR), stopTimes);
    console.log(`Wrote ${stopTimes.size} stop time files, largest ${(largestHour / 1024).toFixed(0)}KB`);

    // Read by departs-app before 0.116.2; `stop_times/` replaces it.
    const tracks = buildTripTracks(tripStops, windows.trips);
    const largestTrack = writeChunks(path.join(DATA_DIR, TRACKS_DIR), tracks);
    console.log(`Wrote ${tracks.size} track files, largest ${(largestTrack / 1024).toFixed(0)}KB`);
    console.log('Done!');
}

runBuild(main);
