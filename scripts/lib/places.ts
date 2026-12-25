/**
 * The stops networks share (`places.json`). Spojenka's national stop register names each stop once with the
 * ids several networks know it by, so two stations it gives one number are one place. A station it does not
 * know falls back on its modes, name and position.
 */
import type { PlaceLinks, RouteInfo, StopsFile } from './contract.ts';
import { distanceM, type Point } from './geo.ts';
import { isSameStopName } from './stop-names.ts';

export const PLACES = {
    /** Stations of one national number further apart than this are not joined: one of them is misplaced. */
    SAME_NUMBER_M: 500,
    /** A rail station's national number is that of the railway station this close to its rail platform. */
    RAIL_NUMBER_M: 300,
    /** A stop is looked up in the register by its name within this distance. */
    NAMED_NUMBER_M: 400,
    /** Without national numbers: stations of the same name within this distance are one place. */
    SAME_NAME_M: 250,
    /** Platforms this close stand on one spot. */
    SAME_SPOT_M: 15,
    /** Platforms further apart are one only when nothing else comes close to being it: up to this distance, ... */
    CLEAR_SPOT_M: 60,
    /** ... and with every alternative at least this many times further. */
    CLEAR_RATIO: 2,
} as const;

const RAIL = 'train';

/** One row of the register: a stop, or a post of one (`parent`). */
export interface RegisterStop extends Point {
    id: string;
    name: string;
    parent: string | null;
    /** `CISJR:22001|IDZK:5793`: its ids in other registers. */
    relations: string;
}

interface PlatformPoint extends Point { id: string; aliases: readonly string[]; modes: ReadonlySet<string> }
interface StationPoint extends Point { id: string; name: string; platforms: PlatformPoint[]; modes: ReadonlySet<string> }

/** A network's boardable stations. */
export interface Network { slug: string; stations: StationPoint[] }

export function networkOf(slug: string, file: StopsFile, routes: Readonly<Record<string, RouteInfo>>): Network {
    const platformsOf = new Map<string, PlatformPoint[]>();
    for (const p of file.platforms) {
        if (p.alightOnly) continue;
        const modes = new Set(p.routes.flatMap(id => routes[id]?.type ?? []));
        const list = platformsOf.get(p.station) ?? [];
        list.push({ id: p.id, aliases: p.aliases ?? [], lon: p.pos[0], lat: p.pos[1], modes });
        platformsOf.set(p.station, list);
    }
    const stations = file.stations.flatMap((s): StationPoint[] => {
        const platforms = platformsOf.get(s.id);
        if (!platforms) return [];
        return [{ id: s.id, name: s.name, lon: s.pos[0], lat: s.pos[1], platforms, modes: new Set(platforms.flatMap(p => [...p.modes])) }];
    });
    return { slug, stations };
}

/** Points on a grid, so those near one are in its nine cells. */
class Grid<T extends Point> {
    private readonly cells = new Map<string, T[]>();
    private readonly lat: number;
    private readonly lon: number;

    constructor(points: Iterable<T>, radiusM: number) {
        this.lat = radiusM / 110_000;
        // Wide enough up to 52° north.
        this.lon = radiusM / 68_000;
        for (const point of points) {
            const key = this.key(...this.cell(point));
            const list = this.cells.get(key);
            if (list) list.push(point);
            else this.cells.set(key, [point]);
        }
    }

    private cell(p: Point): [number, number] { return [Math.floor(p.lon / this.lon), Math.floor(p.lat / this.lat)]; }
    private key(x: number, y: number): string { return `${x}|${y}`; }

    around(point: Point): T[] {
        const [x, y] = this.cell(point);
        return [-1, 0, 1].flatMap(dx => [-1, 0, 1].flatMap(dy => this.cells.get(this.key(x + dx, y + dy)) ?? []));
    }
}

/** How far a station reaches to a point: from its own position or any platform's, as networks place a large station's middle anywhere. */
const distanceTo = (point: Point, station: StationPoint): number =>
    Math.min(distanceM(point, station), ...station.platforms.map(p => distanceM(point, p)));

const nearest = <T extends Point>(point: Point, candidates: readonly T[], withinM: number): T | undefined => {
    let best: T | undefined;
    let bestM: number = withinM;
    for (const c of candidates) {
        const d = distanceM(point, c);
        if (d <= bestM) { best = c; bestM = d; }
    }
    return best;
};

