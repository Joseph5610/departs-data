# Departs App - Static Data & GTFS Processing

This repository serves as the static data backend and CDN for [departs.app](https://departs.app), a real-time public transport departure board application for Prague (PID), Brno (IDS JMK), Prešov (DPMP), Ústecký kraj (DÚK) and Zlínský kraj (IDZK).

By leveraging **GitHub Actions** and **GitHub Pages**, this repository continuously fetches, processes, and hosts static transit data, offloading heavy processing and large files from the main application's frontend and Cloudflare Workers.

The data generated here is served publicly via `https://data.departs.app`.

## 🏗 Repository Structure

Scripts and published data live on separate branches.

**`master`** — the pipeline:

- `/scripts` - TypeScript build scripts, run directly by Node (no build step).
- `/scripts/lib` - Shared pipeline code: the published-file contract, feed readers, service-day calendar, the timetable pipeline (`timetable.ts`), GTFS stops as features (`stops.ts`), shapes from the feed or drawn by pfaedle (`shapes.ts`, `pfaedle.ts`), CIS JŘ stop names (`cis-names.ts`), stop, route and search writers, geometry. A city script holds only what its feed does differently.
- `/fleet` - Each city's fleet register (vehicle types by fleet number), kept by hand; its workflow publishes it beside the city's data.
- `/.github/workflows` - CI/CD pipelines that run the scripts on scheduled intervals.

**`data`** — the published output, served at `https://data.departs.app` via GitHub Pages:

- `/brno`, `/prague`, `/presov`, `/duk`, `/idzk` - Chunked JSON per network. Each has a `stops.json`: its stations, platforms and entrances in one format the app loads directly.
- `/indoor` - OpenStreetMap indoor maps around the networks' stations, one file per grid cell.
- `/platforms` - Street-level platforms from OpenStreetMap per city (see Indoor Maps).

Each of these is a dataset published one build at a time: its files under `<dataset>/<build>/`, where `<build>` is a hash
of their content, and `<dataset>/current.json` (`{"build":"<build>"}`) naming the build. A build's files never change
under their path, so the app and Cloudflare may cache them as long as they like; only `current.json` moves, read with a per-minute
`?t=` so no cache holds it longer. A publish replaces the previous build, which lives on only in caches.

The `data` branch holds a single commit, which each workflow amends and force-pushes through
`scripts/data-branch.sh` (`seed` stages the published build, `publish` writes the new build and its `current.json`
in one commit). Don't commit there by hand or branch from it.

## 🏙 City Data Pipelines

Every city publishes its stops and routes through one writer (`writeStopsAndRoutes`): `stops.json`, `routes.json`, the coverage grid with the network's mode colours (each build's `MODE_COLORS`, also the colour of a route its feed gives none), the stop search index (`stop_search.*`, `stop_details/`) and `sitemap_stops.txt`. Route types are published as the app's vehicle types (`tram`, `metro`, `bus`...), never GTFS codes; `appRouteType` in `lib/route-types.ts` is the one translation. Shapes and `network.json` go through `writeShapeBuckets` and `buildNetwork` for every city that has them; a feed's own shapes are read with `feedTripShapes` and `readGtfsShapes`, and trips without any are drawn by pfaedle (`drawTripShapes`).

Brno, Prešov, DÚK and IDZK also publish a timetable through the shared pipeline in `lib/timetable.ts`: GTFS feeds are read by `readGtfsTimetable` (stops by `gtfsStopFeatures`, windows by `gtfsTripWindows`), and every city's trips go through the same rules for who boards, trip windows (a trip lasts until it leaves its last stop) and buckets:
- `departure_buckets/`: each stop's departures, a station's platforms in their station's bucket, and `$stations`, the platforms of each station hashed into it (`writeDepartures`).
- `trip_buckets/<n>.json`: each trip's stops plus `$days` and `$trips` (window, day flags, route), and the days each onward connection runs (`writeTrips`).
- `schedule/<HH>.json`: the trips a vehicle may be matched to in that hour, with their routes (`writeCityFiles`).
- `feed_index/`: lookups a single network's realtime feed needs (Brno `trip_alias_generations.json` and `trip_alias_runs.json`, DÚK `station_names.json`).

### 🇨🇿 Brno (IDS JMK)
*Script:* `scripts/build-brno.ts` | *Action:* `update-brno.yml` (Runs daily)

