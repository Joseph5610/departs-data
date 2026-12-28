import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TripStop } from './contract.ts';
import { buildTripBuckets } from './trip-buckets.ts';

const call = (stop_id: string, arrival_time: string, departure_time: string, rest: Partial<TripStop> = {}): TripStop =>
    ({ stop_id, name: `Stop ${stop_id}`, arrival_time, departure_time, lat: 49.1, lon: 16.6, zone_id: '100', is_request_stop: false, ...rest });

const DAYS = ['20261019', '20261020'];

describe('buildTripBuckets', () => {
    // The same file is read in departs-app `functions/_feeds/gtfs/tripStops.test.ts`: change both together.
    it('packs a trip\'s calls, with its window, days and route', () => {
        const [file] = buildTripBuckets(new Map([['t1', [
            call('A', '08:00:00', '08:00:00'),
            call('B', '08:02:30', '08:03:00', { lat: undefined, lon: undefined, zone_id: null, is_request_stop: true, connections: [['t2', 'L2', 'Lesná', '08:05:00', 60, 120]] }),
            call('A', '08:10:00', '08:10:00', { continues_as: ['t3', 'L3', '3', 'Bystrc', '08:15:00'] }),
        ]]]), { days: DAYS, trips: { t1: [480, 490, 0b11], t2: [485, 500, 0b10] } }, { t1: 'L1' }).values();
        assert.deepEqual(file, {
            days: DAYS,
            stops: [['A', 'Stop A', '100', 16.6, 49.1], ['B', 'Stop B', null]],
            trips: { t1: '[480,490,3,"L1",[0,480,0,1,2.5,0.5,0,7,0],[1],{"1":{"connections":[["t2","L2","Lesná","08:05:00",60,120,2]]},"2":{"continues_as":["t3","L3","3","Bystrc","08:15:00"]}}]' },
        });
    });

    it('leaves out request stops and extras a trip has none of', () => {
        const [file] = buildTripBuckets(new Map([['t1', [call('A', '08:00:00', '08:00:00')]]]), { days: DAYS, trips: { t1: [480, 480, 1] } }, {}).values();
        assert.equal(file!.trips.t1, '[480,480,1,"",[0,480,0]]');
    });
});
