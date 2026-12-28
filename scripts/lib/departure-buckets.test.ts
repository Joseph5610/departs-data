import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { StopDeparture } from './contract.ts';
import { bucketDepartures, buildDepartureBuckets } from './departure-buckets.ts';
import type { ServiceDay } from './time.ts';

const MON: ServiceDay = { str: '20261019', midnight: Date.parse('2026-10-18T22:00:00Z'), weekday: 1, isHoliday: false };
const TUE: ServiceDay = { str: '20261020', midnight: Date.parse('2026-10-19T22:00:00Z'), weekday: 2, isHoliday: false };

const departure = (tripId: string, minute: number, rest: Partial<StopDeparture> = {}): StopDeparture =>
    ({ tripId, routeId: 'L1', headsign: 'Centrum', offsetMs: minute * 60_000, dayFlags: 0b11, wheelchair: 0, isRequestStop: false, ...rest });

/** The one file of a station `U1` with platforms `A` and `B`. */
const bucketOfA = (departures: StopDeparture[]) => [...buildDepartureBuckets(new Map([['A', departures]]), { U1: ['A', 'B'] }, [MON, TUE]).values()];

describe('buildDepartureBuckets', () => {
    // The same file is read in departs-app `functions/_feeds/gtfs/departureRows.test.ts`: change both together.
    it('writes a stop\'s departures in time order into its station\'s bucket', () => {
        const [file, ...others] = bucketOfA([
            departure('t2', 1450.5, { routeId: 'L2', headsign: 'Nádraží', dayFlags: 0b01, wheelchair: 1, isRequestStop: true }),
            departure('t1', 480, { extras: { feeders: [['f', 'L2', 475 * 60_000, 60, 120]], continues: ['t9', 'L3', '3', 'Lesná', '08:30:00'] } }),
        ]);
        assert.deepEqual(others, []);
        assert.deepEqual(file, {
            days: [MON.midnight, TUE.midnight],
            routes: ['L1', 'L2'],
            headsigns: ['Centrum', 'Nádraží'],
            stations: { U1: ['A', 'B'] },
            stops: { A: '["t1,t2",[0,0,480,3,0,1,1,1450.5,1,3],{"0":{"feeders":[["f",1,475,60,120]],"continues":["t9","L3","3","Lesná","08:30:00"]}}]' },
        });
    });

    it('refuses a trip id its rows could not be split by', () => {
        assert.throws(() => bucketOfA([departure('a,b', 1)]), /separator/);
    });
});

describe('bucketDepartures', () => {
    it('gives each departure on every day it runs, to the second', () => {
        const [file] = bucketOfA([departure('t1', 480 + 20 / 60), departure('t2', 1450, { dayFlags: 0b10 })]);
        assert.deepEqual([...bucketDepartures(file!)], [
            { stopId: 'A', routeId: 'L1', atMs: MON.midnight + 28_820_000 },
            { stopId: 'A', routeId: 'L1', atMs: TUE.midnight + 28_820_000 },
            { stopId: 'A', routeId: 'L1', atMs: TUE.midnight + 87_000_000 },
        ]);
    });
});
