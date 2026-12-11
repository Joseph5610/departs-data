import { test } from 'node:test';
import assert from 'node:assert/strict';
import { displayName, dukNameKey, preferredNodes, type DukNode, type PortaboPost } from './duk-stops.ts';

const post = (Post: number, Name: string): PortaboPost => ({ Node: 1, Post, Name, Latitude: 50.6, Longitude: 14 });

/** A node at `metres` east of a fixed point, its posts named as given. */
const node = (id: string, metres: number, posts: [number, string][], zone: string | null = '101'): DukNode => ({
    id,
    name: displayName(posts.map(([p, name]) => post(p, name))),
    lat: 50.6,
    lon: 14 + metres / 70_700,
    zone_id: zone,
    platforms: posts.filter(([p]) => p !== 999).map(([p]) => ({ post: String(p), lat: 50.6, lon: 14 })),
    hasVirtualPost: posts.some(([p]) => p === 999),
    nameKeys: new Set(posts.map(([, name]) => dukNameKey(name))),
});
const ids = (nodes: DukNode[]) => nodes.map(n => n.id);

test('a node is named after its bus posts, not a pier or station sharing its node', () => {
    assert.equal(displayName([post(1, 'Děčín,Tyršova'), post(2, 'Děčín,Tyršova'), post(201, 'Děčín,přístaviště'), post(999, 'Děčín,přístaviště')]), 'Děčín,Tyršova');
    assert.equal(displayName([post(92, 'Leština'), post(101, 'Leština (žst)')]), 'Leština');
});

test('a node keeps the CIS name of its virtual post over its posts\' local or older one', () => {
    assert.equal(displayName([post(1, 'Ústí n.L.,Gogolova'), post(2, 'Ústí n.L.,Gogolova'), post(999, 'Trmice,Gogolova')]), 'Trmice,Gogolova');
    assert.equal(displayName([post(1, 'Loučná'), post(999, 'Lom,Loučná,K.H.Máchy')]), 'Lom,Loučná,K.H.Máchy');
    assert.equal(displayName([post(1, 'Ústí n.L.,hl.nádr.'), post(201, 'Ústí n.L.,přístaviště Centrum'), post(999, 'Ústí n.L.,přístaviště Centrum'), post(999, 'Ústí n.L.,hl.nádr.')]), 'Ústí n.L.,hl.nádr.');
});

test('a street written with ul. matches the bare street name', () => {
    assert.equal(dukNameKey('ul.28.října'), dukNameKey('Děčín,28.října').slice('decin'.length));
    assert.equal(dukNameKey('Mojžíř sídliště'), dukNameKey('Mojžíř,sídl.'));
});

test('a bus stop beats the same-named railway station beside it', () => {
    const bus = node('809', 0, [[1, 'Leština'], [2, 'Leština']], '152');
    const station = node('2392', 185, [[92, 'Leština'], [101, 'Leština (žst)']], '152');
    assert.deepEqual(ids(preferredNodes([station, bus], dukNameKey('Leština'))), ['809']);
});

test('a node named after the stop beats one with only a post of that name', () => {
    const village = node('1214', 0, [[1, 'Peruc'], [2, 'Peruc'], [999, 'Peruc']], '871');
    const station = node('1213', 657, [[1, 'Peruc,žel.st.'], [92, 'Peruc'], [999, 'Peruc,žel.st.']], '871');
    assert.deepEqual(ids(preferredNodes([station, village], dukNameKey('Peruc'))), ['1214']);
});

test('an original node beats its zone-less copy on the same spot', () => {
    const original = node('1862', 0, [[1, 'Velké Březno,škola'], [2, 'Velké Březno,škola']], '151');
    const copy = node('138644', 0, [[1, 'Velké Březno,škola'], [2, 'Velké Březno,škola']], null);
    assert.deepEqual(ids(preferredNodes([copy, original], dukNameKey('Velké Březno,škola'))), ['1862']);
});

test('of one stop listed twice on the same spot, the node of more posts wins', () => {
    const live = node('2731', 0, [[1, 'Trmice,Zámecká'], [2, 'Trmice,Zámecká'], [999, 'Trmice,Zámecká']]);
    const bare = node('12150', 44, [[1, 'Ústí n.L.,Zámecká'], [2, 'Ústí n.L.,Zámecká']]);
    assert.deepEqual(ids(preferredNodes([bare, live], dukNameKey('Zámecká'))), ['2731']);
});

test('different stops sharing a name tail are all kept for the line to pick', () => {
    const janov = node('152678', 0, [[1, 'Litvínov,Janov,škola'], [2, 'Litvínov,Janov,škola']], null);
    const hamr = node('347', 1_488, [[1, 'Litvínov,Hamr,škola'], [2, 'Litvínov,Hamr,škola'], [3, 'Litvínov,Hamr,škola']]);
    assert.deepEqual(ids(preferredNodes([janov, hamr], dukNameKey('škola'))), ['152678', '347']);
});

test('same-named stops in different villages are all kept', () => {
    const a = node('1904', 0, [[1, 'Vilémov'], [2, 'Vilémov']], '561');
    const b = node('1905', 9_000, [[1, 'Vilémov'], [2, 'Vilémov']], '394');
    assert.deepEqual(ids(preferredNodes([a, b], dukNameKey('Vilémov'))), ['1904', '1905']);
});

test('a ferry landing is not mistaken for a railway station', () => {
    const pier = node('2964', 0, [[201, 'Terezín,přístaviště']], '763');
    const bus = node('9999', 100, [[1, 'Terezín,přístaviště']], '763');
    assert.deepEqual(ids(preferredNodes([pier, bus], dukNameKey('Terezín,přístaviště'))), ['2964', '9999']);
});

test('a town-less city stop name goes to the bus node, not the halt down the road', () => {
    const bus = node('1559', 0, [[1, 'Teplice,Prosetice'], [2, 'Teplice,Prosetice']], '111');
    const halt = node('1558', 700, [[1, 'Teplice,Prosetice,žel.zast.'], [92, 'Prosetice']], '111');
    assert.deepEqual(ids(preferredNodes([halt, bus], dukNameKey('Prosetice'))), ['1559']);
});
