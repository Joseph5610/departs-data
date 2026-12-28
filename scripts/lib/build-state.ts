import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

/*
 * What a build keeps for the next one, such as Brno's runs of earlier exports. It is published with the dataset,
 * since the next build starts from the published copy, but no reader fetches it, so it is stored gzipped.
 */

const packed = (dir: string, name: string) => path.join(dir, `${name}.gz`);

/** The state an earlier build left as `name`; null when there is none. */
export function readBuildState<T>(dir: string, name: string): T | null {
    const file = packed(dir, name);
    if (fs.existsSync(file)) return JSON.parse(gunzipSync(fs.readFileSync(file)).toString('utf8')) as T;
    // Published before the state was gzipped.
    const plain = path.join(dir, name);
    return fs.existsSync(plain) ? JSON.parse(fs.readFileSync(plain, 'utf8')) as T : null;
}

export function writeBuildState(dir: string, name: string, state: unknown): void {
    fs.writeFileSync(packed(dir, name), gzipSync(JSON.stringify(state), { level: 9 }));
    fs.rmSync(path.join(dir, name), { force: true });
}
