import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ServiceDay } from './time.ts';
import { buildDepartures, gtfsTripStop, gtfsWindow, tripWindows, type ActiveTrip, type Call } from './timetable.ts';

const MON: ServiceDay = { str: '20261019', midnight: Date.parse('2026-10-18T22:00:00Z'), weekday: 1, isHoliday: false };
const TUE: ServiceDay = { str: '20261020', midnight: Date.parse('2026-10-19T22:00:00Z'), weekday: 2, isHoliday: false };

const trip = (dates: ServiceDay[] = [MON]): ActiveTrip =>
    ({ routeId: 'L1', headsign: 'Centrum', serviceId: 'S', wheelchair: 1, directionId: 0, shapeId: null, dates });

const call = (stopId: string, arrival: string, departure: string, sequence: number): Call =>
    ({ tripId: 't1', stopId, arrival, departure, sequence, isRequestStop: false, boards: true, stopHeadsign: '' });

describe('gtfsWindow', () => {
    // KORDIS times a terminus layover as the last stop's departure; a vehicle laying over still runs the trip it arrived on.
    it('ends a trip when it leaves its last stop, layover included', () => {
        const w = gtfsWindow(trip(), [call('A', '', '6:33:00', 1), call('B', '6:56:00', '7:01:00', 2)]);
        assert.deepEqual([w.startMin, w.endMin], [393, 421]);
    });
});

describe('tripWindows', () => {
    it('flags each trip\'s days over the published days and appends a network column when asked', () => {
        const file = tripWindows([['t1', { dates: [TUE], startMin: 10, endMin: 20 }]], [MON, TUE], () => 1);
        assert.deepEqual(file, { days: ['20261019', '20261020'], trips: { t1: [10, 20, 2, 1] } });
    });
});

describe('buildDepartures', () => {
    // A held connection may run on one of the days only, so that day's departure is listed on its own.
    it('lists a boarding once for the days it has the same extras on, with its stop headsign', () => {
        const rows = buildDepartures(
            [{ tripId: 't1', stopId: 'A', offsetMs: 60_000, isRequestStop: true, headsign: 'Nádraží' }, { tripId: 't2', stopId: 'A', offsetMs: 60_000, isRequestStop: false }],
            () => trip([MON, TUE]),
            [MON, TUE],
            (b, day) => (b.tripId === 't2' && day === TUE ? { feeders: [['f', 'L2', 30_000, 60, 120]] } : undefined),
        );
        const t2 = { tripId: 't2', routeId: 'L1', headsign: 'Centrum', offsetMs: 60_000, wheelchair: 1, isRequestStop: false };
        assert.deepEqual(rows.get('A'), [
            { ...t2, tripId: 't1', headsign: 'Nádraží', dayFlags: 0b11, isRequestStop: true },
            { ...t2, dayFlags: 0b01 },
            { ...t2, dayFlags: 0b10, extras: { feeders: [['f', 'L2', 30_000, 60, 120]] } },
        ]);
    });
});

describe('gtfsTripStop', () => {
    // Every network's coordinates are published to 6 decimals, however many its feed has.
    it('rounds the position, and leaves a stop without one unplaced', () => {
        const place = { name: 'Zlín, nám. Míru', lat: 49.22653412345678, lon: 17.66712987654321, zone_id: null };
        const { lat, lon } = gtfsTripStop(call('A', '06:33:00', '06:33:00', 1), place);
        assert.deepEqual([lat, lon], [49.226534, 17.66713]);
        const unplaced = gtfsTripStop(call('A', '06:33:00', '06:33:00', 1), undefined);
        assert.deepEqual([unplaced.lat, unplaced.lon], [undefined, undefined]);
    });
});
