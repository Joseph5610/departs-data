import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import AdmZip from 'adm-zip';
import { BuildFailure } from './failure.ts';
import { readTable } from './feed.ts';

const zipOf = (name: string, text: string): AdmZip => {
    const zip = new AdmZip();
    zip.addFile(name, Buffer.from(text));
    return zip;
};
const STOPS = { required: ['stop_id', 'stop_name'], optional: ['zone_id'] } as const;

describe('readTable', () => {
    it('reads a table with a byte order mark, quoted commas and both line endings', () => {
        const zip = zipOf('stops.txt', '\uFEFFstop_id,stop_name\r\n1,"Zlín, nádraží"\r\n2,Otrokovice\n');
        assert.deepEqual(readTable(zip, 'stops.txt', STOPS).map(r => ({ ...r })), [{ stop_id: '1', stop_name: 'Zlín, nádraží' }, { stop_id: '2', stop_name: 'Otrokovice' }]);
    });

    it('returns only the rows to keep', () => {
        const zip = zipOf('stops.txt', 'stop_id,stop_name\n1,A\n2,B\n3,C\n');
        assert.deepEqual(readTable(zip, 'stops.txt', STOPS, row => row.stop_id !== '2').map(r => r.stop_id), ['1', '3']);
    });

    it('names a missing required column, even where no row would be kept', () => {
        const zip = zipOf('stops.txt', 'stop_id,name\n1,A\n');
        assert.throws(() => readTable(zip, 'stops.txt', STOPS, () => false), (err: unknown) => err instanceof BuildFailure && /stop_name/.test(err.message));
    });

    it('reads an absent table as empty only where the feed may lack it', () => {
        const zip = new AdmZip();
        assert.deepEqual(readTable(zip, 'stops.txt', { ...STOPS, fileOptional: true }), []);
        assert.throws(() => readTable(zip, 'stops.txt', STOPS), BuildFailure);
    });
});
