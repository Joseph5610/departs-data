import { distanceM, type Point } from './geo.ts';

export interface StationPoint extends Point {
    id: string;
    name: string;
}

export interface StationMergeRules {
    /** A guest joins a host of the same name within this distance. */
    radiusM: number;
    /** A guest this close to a host joins it whatever their names. */
    coincidentM: number;
    sameName: (a: string, b: string) => boolean;
}

/**
 * For feeds that list one place under two stations (IDZK's city lines beside the regional ones): the
 * host each guest station joins, the nearest of the same name within `radiusM`, else the nearest within
 * `coincidentM`. Hosts never join one another, and a guest matching no host is left out.
 */
export function attachStations(hosts: readonly StationPoint[], guests: readonly StationPoint[], rules: StationMergeRules): Map<string, string> {
    const hostOf = new Map<string, string>();
    for (const guest of guests) {
        let named: { id: string; d: number } | null = null;
        let coincident: { id: string; d: number } | null = null;
        for (const host of hosts) {
            const d = distanceM(guest, host);
            if (d <= rules.coincidentM && (!coincident || d < coincident.d)) coincident = { id: host.id, d };
            if (d <= rules.radiusM && (!named || d < named.d) && rules.sameName(guest.name, host.name)) named = { id: host.id, d };
        }
        const host = named ?? coincident;
        if (host) hostOf.set(guest.id, host.id);
    }
    return hostOf;
}
