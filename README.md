# departs-data

Static transit data for [departs.app](https://departs.app). GitHub Actions download each network's timetable, turn it into small JSON files the app and its Cloudflare Workers read directly, and GitHub Pages serves them at `https://data.departs.app`.

## Branches

- **`master`**: the build scripts (`scripts/`, run by Node without a build step; shared code in `scripts/lib/`) and the workflows (`.github/workflows/`): each dataset's own only sets when it runs and calls the shared `build-dataset.yml`; `test.yml` typechecks and tests every push.
- **`data`**: the published output, one folder per dataset (each city, `indoor`, `platforms`, `places`). Never commit there by hand.

Each dataset is published one build at a time under `<dataset>/<build>/` (`<build>` is a hash of its content), and `<dataset>/current.json` names the current build. A build's files never change, so they can be cached for good; only `current.json` moves. The branch holds a single commit, which every workflow amends and force-pushes through `scripts/data-branch.sh`. When a timetable build fails, the published build stays and its `current.json` gains `failure: {code, detail, since}` (codes in `scripts/lib/failure.ts`), which the app shows riders until a build succeeds; builds report a known cause by throwing `BuildFailure`.

## What a city build writes

Every city writes `stops.json` (stations, platforms, entrances), `routes.json`, `coverage.json` (coverage grid and mode colours), the stop search index and, where it has them, route shapes and `network.json`. Route types are the app's (`tram`, `bus`…), never GTFS codes.

Cities built from a timetable also write (`scripts/lib/city.ts`):

- `departure_buckets/`: each stop's departures, grouped by station (`DepartureBucketFile`);
- `trip_buckets/`: each trip's stops, days and route (`TripBucketFile`);
- `schedule/<HH>.json`: the trips running in each hour, for matching live vehicles;
- `stop_times/<HH>.json` (Brno, DÚK, Jihlava): those trips' stop times, for matching vehicles without a trip and estimating delays.

Every timetable covers four service days, yesterday to the day after tomorrow (`getServiceDays` in `scripts/lib/time.ts`): yesterday's night trips still run after midnight.

## Cities

| City | Script | Source | Notes |
| --- | --- | --- | --- |
| Prague | `build-prague.ts` | PID GTFS and stop list | Stops, routes, shapes, metro network and held connections only; departures and vehicles come live from Golemio. Points of sale: `build-prague-pos.ts`, weekly. |
| Brno | `build-brno.ts` | KORDIS GTFS | Stable station ids, trip ids of older exports mapped onto current trips, shapes drawn by pfaedle on OSM (Czechia, Slovakia, Lower Austria). |
| Prešov | `build-presov.ts` | DPMP GTFS (monthly) | Stations built from same-named platforms, request stops and line colours added. |
| DÚK | `build-duk.ts` | CIS JŘ (JDF), Portabo stops, Spojenka trains | No GTFS: JDF calendars evaluated, stops placed on Portabo nodes and posts, shapes drawn by pfaedle on OSM. |
| IDZK | `build-idzk.ts` | IDZK GTFS | City-line stations merged into the regional ones, platforms listed twice folded into one, trains drawn by pfaedle. |
| Jihlava | `build-jihlava.ts` | CIS JŘ (JDF), the city's ArcGIS stop layer | No GTFS: DPMJ's JDF lines (shared with DÚK, `lib/jdf-timetable.ts`) placed on the city's ELP stops, each call on the platform its direction and lines name, shapes drawn by pfaedle on OSM. |

Each runs daily from `update-<city>.yml`.

## Indoor maps

`build-indoor.ts` (weekly) takes station floor plans from OpenStreetMap: `indoor/<station>.json` per station with `indoor/index.json`, and street-level platforms per city in `platforms/<city>.json`. A station networks share (`places/places.json`) gets one plan, under the first network's id.

## Stops shared by networks

`build-places.ts` (three times a day) writes `places/places.json`, which stations, platforms and lines of two networks are the same, as pairs of their own ids:

- **Stations** by the national number [Spojenka](https://www.spojenka.cz/jrdata)'s stop register relates to both ids; one it does not know by mode, name and position.
- **Platforms** of paired stations by the trips both networks list there: a line leaving both at one minute leaves from one platform. Those sharing no trip are paired by position where no other could be meant. DÚK's timetable names no platforms, so its trips come from Portabo's live boards and are kept for 30 days in `places/shared_trips.json.gz`.
- **Lines** (`shared-lines.ts`) by their national CIS JŘ number, trains by name, where both networks have them leaving a shared station at one minute.
- **`covered`**: the cells of `coverage.json` where one network has nothing the other lacks, so the app need not load it there.

Pairs the data gets wrong are set by hand in `scripts/places-overrides.json` (`<network>:<station id>`).

## Local development

```bash
npm install
npm run typecheck
npm test
npm run build:idzk    # or build:<dataset>, as package.json lists them
```

A build writes into the city's folder unless `OUT_DIR` points elsewhere. `GTFS_ZIP` pins the feed download and `BUILD_NOW` (epoch ms) the service days, to compare two versions of the scripts on the same input.

## License

**Scripts**: MIT, see [LICENSE](LICENSE).

**Data**: each city's timetable data is adapted from its source below (cut to four service days and split into small JSON files, besides the changes listed) and published under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), except `/jihlava`, which its stop source's ShareAlike terms keep under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). When you reuse it, credit the source and departs.app as the adapter, and state your own changes. The data are provided as is; their providers do not endorse departs.app.

| Output | Source (credit) | Source licence | Changes made here |
| --- | --- | --- | --- |
| `/prague` | [PID open data](https://pid.cz/o-systemu/opendata/): GTFS and stop list (ROPID) | CC BY 4.0 | Stops grouped into stations and merged platforms; routes, shapes, the metro network and held connections extracted. |
| `/brno` | [Jízdní řád IDS JMK ve formátu GTFS](https://data.brno.cz/datasets/379d2e9a7907460c8ca7fda1f3e84328) (Statutární město Brno, KORDIS JMK) | CC BY 4.0 | Station ids made stable, trip ids of older exports mapped onto current trips. |
| `/presov` | [GTFS – MHD Prešov](https://www.arcgis.com/home/item.html?id=f1033ca6c2f4461d9aba285e1c7cb079) (Dopravný podnik mesta Prešov, a.s.) | CC BY 4.0 | Monthly id prefixes stripped, stations synthesised, request stops and line colours added. |
| `/idzk` | [IDZK open data hub](https://datahub.idzk.cz/): GTFS (Koordinátor veřejné dopravy Zlínského kraje, s.r.o., KOVED) | CC BY 4.0 | Town-line stations merged into the regional ones beside them, empty name parts dropped. |
| `/duk` | [CIS JŘ timetables (JDF)](https://data.gov.cz/datová-sada?iri=https%3A%2F%2Fdata.gov.cz%2Fzdroj%2Fdatové-sady%2F66003008%2F1463646434) (Ministerstvo dopravy ČR) and [Portabo stops](https://lkod.portabo.cz/datasets) (Ústecký kraj) | [Open data without copyright or database rights](https://data.gov.cz/podmínky-užití/neobsahuje-autorská-díla/) | Filtered to the kraj, calendars evaluated, trips placed on Portabo platforms, lines named and coloured; no operator or personal data carried over. |
| `/jihlava` | [CIS JŘ timetables (JDF)](https://data.gov.cz/datová-sada?iri=https%3A%2F%2Fdata.gov.cz%2Fzdroj%2Fdatové-sady%2F66003008%2F1463646434) (Ministerstvo dopravy ČR) and the [MHD aktuálně stop layer](https://gis.jihlava-city.cz/server1/rest/services/verejnost/Ji_MHD_aktualni/MapServer) of the [Jihlava open data portal](https://opendata.jihlava.cz/) (Statutární město Jihlava) | Timetables: [open data without copyright or database rights](https://data.gov.cz/podmínky-užití/neobsahuje-autorská-díla/); stops: [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), the portal's licence for datasets that state none | Filtered to DPMJ's lines, calendars evaluated, ELP stops grouped into stations, trips placed on their platforms, lines named and coloured; no operator or personal data carried over. |

These parts carry their own terms and are **not** covered by CC BY 4.0 or CC BY-SA 4.0:

- **Route shapes drawn on OpenStreetMap** (`/brno`, `/duk`, `/jihlava`, and the `/idzk` lines its feed ships no shape for, by [pfaedle](https://github.com/ad-freiburg/pfaedle)) and **indoor maps and platforms** (`/indoor`, `/platforms`, each folder with its `LICENSE.md`): © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/).
- **Shared stops** (`/places`), derived from the stop and line register of [Spojenka](https://www.spojenka.cz/jrdata): free for non-commercial use only, as its publisher states.
- **DÚK train timetables** (the `/duk` trips `<numbers>-rail-<variant>`) from [Spojenka](https://www.spojenka.cz/jrdata): free for non-commercial use only, as its publisher states.