/** How a network's own ids are written in the register: `station` or `platform` id to its key there. */
type NumberRule = { station?: (id: string) => string | null; platform?: (id: string) => string };

/** Networks missing here (DÚK, whose ids are Portabo's) are looked up by name and position alone. */
const NUMBER_RULES: Readonly<Record<string, NumberRule>> = {
    prague: { platform: id => `PID_GTFS:${id}` },
    brno: { station: id => `IDSJMK:${id.replace(/^U/, '')}` },
    idzk: { station: id => (id.startsWith('STCZ') ? `PLC:${id.slice(2)}` : id.startsWith('ST') ? `CISJR:${id.slice(2)}` : null) },
};

/** The national numbers of a network's stations, by station id. A station of buses and trains may carry two. */
export function nationalNumbers(register: readonly RegisterStop[]): (network: Network) => Map<string, Set<string>> {
    const stops = new Map(register.filter(r => !r.parent && r.lat && r.lon).map(r => [r.id, r]));
    const byRelation = new Map<string, string>();
    for (const r of register) for (const relation of r.relations.split('|')) if (relation) byRelation.set(relation, r.parent ?? r.id);
    const isRailway = (r: RegisterStop) => /(^|\|)SR70:/.test(r.relations);
    const railways = new Grid([...stops.values()].filter(isRailway), PLACES.RAIL_NUMBER_M);
    const others = new Grid([...stops.values()].filter(r => !isRailway(r)), PLACES.NAMED_NUMBER_M);

    return ({ slug, stations }) => {
        const rule = NUMBER_RULES[slug] ?? {};
        const numbers = new Map<string, Set<string>>();
        for (const station of stations) {
            const found = new Set<string>();
            const add = (id: string | undefined) => {
                const stop = id === undefined ? undefined : stops.get(id);
                if (stop && distanceTo(stop, station) <= PLACES.SAME_NUMBER_M) found.add(stop.id);
            };
            const key = rule.station?.(station.id);
            const nearby = [...new Set([station, ...station.platforms].flatMap(point => others.around(point)))];
            if (key) add(byRelation.get(key));
            if (rule.platform) for (const p of station.platforms) for (const id of [p.id, ...p.aliases]) add(byRelation.get(rule.platform(id)));

            const rail = station.platforms.find(p => p.modes.has(RAIL));
            if (rail && ![...found].some(id => isRailway(stops.get(id)!))) add(nearest(rail, railways.around(rail), PLACES.RAIL_NUMBER_M)?.id);
            const servesRoad = station.modes.size === 0 || [...station.modes].some(mode => mode !== RAIL);
            if (servesRoad && ![...found].some(id => !isRailway(stops.get(id)!))) {
                const namesakes = nearby.filter(r => isSameStopName(r.name, station.name)).map(r => ({ r, d: distanceTo(r, station) }));
                add(namesakes.sort((x, y) => x.d - y.d).find(({ d }) => d <= PLACES.NAMED_NUMBER_M)?.r.id);
            }
            if (found.size > 0) numbers.set(station.id, found);
        }
        return numbers;
    };
}

const sharesMode = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
    a.size === 0 || b.size === 0 || [...a].some(mode => b.has(mode));

/** The least distance between two stations' platforms that share a mode; Infinity when none do. */
const spotDistance = (a: StationPoint, b: StationPoint): number =>
    Math.min(Infinity, ...a.platforms.flatMap(p => b.platforms.filter(q => sharesMode(p.modes, q.modes)).map(q => distanceM(p, q))));

/**
 * The platforms of two stations at one place that are one platform: the nearest of a mode to each other, on one
 * spot, or further apart where no other could be meant; a mode's only platform on both sides is one wherever
 * the networks draw it. `extra` are further platforms on the spot of a paired one, where one network keeps
 * several for the other's single.
 */
