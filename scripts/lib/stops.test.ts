import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldTwinPlatforms, twinPlatforms, type GtfsStop } from './stops.ts';

const platform = (stop_id: string, extra: Partial<GtfsStop> = {}): GtfsStop => ({
    stop_id, stop_name: 'Náměstí Míru', lat: 49.2254, lon: 17.6648, location_type: 0,
    parent_station: 'S56', platform_code: '1', zone_id: null, ...extra,
});

test('a platform listed again at the same station, spot and code is a twin of the first', () => {
    const primaryOf = twinPlatforms([
        platform('P1'),
        platform('P2'),
        platform('P3', { platform_code: '2' }),
        platform('P4', { lat: 49.2255 }),
        platform('P5', { parent_station: 'S57' }),
    ]);
    assert.deepEqual(Object.fromEntries(primaryOf), { P2: 'P1' });
});

test('a twin\'s routes join its primary\'s and its id becomes an alias', () => {
    const stopRoutes = new Map([['P1', new Set(['r1', 'r2'])], ['P2', new Set(['r2', 'r31'])]]);
    const aliasesOf = foldTwinPlatforms(new Map([['P2', 'P1']]), stopRoutes);
    assert.deepEqual(Object.fromEntries(aliasesOf), { P1: ['P2'] });
    assert.deepEqual([...stopRoutes.get('P1')!], ['r1', 'r2', 'r31']);
});
