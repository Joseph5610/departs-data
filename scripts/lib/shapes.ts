import path from 'node:path';
import type AdmZip from 'adm-zip';
import { readTable } from './feed.ts';
import { chunkBy, writeChunks } from './emit.ts';
import { roundCoord } from './geo.ts';
import { encodePolyline } from './polyline.ts';
import { COORD_DECIMALS, SHAPE_BUCKETS_DIR, SHAPE_DIST_DECIMALS, shapeBucketId, TRIP_SHAPE_BUCKETS_DIR, tripShapeBucketId, type ShapeBucketFile, type ShapeGeometry, type ShapePoint } from './contract.ts';

const SHAPES_TABLE = {
    required: ['shape_id', 'shape_pt_sequence', 'shape_pt_lat', 'shape_pt_lon'],
    optional: ['shape_dist_traveled'],
    fileOptional: true,
} as const;

/** Each trip's shape id, and the shapes by id. */
export interface TripShapes { tripShapes: Record<string, string>; shapes: Map<string, ShapeGeometry> }

export interface ShapeReadOptions {
    /** Reads `shape_dist_traveled` too. */
    withDistances?: boolean;
}

/** The feed's `shapes.txt`, each shape in order, limited to `needed`. */
export function readGtfsShapes(zip: AdmZip, needed: ReadonlySet<string>, opts: ShapeReadOptions = {}): Map<string, ShapeGeometry> {
    const points = new Map<string, Array<{ seq: number; point: ShapePoint }>>();
    for (const pt of readTable(zip, 'shapes.txt', SHAPES_TABLE)) {
        if (!needed.has(pt.shape_id)) continue;
        const lon = roundCoord(Number(pt.shape_pt_lon));
        const lat = roundCoord(Number(pt.shape_pt_lat));
        const point: ShapePoint = opts.withDistances && pt.shape_dist_traveled
            ? [lon, lat, Number(Number(pt.shape_dist_traveled).toFixed(SHAPE_DIST_DECIMALS))]
            : [lon, lat];
        const list = points.getOrInsertComputed(pt.shape_id, () => []);
        list.push({ seq: Number(pt.shape_pt_sequence), point });
    }

    const shapes = new Map<string, ShapeGeometry>();
    for (const [shapeId, list] of points) {
        list.sort((a, b) => a.seq - b.seq);
        shapes.set(shapeId, list.map(p => p.point));
    }
    return shapes;
}

/** A shape as `shape_buckets/` stores it. */
export function packShape(shape: ShapeGeometry): ShapeBucketFile[string] {
    const line = encodePolyline(shape.map(([lon, lat]) => [lon, lat]), COORD_DECIMALS);
    const distances = shape.flatMap(([, , dist]) => (dist === undefined ? [] : [[dist]]));
    return distances.length === shape.length ? [line, encodePolyline(distances, SHAPE_DIST_DECIMALS)] : [line];
}

/**
 * Writes the app's route shapes: `trip_shape_buckets/` (trip -> shape_id) and `shape_buckets/`
 * (geometry), both hashed so the app reads one small file of each per trip. Returns the largest file.
 */
export function writeShapeBuckets(
    dataDir: string,
    tripShapes: Readonly<Record<string, string>>,
    shapes: ReadonlyMap<string, ShapeGeometry>
): number {
    const tripLargest = writeChunks(path.join(dataDir, TRIP_SHAPE_BUCKETS_DIR), chunkBy(Object.entries(tripShapes), tripShapeBucketId));
    const shapeLargest = writeChunks(path.join(dataDir, SHAPE_BUCKETS_DIR), chunkBy([...shapes].map(([id, shape]) => [id, packShape(shape)] as const), shapeBucketId));
    return Math.max(tripLargest, shapeLargest);
}

/** The shapes the trips name in `trips.txt`. */
export function feedTripShapes(zip: AdmZip, trips: ReadonlyMap<string, { shapeId: string | null }>, opts?: ShapeReadOptions): TripShapes {
    const tripShapes: Record<string, string> = {};
    for (const [tripId, { shapeId }] of trips) if (shapeId) tripShapes[tripId] = shapeId;
    return { tripShapes, shapes: readGtfsShapes(zip, new Set(Object.values(tripShapes)), opts) };
}