KORDIS publishes a GTFS `.zip`; parsing it inside a Cloudflare Worker is impossible, so it is processed ahead of time:
1. Reads the timetable for today and tomorrow through the shared pipeline, with KORDIS's held connections attached to departures (the feeders a departure waits for) and to trip stops (the onward trips that wait).
2. Uses the feed's own stations, published under a stable id (`U1271`), since KORDIS renumbers their `N…` part.
3. Maps trip ids of older exports onto current trips by run, one table per older export (`feed_index/trip_alias_generations.json`, plus the merged `trip_alias_runs.json`), keeping five exports of run ids in `trip_courses.json` as build state.
4. Writes hourly `stop_times/` slices, from which the app estimates delays the realtime feed lacks.
5. Fetches route shapes from the Lissy API (needs `LISSY_API_TOKEN`) and draws the tram network in `network.json`.

### 🇨🇿 Prague (PID)
*Script:* `scripts/build-prague.ts` | *Action:* `update-prague.yml` (Runs daily)

Prague's departures, vehicles and trip times come live from Golemio, so this builds only what Golemio lacks, from one download of the PID GTFS:
1. Fetches the PID stop groups from the PID open data portal and enriches the GTFS stops with their lines and names, then groups platforms into stations and writes `stops.json`.
2. Writes `routes.json`, the route shapes (`trip_shape_buckets/`, `shape_buckets/`) and `network.json`, the metro lines the app draws on the map at all times.
3. Writes held connections and through-running into `connection_buckets/`.

Points of sale are a separate weekly build (`scripts/build-prague-pos.ts`).

### 🇸🇰 Prešov (DPMP)
*Script:* `scripts/build-presov.ts` | *Action:* `update-presov.yml` (Runs daily)

DPMP publishes a monthly GTFS `.zip` via the Mesto Prešov ArcGIS portal. The output mirrors Brno's file set, with a few feed-specific steps:
1. Strips the monthly `feed_version` prefix from trip and service ids.
2. Synthesises parent stations by grouping same-named platforms, since the feed has none.
   Each station is published as `U` and its lowest platform id.
3. Derives request stops from the `*` stop-name suffix and injects official DPMP line colors.
4. Reads continuations (`line → headsign`) from stop headsigns and matches them to the trip leaving the terminus.
5. Carries `direction_id` on each trip in `schedule/<HH>.json`, used to match the realtime CSV to trips.

### 🇨🇿 Ústecký kraj (DÚK)
*Script:* `scripts/build-duk.ts` | *Action:* `update-duk.yml` (Runs daily)

