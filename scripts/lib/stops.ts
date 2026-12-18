import type AdmZip from 'adm-zip';
import type { ParentChildMap, StopFeature } from './contract.ts';
import { readTable } from './feed.ts';
import { linesOf } from './emit.ts';
import { fanOutColocated } from './geo.ts';
import type { RouteLookup } from './stops-file.ts';

/** One `stops.txt` row with its numbers parsed; `lat`/`lon` are null when the feed leaves them empty. */
export interface GtfsStop {
    stop_id: string;
    stop_name: string;
    lat: number | null;
    lon: number | null;
    location_type: number;
    parent_station: string | null;
    platform_code: string | null;
    zone_id: string | null;
}

const STOPS_TABLE = {
    required: ['stop_id', 'stop_name'],
    optional: ['stop_lat', 'stop_lon', 'location_type', 'parent_station', 'platform_code', 'zone_id'],
} as const;

/** Every row of a feed's `stops.txt`, in file order. */
export function readStops(zip: AdmZip): GtfsStop[] {
    return readTable(zip, 'stops.txt', STOPS_TABLE).map(s => ({
        stop_id: s.stop_id,
        stop_name: s.stop_name,
        lat: s.stop_lat ? Number(s.stop_lat) : null,
        lon: s.stop_lon ? Number(s.stop_lon) : null,
        location_type: Number(s.location_type || 0),
        parent_station: s.parent_station || null,
        platform_code: s.platform_code || null,
        zone_id: s.zone_id || null,
    }));
}

export interface StopFeatureOptions {
    /** Stops left out, such as a station merged into another. */
    skip?: (stop: GtfsStop) => boolean;
    /** The published name; the feed's by default. */
    nameOf?: (stop: GtfsStop) => string;
    /** The published parent station; the feed's by default. */
    parentOf?: (stop: GtfsStop) => string | null;
    /** Further ids of the same platform (`foldTwinPlatforms`) or station (one merged into it). */
    aliasesOf?: (stop: GtfsStop) => string[] | undefined;
}

/**
 * A GTFS feed's located platforms (0), stations (1) and entrances (2) as stop features, in feed order.
 * A platform no route boards at is drop-off only.
 */
export function gtfsStopFeatures(
    stops: readonly GtfsStop[],
    stopRoutes: ReadonlyMap<string, Iterable<string>>,
    routes: RouteLookup,
    { skip, nameOf, parentOf, aliasesOf }: StopFeatureOptions = {},
): StopFeature[] {
    const features: StopFeature[] = [];
    for (const s of stops) {
        if (s.lat === null || s.lon === null) continue;
        const type = s.location_type;
        if (type !== 0 && type !== 1 && type !== 2) continue;
        if (skip?.(s)) continue;
        const lines = linesOf(stopRoutes.get(s.stop_id), routes);
        features.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
            properties: {
                stop_id: s.stop_id,
                stop_name: nameOf ? nameOf(s) : s.stop_name,
                platform_code: s.platform_code,
                location_type: type,
                parent_station: parentOf ? parentOf(s) : s.parent_station,
                zone_id: s.zone_id,
                is_drop_off_only: (type === 0 && lines.length === 0) || undefined,
                lines,
                aliases: aliasesOf?.(s),
            },
        });
    }
    return features;
}

/** Each station's child stops and their aliases, in feature order, where both are published. */
export function parentChildMapOf(features: readonly StopFeature[]): ParentChildMap {
    const published = new Set(features.map(f => f.properties.stop_id));
    const map: ParentChildMap = {};
    for (const { properties: { stop_id, parent_station, aliases } } of features) {
        if (parent_station && published.has(parent_station)) (map[parent_station] ??= []).push(stop_id, ...(aliases ?? []));
    }
    return map;
}

/**
 * Platforms the feed lists more than once: the same station, spot and code under several stop ids. Maps each
 * later id to the first, which stands for them all.
 */
export function twinPlatforms(stops: readonly GtfsStop[]): Map<string, string> {
    const firstAt = new Map<string, string>();
    const primaryOf = new Map<string, string>();
    for (const s of stops) {
        if (s.location_type !== 0 || !s.parent_station || s.lat === null || s.lon === null) continue;
        const key = `${s.parent_station}|${s.lat}|${s.lon}|${s.platform_code ?? ''}`;
        const primary = firstAt.get(key);
        if (primary === undefined) firstAt.set(key, s.stop_id);
        else primaryOf.set(s.stop_id, primary);
    }
    return primaryOf;
}

/** Folds each twin (`twinPlatforms`) into its primary's routes; returns each primary's twins, to publish as its aliases. */
export function foldTwinPlatforms(primaryOf: ReadonlyMap<string, string>, stopRoutes: Map<string, Set<string>>): Map<string, string[]> {
    const aliasesOf = new Map<string, string[]>();
    for (const [twin, primary] of primaryOf) {
        aliasesOf.set(primary, [...(aliasesOf.get(primary) ?? []), twin]);
        const twinRoutes = stopRoutes.get(twin);
        if (twinRoutes) stopRoutes.set(primary, new Set([...(stopRoutes.get(primary) ?? []), ...twinRoutes]));
    }
    return aliasesOf;
}

/** Spreads platforms sharing exact coordinates on a small circle, so each can be tapped; returns how many moved. */
export function fanOutPlatforms(features: readonly StopFeature[], offsetDeg: number): number {
    const platforms = features.filter(f => f.properties.location_type === 0);
    const fanned = fanOutColocated(platforms.map(f => ({ lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] })), offsetDeg);
    let moved = 0;
    platforms.forEach((f, i) => {
        if (f.geometry.coordinates[0] !== fanned[i]![0] || f.geometry.coordinates[1] !== fanned[i]![1]) moved++;
        f.geometry.coordinates = fanned[i]!;
    });
    return moved;
}
