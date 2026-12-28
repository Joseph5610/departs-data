import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encodePolyline } from './polyline.ts';
import { packShape } from './shapes.ts';

describe('encodePolyline', () => {
    // The example of Google's format description.
    it('encodes differences between rows', () => {
        assert.equal(encodePolyline([[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]], 5), '_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    });
});

describe('packShape', () => {
    // The same strings are read in departs-app `src/domain/routes/shape.test.ts`: change both together.
    it('encodes the line, and its distances where every point has one', () => {
        assert.deepEqual(packShape([[16.6, 49.2], [16.600123, 49.199877]]), ['_{dt^_w|y|AuFtF']);
        assert.deepEqual(packShape([[16.6, 49.2, 0], [16.600123, 49.199877, 0.017]]), ['_{dt^_w|y|AuFtF', '?a@']);
        assert.deepEqual(packShape([[16.6, 49.2, 0], [16.600123, 49.199877]]), ['_{dt^_w|y|AuFtF']);
    });
});
