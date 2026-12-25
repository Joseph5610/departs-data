import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RouteInfo, StopsFile } from './contract.ts';
import { linkNetworks, nationalNumbers, networkOf, type PlaceOverrides, type RegisterStop } from './places.ts';

const ROUTES: Record<string, RouteInfo> = {
    R: { name: 'R18', type: 'train', route_color: '#000000' },
    B: { name: '900', type: 'bus', route_color: '#000000' },
};
const LAT = 50.06;
/** The position `metres` east of a fixed point. */
const at = (metres: number): [number, number] => [14.44 + metres / (111_195 * Math.cos(LAT * Math.PI / 180)), LAT];

type StationSpec = { id: string; name: string; platforms: Array<[id: string, metres: number, route: string]> };
const network = (slug: string, stations: StationSpec[]) => {
    const file: StopsFile = {
        version: 1,
        stations: stations.map(s => ({ id: s.id, name: s.name, pos: at(s.platforms[0]![1]) })),
        platforms: stations.flatMap(s => s.platforms.map(([id, metres, route]) => ({ id, station: s.id, pos: at(metres), routes: [route] }))),
        entrances: [],
    };
    return networkOf(slug, file, ROUTES);
};
const registered = (id: string, name: string, metres: number, relations = '', parent: string | null = null): RegisterStop =>
    ({ id, name, lon: at(metres)[0], lat: at(metres)[1], relations, parent });

const NO_OVERRIDES: PlaceOverrides = { join: [], apart: [] };
const link = (a: ReturnType<typeof network>, b: ReturnType<typeof network>, register: RegisterStop[] = [], overrides = NO_OVERRIDES) =>
    linkNetworks(a, b, nationalNumbers(register), overrides);

test('a station two networks draw 31 m apart is one, by its national number', () => {
    const register = [
        registered('S1', 'Praha-Vršovice', 10, 'PLC:CZ57276|SR70:572768'),
        registered('S1.P1', 'Praha-Vršovice', 10, 'PID_GTFS:U463Z301', 'S1'),
    ];
    const pid = network('prague', [{ id: 'U463-301', name: 'Praha-Vršovice', platforms: [['U463Z301', 31, 'R']] }]);
    const idzk = network('idzk', [{ id: 'STCZ57276', name: 'P. Vršovice nádr.', platforms: [['VLAK-CZ57276', 0, 'R']] }]);

    assert.deepEqual(link(pid, idzk, register), { networks: ['prague', 'idzk'], stations: [['U463-301', 'STCZ57276']], platforms: [['U463Z301', 'VLAK-CZ57276']] });
});

// Mělník: the bus stop `Mlazice` and the railway stop `Mělník-Mlazice` are 118 m apart.
test('a bus stop and a railway station of one name stay apart', () => {
    const a = network('prague', [{ id: 'A', name: 'Mělník-Mlazice', platforms: [['A1', 0, 'R']] }]);
    const b = network('duk', [{ id: 'B', name: 'Mělník,Mlazice', platforms: [['B1', 100, 'B']] }]);

    assert.equal(link(a, b), null);
});

test('stops the register numbers apart are not one, however close', () => {
    const register = [registered('S1', 'Chaty', 0), registered('S2', 'Dolní obec', 5)];
    const a = network('duk', [{ id: 'A', name: 'Chaty', platforms: [['A1', 0, 'B']] }]);
    const b = network('jihlava', [{ id: 'B', name: 'Dolní obec', platforms: [['B1', 5, 'B']] }]);

    assert.equal(link(a, b, register), null);
});

test('without national numbers a station pairs with the nearest namesake only', () => {
    const a = network('prague', [{ id: 'A', name: 'Mělník,autobusové nádraží', platforms: [['A1', 0, 'B']] }]);
    const b = network('duk', [
        { id: 'far', name: 'Mělník,aut.nádr.', platforms: [['F1', 120, 'B']] },
        { id: 'near', name: 'Mělník,aut.nádr.', platforms: [['N1', 40, 'B']] },
    ]);

    assert.deepEqual(link(a, b)?.stations, [['A', 'near']]);
});

test('platforms pair one to one, and those across the road are left alone where it is not clear which is meant', () => {
    const a = network('prague', [{ id: 'A', name: 'Náves', platforms: [['A1', 0, 'B'], ['A2', 40, 'B']] }]);
    const clear = network('duk', [{ id: 'B', name: 'Náves', platforms: [['B1', 3, 'B'], ['B2', 44, 'B']] }]);
    const unclear = network('duk', [{ id: 'B', name: 'Náves', platforms: [['B1', 20, 'B']] }]);

    assert.deepEqual(link(a, clear)?.platforms, [['A1', 'B1'], ['A2', 'B2']]);
    assert.deepEqual(link(a, unclear)?.platforms, []);
});

test('a second platform on the same spot is listed after the best pair', () => {
    const a = network('prague', [{ id: 'A', name: 'Náves', platforms: [['A1', 0, 'B']] }]);
    const b = network('duk', [{ id: 'B', name: 'Náves', platforms: [['B1', 6, 'B'], ['B2', 1, 'B']] }]);

    assert.deepEqual(link(a, b)?.platforms, [['A1', 'B2'], ['A1', 'B1']]);
});

test('hand-set pairs win over the data', () => {
    const a = network('prague', [{ id: 'A', name: 'Zlonice', platforms: [['A1', 0, 'B']] }]);
    const b = network('duk', [{ id: 'B', name: 'Zlonice', platforms: [['B1', 0, 'B']] }, { id: 'C', name: 'Jinde', platforms: [['C1', 90, 'B']] }]);
    const overrides: PlaceOverrides = { join: [['prague:A', 'duk:C']], apart: [['duk:B', 'prague:A']] };

    assert.deepEqual(link(a, b, [], overrides)?.stations, [['A', 'C']]);
});
