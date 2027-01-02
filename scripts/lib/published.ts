import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './emit.ts';
import { BuildFailure } from './failure.ts';

export const CITIES = ['prague', 'brno', 'presov', 'duk', 'idzk', 'jihlava'] as const;

/** Where the published folders are: a view of the data branch in CI, local builds otherwise. */
export const publishedDir = (dataset: string): string => path.join(process.env.STOPS_DIR || REPO_ROOT, dataset);

/** A file of another dataset's published build. Throws without it: what depends on it would vanish from the next build. */
export function readPublished<T>(dataset: string, name: string): T {
    const file = path.join(publishedDir(dataset), name);
    if (!fs.existsSync(file)) throw new BuildFailure('source_broken', `${dataset} has no published ${name}`);
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}
