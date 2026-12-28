/**
 * Google's encoded polyline over rows of numbers with `decimals`: each value as its difference from the one in the
 * same column of the previous row, in printable characters. departs-app decodes it in `src/lib/polyline.ts`.
 */
export function encodePolyline(rows: readonly (readonly number[])[], decimals: number): string {
    const factor = 10 ** decimals;
    const previous: number[] = [];
    let out = '';
    for (const row of rows) {
        row.forEach((value, column) => {
            const scaled = Math.round(value * factor);
            const delta = scaled - (previous[column] ?? 0);
            previous[column] = scaled;
            let rest = delta < 0 ? ~(delta << 1) : delta << 1;
            while (rest >= 0x20) {
                out += String.fromCharCode((0x20 | (rest & 0x1f)) + 63);
                rest >>>= 5;
            }
            out += String.fromCharCode(rest + 63);
        });
    }
    return out;
}
