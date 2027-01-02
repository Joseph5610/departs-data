import type { TripStop } from './contract.ts';
import { drawTripShapes } from './pfaedle.ts';
import { writeShapesAndNetwork, type NetworkMode } from './network.ts';
import type { TripShapes } from './shapes.ts';
import { routeOf, type RouteLookup } from './stops-file.ts';

/** A longer hop between a drawn shape's points is pfaedle's straight line where it found no road or track, cut out of the network. */
const NETWORK_MAX_HOP_M = 600;

/** Shapes pfaedle draws for the trips on the OSM extract the workflow passes as `SHAPES_OSM`; null without it. */
export function drawShapes(tripStops: ReadonlyMap<string, readonly TripStop[]>, routes: RouteLookup, tripRoutes: Readonly<Record<string, string>>): TripShapes | null {
    const osmFile = process.env.SHAPES_OSM;
    if (!osmFile) {
        console.log(`SHAPES_OSM unset: no shapes drawn for ${tripStops.size} trips`);
        return null;
    }
    const { shapes, tripShapes, patterns } = drawTripShapes(osmFile, tripStops, (tripId) => {
        const route = routeOf(routes, tripRoutes[tripId]!);
        return { type: route?.type ?? 'unknown', line: route?.name ?? '' };
    });
    console.log(`pfaedle drew ${shapes.size} of ${patterns} stop runs, shaping ${Object.keys(tripShapes).length} of ${tripStops.size} trips`);
    return { tripShapes, shapes };
}

/** The shapes and the network of a timetable that ships none (JDF, KORDIS); the published ones stay when none can be drawn. */
export function writeDrawnShapes(dir: string, tripStops: ReadonlyMap<string, readonly TripStop[]>, routes: RouteLookup, tripRoutes: Readonly<Record<string, string>>, networkModes: readonly NetworkMode[]): void {
    const drawn = drawShapes(tripStops, routes, tripRoutes);
    if (drawn) writeShapesAndNetwork(dir, drawn, tripRoutes, routes, networkModes, NETWORK_MAX_HOP_M);
}
