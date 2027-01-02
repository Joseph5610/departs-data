import fs from 'node:fs';
import path from 'node:path';
import { FEED_INDEX_DIR } from './contract.ts';
import { BuildFailure } from './failure.ts';

export const REPO_ROOT = path.join(import.meta.dirname, '..', '..');

/** A city's output directory, redirectable via `OUT_DIR` so a build can be diffed without touching the tracked data. */
export function outputDir(city: string): string {
    return process.env.OUT_DIR || path.join(REPO_ROOT, city);
}

export function writeJson(dir: string, name: string, data: unknown): number {
    const payload = JSON.stringify(data);
    fs.writeFileSync(path.join(dir, name), payload);
    return payload.length;
}

/** A `feed_index/` lookup. */
export function writeFeedIndex(dir: string, name: string, data: unknown): number {
    fs.mkdirSync(path.join(dir, FEED_INDEX_DIR), { recursive: true });
    return writeJson(path.join(dir, FEED_INDEX_DIR), name, data);
}

/** Groups entries into chunk files by `chunkIdOf`, preserving insertion order within each chunk. */
export function chunkBy<T>(entries: Iterable<readonly [string, T]>, chunkIdOf: (id: string) => string): Map<string, Record<string, T>> {
    const chunks = new Map<string, Record<string, T>>();
    for (const [id, value] of entries) {
        const chunkId = chunkIdOf(id);
        const chunk = chunks.getOrInsertComputed(chunkId, () => ({}));
        chunk[id] = value;
    }
    return chunks;
}

/** Writes a chunk directory from scratch and returns the size of its largest file. */
export function writeChunks(dir: string, chunks: ReadonlyMap<string, unknown>): number {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    let largest = 0;
    for (const [chunkId, data] of chunks) {
        const payload = JSON.stringify(data);
        largest = Math.max(largest, payload.length);
        fs.writeFileSync(path.join(dir, `${encodeURIComponent(chunkId)}.json`), payload);
    }
    return largest;
}

/**
 * Refuses to overwrite good data with an empty or truncated upstream feed. A feed where nothing runs on the
 * service days is one the operator has not renewed yet (`source_expired`), not a truncated one.
 */
export function safetyCheck(stops: number, trips: number, minStops: number, minTrips: number, context = ''): void {
    if (trips === 0) {
        throw new BuildFailure('source_expired', `No trips run on the service days${context ? ` (${context})` : ''}`);
    }
    if (stops < minStops || trips < minTrips) {
        throw new BuildFailure('suspicious_data', `Safety Check Failed: only ${stops} stops and ${trips} trips${context ? ` (${context})` : ''}. Aborting to prevent data wipeout.`);
    }
}
