/**
 * Matching JDF stop names to Portabo nodes. Portabo lists one stop under several names (a bus stop and its pier,
 * an old town name and a new one) and sometimes one stop under two nodes (a bus stop and its station, an original
 * and a later copy); these rules pick the node a JDF stop means.
 */
import { cisNameKey } from './cis-names.ts';
import { distanceM, type Point } from './geo.ts';

export const DUK_POST = {
    /** Portabo's catch-all platform, which only repeats another platform's position. */
    VIRTUAL: 999,
    /** Posts from here on are Portabo's rail and ferry stops, not numbered bus platforms. */
    FIRST_UNNUMBERED: 90,
    /** Posts from here on are ferry landings. */
    FERRY_START: 200,
} as const;

/** Words JDF and Portabo abbreviate inconsistently, as they appear in a diacritics-free match key. */
const NAME_ABBREVIATIONS = [['namesti', 'nam'], ['nadrazi', 'nadr'], ['hlavni', 'hl'], ['nemocnice', 'nem'], ['sanatorium', 'sanat'], ['sidliste', 'sidl']] as const;
/** Nodes this close that both match a name are one stop listed twice. */
const SAME_PLACE_M = 250;
/** Within this reach a station, a node matched only by a post's name, or one sharing a whole name is the same stop listed twice. */
const SAME_NAME_M = 2_000;

export interface PortaboPost { Name?: string; Node: number | string; Post: number; Latitude: number; Longitude: number; Zone?: unknown }
export interface NodePlatform { post: string; lat: number; lon: number }
export interface DukNode extends Point {
    id: string;
    name: string;
    zone_id: string | null;
    platforms: NodePlatform[];
    hasVirtualPost: boolean;
    /** Match keys of every name the node's posts carry. */
    nameKeys: ReadonlySet<string>;
}

/** Match key tolerant of JDF and Portabo spacing, abbreviations, comma-versus-space separators and a `ul.` street prefix. */
export function dukNameKey(name: string): string {
    let key = cisNameKey(name.replace(/(^|,)\s*ul\.\s*/g, '$1'));
    for (const [full, short] of NAME_ABBREVIATIONS) key = key.replaceAll(full, short);
    return key;
}

/**
 * A node's name: its virtual post's, the CIS name JDF uses (real posts may carry a local or older one, `Loučná`),
 * unless only its pier or station carries that name (`Děčín,přístaviště` on the bus stop `Děčín,Tyršova`); then
 * the name most of its bus posts carry.
 */
export function displayName(posts: readonly PortaboPost[]): string {
    const named = posts.filter((p): p is PortaboPost & { Name: string } => Boolean(p.Name?.trim()));
    const busNames = new Set(named.filter(p => p.Post < DUK_POST.FIRST_UNNUMBERED).map(p => p.Name.trim()));
    const otherNames = new Set(named.filter(p => p.Post >= DUK_POST.FIRST_UNNUMBERED && p.Post !== DUK_POST.VIRTUAL).map(p => p.Name.trim()));
    const virtualNames = named.filter(p => p.Post === DUK_POST.VIRTUAL).map(p => p.Name.trim())
        .filter(name => busNames.has(name) || !otherNames.has(name) || busNames.size === 0);
    const official = virtualNames.find(name => busNames.has(name)) ?? virtualNames[0];
    if (official) return official;
    const counts = new Map<string, number>();
    for (const p of named) {
        if (p.Post >= DUK_POST.FIRST_UNNUMBERED) continue;
        counts.set(p.Name.trim(), (counts.get(p.Name.trim()) ?? 0) + 1);
    }
    let best: string | null = null;
    for (const [name, n] of counts) if (best === null || n > counts.get(best)!) best = name;
    return best ?? named[0]?.Name.trim() ?? '';
}

/** A DÚK tariff zone: three digits, 999 being Portabo's placeholder. */
const isDukZone = (zone: string | null) => zone !== null && /^\d{3}$/.test(zone) && zone !== '999';
/** Only rail posts: a station, where a JDF bus does not stop while a bus node shares its name. */
const isRailOnly = (node: DukNode) => node.platforms.length > 0 && node.platforms.every(p => {
    const post = Number(p.post);
    return post >= DUK_POST.FIRST_UNNUMBERED && post < DUK_POST.FERRY_START;
});
/** Whether `key` is the node's own name or a tail of it, not just a name one of its posts carries. */
const isOwnName = (node: DukNode, key: string) => {
    const parts = node.name.split(',');
    return parts.some((_, i) => dukNameKey(parts.slice(i).join(',')) === key);
};
const sharesName = (a: DukNode, b: DukNode) => [...a.nameKeys].some(k => b.nameKeys.has(k));
const postCount = (node: DukNode) => node.platforms.length + (node.hasVirtualPost ? 1 : 0);

/**
 * The candidates matching `key` without the duplicates of one stop: of two nodes on the same spot, or within a
 * village's reach where one is a station, matched by a post's name only or shares a whole name with the other, a
 * node named `key` beats one with only a post of that name, a bus node a
 * station, a node in a DÚK zone one outside, and on the same spot the node of more posts (the one Portabo files
 * the departures under) its bare copy. Different stops of one name are all kept, for the line's geometry to pick.
 */
export function preferredNodes<T extends DukNode>(candidates: readonly T[], key: string): T[] {
    const rank = (node: DukNode) => (isOwnName(node, key) ? 0 : 4) + (isRailOnly(node) ? 2 : 0) + (isDukZone(node.zone_id) ? 0 : 1);
    const isBetter = (o: DukNode, c: DukNode) => {
        if (o === c) return false;
        const d = distanceM(o, c);
        const samePlace = d <= SAME_PLACE_M;
        // Two own-named bus stops of one name tail (`Janov,škola`, `Hamr,škola`) are different stops.
        const isWeak = !isOwnName(c, key) || isRailOnly(c);
        if (!samePlace && !(d <= SAME_NAME_M && (isWeak || sharesName(o, c)))) return false;
        return rank(o) < rank(c) || (samePlace && rank(o) === rank(c) && postCount(o) > postCount(c));
    };
    return candidates.filter(c => !candidates.some(o => isBetter(o, c)));
}
