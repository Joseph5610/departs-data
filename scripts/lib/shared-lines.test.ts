import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RouteInfo } from './contract.ts';
import type { Network, StationPair, StationPoint } from './places.ts';
import { lineNameKey, nationalLines, sharedLines, type RegisterLine, type StationTimes } from './shared-lines.ts';

type Lines = Record<string, [name: string, type: RouteInfo['type']]>;

/** A network with one station, where all its lines but the `elsewhere` ones stop. */
const network = (slug: string, lines: Lines, elsewhere: Lines = {}): Network => {
    const routes = Object.fromEntries(Object.entries({ ...lines, ...elsewhere }).map(([id, [name, type]]): [string, RouteInfo] => [id, { name, type, route_color: '#000000' }]));
    const station: StationPoint = { id: 'S', name: 'Náves', lon: 14, lat: 50, platforms: [], modes: new Set(), routes: new Set(Object.keys(lines)) };
    return { slug, stations: [station], routes, entrances: [], cells: {} };
};
/** Every line leaves the station at `minute`. */
const timesOf = ({ stations: [station], routes }: Network, minute: number): StationTimes =>
    new Map([[station!.id, new Map([...station!.routes].map(id => [lineNameKey(routes[id]!.type, routes[id]!.name), new Set([minute])]))]]);
const shared = (a: Network, b: Network, register: RegisterLine[] = [], minuteB = 10) => {
    const linesOf = nationalLines(register);
    const pair: StationPair = [a.stations[0]!, b.stations[0]!];
    return sharedLines([pair], [linesOf(a), timesOf(a, 10)], [linesOf(b), timesOf(b, minuteB)]);
};

test('a bus line is one by its national number, which the register gives for a network that uses its own ids', () => {
    const register = [{ relations: 'CISJR:100369|PID:L369' }];
    assert.deepEqual(shared(network('prague', { L369: ['369', 'bus'] }), network('duk', { 100369: ['369', 'bus'] }), register), [['bus', '369', '369']]);
});

test('two towns\' buses of one number are two lines', () => {
    const register = [{ relations: 'CISJR:100401|PID:L401' }];
    assert.deepEqual(shared(network('prague', { L401: ['401', 'bus'] }), network('duk', { 582401: ['401', 'bus'] }), register), []);
});

test('a bus line the register does not know is not guessed by its name', () => {
    assert.deepEqual(shared(network('prague', { L369: ['369', 'bus'] }), network('duk', { 100369: ['369', 'bus'] })), []);
});

test('a train line is one by its name at a shared station', () => {
    assert.deepEqual(shared(network('prague', { L1118: ['R18', 'train'] }), network('idzk', { 'VLAK-LK18': ['R18', 'train'] })), [['train', 'R18', 'R18']]);
});

test('train lines of one name that share no station are not one', () => {
    assert.deepEqual(shared(network('brno', { L146: ['S6', 'train'] }), network('idzk', {}, { 'VLAK-LK8006': ['S6', 'train'] })), []);
});

test('a train line only one network prefixes its own way goes by its number, beside the line of its name', () => {
    const brno = network('brno', { L110: ['S5', 'train'] });
    const idzk = network('idzk', { 'VLAK-LK7205': ['S5', 'train'], 'VLAK-LK7250': ['Sp5', 'train'] });
    assert.deepEqual(shared(brno, idzk), [['train', 'S5', 'S5'], ['train', 'S5', 'Sp5']]);
});

test('names both networks use, and long-distance trains, are never joined by number', () => {
    const lines: Lines = { 1: ['S4', 'train'], 2: ['U4', 'train'] };
    assert.deepEqual(shared(network('prague', lines), network('duk', lines)), [['train', 'S4', 'S4'], ['train', 'U4', 'U4']]);
    assert.deepEqual(shared(network('prague', { 1: ['S2', 'train'] }), network('idzk', { 1: ['Ex2', 'train'] })), []);
});

test('a line the two networks never leave a shared station with at one minute is left out', () => {
    const [prague, duk] = [network('prague', { L1254: ['U54', 'train'] }), network('duk', { U54: ['U54', 'train'] })];
    assert.deepEqual(shared(prague, duk, [], 11), []);
});
