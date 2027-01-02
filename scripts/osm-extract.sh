#!/usr/bin/env bash
# What builds read of OpenStreetMap, cut from each region's whole download with osmium (installed if missing).
#
#   osm-extract.sh area <out.osm.pbf> <bbox> <region>...   everything in <bbox>, to draw route shapes on
#   osm-extract.sh indoor <dir> <region>...                the objects of indoor-tags.txt, as <dir>/<region>.geojsonseq
#
# Fails if any region cannot be downloaded, so a build never draws over a hole at a border.
set -euo pipefail

# Each region's downloads, preferred first: Geofabrik serves GitHub's runners far slower.
urls() {
    case "$1" in
    czech-republic) echo "https://download.openstreetmap.fr/extracts/europe/czech_republic-latest.osm.pbf https://download.geofabrik.de/europe/czech-republic-latest.osm.pbf" ;;
    slovakia) echo "https://download.openstreetmap.fr/extracts/europe/slovakia-latest.osm.pbf https://download.geofabrik.de/europe/slovakia-latest.osm.pbf" ;;
    # Geofabrik has Austria only whole.
    lower-austria) echo "https://download.openstreetmap.fr/extracts/europe/austria/niederosterreich-latest.osm.pbf https://download.geofabrik.de/europe/austria-latest.osm.pbf" ;;
    *) echo "unknown region: $1" >&2; return 1 ;;
    esac
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Downloads <region> to $work/<region>.osm.pbf.
download() {
    local region=$1 sources url start
    sources=$(urls "$region")
    for url in $sources; do
        start=$SECONDS
        if curl -fsSL --retry 3 --retry-all-errors --retry-delay 30 -o "$work/$region.osm.pbf" "$url"; then
            echo "$region: $(du -h "$work/$region.osm.pbf" | cut -f1) from $url in $((SECONDS - start)) s"
            return
        fi
        echo "$region: $url failed after $((SECONDS - start)) s" >&2
    done
    echo "no download of $region" >&2
    exit 1
}

if ! command -v osmium > /dev/null; then
    sudo apt-get update -q
    sudo apt-get install -y -q osmium-tool
fi

case "${1:-}" in
area)
    out=$2 bbox=$3
    shift 3
    mkdir -p "$(dirname "$out")"
    parts=()
    for region in "$@"; do
        download "$region"
        osmium extract -b "$bbox" "$work/$region.osm.pbf" -o "$work/$region-cut.osm.pbf"
        rm "$work/$region.osm.pbf"
        parts+=("$work/$region-cut.osm.pbf")
    done
    osmium merge "${parts[@]}" -o "$work/merged.osm.pbf"
    mv "$work/merged.osm.pbf" "$out"
    ;;
indoor)
    dir=$2
    shift 2
    mkdir -p "$dir"
    for region in "$@"; do
        download "$region"
        # tags-filter keeps the referenced nodes, so ways and multipolygons still export with their geometry.
        osmium tags-filter "$work/$region.osm.pbf" --expressions="$(dirname "$0")/indoor-tags.txt" -o "$work/$region-indoor.osm.pbf"
        osmium export "$work/$region-indoor.osm.pbf" -f geojsonseq --attributes type,id -o "$dir/$region.geojsonseq" --overwrite
        rm "$work/$region.osm.pbf"
    done
    ;;
*)
    echo "usage: $0 area <out.osm.pbf> <bbox> <region>... | indoor <dir> <region>..." >&2
    exit 2
    ;;
esac
