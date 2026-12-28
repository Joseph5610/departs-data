import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import AdmZip from 'adm-zip';
import type { ShapeGeometry, TripStop } from './contract.ts';
import { readTable } from './feed.ts';
import { readGtfsShapes } from './shapes.ts';
import { appRouteType, type AppRouteType } from './route-types.ts';

/*
 * Route shapes for a network whose sources ship none (DÚK's JDF, Brno's KORDIS), drawn by pfaedle
 * (github.com/ad-freiburg/pfaedle) on OpenStreetMap: each distinct run of located stops is
 * map-matched once, through the tool's Docker image, and shared by every trip that runs it.
 */

const PFAEDLE = {
    /** Pinned (`latest` of December 2026), so a new release cannot redraw the shapes unnoticed. */
    IMAGE: 'ghcr.io/ad-freiburg/pfaedle@sha256:e17a519f25b9ad9438b2fc9e4a82919dd46636802c6d32bb905709473d7986c3',
    /** The image's own configuration, which ours edits: a config passed with -c replaces it whole. */
    DEFAULT_CONFIG: '/usr/local/etc/pfaedle/pfaedle.cfg',
    BINARY: '/usr/local/bin/pfaedle',
    /** The section of that configuration the road vehicles are matched by. */
    ROAD_SECTION: '[bus, coach]',
    /**
     * Its settings, as tuned on Brno's network (bus trips with every stop on the shape: 59 % → 98 %).
     * The stop-move penalty, 10× the default, keeps a stop in a bay, square or bus station from being moved
     * up to 100 m onto the main road; the line penalty keeps a line on its OSM route relation.
     */
    ROAD_SETTINGS: {
        routing_station_move_penalty_fac: '0.039',
        routing_line_unmatched_time_penalty_fac: '1.5',
    } as Record<string, string>,
    /** Ways road vehicles may also use: bus stations, terminal loops and shopping-centre stops are service roads. */
    ROAD_KEEP: ['highway=service'],
    /** Modes whose stops pfaedle matches to OSM stops by name; station names on rail differ too often and mislead it. */
    NAMED_STOP_MODES: new Set(['0', '3']),
} as const;

/** The GTFS basic route type pfaedle draws an app type with; a trolleybus keeps to a bus's roads. */
const PFAEDLE_MODES: Record<AppRouteType, string> = {
    tram: '0', metro: '1', train: '2', bus: '3', trolleybus: '3', ferry: '4', funicular: '7', unknown: '3',
};

/** A trip's route as pfaedle is told it: its GTFS route type (basic or extended) and line name. */
export interface ShapeRoute {
    type: string;
    line: string;
}

/** One distinct run of located stops of one line, which the trips sharing it share a shape for. */
export interface ShapePattern {
    /** pfaedle's route type. */
    mode: string;
    line: string;
    stops: Array<{ lat: number; lon: number; name: string }>;
}

/**
 * The trips' distinct runs, keyed by a shape id that stays the same while the run does, and each trip's
 * shape id. A trip with fewer than two located stops gets none. Stop names count only on modes pfaedle
 * matches them on.
 */
export function shapePatterns(
    tripStops: ReadonlyMap<string, readonly TripStop[]>,
    routeOf: (tripId: string) => ShapeRoute,
): { patterns: Map<string, ShapePattern>; tripShapes: Record<string, string> } {
    const patterns = new Map<string, ShapePattern>();
    const tripShapes: Record<string, string> = {};
    for (const [tripId, stops] of tripStops) {
        const route = routeOf(tripId);
        const mode = PFAEDLE_MODES[appRouteType(route.type)];
        const named = PFAEDLE.NAMED_STOP_MODES.has(mode);
        const located = stops.flatMap(s => (s.lat !== undefined && s.lon !== undefined ? [{ lat: s.lat, lon: s.lon, name: named ? s.name : '' }] : []));
        if (located.length < 2) continue;
        const key = [mode, route.line, ...located.map(s => `${s.lat},${s.lon},${s.name}`)].join('|');
        const shapeId = createHash('sha1').update(key).digest('hex').slice(0, 16);
        if (!patterns.has(shapeId)) patterns.set(shapeId, { mode, line: route.line, stops: located });
        tripShapes[tripId] = shapeId;
    }
    return { patterns, tripShapes };
}

