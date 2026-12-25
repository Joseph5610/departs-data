import fs from 'node:fs';
import path from 'node:path';
import { PLACES_DIR, PLACES_FILE, PLACES_FILE_VERSION, ROUTES_FILE, STOPS_FILE, type PlaceLinks, type PlacesFile, type RouteInfo, type StopsFile } from './lib/contract.ts';
import { outputDir, writeJson } from './lib/emit.ts';
import { BuildFailure, runBuild } from './lib/failure.ts';
import { downloadLargeZip, readTable } from './lib/feed.ts';
import { linkNetworks, nationalNumbers, networkOf, type Network, type PlaceOverrides, type RegisterStop } from './lib/places.ts';

/**
 * The stops networks share, from each city's published `stops.json` and the ids Spojenka's national stop
 * register relates (non-commercial use only).
 */
const CONFIG = {
    CITIES: ['prague', 'brno', 'presov', 'duk', 'idzk', 'jihlava'],
    /** Where the published city folders are; the data branch checkout in CI. */
    STOPS_DIR: process.env.STOPS_DIR || path.join(import.meta.dirname, '..'),
    OVERRIDES_FILE: path.join(import.meta.dirname, 'places-overrides.json'),
    REGISTER_URL: 'https://www.spojenka.cz/jrdata/jizdnirady-gtfs.zip',
    DOWNLOAD: { timeoutS: 600, attempts: 4 },
    CACHE_MAX_AGE_MS: 12 * 3_600_000,
    /** Abort thresholds guarding against a register or stop list that lost most of its rows. */
    MIN_REGISTER_STOPS: 20_000,
    MIN_STATION_PAIRS: 400,
} as const;

const LICENSE = `# Stops shared by networks

Which stops of departs.app's networks are one place: pairs of the networks' own stop ids. Derived from each
network's published stops (see the README of departs-data for their sources and licences) and from the stop
register of Spojenka, https://www.spojenka.cz/jrdata, free for non-commercial use only, as its publisher states.
This folder is therefore for non-commercial use only and not covered by CC BY 4.0.
`;

const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;

function readNetworks(): Network[] {
    return CONFIG.CITIES.map((city) => {
        const [stops, routes] = [STOPS_FILE, ROUTES_FILE].map(name => path.join(CONFIG.STOPS_DIR, city, name)) as [string, string];
        // Without one network its pairs would vanish from the published file.
        if (!fs.existsSync(stops) || !fs.existsSync(routes)) throw new BuildFailure('source_broken', `${city} has no published ${STOPS_FILE} or ${ROUTES_FILE}`);
        return networkOf(city, readJson<StopsFile>(stops), readJson<Record<string, RouteInfo>>(routes));
    });
}

function readRegister(): RegisterStop[] {
    const zip = downloadLargeZip(CONFIG.REGISTER_URL, 'spojenka-gtfs', { ...CONFIG.DOWNLOAD, cacheDir: process.env.JDF_CACHE_DIR, cacheMaxAgeMs: CONFIG.CACHE_MAX_AGE_MS });
    const rows = readTable(zip, 'stops.txt', { required: ['stop_id', 'stop_name', 'stop_lat', 'stop_lon', 'parent_station', 'relations'] });
    if (rows.length < CONFIG.MIN_REGISTER_STOPS) throw new BuildFailure('suspicious_data', `The stop register has only ${rows.length} rows`);
    return rows.map(r => ({ id: r.stop_id, name: r.stop_name, lat: Number(r.stop_lat), lon: Number(r.stop_lon), parent: r.parent_station || null, relations: r.relations }));
}

/** Every id a hand-set pair names must exist, so a renamed station's override is noticed. */
function checkOverrides(overrides: PlaceOverrides, networks: readonly Network[]): void {
    const known = new Set(networks.flatMap(n => n.stations.map(s => `${n.slug}:${s.id}`)));
    for (const id of [...overrides.join, ...overrides.apart].flat()) if (!known.has(id)) console.warn(`[Places] Override names unknown station ${id}.`);
}

async function main(): Promise<void> {
    const networks = readNetworks();
    const overrides = readJson<PlaceOverrides>(CONFIG.OVERRIDES_FILE);
    checkOverrides(overrides, networks);
    const numbersOf = nationalNumbers(readRegister());
    const numbers = new Map(networks.map(network => [network, numbersOf(network)]));
    for (const [{ slug, stations }, found] of numbers) console.log(`[Places] ${slug}: ${found.size} of ${stations.length} stations have a national number`);

    const links = networks.flatMap((a, i) => networks.slice(i + 1).flatMap(b => linkNetworks(a, b, n => numbers.get(n)!, overrides) ?? []));
    for (const { networks: [a, b], stations, platforms } of links) console.log(`[Places] ${a} and ${b}: ${stations.length} station pairs, ${platforms.length} platform pairs`);
    const total = links.reduce((sum, link) => sum + link.stations.length, 0);
    if (total < CONFIG.MIN_STATION_PAIRS) throw new BuildFailure('suspicious_data', `Suspiciously few shared stations (${total}). Aborting.`);

    const dir = outputDir(PLACES_DIR);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const bytes = writeJson(dir, PLACES_FILE, { version: PLACES_FILE_VERSION, links } satisfies PlacesFile);
    fs.writeFileSync(path.join(dir, 'LICENSE.md'), LICENSE);
    console.log(`[Places] Wrote ${total} station pairs, ${(bytes / 1024).toFixed(0)} kB.`);
}

runBuild(main, '[Places]');
