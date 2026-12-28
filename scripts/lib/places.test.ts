import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RouteInfo, StopsFile } from './contract.ts';
import { coverageCell } from './coverage.ts';
import { coveredCells, nationalNumbers, networkOf, pairStations, placeLinks, type PlaceOverrides, type RegisterStop } from './places.ts';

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
const link = (a: ReturnType<typeof network>, b: ReturnType<typeof network>, { register = [], overrides = NO_OVERRIDES, trips = [] }: { register?: RegisterStop[]; overrides?: PlaceOverrides; trips?: Array<[string, string, number]> } = {}) =>
    placeLinks([a.slug, b.slug], pairStations(a, b, nationalNumbers(register), overrides), trips.map(([p, q, count]) => [p, q, count, '2026-12-25']));

test('a station two networks draw 31 m apart is one, by its national number', () => {
    const register = [
        registered('S1', 'Praha-Vršovice', 10, 'PLC:CZ57276|SR70:572768'),
        registered('S1.P1', 'Praha-Vršovice', 10, 'PID_GTFS:U463Z301', 'S1'),
    ];
    const pid = network('prague', [{ id: 'U463-301', name: 'Praha-Vršovice', platforms: [['U463Z301', 31, 'R']] }]);
    const idzk = network('idzk', [{ id: 'STCZ57276', name: 'P. Vršovice nádr.', platforms: [['VLAK-CZ57276', 0, 'R']] }]);

    assert.deepEqual(link(pid, idzk, { register }), { networks: ['prague', 'idzk'], stations: [['U463-301', 'STCZ57276']], platforms: [['U463Z301', 'VLAK-CZ57276']] });
});

// Mělník: the bus stop `Mlazice` and the railway stop `Mělník-Mlazice` are 118 m apart.
test('a bus stop and a railway station of one name stay apart', () => {
    const a = network('prague', [{ id: 'A', name: 'Mělník-Mlazice', platforms: [['A1', 0, 'R']] }]);
    const b = network('duk', [{ id: 'B', name: 'Mělník,Mlazice', platforms: [['B1', 100, 'B']] }]);

    assert.deepEqual(link(a, b).stations, []);
});

test('stops the register numbers apart are not one, however close', () => {
    const register = [registered('S1', 'Chaty', 0), registered('S2', 'Dolní obec', 5)];
    const a = network('duk', [{ id: 'A', name: 'Chaty', platforms: [['A1', 0, 'B']] }]);
    const b = network('jihlava', [{ id: 'B', name: 'Dolní obec', platforms: [['B1', 5, 'B']] }]);

    assert.deepEqual(link(a, b, { register }).stations, []);
});

test('without national numbers a station pairs with the nearest namesake only', () => {
    const a = network('prague', [{ id: 'A', name: 'Mělník,autobusové nádraží', platforms: [['A1', 0, 'B']] }]);
    const b = network('duk', [
        { id: 'far', name: 'Mělník,aut.nádr.', platforms: [['F1', 120, 'B']] },
        { id: 'near', name: 'Mělník,aut.nádr.', platforms: [['N1', 40, 'B']] },
    ]);

    assert.deepEqual(link(a, b).stations, [['A', 'near']]);
});

test('platforms pair one to one, and those across the road are left alone where it is not clear which is meant', () => {
    const a = network('prague', [{ id: 'A', name: 'Náves', platforms: [['A1', 0, 'B'], ['A2', 40, 'B']] }]);
    const clear = network('duk', [{ id: 'B', name: 'Náves', platforms: [['B1', 3, 'B'], ['B2', 44, 'B']] }]);
    const unclear = network('duk', [{ id: 'B', name: 'Náves', platforms: [['B1', 20, 'B']] }]);

    assert.deepEqual(link(a, clear).platforms, [['A1', 'B1'], ['A2', 'B2']]);
    assert.deepEqual(link(a, unclear).platforms, []);
});

test('a second platform on the same spot is listed after the best pair', () => {
    const a = network('prague', [{ id: 'A', name: 'Náves', platforms: [['A1', 0, 'B']] }]);
    const b = network('duk', [{ id: 'B', name: 'Náves', platforms: [['B1', 6, 'B'], ['B2', 1, 'B']] }]);

    assert.deepEqual(link(a, b).platforms, [['A1', 'B2'], ['A1', 'B1']]);
});

