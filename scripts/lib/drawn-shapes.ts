import type { ShapeGeometry, TripStop } from './contract.ts';
import { distanceM } from './geo.ts';
import { drawTripShapes } from './pfaedle.ts';
import { writeShapeBuckets } from './shapes.ts';
import { buildNetwork, writeNetwork, type NetworkMode } from './network.ts';
import { routeOf, type RouteLookup } from './stops-file.ts';

export interface DrawnShapesOptions {
    /** Route type of a trip whose route is unknown, as a GTFS code. */
    defaultRouteType: string;
    coordDecimals: number;
    /** Modes drawn on the map at all times as one network each. */
    networkModes: NetworkMode[];
    /** A shape hop longer than this is pfaedle's straight line where it found no track, cut out of the network. */
    networkMaxHopM: number;
}

/**
 * Route shapes and the network for a timetable that ships none (JDF, KORDIS), drawn by pfaedle on the OSM
 * extract the workflow passes as `SHAPES_OSM`; without it the published shapes and network stay.
 */
export function writeDrawnShapes(
    dataDir: string,
    tripStops: ReadonlyMap<string, readonly TripStop[]>,
    routes: RouteLookup,
    tripRoutes: Record<string, string>,
    options: DrawnShapesOptions
): void {
    const osmFile = process.env.SHAPES_OSM;
    if (!osmFile) {
        console.log('SHAPES_OSM unset: route shapes and network left as published');
        return;
    }
    const shapeRoute = (tripId: string) => {
        const route = routeOf(routes, tripRoutes[tripId]!);
        return { type: route?.type ?? options.defaultRouteType, line: route?.name ?? '' };
    };
    const { shapes, tripShapes: shaped, patterns } = drawTripShapes(osmFile, tripStops, shapeRoute, options.coordDecimals);
    const largest = writeShapeBuckets(dataDir, shaped, shapes);
    console.log(`Wrote shapes for ${Object.keys(shaped).length} of ${tripStops.size} trips (${shapes.size} of ${patterns} stop runs), largest ${(largest / 1024).toFixed(0)}KB`);
    const shapedTrips = Object.entries(shaped).map(([tripId, shapeId]) => ({ routeId: tripRoutes[tripId]!, shapeId }));
    const onTrack = new Map([...shapes].map(([id, shape]) => [id, withoutLongHops(shape, options.networkMaxHopM)]));
    writeNetwork(dataDir, buildNetwork(shapedTrips, routes, onTrack, options.networkModes));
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
