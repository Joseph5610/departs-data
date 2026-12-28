import fs from 'node:fs';
import path from 'node:path';
import { PLACES_DIR, PLACES_FILE, PLACES_FILE_VERSION, ROUTES_FILE, SHARED_TRIPS_FILE, STOPS_FILE, type PlaceLinks, type PlacesFile, type RouteInfo, type SharedTripsFile, type StopsFile } from './lib/contract.ts';
import { readBuildState, writeBuildState } from './lib/build-state.ts';
import { outputDir, writeJson } from './lib/emit.ts';
import { BuildFailure, runBuild } from './lib/failure.ts';
import { downloadLargeZip, readTable } from './lib/feed.ts';
import { dukDepartures, pidDepartures, publishedDepartures, type CityDepartures } from './lib/place-boardings.ts';
import { coveredCells, nationalNumbers, networkOf, pairStations, placeLinks, type Network, type PlaceOverrides, type RegisterStop, type StationPoint } from './lib/places.ts';
import { nationalLines, sharedLines, type RegisterLine } from './lib/shared-lines.ts';
import { rememberTrips, sharedPlatforms, type SharedTrips } from './lib/shared-trips.ts';
import { NOW } from './lib/time.ts';

/**
 * The stops networks share, from each city's published `stops.json` and the ids Spojenka's national stop
 * register relates (non-commercial use only), their platforms from the trips both networks list there.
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
    MIN_REGISTER_LINES: 3_000,
} as const;

const LICENSE = `# Stops shared by networks

Which stops of departs.app's networks are one place: pairs of the networks' own stop ids. Derived from each
network's published stops and lines (see the README of departs-data for their sources and licences) and from the stop
and line register of Spojenka, https://www.spojenka.cz/jrdata, free for non-commercial use only, as its publisher states.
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

function readRegister(): { stops: RegisterStop[]; lines: RegisterLine[] } {
    const zip = downloadLargeZip(CONFIG.REGISTER_URL, 'spojenka-gtfs', { ...CONFIG.DOWNLOAD, cacheDir: process.env.JDF_CACHE_DIR, cacheMaxAgeMs: CONFIG.CACHE_MAX_AGE_MS });
    const rows = readTable(zip, 'stops.txt', { required: ['stop_id', 'stop_name', 'stop_lat', 'stop_lon', 'parent_station', 'relations'] });
    if (rows.length < CONFIG.MIN_REGISTER_STOPS) throw new BuildFailure('suspicious_data', `The stop register has only ${rows.length} rows`);
    const lines = readTable(zip, 'routes.txt', { required: ['route_id', 'relations'] });
    if (lines.length < CONFIG.MIN_REGISTER_LINES) throw new BuildFailure('suspicious_data', `The line register has only ${lines.length} rows`);
    const stops = rows.map((r): RegisterStop => ({ id: r.stop_id, name: r.stop_name, lat: Number(r.stop_lat), lon: Number(r.stop_lon), parent: r.parent_station || null, relations: r.relations }));
    return { stops, lines };
}

/** Every id a hand-set pair names must exist, so a renamed station's override is noticed. */
function checkOverrides(overrides: PlaceOverrides, networks: readonly Network[]): void {
    const known = new Set(networks.flatMap(n => n.stations.map(s => `${n.slug}:${s.id}`)));
    for (const id of [...overrides.join, ...overrides.apart].flat()) if (!known.has(id)) console.warn(`[Places] Override names unknown station ${id}.`);
}

/** What leaves the shared stations of `city`. */
const departuresOf = ({ slug, routes }: Network, stations: ReadonlySet<StationPoint>): CityDepartures | Promise<CityDepartures> => {
    const dir = path.join(CONFIG.STOPS_DIR, slug);
    if (slug === 'prague') return pidDepartures(stations, routes);
    if (slug === 'duk') return dukDepartures(dir, stations);
    return publishedDepartures(dir, stations);
};

const linkKey = (networks: readonly string[]) => networks.join('|');

