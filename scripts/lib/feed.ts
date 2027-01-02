import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import AdmZip from 'adm-zip';
import { parse } from 'csv-parse/sync';
import { BuildFailure } from './failure.ts';

/** A row whose declared-required columns are known present, and whose optional ones may be absent. */
export type Row<R extends string, O extends string> = Record<R, string> & Partial<Record<O, string>>;

export interface TableSpec<R extends string, O extends string> {
    /** Columns this build genuinely depends on. Their absence aborts rather than yielding `undefined`. */
    required: readonly R[];
    optional?: readonly O[];
    /** The table itself may be absent, as several GTFS files are optional. */
    fileOptional?: boolean;
}

/**
 * Reads a GTFS table and checks its header once, so a feed that drops a column fails here with the
 * column named, instead of silently producing `undefined` keys hundreds of lines downstream. `keep` drops
 * rows as they are read, for a table too large to hold whole.
 */
export function readTable<R extends string, O extends string = never>(zip: AdmZip, name: string, spec: TableSpec<R, O>, keep?: (row: Row<R, O>) => boolean): Row<R, O>[] {
    const entry = zip.getEntry(name);
    if (!entry) {
        if (spec.fileOptional) return [];
        throw new BuildFailure('source_broken', `${name} missing from GTFS zip`);
    }
    return parse(entry.getData(), {
        columns: (header: string[]) => {
            const missing = spec.required.filter(c => !header.includes(c));
            if (missing.length > 0) {
                throw new BuildFailure('source_broken', `${name} is missing required column(s): ${missing.join(', ')}. Found: ${header.join(', ')}`);
            }
            return header;
        },
        skip_empty_lines: true,
        bom: true,
        // Both line endings within one file: IDZK appends LF-ended train rows to CRLF-ended tables.
        record_delimiter: ['\r\n', '\n'],
        ...(keep ? { on_record: (row: Row<R, O>) => (keep(row) ? row : null) } : {}),
    }) as unknown as Row<R, O>[];
}

export async function fetchJson<T>(url: string): Promise<T> {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new BuildFailure('source_unreachable', `Fetch failed for ${url}: ${res.status}`);
    return await res.json() as T;
}

/** Downloads a build's GTFS feed into memory, or opens the file `GTFS_ZIP` names, so a build can be repeated on one input. */
export async function fetchGtfs(url: string): Promise<AdmZip> {
    const pinned = process.env.GTFS_ZIP;
    if (pinned) {
        console.log(`Using the feed at ${pinned}`);
        return new AdmZip(pinned);
    }
    const res = await fetch(url);
    if (!res.ok) throw new BuildFailure('source_unreachable', `Download failed for ${url}: ${res.status}`);
    return new AdmZip(Buffer.from(await res.arrayBuffer()));
}

export const PID_GTFS_URL = 'https://data.pid.cz/PID_GTFS.zip';

/**
 * What `fetchLive` gives, kept in `file`; what it gave last when the source cannot be reached. For sources that refuse
 * GitHub's runners: CI builds from the committed file, which a local build that reaches the source refreshes.
 */
export async function fetchOrSnapshot<T>(file: string, fetchLive: () => Promise<T>): Promise<T> {
    try {
        const data = await fetchLive();
        fs.writeFileSync(file, `${JSON.stringify(data)}\n`);
        return data;
    } catch (err) {
        if (!fs.existsSync(file)) throw err;
        console.log(`::warning::${err instanceof Error ? err.message : String(err)}; building from ${path.basename(file)}`);
        return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
    }
}

const LARGE_ZIP = {
    /** Before one attempt is abandoned and resumed. */
    TIMEOUT_S: 600,
    ATTEMPTS: 4,
    /** A file kept in `JDF_CACHE_DIR` between local builds is reused for this long; the sources republish daily. */
    CACHE_MAX_AGE_MS: 12 * 3_600_000,
} as const;

/** Downloads a zip too large to hold in memory, via curl so a timed-out attempt can resume. */
export function downloadLargeZip(url: string, name: string): AdmZip {
    const cacheDir = process.env.JDF_CACHE_DIR;
    const target = cacheDir ? path.join(cacheDir, `${name}.zip`) : path.join(os.tmpdir(), `${name}-${process.pid}.zip`);
    const isFresh = cacheDir && fs.existsSync(target) && Date.now() - fs.statSync(target).mtimeMs < LARGE_ZIP.CACHE_MAX_AGE_MS;
    if (!isFresh) {
        fs.rmSync(target, { force: true });
        for (let attempt = 1; ; attempt++) {
            try {
                // `-C -` resumes what a timed-out attempt got.
                execFileSync('curl', ['-sSfL', '-C', '-', '--max-time', String(LARGE_ZIP.TIMEOUT_S), '-o', target, url], { stdio: 'inherit' });
                break;
            } catch {
                if (attempt >= LARGE_ZIP.ATTEMPTS) throw new BuildFailure('source_unreachable', `Download failed for ${url} after ${attempt} attempts`);
                console.warn(`Download attempt ${attempt} failed, resuming...`);
            }
        }
    }
    const zip = new AdmZip(target);
    if (!cacheDir) fs.rmSync(target, { force: true });
    return zip;
}

/** Spojenka's merged national timetable (non-commercial use only), republished daily at about 04:35 Prague time. */
export const downloadSpojenka = (): AdmZip => downloadLargeZip('https://www.spojenka.cz/jrdata/jizdnirady-gtfs.zip', 'spojenka-gtfs');
