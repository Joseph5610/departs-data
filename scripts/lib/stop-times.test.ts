import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TripStop, TripWindow } from './contract.ts';
import { STOP_TIMES_MATCH_WINDOW, STOP_TIMES_WINDOW } from './contract.ts';
import { buildStopTimes } from './stop-times.ts';

const call = (stop_id: string, arrival: string, departure: string, at?: [number, number]) =>
    ({ stop_id, name: stop_id, arrival_time: arrival, departure_time: departure, ...(at ? { lon: at[0], lat: at[1] } : {}) }) as TripStop;

const windows = (trips: Record<string, TripWindow>) => ({ days: ['20261225'], trips });
const A: [number, number] = [14.1, 50.1];
const B: [number, number] = [14.2, 50.2];

describe('buildStopTimes', () => {
    it('writes each call as its stop, minutes since the last departure and dwell', () => {
        const files = buildStopTimes(new Map([['t', [call('a', '10:20:00', '10:21:00', A), call('b', '10:30:00', '10:30:00', B)]]]), windows({ t: [621, 630, 1] }), { window: STOP_TIMES_MATCH_WINDOW });
        assert.deepEqual(Object.fromEntries(files), { '10': { stops: ['a', 'b'], coords: [A, B], trips: { t: '[0,620,1,1,9,0]' } } });
    });

    // Stations outside the network share the empty id.
    it('keeps the positions of stops that share an id apart, and leaves out calls without one', () => {
        const files = buildStopTimes(new Map([['t', [call('', '10:20:00', '10:20:00', A), call('x', '10:25:00', '10:26:00'), call('', '10:30:00', '10:30:00', B)]]]), windows({ t: [620, 630, 1] }), { window: STOP_TIMES_MATCH_WINDOW });
        assert.deepEqual(files.get('10'), { stops: ['', ''], coords: [A, B], trips: { t: '[0,620,0,1,10,0]' } });
    });

    it('writes a trip to every hour of its window, past midnight onto the clock hour', () => {
        const stops = new Map([['t', [call('a', '23:50:00', '23:50:00', A), call('b', '24:40:00', '24:40:00', B)]]]);
        const trip = windows({ t: [1430, 1480, 1] });
        assert.deepEqual([...buildStopTimes(stops, trip, { window: STOP_TIMES_MATCH_WINDOW }).keys()], ['23', '00']);
        assert.deepEqual([...buildStopTimes(stops, trip, { window: STOP_TIMES_WINDOW }).keys()], ['23', '00', '01', '02']);
    });
});
