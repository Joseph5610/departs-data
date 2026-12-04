import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachStations, type StationMergeRules } from './station-merge.ts';
import { cisNameKey, cisSameStop, cisStopName } from './cis-names.ts';

const RULES: StationMergeRules = { radiusM: 150, coincidentM: 10, sameName: cisSameStop };

test('empty CIS name parts are dropped', () => {
    assert.equal(cisStopName('Zlín,,aut.nádr.'), 'Zlín,aut.nádr.');
    assert.equal(cisStopName('Babice'), 'Babice');
    assert.equal(cisStopName('Otrokovice, Kvítkovice ,Zlínská'), 'Otrokovice,Kvítkovice,Zlínská');
});

test('name keys ignore commas, dots, spacing and diacritics', () => {
    assert.equal(cisNameKey('Kroměříž,,Milíčovo nám.'), cisNameKey('Kroměříž,Milíčovo nám'));
});

test('a city line name without its town names the same stop', () => {
    assert.ok(cisSameStop('Kudlov,Výhledy', 'Zlín,,Kudlov,Výhledy'));
    assert.ok(cisSameStop('Zlín,,Divadlo', 'Divadlo'));
    assert.ok(cisSameStop('U mlýna', 'Zlín-U mlýna'));
    assert.ok(!cisSameStop('Kroměříž,Bělidla', 'Kroměříž,,Tovačovského'));
    assert.ok(!cisSameStop('Zlín,střed', 'Zlín,,aut.nádr.'));
});

test('a city station joins the regional namesake beside it', () => {
    const hosts = [{ id: 'ST1', name: 'Zlín,,Divadlo', lat: 49.2, lon: 17.6 }];
    const hostOf = attachStations(hosts, [
        { id: 'mhd_st_1', name: 'Divadlo', lat: 49.2005, lon: 17.6 },
        { id: 'mhd_st_2', name: 'Dlouhá', lat: 49.2005, lon: 17.6 },
    ], RULES);
    assert.deepEqual(Object.fromEntries(hostOf), { mhd_st_1: 'ST1' });
});

test('a namesake is preferred over a nearer station of another name', () => {
    const hosts = [
        { id: 'ST1', name: 'Vsetín,,aut.nádr.', lat: 49.3, lon: 17.9 },
        { id: 'ST2', name: 'Vsetín,,dopravní terminál', lat: 49.3005, lon: 17.9 },
    ];
    const hostOf = attachStations(hosts, [{ id: 'mhd_st_1', name: 'Vsetín,dopravní terminál', lat: 49.3, lon: 17.9 }], RULES);
    assert.equal(hostOf.get('mhd_st_1'), 'ST2');
});

test('a city station at the same spot joins whatever the names', () => {
    const hosts = [{ id: 'ST1', name: 'Valašské Meziříčí,,Jednota', lat: 49.47, lon: 17.97 }];
    const hostOf = attachStations(hosts, [{ id: 'mhd_st_1', name: 'Valašské Meziříčí,Hranická', lat: 49.47, lon: 17.97 }], RULES);
    assert.equal(hostOf.get('mhd_st_1'), 'ST1');
});

test('a namesake further away than the radius stays apart', () => {
    const hosts = [{ id: 'ST1', name: 'Divadlo', lat: 49.2, lon: 17.6 }];
    assert.equal(attachStations(hosts, [{ id: 'mhd_st_1', name: 'Divadlo', lat: 49.21, lon: 17.6 }], RULES).size, 0);
});
