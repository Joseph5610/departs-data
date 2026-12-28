import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readBuildState, writeBuildState } from './build-state.ts';

describe('build state', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('gives the next build what the last one wrote', () => {
        assert.equal(readBuildState(dir, 's.json'), null);
        writeBuildState(dir, 's.json', { a: 1 });
        assert.deepEqual(readBuildState(dir, 's.json'), { a: 1 });
    });

    // The first build after the change is seeded with the plain file.
    it('takes over a plain file and leaves only the gzipped one', () => {
        fs.writeFileSync(path.join(dir, 's.json'), '{"a":1}');
        const state = readBuildState(dir, 's.json');
        assert.deepEqual(state, { a: 1 });
        writeBuildState(dir, 's.json', state);
        assert.deepEqual(fs.readdirSync(dir), ['s.json.gz']);
    });
});