The kraj currently publishes no GTFS, so timetables come from the national CIS JŘ export in JDF: bus lines (`portal.cisjr.cz/pub/JDF/JDF.zip`) and urban rail, i.e. trolleybuses, trams and funiculars (`portal.cisjr.cz/pub/draha/mestske/JDF.zip`). The output mirrors Prešov's file set:
1. Keeps the kraj's lines: line numbers starting `51`, `52`, `55`–`59` (its licensing offices), tagged with the DÚK system code `30421` in `LinExt.txt`, or calling at any stop in one of its districts (PID and other cross-border lines).
2. Reads JDF 1.9, 1.10 and 1.11 layouts and evaluates the pevné/časové kódy (including Czech public holidays) for yesterday, today and tomorrow.
3. On each day applies only a line's most recently started timetables, since CIS files every change as a new timetable valid to the licence end; where those share a trip number, a detour wins.
4. Uses Portabo nodes (the ids the DÚK realtime feed reports) as stops, matched to JDF stops by name, since JDF has no coordinates or national stop ids. Bare names on city lines (JDF type A/B) are treated as streets of the line's town and only match near the rest of the line; matches forcing an implausible detour are rejected and the line re-resolved without them.
5. Names trips `<spoj>-<line>-<timetable>` so the app maps realtime `CISLineID` + `RouteID` onto them.
6. Emits one station (published as the bare node, `952`) per Portabo node and one platform (`<node>-<post>`) per post, exactly as `GetStations` lists them, except the virtual post 999 where a node has real ones; posts on the exact same point are fanned out on a ~12 m circle as for Brno, and rail/ferry posts (90+) carry no platform number. JDF names the node, not the post, so departures are keyed by the bare node, a bus call sits at its node (the posts' centre) and a node's posts list its regional lines; a node with city lines also publishes its virtual post 999 as an `MHD` platform at the posts' centre, listing them. The app takes each post's departures from Portabo's live board.
7. Names lines by `LinExt` (X, XU28), a small override table (LD, MHD) or the last three digits, and colours Ústí city lines as DPmÚL does.
8. Draws route shapes with [pfaedle](https://github.com/ad-freiburg/pfaedle) (its Docker image) on an OSM extract the workflow downloads (`SHAPES_OSM`), once per distinct run of located stops (`lib/pfaedle.ts`), into `trip_shape_buckets/` and `shape_buckets/`; without the extract the published shapes stay. Shapes are derived from OpenStreetMap (ODbL).

Trains come from Spojenka's GTFS (non-commercial use only), since the CIS JŘ export carries none: those calling at a DÚK tariff stop, or at a station with a Portabo rail post (90–199) of a node in a DÚK zone, become ordinary trips `<numbers>-rail-<variant>` (numbers joined by `_`) in the same departure, trip and schedule files, boarded at that rail post and named by their DÚK line (`S4/U4` is U4). A failed Spojenka download fails the build, so the published data stays whole. Stops Portabo lacks or places at a placeholder position (most Most/Litvínov city stops) stay in trip timelines with an empty `stop_id` and no coordinates.

### 🇨🇿 Zlínský kraj (IDZK)
*Script:* `scripts/build-idzk.ts` | *Action:* `update-idzk.yml` (Runs daily, after IDZK publishes at about 10:20)

IDZK publishes a complete GTFS on its open data hub (`datahub.idzk.cz`, CC BY 4.0), whose trip ids its GTFS-RT reports unchanged, so the build is the shared GTFS pipeline with the feed's own stations, colours and shapes, plus:
1. Merges each city-line station (`mhd_…`, listed apart from the regional ones) into the regional station of the same name within 150 m, a town-less city name (`Divadlo`) matching the full one (`Zlín,,Divadlo`), or into one on the same spot (10 m) whatever its name (`lib/station-merge.ts`). Its platforms keep their ids under the regional station.
2. Drops the empty parts of CIS JŘ names in stops and headsigns (`Zlín,,aut.nádr.` is `Zlín,aut.nádr.`), as DÚK's names read.
3. Takes a line drawn inverted (white `route_color`) in its text colour.
4. Draws trains, which ship no shapes, with pfaedle as for DÚK; without the OSM extract they stay straight.

Delays come live from the GTFS-RT TripUpdates, so no `stop_times/` slices are written.

## 🏢 Indoor Maps
*Script:* `scripts/build-indoor.ts` | *Action:* `update-indoor.yml` (Runs weekly)

Floor plans of metro and rail stations (floors, platforms, stairs, escalators, lifts, entrances, shops), from OpenStreetMap:
1. Downloads the Geofabrik extracts of Czechia and Slovakia and keeps the objects listed in `scripts/indoor-tags.txt` (anything with a `level`, plus stairs, lifts and platforms) with `osmium tags-filter`, exported as GeoJSON lines (`osmium export`). An object without a `level` is on street level (0).
2. Classifies each object into a compact kind (`room`, `corridor`, `platform`, `steps`, `escalator`, `elevator`, `shop`…) with the whole floors it is on (`lv`; half levels like `-0.7` rounded).
3. Gives each object to the nearest metro or rail station (its position or a platform's) within 300 m; PID stations of one node, such as Hlavní nádraží's metro and trains, are one station.
4. Platforms on street level (no `level`, or 0) are left out of the plans and published per city instead, as `platforms/<city>.json` (those within 300 m of one of its stops, so a platform two networks share is in both) with `platforms/index.json` (each file's hash), drawn by the app without floors.
5. Publishes each station's plan as `indoor/<station>.json` (a FeatureCollection) and `indoor/index.json`: each station's name, floors (every `level` in its plan), bounding box and a hash of its file, by which the app tells a changed plan from the one it holds.

## 🚀 Local Development

To run the pipelines locally:

```bash
npm install
npm run typecheck
npm test              # unit tests of the shared pipeline (scripts/**/*.test.ts)

npm run build:brno    # LISSY_API_TOKEN for shapes and network.json
npm run build:presov
npm run build:duk
npm run build:prague
npm run build:prague-pos

# indoor maps from any OSM extract (needs osmium-tool) and the published stops.json files
osmium tags-filter extract.osm.pbf --expressions=scripts/indoor-tags.txt -o indoor.osm.pbf
osmium export indoor.osm.pbf -f geojsonseq --attributes type,id -o indoor.geojsonseq
STOPS_DIR=<dir> npm run build:indoor   # <dir> from scripts/data-branch.sh view <dir>, beside a data-branch/ checkout -- indoor.geojsonseq
```

A build writes into the repository's city folder unless `OUT_DIR` points elsewhere. To compare two versions of the scripts on the same input, pin it: `GTFS_ZIP` (a downloaded feed zip, Brno and Prešov), `STATIONS_JSON` (Portabo stations, DÚK), `JDF_CACHE_DIR` (keeps the JDF and Spojenka downloads) and `BUILD_NOW` (epoch ms the service days are counted from).

## 📄 License

**Scripts** (`/scripts`, workflows): MIT, see [LICENSE](LICENSE).

**Data** (served at `https://data.departs.app`): each city's timetable data is adapted from its source below and published under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). When you reuse it, credit the source and departs.app as the adapter, and state your own changes. The data are provided as is; their providers do not endorse departs.app.

| Output | Source (credit) | Licence | Changes made here |
| --- | --- | --- | --- |
| `/prague` | [PID open data](https://pid.cz/o-systemu/opendata/): GTFS and stop list (ROPID) | CC BY 4.0 | Stops grouped into stations and merged platforms; routes, shapes, the metro network and held connections extracted. |
| `/brno` | [Jízdní řád IDS JMK ve formátu GTFS](https://data.brno.cz/datasets/379d2e9a7907460c8ca7fda1f3e84328) (Statutární město Brno, KORDIS JMK) | CC BY 4.0 | Rolling 48-hour window, per-stop and per-trip JSON chunks, stations and platforms grouped. |
| `/presov` | [GTFS – MHD Prešov](https://www.arcgis.com/home/item.html?id=f1033ca6c2f4461d9aba285e1c7cb079) (Dopravný podnik mesta Prešov, a.s.) | CC BY 4.0 | Monthly id prefixes stripped, stations synthesised, request stops and line colours added, three-day window. |
| `/idzk` | [IDZK open data hub](https://datahub.idzk.cz/): GTFS (Koordinátor veřejné dopravy Zlínského kraje, s.r.o., KOVED) | CC BY 4.0 | Town-line stations merged into the regional ones beside them, empty name parts dropped, three-day window. |
| `/duk` | [CIS JŘ timetables (JDF)](https://data.gov.cz/datová-sada?iri=https%3A%2F%2Fdata.gov.cz%2Fzdroj%2Fdatové-sady%2F66003008%2F1463646434) (Ministerstvo dopravy ČR) and [Portabo stops](https://lkod.portabo.cz/datasets) (Ústecký kraj) | [Open data without copyright or database rights](https://data.gov.cz/podmínky-užití/neobsahuje-autorská-díla/) | Filtered to the kraj, calendars evaluated, trips placed on Portabo platforms, lines named and coloured; no operator or personal data carried over. |

These parts carry their own terms and are **not** covered by CC BY 4.0:

- **Route shapes drawn on OpenStreetMap** (`/duk`, `/idzk` trains, by [pfaedle](https://github.com/ad-freiburg/pfaedle)) and **indoor maps and platforms** (`/indoor`, `/platforms`): © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Maps drawn from them must credit OpenStreetMap contributors.
- **Brno route shapes** from the Lissy API (FIT VUT Brno; the [Lissy](https://github.com/Jorgen98/Lissy) tool is GPL-3.0): redistributed with the author's permission.
- **DÚK train timetables** (the `/duk` trips `<numbers>-rail-<variant>`) from [Spojenka](https://www.spojenka.cz/jrdata): free for non-commercial use only, as its publisher states.
- **Fleet registers** (`vehicles.json`, `dpmp-vehicles.json`, kept in [`fleet/`](fleet)): hand-maintained lists of vehicle types; no licence is granted for them.

departs.app shows the same credits in its Settings, next to the realtime feeds it reads directly.