/** `config` (pfaedle's own) with the road section tuned as `PFAEDLE` sets out. */
export function pfaedleConfig(config: string): string {
    const lines = config.split('\n');
    const start = lines.findIndex(l => l.trim() === PFAEDLE.ROAD_SECTION);
    if (start < 0) throw new Error(`pfaedle config has no ${PFAEDLE.ROAD_SECTION} section`);
    const next = lines.findIndex((l, i) => i > start && l.startsWith('['));
    const section = lines.slice(start, next < 0 ? lines.length : next);

    const keep = section.findIndex(l => /^osm_filter_keep:\s*$/.test(l));
    if (keep < 0) throw new Error(`pfaedle config has no osm_filter_keep in ${PFAEDLE.ROAD_SECTION}`);
    section.splice(keep + 1, 0, ...PFAEDLE.ROAD_KEEP.map(f => `\t${f}`));
    for (const [key, value] of Object.entries(PFAEDLE.ROAD_SETTINGS)) {
        const at = section.findIndex(l => l.startsWith(`${key}:`));
        if (at >= 0) section[at] = `${key}: ${value}`;
        else section.push(`${key}: ${value}`);
    }
    return [...lines.slice(0, start), ...section, ...(next < 0 ? [] : lines.slice(next))].join('\n');
}

const csvField = (s: string): string => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

/** `patterns` as a minimal GTFS feed: one route per line and mode, one trip per pattern under the pattern's own id. */
function writePatternFeed(file: string, patterns: ReadonlyMap<string, ShapePattern>): void {
    const stopIds = new Map<string, string>();
    const stopRows: string[] = [];
    const stopIdOf = (s: { lat: number; lon: number; name: string }) => {
        const key = `${s.lat},${s.lon},${s.name}`;
        let id = stopIds.get(key);
        if (!id) {
            id = `s${stopIds.size}`;
            stopIds.set(key, id);
            stopRows.push(`${id},${csvField(s.name || id)},${s.lat},${s.lon}`);
        }
        return id;
    };
    const routeIds = new Map<string, string>();
    const routeRows: string[] = [];
    const trips: string[] = [];
    const stopTimes: string[] = [];
    for (const [id, p] of patterns) {
        const routeKey = `${p.mode}|${p.line}`;
        let routeId = routeIds.get(routeKey);
        if (!routeId) {
            routeId = `r${routeIds.size}`;
            routeIds.set(routeKey, routeId);
            routeRows.push(`${routeId},a,${csvField(p.line)},${p.mode}`);
        }
        trips.push(`${routeId},${id},all`);
        p.stops.forEach((s, i) => {
            const time = `${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`;
            stopTimes.push(`${id},${time},${time},${stopIdOf(s)},${i + 1}`);
        });
    }
    const zip = new AdmZip();
    const add = (name: string, lines: string[]) => zip.addFile(name, Buffer.from(lines.join('\n') + '\n'));
    add('agency.txt', ['agency_id,agency_name,agency_url,agency_timezone', 'a,a,https://departs.app,Europe/Prague']);
    add('calendar.txt', ['service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date', 'all,1,1,1,1,1,1,1,20000101,20991231']);
    add('routes.txt', ['route_id,agency_id,route_short_name,route_type', ...routeRows]);
    add('stops.txt', ['stop_id,stop_name,stop_lat,stop_lon', ...stopRows]);
    add('trips.txt', ['route_id,trip_id,service_id', ...trips]);
    add('stop_times.txt', ['trip_id,arrival_time,departure_time,stop_id,stop_sequence', ...stopTimes]);
    zip.writeZip(file);
}

/**
 * Each pattern's shape, by pfaedle map-matching it on `osmFile` (OSM PBF or XML). A pattern pfaedle
 * returns no shape for is left out.
 */
