import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { acrossMidnight, railLineName, railTripId, trainTrips, type TrainRun } from './rail.ts';
import type { ServiceDay } from './time.ts';

const day = (str: string, midnight: number): ServiceDay => ({ str, midnight, weekday: 4, isHoliday: false });
const MON = day('20261123', 1);
const TUE = day('20261124', 2);

const run = (numbers: string[], dates: ServiceDay[], times: [string, number][]): TrainRun => ({
    numbers,
    dates,
    calls: times.map(([stationId, at]) => ({ stationId, arrival: at, departure: at })),
});

describe('railTripId', () => {
    it('puts the train numbers where a CIS JŘ trip id has its spoj', () => {
        assert.equal(railTripId(['6414'], 1), '6414-rail-1');
        assert.equal(railTripId(['6414', '16414'], 2), '6414_16414-rail-2');
    });
});

describe('acrossMidnight', () => {
    const call = (arrival: number, departure: number) => ({ arrival, departure });

    // Spojenka's U1 6842: `23:57`, `24:02/24:03`, then `24:24:00/00:24:00` at the terminus.
    it('puts a call back at 00:00 on the next day', () => {
        assert.deepEqual(acrossMidnight([call(1437, 1437), call(1442, 1443), call(1464, 24)]), [call(1437, 1437), call(1442, 1443), call(1464, 1464)]);
    });

    it('keeps every later call on the next day', () => {
        assert.deepEqual(acrossMidnight([call(1430, 1430), call(5, 6), call(20, 20)]), [call(1430, 1430), call(1445, 1446), call(1460, 1460)]);
    });

    it('leaves a train that does not pass midnight as it is', () => {
        const calls = [call(600, 601), call(630, 630)];
        assert.deepEqual(acrossMidnight(calls), calls);
    });
});

describe('trainTrips', () => {
    it('merges identical runs of one train into one trip on all their days', () => {
        const trips = trainTrips([
            run(['6414'], [MON], [['A', 600], ['B', 630]]),
            run(['6414'], [TUE], [['A', 600], ['B', 630]]),
        ]);
        assert.deepEqual([...trips.keys()], ['6414-rail-1']);
        assert.deepEqual(trips.get('6414-rail-1')!.dates.map(d => d.str), ['20261123', '20261124']);
    });

    it('numbers the different runs of one train by first departure', () => {
        const trips = trainTrips([
            run(['6414'], [TUE], [['A', 700], ['B', 730]]),
            run(['6414'], [MON], [['A', 600], ['B', 630]]),
        ]);
        assert.equal(trips.get('6414-rail-1')!.calls[0]!.departure, 600);
        assert.equal(trips.get('6414-rail-2')!.calls[0]!.departure, 700);
    });

    it('leaves out runs with fewer than two calls', () => {
        assert.equal(trainTrips([run(['1'], [MON], [['A', 600]])]).size, 0);
    });
});

describe('railLineName', () => {
    it('keeps the first line of several networks, as the traffic feed does', () => {
        assert.equal(railLineName('S4/S43/U4'), 'S4');
        assert.equal(railLineName('S32/U32'), 'S32');
    });

    it('drops the train name', () => {
        assert.equal(railLineName('Ex5/Ex3 Hungaria'), 'Ex5');
        assert.equal(railLineName('R15 Krušnohor'), 'R15');
        assert.equal(railLineName('R45/S50/S57'), 'R45');
    });
});
