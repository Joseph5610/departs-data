import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TripStop } from './contract.ts';
import { pfaedleConfig, shapePatterns } from './pfaedle.ts';

const stop = (lat?: number, lon?: number, name = ''): TripStop => ({ stop_id: '', name, arrival_time: '', departure_time: '', lat, lon, is_passed: false, zone_id: null, is_request_stop: false });
const bus = { type: '3', line: '1' };

describe('shapePatterns', () => {
    // A shape is drawn once per run of located stops and line, whatever the trip.
    it('shares one shape among trips of the same line running the same located stops', () => {
        const { patterns, tripShapes } = shapePatterns(new Map([
            ['a', [stop(50.1, 14.1), stop(), stop(50.2, 14.2)]],
            ['b', [stop(50.1, 14.1), stop(50.2, 14.2)]],
            ['c', [stop(50.1, 14.1), stop(50.2, 14.2)]],
            ['d', [stop(50.1, 14.1), stop(50.2, 14.2)]],
        ]), tripId => (tripId === 'c' ? { type: '2', line: '1' } : tripId === 'd' ? { type: '3', line: '2' } : bus));
        assert.equal(tripShapes.a, tripShapes.b);
        assert.notEqual(tripShapes.a, tripShapes.c);
        assert.notEqual(tripShapes.a, tripShapes.d);
        assert.equal(patterns.size, 3);
        assert.deepEqual(patterns.get(tripShapes.a!), { mode: '3', line: '1', stops: [{ lat: 50.1, lon: 14.1, name: '' }, { lat: 50.2, lon: 14.2, name: '' }] });
    });

    it('gives a trip with fewer than two located stops no shape', () => {
        const { tripShapes } = shapePatterns(new Map([['a', [stop(50.1, 14.1), stop()]]]), () => bus);
        assert.deepEqual(tripShapes, {});
    });

    // KORDIS codes trolleybuses 800, which pfaedle has no profile for: they run on a bus's roads.
    it('draws a trolleybus of any route type code as a bus', () => {
        const { patterns } = shapePatterns(new Map([
            ['a', [stop(50.1, 14.1), stop(50.2, 14.2)]],
            ['b', [stop(50.3, 14.3), stop(50.4, 14.4)]],
        ]), tripId => ({ type: tripId === 'a' ? '800' : '11', line: '25' }));
        assert.deepEqual([...patterns.values()].map(p => p.mode), ['3', '3']);
    });

    // pfaedle matches bus and tram stops to OSM stops by name; rail station names mislead it.
    it('passes stop names on road and tram runs only', () => {
        const stops = [stop(50.1, 14.1, 'Hlavní nádraží'), stop(50.2, 14.2, 'Tržní')];
        const { patterns, tripShapes } = shapePatterns(new Map([['bus', stops], ['train', stops]]), tripId => ({ type: tripId === 'bus' ? '3' : '2', line: 'S2' }));
        assert.deepEqual(patterns.get(tripShapes.bus!)!.stops.map(s => s.name), ['Hlavní nádraží', 'Tržní']);
        assert.deepEqual(patterns.get(tripShapes.train!)!.stops.map(s => s.name), ['', '']);
    });
});

describe('pfaedleConfig', () => {
    const config = [
        '[tram, bus, coach, rail]',
        'routing_station_move_penalty_fac:\t0.0039',
        '[bus, coach]',
        'osm_filter_keep:',
        '\thighway=primary',
        'routing_line_unmatched_time_penalty_fac:            1.2',
        '[rail]',
        'osm_filter_keep:',
        '\trailway=rail',
        'routing_line_unmatched_time_penalty_fac: 1.2',
    ].join('\n');

    it('tunes the road section and leaves the others as they are', () => {
        assert.equal(pfaedleConfig(config), [
            '[tram, bus, coach, rail]',
            'routing_station_move_penalty_fac:\t0.0039',
            '[bus, coach]',
            'osm_filter_keep:',
            '\thighway=service',
            '\thighway=primary',
            'routing_line_unmatched_time_penalty_fac: 1.5',
            'routing_station_move_penalty_fac: 0.039',
            '[rail]',
            'osm_filter_keep:',
            '\trailway=rail',
            'routing_line_unmatched_time_penalty_fac: 1.2',
        ].join('\n'));
    });

    it('refuses a config without the road section rather than draw with the defaults', () => {
        assert.throws(() => pfaedleConfig('[rail]\nosm_filter_keep:\n'), /\[bus, coach\]/);
    });
});
