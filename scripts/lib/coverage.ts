import { COVERAGE_CELL_DEG, type Position } from './contract.ts';

/** The coverage grid's cell a point is in, as `CoverageFile.cells` keys it. */
export const coverageCell = (lon: number, lat: number): string => `${Math.floor(lon / COVERAGE_CELL_DEG)}|${Math.floor(lat / COVERAGE_CELL_DEG)}`;

/** How many of a network's platforms stand in each cell, as `coverage.json` publishes it. */
export function coverageCells(platforms: ReadonlyArray<{ pos: Position }>): Record<string, number> {
    const cells: Record<string, number> = {};
    for (const { pos: [lon, lat] } of platforms) {
        const key = coverageCell(lon, lat);
        cells[key] = (cells[key] ?? 0) + 1;
    }
    return cells;
}
