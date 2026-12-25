/**
 * Which lines of two networks are one. A road line has a national number (CIS JŘ), which some networks use as its
 * id and Spojenka's line register relates to the others' ids. A train line has none the networks publish, but its
 * name is its own at one station; a line one network names its own way goes by its number.
 */
import type { PlaceLinks, RouteInfo } from './contract.ts';
import { RAIL, type Network, type StationPair } from './places.ts';

/** One row of the line register; `relations` as `CISJR:100369|PID:L369`. */
export interface RegisterLine { relations: string }

const NATIONAL = 'CISJR:';

/** How a network's route id is written in the register; networks missing here share only trains. */
const LINE_KEYS: Readonly<Record<string, (id: string) => string | null>> = {
    prague: id => `PID:${id}`,
    brno: id => `IDSJMK:${id}`,
    duk: id => `${NATIONAL}${id}`,
    jihlava: id => `${NATIONAL}${id}`,
    // `771155_1`, `mhd_zlin_otrokovice_825001`; its other ids (`L160`) are not national numbers.
    idzk: (id) => {
        const number = /(?:^|_)(\d{6})(?:_\d+)?$/.exec(id)?.[1];
        return number ? `${NATIONAL}${number}` : null;
    },
};

/** A network's lines as `sharedLines` compares them. */
export interface NetworkLines {
    routes: Readonly<Record<string, RouteInfo>>;
    /** The national numbers of a road line, by route id. */
    numbers: ReadonlyMap<string, ReadonlySet<string>>;
}

export function nationalLines(register: readonly RegisterLine[]): (network: Network) => NetworkLines {
    const numbersByKey = new Map<string, Set<string>>();
    for (const { relations } of register) {
        const keys = relations.split('|').filter(Boolean);
        for (const key of keys) numbersByKey.set(key, new Set([...numbersByKey.get(key) ?? [], ...keys.filter(k => k.startsWith(NATIONAL))]));
    }
    return ({ slug, routes }) => {
        const numbers = new Map<string, ReadonlySet<string>>();
        for (const [id, { type }] of Object.entries(routes)) {
            const key = type === RAIL ? null : LINE_KEYS[slug]?.(id);
            if (key) numbers.set(id, key.startsWith(NATIONAL) ? new Set([key]) : numbersByKey.get(key) ?? new Set());
        }
        return { routes, numbers };
    };
}

/** The number of a regional train line, which each network may give its own prefix (`S40`, `U40`; `S5`, `Sp5`); null for long-distance ones. */
const regionalNumber = (name: string): string | null => /^(?:S|SP|U)(\d+)$/i.exec(name)?.[1] ?? null;

/** The minutes of the epoch each line (`lineNameKey`) leaves each station at. */
export type StationTimes = Map<string, Map<string, Set<number>>>;

export const lineNameKey = (type: RouteInfo['type'], name: string): string => `${type}|${name.toUpperCase()}`;

type LineName = { id: string; name: string; type: RouteInfo['type'] };

const isOneTrain = (x: LineName, y: LineName, namesX: ReadonlySet<string>, namesY: ReadonlySet<string>): boolean => {
    if (x.name.toUpperCase() === y.name.toUpperCase()) return true;
    // Two names both networks use are two lines (`S4` and `U4`).
    if (namesY.has(x.name.toUpperCase()) && namesX.has(y.name.toUpperCase())) return false;
    const number = regionalNumber(x.name);
    return number !== null && number === regionalNumber(y.name);
};

/**
 * The lines both networks run at one of the stations they share, by mode and each network's name, sorted: only those
 * seen leaving one such station in both networks at one minute.
 */
export function sharedLines(pairs: readonly StationPair[], [a, timesA]: readonly [NetworkLines, StationTimes], [b, timesB]: readonly [NetworkLines, StationTimes]): PlaceLinks['lines'] {
    const trainNames = ({ routes }: NetworkLines) => new Set(Object.values(routes).filter(r => r.type === RAIL).map(r => r.name.toUpperCase()));
    const [namesA, namesB] = [trainNames(a), trainNames(b)];
    const linesAt = (ids: ReadonlySet<string>, { routes }: NetworkLines): LineName[] => [...ids].flatMap(id => (routes[id] ? [{ id, name: routes[id].name, type: routes[id].type }] : []));
    const found = new Map<string, PlaceLinks['lines'][number]>();
    for (const [stationA, stationB] of pairs) {
        const linesB = linesAt(stationB.routes, b);
        for (const x of linesAt(stationA.routes, a)) {
            for (const y of linesB) {
                if (x.type !== y.type) continue;
                const isOne = x.type === RAIL
                    ? isOneTrain(x, y, namesA, namesB)
                    : [...a.numbers.get(x.id) ?? []].some(number => b.numbers.get(y.id)?.has(number));
                if (!isOne) continue;
                const minutesB = timesB.get(stationB.id)?.get(lineNameKey(y.type, y.name));
                const leavesTogether = minutesB && [...timesA.get(stationA.id)?.get(lineNameKey(x.type, x.name)) ?? []].some(minute => minutesB.has(minute));
                if (leavesTogether) found.set(`${x.type}|${x.name}|${y.name}`, [x.type, x.name, y.name]);
            }
        }
    }
    return [...found].sort(([p], [q]) => p.localeCompare(q, 'en', { numeric: true })).map(([, line]) => line);
}
