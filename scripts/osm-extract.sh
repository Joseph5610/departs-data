#!/usr/bin/env bash
# The OSM extract a build draws route shapes on: <bbox> cut from each region's download, merged into <out>.
#
#   osm-extract.sh <out.osm.pbf> <bbox> <region>...
#
# Fails if any region cannot be downloaded, so a build never draws over a hole at a border.
set -euo pipefail

# Each region's downloads, preferred first.
urls() {
    case "$1" in
    czech-republic) echo "https://download.geofabrik.de/europe/czech-republic-latest.osm.pbf https://download.openstreetmap.fr/extracts/europe/czech_republic-latest.osm.pbf" ;;
    slovakia) echo "https://download.geofabrik.de/europe/slovakia-latest.osm.pbf https://download.openstreetmap.fr/extracts/europe/slovakia-latest.osm.pbf" ;;
    # Geofabrik has Austria only whole; openstreetmap.fr has the state.
    lower-austria) echo "https://download.openstreetmap.fr/extracts/europe/austria/niederosterreich-latest.osm.pbf https://download.geofabrik.de/europe/austria-latest.osm.pbf" ;;
    *) echo "unknown region: $1" >&2; return 1 ;;
    esac
}

out=$1 bbox=$2
shift 2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

parts=()
for region in "$@"; do
    got=
    for url in $(urls "$region"); do
        start=$SECONDS
        if curl -fsSL --retry 3 --retry-all-errors --retry-delay 30 -o "$work/$region.osm.pbf" "$url"; then
            echo "$region: $(du -h "$work/$region.osm.pbf" | cut -f1) from $url in $((SECONDS - start)) s"
            got=1
            break
        fi
        echo "$region: $url failed after $((SECONDS - start)) s" >&2
    done
    if [ -z "$got" ]; then echo "no download of $region" >&2; exit 1; fi
    osmium extract -b "$bbox" "$work/$region.osm.pbf" -o "$work/$region-cut.osm.pbf"
    rm "$work/$region.osm.pbf"
    parts+=("$work/$region-cut.osm.pbf")
done
osmium merge "${parts[@]}" -o "$out" --overwrite
