import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BuildFailure, toFailureRecord } from './failure.ts';
import { safetyCheck } from './emit.ts';

test('a BuildFailure publishes its own code', () => {
    assert.deepEqual(toFailureRecord(new BuildFailure('source_broken', 'trips.txt missing from GTFS zip')),
        { code: 'source_broken', detail: 'trips.txt missing from GTFS zip' });
});

test('a fetch that never got an answer is the source being unreachable', () => {
    assert.equal(toFailureRecord(new TypeError('fetch failed')).code, 'source_unreachable');
});

test('a zip that cannot be opened is a broken source', () => {
    assert.equal(toFailureRecord(new Error('Invalid or unsupported zip format. No END header found')).code, 'source_broken');
});

test('any other error is a build error', () => {
    assert.equal(toFailureRecord(new Error('Cannot read properties of undefined')).code, 'build_error');
});

test('the detail keeps the first line and drops query strings', () => {
    const err = new BuildFailure('source_unreachable', 'Fetch failed for https://api.example.cz/feed?key=secret: 503\nstack');
    assert.equal(toFailureRecord(err).detail, 'Fetch failed for https://api.example.cz/feed: 503');
});

test('a feed with nothing running on the service days has expired, a thin one is suspicious', () => {
    assert.throws(() => safetyCheck(0, 0, 100, 100, 'feed valid 20261031–20261212'),
        (err: unknown) => err instanceof BuildFailure && err.code === 'source_expired' && err.message.includes('20261212'));
    assert.throws(() => safetyCheck(5, 12, 100, 100), (err: unknown) => err instanceof BuildFailure && err.code === 'suspicious_data');
});
