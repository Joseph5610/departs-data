/**
 * Which platforms of two networks are one, told by the trips both list: a line leaving both at one time leaves
 * from one platform, whatever either network calls it and wherever it draws it. A live board reaches only hours
 * ahead, so the counts are kept from build to build (`shared_trips.json`).
 */

/** A line leaving a platform at a minute of the epoch. */
export interface Boarding { platform: string; line: string; minute: number }

/** `[a, b, trips, day]`: how many trips platforms `a` and `b` were seen to share, the last on `day` (YYYY-MM-DD). */
export type SharedTrips = Array<[a: string, b: string, trips: number, day: string]>;

/** A pair not seen for this long is forgotten: the platform was moved or renumbered, or its last shared line gone. */
const KEPT_MS = 30 * 86_400_000;

const platformsByTrip = (boardings: readonly Boarding[]): Map<string, Set<string>> => {
    const index = new Map<string, Set<string>>();
    for (const { platform, line, minute } of boardings) {
        const key = `${line.toUpperCase()}|${minute}`;
        const platforms = index.get(key);
        if (platforms) platforms.add(platform);
        else index.set(key, new Set([platform]));
    }
    return index;
};

/** The pairs of platforms the boardings at one shared station prove, one per trip; a line leaving two platforms at once proves nothing. */
export function sharedPlatforms(a: readonly Boarding[], b: readonly Boarding[]): Array<[string, string]> {
    const ofB = platformsByTrip(b);
    return [...platformsByTrip(a)].flatMap(([key, platformsA]): Array<[string, string]> => {
        const platformsB = ofB.get(key);
        return platformsA.size === 1 && platformsB?.size === 1 ? [[[...platformsA][0]!, [...platformsB][0]!]] : [];
    });
}

/** The trips `known` from earlier builds with those `seen` at `nowMs`, sorted. */
export function rememberTrips(known: SharedTrips, seen: ReadonlyArray<readonly [string, string]>, nowMs: number): SharedTrips {
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const rows = new Map(known.filter(([, , , day]) => nowMs - Date.parse(day) <= KEPT_MS).map(row => [`${row[0]} ${row[1]}`, row]));
    for (const [a, b] of seen) rows.set(`${a} ${b}`, [a, b, (rows.get(`${a} ${b}`)?.[2] ?? 0) + 1, today]);
    return [...rows.values()].sort((x, y) => x[0].localeCompare(y[0]) || x[1].localeCompare(y[1]));
}