/** The trips earlier builds saw networks share; none before the first build that counts them. */
function readKnownTrips(): Map<string, SharedTrips> {
    const known = readBuildState<SharedTripsFile>(path.join(CONFIG.STOPS_DIR, PLACES_DIR), SHARED_TRIPS_FILE) ?? [];
    return new Map(known.map(({ networks, trips }) => [linkKey(networks), trips]));
}

async function main(): Promise<void> {
    const networks = readNetworks();
    const overrides = readJson<PlaceOverrides>(CONFIG.OVERRIDES_FILE);
    checkOverrides(overrides, networks);
    const register = readRegister();
    const numbersOf = nationalNumbers(register.stops);
    const linesOf = nationalLines(register.lines);
    const numbers = new Map(networks.map(network => [network, numbersOf(network)]));
    for (const [{ slug, stations }, found] of numbers) console.log(`[Places] ${slug}: ${found.size} of ${stations.length} stations have a national number`);

    const shared = networks.flatMap((a, i) => networks.slice(i + 1).map(b => ({ a, b, pairs: pairStations(a, b, n => numbers.get(n)!, overrides) }))).filter(({ pairs }) => pairs.length > 0);
    const stationsOf = new Map<Network, Set<StationPoint>>();
    for (const { a, b, pairs } of shared) {
        for (const [network, side] of [[a, 0], [b, 1]] as const) {
            const stations = stationsOf.get(network) ?? new Set();
            for (const pair of pairs) stations.add(pair[side]);
            stationsOf.set(network, stations);
        }
    }
    const departures = new Map(await Promise.all([...stationsOf].map(async ([network, stations]) => [network, await departuresOf(network, stations)] as const)));
    for (const [network, { boardings }] of departures) console.log(`[Places] ${network.slug}: departures at ${boardings.size} of ${stationsOf.get(network)!.size} shared stations`);

    const known = readKnownTrips();
    const links: PlaceLinks[] = [];
    const sharedTrips: SharedTripsFile = [];
    for (const { a, b, pairs } of shared) {
        const slugs: [string, string] = [a.slug, b.slug];
        const [ofA, ofB] = [departures.get(a)!, departures.get(b)!];
        const seen = pairs.flatMap(([x, y]) => sharedPlatforms(ofA.boardings.get(x.id) ?? [], ofB.boardings.get(y.id) ?? []));
        const trips = rememberTrips(known.get(linkKey(slugs)) ?? [], seen, NOW);
        const placed = placeLinks(slugs, pairs, trips);
        const coveredOf = (network: Network, side: 0 | 1) => coveredCells(network, { stations: placed.stations.map(pair => pair[side]), platforms: placed.platforms.map(pair => pair[side]) });
        const link: PlaceLinks = { ...placed, lines: sharedLines(pairs, [linesOf(a), ofA.times], [linesOf(b), ofB.times]), covered: [coveredOf(a, 0), coveredOf(b, 1)] };
        links.push(link);
        sharedTrips.push({ networks: slugs, trips });
        console.log(`[Places] ${a.slug} and ${b.slug}: ${link.stations.length} station pairs, ${link.platforms.length} platform pairs, ${trips.length} seen sharing trips, ${link.lines.length} lines`);
    }
    const total = links.reduce((sum, link) => sum + link.stations.length, 0);
    if (total < CONFIG.MIN_STATION_PAIRS) throw new BuildFailure('suspicious_data', `Suspiciously few shared stations (${total}). Aborting.`);

    const dir = outputDir(PLACES_DIR);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const bytes = writeJson(dir, PLACES_FILE, { version: PLACES_FILE_VERSION, links } satisfies PlacesFile);
    writeBuildState(dir, SHARED_TRIPS_FILE, sharedTrips);
    fs.writeFileSync(path.join(dir, 'LICENSE.md'), LICENSE);
    console.log(`[Places] Wrote ${total} station pairs, ${(bytes / 1024).toFixed(0)} kB.`);
}

runBuild(main, '[Places]');
