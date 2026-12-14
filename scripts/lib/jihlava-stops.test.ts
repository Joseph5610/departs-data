import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callPlatform, elpPlatformCodes, elpStationIds, elpStations, stationLines, stationNamed, type ElpStopRow } from './jihlava-stops.ts';

/** A platform row `metres` east of a fixed point. */
const row = (elpId: number | null, elpPost: number | null, name: string, metres = 0, direction = 'Masarykovo náměstí', lines = 'A'): ElpStopRow =>
    ({ elpId, elpPost, name, direction, lines, lat: 49.4, lon: 15.59 + metres / 72_400 });

test('one station per ELP stop, a platform listed twice once', () => {
    const stations = elpStations([row(17, 1, 'Březinova'), row(17, 2, 'Březinova', 50), row(17, 2, 'Březinova', 50)]);
    assert.deepEqual(stations.map(s => [s.id, s.platforms.map(p => p.id)]), [['17', ['17-1', '17-2']]]);
});

test('a row without an ELP id is a platform of the ELP stop it names beside it, else a stop of its own', () => {
    const stations = elpStations([row(5, 1, 'Hlavní nádraží'), row(null, null, 'Hlavní nádraží - konečná', 80), row(null, null, 'Na Stráni', 2000), row(null, null, 'Na Stráni', 2030)]);
    assert.deepEqual(stations.map(s => [s.id, s.name, s.platforms.map(p => p.id)]), [['5', 'Hlavní nádraží', ['5-1']], ['n-nastrani', 'Na Stráni', ['n-nastrani-1', 'n-nastrani-2']]]);
});

test('a terminus listed as an arrival stop and a departing one is one station under its plain name', () => {
    const stations = elpStations([
        row(2, 1, 'Dopravní podnik'),
        row(1, 1, 'Dopravní podnik', 60, 'konečná'),
        row(139, null, 'NC Aventin'),
        row(139, null, 'NC AVENTIN - konečná', 30),
    ]);
    assert.deepEqual(stations.map(s => [s.id, s.name, s.platforms.map(p => p.id)]), [['2', 'Dopravní podnik', ['2-1', '1-1']], ['139', 'NC Aventin', ['139-0']]]);
    assert.deepEqual(elpStationIds(stations), { 1: '2', 2: '2', 139: '139' });
});

test('a JDF name matches a station by its own name, a tail of it, or as a tail of the station\'s', () => {
    const stations = elpStations([row(17, 1, 'Březinova'), row(61, 1, 'Březinova,konečná', 30), row(45, 1, 'Rantířovská', 900), row(44, 1, 'Horní Kosov,Za Prachárnou', 1200)]);
    assert.equal(stationNamed('Březinova', stations)?.id, '17');
    assert.equal(stationNamed('Březinova konečná', stations)?.id, '61');
    assert.equal(stationNamed('Horní Kosov,Rantířovská', stations)?.id, '45');
    assert.equal(stationNamed('Za Prachárnou', stations)?.id, '44');
    assert.equal(stationNamed('U Soudu', stations), null);
});

test('a call boards at the platform heading where the trip goes next, else one its line stops at', () => {
    const stations = elpStations([
        row(10, 1, 'Tylova', 0, 'Masarykovo náměstí', 'A B'),
        row(10, 2, 'Tylova', 30, 'Dopravní podnik', 'A B 4'),
        row(10, 3, 'Tylova', 60, 'Hruškové Dvory', '4'),
        row(10, 4, 'Tylova - konečná', 90, 'konečná', 'A'),
        row(20, 1, 'Masarykovo náměstí', 3000),
        row(30, 1, 'Dopravní podnik', 6000),
    ]);
    const tylova = stations.find(s => s.id === '10')!;
    assert.equal(callPlatform(tylova, 'A', new Set(['20']), null).id, '10-1');
    assert.equal(callPlatform(tylova, 'A', new Set(['30']), null).id, '10-2');
    assert.equal(callPlatform(tylova, '4', new Set(['99']), null).id, '10-2');
    assert.equal(callPlatform(tylova, 'A', new Set(), null).id, '10-4');
});

test('a platform\'s code is its ELP post, unless another platform of its station shares it', () => {
    const stations = elpStations([
        row(17, 1, 'Březinova'), row(17, 2, 'Březinova', 50), row(2, 1, 'Dopravní podnik', 3000),
        row(1, 1, 'Dopravní podnik', 3060, 'konečná'), row(139, null, 'NC Aventin', 6000),
    ]);
    assert.deepEqual([...elpPlatformCodes(stations)], [['17-1', '1'], ['17-2', '2']]);
});

test('the lines DPMJ runs are those any platform lists, notes in brackets split off', () => {
    const lines = stationLines(elpStations([row(17, 1, 'Březinova', 0, 'Masarykovo náměstí', 'D (G pouze o víkendu) 7'), row(18, 1, 'Na Stráni', 2000, 'Masarykovo náměstí', 'A, š2')]));
    assert.ok(['D', 'G', '7', 'A', 'Š2'].every(line => lines.has(line)));
    assert.equal(lines.has('T'), false);
});