test('hand-set pairs win over the data', () => {
    const a = network('prague', [{ id: 'A', name: 'Zlonice', platforms: [['A1', 0, 'B']] }]);
    const b = network('duk', [{ id: 'B', name: 'Zlonice', platforms: [['B1', 0, 'B']] }, { id: 'C', name: 'Jinde', platforms: [['C1', 90, 'B']] }]);
    const overrides: PlaceOverrides = { join: [['prague:A', 'duk:C']], apart: [['duk:B', 'prague:A']] };

    assert.deepEqual(link(a, b, { overrides }).stations, [['A', 'C']]);
});

// Jemníky,křiž.Knovíz: PID draws its two platforms across the road, DÚK its own along it, so its 2 is the nearest to both.
test('platforms sharing trips are one, whatever their distance', () => {
    const a = network('prague', [{ id: 'A', name: 'Jemníky', platforms: [['A1', 0, 'B'], ['A2', 16, 'B']] }]);
    const b = network('duk', [{ id: 'B', name: 'Jemníky', platforms: [['B1', 45, 'B'], ['B2', 7, 'B']] }]);

    assert.deepEqual(link(a, b, { trips: [['A1', 'B1', 1], ['A2', 'B2', 2]] }).platforms, [['A1', 'B1'], ['A2', 'B2']]);
});

test('without shared trips a platform nearly as close to two others is paired with neither', () => {
    const a = network('prague', [{ id: 'A', name: 'Jemníky', platforms: [['A1', 0, 'B'], ['A2', 16, 'B']] }]);
    const b = network('duk', [{ id: 'B', name: 'Jemníky', platforms: [['B1', 45, 'B'], ['B2', 7, 'B']] }]);

    assert.deepEqual(link(a, b).platforms, []);
});

test('one platform for both directions pairs with each of the other network\'s that it shares trips with', () => {
    const a = network('brno', [{ id: 'A', name: 'Podivín', platforms: [['A1', 0, 'R'], ['A2', 50, 'R']] }]);
    const b = network('idzk', [{ id: 'B', name: 'Podivín', platforms: [['B1', 20, 'R']] }]);

    assert.deepEqual(link(a, b, { trips: [['A1', 'B1', 7], ['A2', 'B1', 7]] }).platforms, [['A1', 'B1'], ['A2', 'B1']]);
});

test('a pair seen far less than its rival is a slip of the feed', () => {
    const a = network('prague', [{ id: 'A', name: 'Náves', platforms: [['A1', 0, 'B'], ['A2', 20, 'B']] }]);
    const b = network('duk', [{ id: 'B', name: 'Náves', platforms: [['B1', 0, 'B'], ['B2', 20, 'B']] }]);

    assert.deepEqual(link(a, b, { trips: [['A1', 'B1', 5], ['A1', 'B2', 1], ['A2', 'B2', 5]] }).platforms, [['A1', 'B1'], ['A2', 'B2']]);
});

test('a cell is covered where the other network has all its stops, for platforms only without entrances', () => {
    const CELL_M = 4_000;
    const file: StopsFile = {
        version: 1,
        stations: [{ id: 'shared', name: 'A', pos: at(0) }, { id: 'half', name: 'B', pos: at(CELL_M) }, { id: 'own', name: 'C', pos: at(2 * CELL_M) }],
        platforms: [
            { id: 'shared1', station: 'shared', pos: at(0), routes: ['B'] },
            { id: 'half1', station: 'half', pos: at(CELL_M), routes: ['B'] },
            { id: 'half2', station: 'half', pos: at(CELL_M), routes: ['B'] },
            { id: 'own1', station: 'own', pos: at(2 * CELL_M), routes: ['B'] },
        ],
        entrances: [],
    };
    const ids = { stations: ['shared', 'half'], platforms: ['shared1', 'half1'] };
    const [first, second] = [coverageCell(...at(0)), coverageCell(...at(CELL_M))];

    assert.deepEqual(coveredCells(networkOf('duk', file, ROUTES), ids), { stations: { [first]: 1, [second]: 2 }, platforms: { [first]: 1 } });
    const withEntrance = { ...file, entrances: [{ id: 'E1', station: 'shared', name: '1', pos: at(0) }] };
    assert.deepEqual(coveredCells(networkOf('duk', withEntrance, ROUTES), ids), { stations: { [first]: 1, [second]: 2 }, platforms: {} });
});
