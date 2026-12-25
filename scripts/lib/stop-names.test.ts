import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSameStopName } from './stop-names.ts';

test('names abbreviated differently, or without the town, are the same', () => {
    assert.ok(isSameStopName('Praha hlavní nádraží', 'Praha hl. n.'));
    assert.ok(isSameStopName('Roudnice nad Labem,železniční stanice', 'Roudnice n.L.,žel.st.'));
    assert.ok(isSameStopName('Letňany', 'Praha,Letňany'));
});

test('numbered stops, and stops of one town, are different', () => {
    assert.ok(!isSameStopName('Stochov,Slovanka I', 'Stochov,Slovanka II'));
    assert.ok(!isSameStopName('Kladno,Na Kopci', 'Kladno,náměstí'));
    assert.ok(!isSameStopName('Janov,škola', 'Hamr,škola'));
});
