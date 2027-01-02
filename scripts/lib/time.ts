import { MINUTE_DECIMALS } from './contract.ts';

const DAY_MS = 86_400_000;

/** Pinned by `BUILD_NOW` so a build can be reproduced and diffed; otherwise the wall clock. */
export const NOW = process.env.BUILD_NOW ? Number(process.env.BUILD_NOW) : Date.now();

/** UTC offset of `timezone` at `atMs`, in milliseconds. */
export function zoneOffsetMs(timezone: string, atMs: number): number {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'longOffset' })
        .formatToParts(new Date(atMs))
        .find(p => p.type === 'timeZoneName')?.value ?? '';
    const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
    return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 3_600_000 + Number(m[3]) * 60_000) : 0;
}

export interface ServiceDay {
    /** YYYYMMDD in the feed timezone. */
    str: string;
    /** Local midnight as epoch ms. */
    midnight: number;
    /** 0 = Sunday. */
    weekday: number;
    isHoliday: boolean;
}

/** A UTC date as `YYYYMMDD`. */
const toDateStr = (ms: number): string => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '');

/** Gregorian Easter Sunday as a UTC date. */
function easterSunday(year: number): number {
    const a = year % 19;
    const b = Math.floor(year / 100);
    const c = year % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31);
    const day = ((h + l - 7 * m + 114) % 31) + 1;
    return Date.UTC(year, month - 1, day);
}

/** Czech public holidays of `year` as `YYYYMMDD`. */
export function czechHolidays(year: number): Set<string> {
    const fixed = ['0101', '0501', '0508', '0705', '0706', '0928', '1028', '1117', '1224', '1225', '1226'];
    const easter = easterSunday(year);
    return new Set([...fixed.map(md => `${year}${md}`), toDateStr(easter - 2 * DAY_MS), toDateStr(easter + DAY_MS)]);
}

/** Every build covers yesterday, whose night trips still run after midnight, to the day after tomorrow. */
const DAY_OFFSETS = [-1, 0, 1, 2] as const;
/** Position of today among `getServiceDays`. */
export const TODAY = DAY_OFFSETS.indexOf(0);

/**
 * The service days a build publishes, in the feed's timezone.
 *
 * Local midnight is resolved from the zone's offset at local noon, because schedule times are
 * measured from "noon minus 12h": a fixed offset would be an hour out for half the year.
 */
export function getServiceDays(timezone: string, holidaysFor?: (year: number) => Set<string>): ServiceDay[] {
    return DAY_OFFSETS.map((offsetDays) => {
        const local = new Date(NOW + zoneOffsetMs(timezone, NOW) + offsetDays * DAY_MS);
        const year = local.getUTCFullYear();
        const utcMidnight = Date.UTC(year, local.getUTCMonth(), local.getUTCDate());
        const str = toDateStr(utcMidnight);
        return {
            str,
            midnight: utcMidnight - zoneOffsetMs(timezone, utcMidnight + 12 * 3_600_000),
            weekday: local.getUTCDay(),
            isHoliday: holidaysFor?.(year).has(str) ?? false,
        };
    });
}

/** The `dates` as a bitmask over `days`, the published `dayFlags`. */
export const dayFlagsOf = (dates: Iterable<ServiceDay>, days: readonly ServiceDay[]): number =>
    [...dates].reduce((flags, date) => flags | 1 << days.findIndex(day => day.str === date.str), 0);

/** The clock hours a span of service-day minutes touches, as the hourly files are named; those past midnight fold onto the next day's. */
export function clockHours(fromMin: number, toMin: number): string[] {
    const hours: string[] = [];
    for (let hour = Math.floor(Math.max(0, fromMin) / 60); hour <= Math.floor(toMin / 60); hour++) hours.push(String(hour % 24).padStart(2, '0'));
    return hours;
}

/**
 * `H:MM:SS` or `HH:MM:SS` to minutes past midnight, keeping hours past 24.
 * Splits on `:` rather than reading fixed offsets, because feeds are inconsistent about padding.
 */
export function timeToMinutes(time: string): number {
    const [h = '0', m = '0'] = time.split(':');
    return parseInt(h, 10) * 60 + parseInt(m, 10);
}

/** A feed's time as published, `HH:MM:SS`: KORDIS writes `9:05:00`. */
export const padTime = (time: string): string => (time ? time.padStart(8, '0') : time);

/** Milliseconds as published minutes, precise enough to round back to the second. */
export const toMinutes = (ms: number): number => Number((ms / 60_000).toFixed(MINUTE_DECIMALS));

/** Minutes past midnight to `HH:MM:SS`. */
export function formatTime(mins: number): string {
    return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}:00`;
}

/** Milliseconds from the service day's reference midnight; hours past 24 stay past 24, as GTFS intends. */
export function timeToOffsetMs(time: string): number {
    const [h = '0', m = '0', s = '0'] = time.split(':');
    return Number(h) * 3_600_000 + Number(m) * 60_000 + Number(s) * 1000;
}
