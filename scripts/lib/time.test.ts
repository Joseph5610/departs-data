import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.BUILD_NOW = String(Date.parse('2027-03-27T23:30:00Z'));
const { clockHours, dayFlagsOf, getServiceDays, TODAY } = await import('./time.ts');

describe('getServiceDays', () => {
    it('covers yesterday to the day after tomorrow by the local date', () => {
        const days = getServiceDays('Europe/Prague');
        assert.deepEqual(days.map(day => day.str), ['20270327', '20270328', '20270329', '20270330']);
        assert.equal(days[TODAY]!.str, '20270328');
    });

    // GTFS times count from noon minus 12 h, an hour before midnight's clock on the day summer time starts.
    it('measures a day from noon minus twelve hours across a clock change', () => {
        assert.deepEqual(getServiceDays('Europe/Prague').map(day => new Date(day.midnight).toISOString()),
            ['2027-03-26T23:00:00.000Z', '2027-03-27T22:00:00.000Z', '2027-03-28T22:00:00.000Z', '2027-03-29T22:00:00.000Z']);
    });
});

describe('dayFlagsOf', () => {
    it('sets the bit of each day by its place in the window', () => {
        const days = getServiceDays('Europe/Prague');
        assert.equal(dayFlagsOf([days[3]!, days[0]!], days), 0b1001);
    });
});

describe('clockHours', () => {
    it('folds hours past midnight onto the next day and starts no earlier than midnight', () => {
        assert.deepEqual(clockHours(-20, 30), ['00']);
        assert.deepEqual(clockHours(23 * 60 + 10, 24 * 60 + 5), ['23', '00']);
    });
});