export function shapesFromOsm(osmFile: string, patterns: ReadonlyMap<string, ShapePattern>): Map<string, ShapeGeometry> {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pfaedle-'));
    try {
        fs.mkdirSync(path.join(work, 'in'));
        fs.mkdirSync(path.join(work, 'out'));
        writePatternFeed(path.join(work, 'in', 'feed.zip'), patterns);
        const defaults = execFileSync('docker', ['run', '--rm', '--entrypoint', 'cat', PFAEDLE.IMAGE, PFAEDLE.DEFAULT_CONFIG], { encoding: 'utf8' });
        fs.writeFileSync(path.join(work, 'in', 'pfaedle.cfg'), pfaedleConfig(defaults));
        fs.writeFileSync(path.join(work, 'cpus'), '0\n');
        const osm = path.resolve(osmFile);
        // One CPU and no address randomisation: pfaedle breaks ties by thread timing and pointer order,
        // so otherwise each run redraws about a fifth of the shapes a few metres off.
        execFileSync('docker', [
            'run', '--rm', '--user', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
            '-v', `${path.join(work, 'cpus')}:/sys/devices/system/cpu/online:ro`,
            '--security-opt', 'seccomp=unconfined', '--entrypoint', 'setarch',
            '-v', `${path.dirname(osm)}:/osm:ro`, '-v', `${path.join(work, 'in')}:/gtfs:ro`, '-v', `${path.join(work, 'out')}:/gtfs-out`,
            PFAEDLE.IMAGE, 'x86_64', '--addr-no-randomize', PFAEDLE.BINARY, '-D', '-x', `/osm/${path.basename(osm)}`, '-c', '/gtfs/pfaedle.cfg', '-i', '/gtfs/feed.zip',
        ], { stdio: 'inherit' });

        const out = new AdmZip();
        out.addLocalFolder(path.join(work, 'out'));
        const shapeOf = new Map(readTable(out, 'trips.txt', { required: ['trip_id', 'shape_id'] }).map(t => [t.trip_id, t.shape_id]));
        const geometry = readGtfsShapes(out, new Set(shapeOf.values()));
        const shapes = new Map<string, ShapeGeometry>();
        for (const id of patterns.keys()) {
            const shape = geometry.get(shapeOf.get(id) ?? '');
            if (shape) shapes.set(id, shape);
        }
        return shapes;
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
}

/** Shapes by pattern id as earlier builds drew them; null for a pattern pfaedle returned none for. */
type DrawnShapes = Record<string, ShapeGeometry | null>;

/**
 * The shape of every pattern: those `cacheFile` holds from earlier builds, and the rest from `draw`, which then join
 * the file. The workflow keeps one file per OSM extract and version of this script, so a held shape is what `draw` would give.
 */
export function shapesOnce(
    cacheFile: string | undefined,
    patterns: ReadonlyMap<string, ShapePattern>,
    draw: (missing: ReadonlyMap<string, ShapePattern>) => ReadonlyMap<string, ShapeGeometry>,
): Map<string, ShapeGeometry> {
    const held = new Map(Object.entries(cacheFile && fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as DrawnShapes : {}));
    const missing = new Map([...patterns].filter(([id]) => !held.has(id)));
    console.log(`${patterns.size - missing.size} of ${patterns.size} stop runs drawn by earlier builds`);
    if (missing.size > 0) {
        const drawn = draw(missing);
        for (const id of missing.keys()) held.set(id, drawn.get(id) ?? null);
        if (cacheFile) {
            fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
            fs.writeFileSync(cacheFile, JSON.stringify(Object.fromEntries(held)));
        }
    }
    return new Map([...patterns.keys()].flatMap(id => {
        const shape = held.get(id);
        return shape ? [[id, shape] as const] : [];
    }));
}

/**
 * pfaedle's shapes for `tripStops` drawn on `osmFile`, and the shape of each trip it could draw one for;
 * `patterns` counts the distinct stop runs they have.
 */
export function drawTripShapes(
    osmFile: string,
    tripStops: ReadonlyMap<string, readonly TripStop[]>,
    routeOf: (tripId: string) => ShapeRoute,
): { shapes: Map<string, ShapeGeometry>; tripShapes: Record<string, string>; patterns: number } {
    const { patterns, tripShapes } = shapePatterns(tripStops, routeOf);
    const shapes = shapesOnce(process.env.SHAPES_CACHE, patterns, missing => shapesFromOsm(osmFile, missing));
    const drawn = Object.fromEntries(Object.entries(tripShapes).filter(([, shapeId]) => shapes.has(shapeId)));
    return { shapes, tripShapes: drawn, patterns: patterns.size };
}
