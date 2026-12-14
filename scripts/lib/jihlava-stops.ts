/**
 * Jihlava's stops from the city's ArcGIS layer of MHD stops: each row is one platform, keyed by the ids
 * DPMJ's ELP system gives it (`elp_id` the stop, `elp_post` its platform), which the live vehicle layer
 * reports. JDF names stops without positions, so its stops are matched to these by name.
 */
import { cisNameKey, cisNameTails } from './cis-names.ts';
import { attachStations } from './station-merge.ts';
import { distanceM, type Point } from './geo.ts';

export interface ElpStopRow extends Point {
    elpId: number | null;
    elpPost: number | null;
    name: string;
    /** The direction the platform serves, as stop names (`Masarykovo náměstí, Dopravní podnik`); `konečná` on a terminus's arrival platform. */
    direction: string;
    /** The lines stopping there, as the layer writes them (`D (G pouze o víkendu) 7`). */
    lines: string;
}

export interface ElpPlatform extends Point {
    /** `<elp_id>-<elp_post>`, the post 0 where ELP gives none. */
    id: string;
    /** Upper-cased line names its rows list. */
    lines: Set<string>;
    /** Ids of the stations its direction names. */
    towards: Set<string>;
    /** Only arrived at: a terminus's `konečná` platform. */
    isArrival: boolean;
}

/** A platform as its rows give it, before the station names of its direction are resolved. */
interface PlatformRows extends ElpPlatform {
    directions: string[];
}

export interface ElpStation extends Point {
    /** Its `elp_id`, or the first one of those merged into it. */
    id: string;
    name: string;
    platforms: ElpPlatform[];
    /** Match keys of every name its platforms carry. */
    nameKeys: Set<string>;
    /** Match keys of those names' tails after a comma or dash (`Za Prachárnou` of `Horní Kosov,Za Prachárnou`). */
    tailKeys: Set<string>;
}

/** The direction ELP gives a platform only arrived at. */
const ARRIVAL_DIRECTION = 'konečná';
/** How the layer names a terminus's arrival platform: `Hlavní nádraží - konečná`, `Masarykovo náměstí konečná`. */
const TERMINUS_SUFFIX = /\s*-?\s*konečná$/i;
/** Prefix of the id of a stop ELP numbers not, so it cannot clash with an `elp_id`. */
const UNNUMBERED_PREFIX = 'n-';
/** A terminus's arrival-only stop joins its same-named boarding stop this close. */
const ARRIVAL_MERGE_RADIUS_M = 300;

/** The post of an ELP platform id `<elp_id>-<elp_post>`. */
const ELP_POST = /^\d+-(\d+)$/;

export const elpPlatformId = (elpId: number, elpPost: number | null): string => `${elpId}-${elpPost ?? 0}`;

/**
 * One station per ELP stop, its platforms where the rows place them (a platform listed twice once). A
 * terminus ELP lists as two stops, arriving and departing under one name, is one station: the arrival
 * stop's platforms join the departing one. A row without an ELP id is a platform of the same-named ELP
 * stop beside it, already placed by its others, or else a stop of its own, `n-<name key>`, which no
 * vehicle reports but trips still call at.
 */
export function elpStations(rows: readonly ElpStopRow[]): ElpStation[] {
    const byElp = new Map<number, ElpStopRow[]>();
    const unnumbered: ElpStopRow[] = [];
    for (const row of rows) {
        if (row.elpId === null) { unnumbered.push(row); continue; }
        let list = byElp.get(row.elpId);
        if (!list) { list = []; byElp.set(row.elpId, list); }
        list.push(row);
    }

    const stations = new Map<string, ElpStation & { arrivalOnly: boolean }>();
    for (const [elpId, stopRows] of byElp) {
        const platforms = new Map<string, PlatformRows>();
        for (const row of stopRows) {
            const id = elpPlatformId(elpId, row.elpPost);
            const platform = platforms.get(id) ?? platformOf(id, row);
            if (!platforms.has(id)) platforms.set(id, platform);
            else addRow(platform, row);
        }
        const located = [...platforms.values()];
        stations.set(String(elpId), {
            id: String(elpId),
            // A terminus's arrival platform names itself `… - konečná`; the plain name is the stop's.
            name: stopRows.map(r => r.name).reduce((a, b) => (b.length < a.length ? b : a)),
            lat: located.reduce((s, p) => s + p.lat, 0) / located.length,
            lon: located.reduce((s, p) => s + p.lon, 0) / located.length,
            platforms: located,
            nameKeys: new Set(stopRows.map(r => cisNameKey(r.name))),
            tailKeys: new Set(stopRows.flatMap(r => cisNameTails(r.name).slice(1))),
            arrivalOnly: stopRows.every(r => r.direction.trim() === ARRIVAL_DIRECTION),
        });
    }

    const all = [...stations.values()];
    const hostOf = attachStations(all.filter(s => !s.arrivalOnly), all.filter(s => s.arrivalOnly), {
        radiusM: ARRIVAL_MERGE_RADIUS_M,
        coincidentM: 0,
        sameName: (a, b) => cisNameKey(a) === cisNameKey(b),
    });
    for (const [guestId, hostId] of hostOf) {
        const host = stations.get(hostId)!;
        const guest = stations.get(guestId)!;
        host.platforms.push(...guest.platforms);
        for (const key of guest.nameKeys) host.nameKeys.add(key);
        for (const key of guest.tailKeys) host.tailKeys.add(key);
        stations.delete(guestId);
    }

    const elpNamed = new Map<string, ElpStation[]>();
    for (const station of stations.values()) {
        for (const key of station.nameKeys) elpNamed.set(key, [...elpNamed.get(key) ?? [], station]);
    }
    const ownStops = new Map<string, ElpStopRow[]>();
    for (const row of unnumbered) {
        const key = cisNameKey(row.name.replace(TERMINUS_SUFFIX, ''));
        if (elpNamed.get(key)?.some(s => distanceM(s, row) <= ARRIVAL_MERGE_RADIUS_M)) continue;
        ownStops.set(key, [...ownStops.get(key) ?? [], row]);
    }
    for (const [key, stopRows] of ownStops) {
        const id = `${UNNUMBERED_PREFIX}${key}`;
        const platforms = stopRows.map((r, i) => platformOf(`${id}-${i + 1}`, r));
        stations.set(id, {
            id,
            name: stopRows[0]!.name,
            lat: platforms.reduce((sum, p) => sum + p.lat, 0) / platforms.length,
            lon: platforms.reduce((sum, p) => sum + p.lon, 0) / platforms.length,
            platforms,
            nameKeys: new Set([key]),
            tailKeys: new Set(cisNameTails(stopRows[0]!.name).slice(1)),
            arrivalOnly: false,
        });
    }
    const resolved = [...stations.values()].map(({ arrivalOnly: _, ...station }) => station);
    for (const station of resolved) {
        station.platforms = station.platforms.map((platform) => {
            const { directions, ...rest } = platform as PlatformRows;
            for (const name of directions) {
                const towards = stationNamed(name, resolved);
                if (towards) rest.towards.add(towards.id);
            }
            return rest;
        });
    }
    return resolved;
}