function pairPlatforms(a: StationPoint, b: StationPoint): { pairs: Array<[string, string]>; extra: Array<[string, string]> } {
    const options = a.platforms.flatMap(p => b.platforms.filter(q => sharesMode(p.modes, q.modes)).map(q => ({ p, q, d: distanceM(p, q) }))).sort((x, y) => x.d - y.d);
    const taken = new Set<PlatformPoint>();
    const pairs: Array<[string, string]> = [];
    for (const { p, q, d } of options) {
        if (taken.has(p) || taken.has(q)) continue;
        const rivals = options.filter(o => (o.p === p) !== (o.q === q));
        const isClear = d <= PLACES.CLEAR_SPOT_M && rivals.every(o => o.d >= d * PLACES.CLEAR_RATIO);
        if (d > PLACES.SAME_SPOT_M && rivals.length > 0 && !isClear) continue;
        taken.add(p).add(q);
        pairs.push([p.id, q.id]);
    }
    const extra: Array<[string, string]> = [];
    for (const { p, q, d } of options) {
        if (d > PLACES.SAME_SPOT_M || (taken.has(p) && taken.has(q))) continue;
        taken.add(p).add(q);
        extra.push([p.id, q.id]);
    }
    return { pairs, extra };
}

/** Pairs set by hand where the data misleads: `<network>:<station id>` of each. */
export interface PlaceOverrides { join: Array<[string, string]>; apart: Array<[string, string]> }

/** What networks `a` and `b` share; null when nothing. */
export function linkNetworks(a: Network, b: Network, numbersOf: (network: Network) => Map<string, Set<string>>, overrides: PlaceOverrides): PlaceLinks | null {
    const pairKey = (x: string, y: string) => [x, y].sort().join(' ');
    const apart = new Set(overrides.apart.map(([x, y]) => pairKey(x, y)));
    const joined = new Set(overrides.join.map(([x, y]) => pairKey(x, y)));
    const [numbersA, numbersB] = [numbersOf(a), numbersOf(b)];
    const grid = new Grid(b.stations.flatMap(station => [station, ...station.platforms].map(({ lat, lon }) => ({ lat, lon, station }))), PLACES.SAME_NUMBER_M);

    const pairs: Array<[StationPoint, StationPoint]> = [];
    const paired = new Set<StationPoint>();
    const guesses: Array<{ x: StationPoint; y: StationPoint; d: number }> = [];
    for (const x of a.stations) {
        for (const y of new Set([x, ...x.platforms].flatMap(point => grid.around(point).map(near => near.station)))) {
            const key = pairKey(`${a.slug}:${x.id}`, `${b.slug}:${y.id}`);
            if (apart.has(key)) continue;
            const [ofX, ofY] = [numbersA.get(x.id), numbersB.get(y.id)];
            const d = distanceM(x, y);
            if (joined.has(key) || (ofX && ofY && Math.min(d, spotDistance(x, y)) <= PLACES.SAME_NUMBER_M && [...ofX].some(id => ofY.has(id)))) {
                pairs.push([x, y]);
                paired.add(x).add(y);
            } else if (!(ofX && ofY)) {
                const spot = spotDistance(x, y);
                const isNamesake = d <= PLACES.SAME_NAME_M && spot < Infinity && isSameStopName(x.name, y.name);
                if (isNamesake || spot <= PLACES.SAME_SPOT_M) guesses.push({ x, y, d: isNamesake ? d : d + PLACES.SAME_NAME_M });
            }
        }
    }
    // Guessed pairs are one to one, the surest first, and never touch a station the register already placed.
    for (const { x, y } of guesses.sort((p, q) => p.d - q.d)) {
        if (paired.has(x) || paired.has(y)) continue;
        pairs.push([x, y]);
        paired.add(x).add(y);
    }
    if (pairs.length === 0) return null;

    const platforms: Array<[string, string]> = [];
    const extras: Array<[string, string]> = [];
    const taken = new Set<string>();
    for (const [x, y] of pairs) {
        const found = pairPlatforms(x, y);
        extras.push(...found.extra);
        for (const [p, q] of found.pairs) {
            if (taken.has(`a${p}`) || taken.has(`b${q}`)) continue;
            taken.add(`a${p}`).add(`b${q}`);
            platforms.push([p, q]);
        }
    }
    const byIds = (p: [string, string], q: [string, string]) => p[0].localeCompare(q[0]) || p[1].localeCompare(q[1]);
    return { networks: [a.slug, b.slug], stations: pairs.map(([x, y]): [string, string] => [x.id, y.id]).sort(byIds), platforms: [...platforms.sort(byIds), ...extras.sort(byIds)] };
}
