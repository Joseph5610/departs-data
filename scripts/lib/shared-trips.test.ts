import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rememberTrips, sharedPlatforms } from './shared-trips.ts';

const NOW = Date.parse('2026-12-25T10:41:00Z');

test('a line leaving both networks at one minute leaves from one platform', () => {
    const pid = [{ platform: 'A', line: '389', minute: 936 }, { platform: 'B', line: '389', minute: 986 }, { platform: 'A', line: '342', minute: 977 }];
    const duk = [{ platform: '2', line: '389', minute: 936 }, { platform: '1', line: '389', minute: 986 }];

    assert.deepEqual(sharedPlatforms(pid, duk), [['A', '2'], ['B', '1']]);
});

test('a line leaving two platforms at one minute proves nothing', () => {
    const pid = [{ platform: 'A', line: '389', minute: 936 }, { platform: 'B', line: '389', minute: 936 }];

    assert.deepEqual(sharedPlatforms(pid, [{ platform: '2', line: '389', minute: 936 }]), []);
});

test('trips seen before are kept while a build sees none, and forgotten after 30 days', () => {
    assert.deepEqual(rememberTrips([['A', '2', 4, '2026-12-01'], ['B', '1', 9, '2026-11-01']], [], NOW), [['A', '2', 4, '2026-12-01']]);
});

test('trips seen again add up under the day of the build', () => {
    assert.deepEqual(rememberTrips([['A', '2', 4, '2026-12-01']], [['A', '2'], ['A', '2'], ['B', '1']], NOW), [['A', '2', 6, '2026-12-25'], ['B', '1', 1, '2026-12-25']]);
});
