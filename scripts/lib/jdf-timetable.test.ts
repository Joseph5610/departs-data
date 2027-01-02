import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SYMBOL } from './jdf.ts';
import { jdfLineName, placeTrips, type JdfTrip, type StopPlacer, type Timetable } from './jdf-timetable.ts';
import type { ServiceDay } from './time.ts';

const day = (str: string, weekday: number): ServiceDay => ({ str, midnight: 0, weekday, isHoliday: false });
const FRIDAY = day('20270108', 5);
const SATURDAY = day('20270109', 6);

/** A trip calling at stops `1`, `2`… at the given times. */
const trip = (times: string[], symbols: string[] = []): JdfTrip => ({
    symbols: new Set(symbols),
    calendar: [],
    stops: times.map((time, i) => ({ tariff: i + 1, stopId: String(i + 1), arrival: time, departure: time, symbols: new Set() })),
});

const timetable = (trips: Record<string, JdfTrip>, over: Partial<Timetable> = {}): Timetable => ({
    line: '595901', designation: null, lineType: 'A', routeType: '3', isDetour: false, validFrom: '20270101', validTo: '20271231', variant: '1',
    stops: new Map([['1', { name: 'Hlavní', district: 'UL' }], ['2', { name: 'Lesní', district: 'UL' }], ['3', { name: 'Konečná', district: 'UL' }]]),
    lineStops: [], trips: new Map(Object.entries(trips)), ...over,
});

const STATIONS = new Map([['1', { id: 'a', name: 'Hlavní nádraží' }], ['3', { id: 'c', name: 'Konečná, točna' }]]);
const placer: StopPlacer<{ id: string; name: string }> = {
    stationsOf: () => STATIONS,
    callAt: ({ id }) => ({ boardAt: id, stopId: `${id}-1`, at: { lat: 50, lon: 14 }, zoneId: '1' }),
};
const place = (timetables: Timetable[], days = [FRIDAY, SATURDAY], stops = placer) => placeTrips(new Map([['595901', timetables]]), days, stops);

describe('placeTrips', () => {
    it('lists a trip once with every day it runs', () => {
        const trips = place([timetable({ 1: trip(['0800', '0805', '0810']), 3: trip(['0900', '0905', '0910'], [SYMBOL.WORKDAYS]) })]);
        assert.deepEqual([...trips].map(([id, t]) => [id, t.dates]), [['1-595901-1', [FRIDAY, SATURDAY]], ['3-595901-1', [FRIDAY]]]);
    });

    it('names stops as their stations and heads for the last one', () => {
        const placed = place([timetable({ 1: trip(['0800', '0805', '0810'], [SYMBOL.WHEELCHAIR]) })]).get('1-595901-1')!;
        assert.equal(placed.headsign, 'Konečná, točna');
        assert.equal(placed.wheelchair, 1);
        assert.deepEqual(placed.calls[0], { arrival: 480, departure: 480, name: 'Hlavní nádraží', isRequestStop: false, boardAt: 'a', stopId: 'a-1', at: { lat: 50, lon: 14 }, zoneId: '1' });
    });

    it('keeps a stop without a station in the trip, with nothing to board or map', () => {
        const placed = place([timetable({ 1: trip(['0800', '0805', '0810']) })]).get('1-595901-1')!;
        assert.deepEqual(placed.calls[1], { arrival: 485, departure: 485, name: 'Lesní', isRequestStop: false, boardAt: null, stopId: '', at: null, zoneId: null });
    });

    it('tells the placer which stations the trip calls at later', () => {
        const later: (string | undefined)[][] = [];
        place([timetable({ 1: trip(['0800', '0805', '0810']) })], [FRIDAY], {
            ...placer,
            callAt: (station, line, stations) => {
                later.push(stations.map(s => s?.id));
                return placer.callAt(station, line, stations);
            },
        });
        assert.deepEqual(later, [[undefined, 'c'], []]);
    });

    it('leaves out a trip that calls at a single stop', () => {
        assert.equal(place([timetable({ 1: trip(['0800']) })]).size, 0);
    });

    it('numbers a trip by its timetable, the most recently started one applying', () => {
        const regular = timetable({ 1: trip(['0800', '0805']) });
        const newer = timetable({ 1: trip(['0801', '0806']) }, { validFrom: '20270109' });
        assert.deepEqual([...place([newer, regular])].map(([id, t]) => [id, t.dates]), [['1-595901-2', [FRIDAY]], ['1-595901-1', [SATURDAY]]]);
    });
});

describe('jdfLineName', () => {
    it("is LinExt's name, from whichever timetable carries one", () => {
        assert.equal(jdfLineName('595901', [timetable({}), timetable({}, { designation: 'LD' })]), 'LD');
    });

    it('falls back on the last three digits without leading zeros', () => {
        assert.equal(jdfLineName('595007', [timetable({})]), '7');
    });
});
