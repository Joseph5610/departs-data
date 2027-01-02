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
});