const LINE_SEPARATOR = /[\s,()]+/;

function platformOf(id: string, row: ElpStopRow): PlatformRows {
    const platform: PlatformRows = { id, lat: row.lat, lon: row.lon, lines: new Set(), towards: new Set(), isArrival: true, directions: [] };
    addRow(platform, row);
    return platform;
}

function addRow(platform: PlatformRows, row: ElpStopRow): void {
    for (const line of row.lines.split(LINE_SEPARATOR)) if (line) platform.lines.add(line.toUpperCase());
    const direction = row.direction.trim();
    if (direction === ARRIVAL_DIRECTION) return;
    platform.isArrival = false;
    platform.directions.push(...direction.split(',').map(d => d.trim()).filter(Boolean));
}

/** Every line the layer lists at any platform: the lines DPMJ still runs, as CIS JŘ keeps a dropped line's timetable valid to its licence's end. */
export const stationLines = (stations: readonly ElpStation[]): Set<string> =>
    new Set(stations.flatMap(s => s.platforms.flatMap(p => [...p.lines])));

/**
 * The platform of `station` a trip of `line` calls at: the one whose direction names a station the trip
 * calls at later, else one listing the line, nearest `next` breaking ties. At the trip's last call
 * (`later` empty) a terminus's arrival platform wins.
 */
export function callPlatform(station: ElpStation, line: string, later: ReadonlySet<string>, next: Point | null): ElpPlatform {
    const score = (p: ElpPlatform) => {
        const heads = later.size === 0 ? p.isArrival : [...p.towards].some(id => later.has(id));
        return (heads ? 2 : 0) + (p.lines.has(line) ? 1 : 0);
    };
    let best = station.platforms[0]!;
    let bestScore = -1;
    let bestDistance = Infinity;
    for (const platform of station.platforms) {
        const s = score(platform);
        const distance = next ? distanceM(platform, next) : 0;
        if (s > bestScore || (s === bestScore && distance < bestDistance)) { best = platform; bestScore = s; bestDistance = distance; }
    }
    return best;
}

/**
 * The station a JDF stop name means: the one of that very name, else one a tail of it names
 * (`Horní Kosov,Rantířovská` for `Rantířovská`), else one whose name ends in it (`Za Prachárnou` for
 * `Horní Kosov,Za Prachárnou`). Null when none does or several do.
 */
export function stationNamed(name: string, stations: readonly ElpStation[]): ElpStation | null {
    const [full, ...tails] = cisNameTails(name);
    if (!full) return null;
    const unique = (found: ElpStation[]) => (found.length === 1 ? found[0]! : null);
    for (const key of [full, ...tails]) {
        const found = stations.filter(s => s.nameKeys.has(key));
        if (found.length > 0) return unique(found);
    }
    return unique(stations.filter(s => s.tailKeys.has(full)));
}

/** ELP stop id -> its station's id, for every ELP id whose platforms the stations hold (merged arrival stops included). */
/** Each platform's ELP post as its code (`1`, `2`); none for post 0, nor where two platforms of one station share a post. */
export function elpPlatformCodes(stations: readonly ElpStation[]): Map<string, string> {
    const codes = new Map<string, string>();
    for (const station of stations) {
        const posts = station.platforms.map(p => ELP_POST.exec(p.id)?.[1]);
        station.platforms.forEach((p, i) => {
            const post = posts[i];
            if (post && post !== '0' && posts.indexOf(post) === posts.lastIndexOf(post)) codes.set(p.id, post);
        });
    }
    return codes;
}

export function elpStationIds(stations: readonly ElpStation[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const station of stations) {
        for (const platform of station.platforms) {
            const elp = /^(\d+)-/.exec(platform.id)?.[1];
            if (elp) out[elp] = station.id;
        }
    }
    return out;
}
