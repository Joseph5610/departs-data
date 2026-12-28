import type { TripStop } from './contract.ts';
import { drawTripShapes } from './pfaedle.ts';
import { writeShapesAndNetwork, type NetworkMode } from './network.ts';
import { routeOf, type RouteLookup } from './stops-file.ts';

export interface DrawnShapesOptions {
    /** Route type of a trip whose route is unknown, as a GTFS code. */
    defaultRouteType: string;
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
    const { shapes, tripShapes: shaped, patterns } = drawTripShapes(osmFile, tripStops, shapeRoute);
    console.log(`pfaedle drew ${shapes.size} of ${patterns} stop runs, shaping ${Object.keys(shaped).length} of ${tripStops.size} trips`);
    writeShapesAndNetwork(dataDir, shaped, shapes, tripRoutes, routes, options.networkModes, options.networkMaxHopM);
}
