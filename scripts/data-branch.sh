#!/usr/bin/env bash
# The published `data` branch, as every workflow reads and writes it. Each dataset (a city, `indoor`,
# `platforms`) is one build at a time: its files under `<dataset>/<build>/`, where <build> is a hash of
# their content, and `<dataset>/current.json` (`{"build":"<build>"}`) naming it. A build's files never
# change under its path, so a cache may keep them for good; only current.json moves.
#
#   data-branch.sh seed <dataset> <dir>      copy the published build of <dataset> into <dir>
#   data-branch.sh view <dir>                link <dir>/<dataset> to each dataset's published build
#   data-branch.sh publish <dataset>...      publish out/<dataset> as each dataset's new build
#
# Run from the workspace holding `data-branch/` (the checked-out data branch) and `out/`.
set -euo pipefail

DATA_DIR="$PWD/data-branch"
OUT_DIR="$PWD/out"

# The directory of <dataset>'s published build; empty if it has none.
published_dir() {
    local dataset=$1 pointer="$DATA_DIR/$1/current.json" build
    if [ -f "$pointer" ]; then
        build=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).build)' "$pointer")
        echo "$DATA_DIR/$dataset/$build"
    elif [ -d "$DATA_DIR/$dataset" ]; then
        # Published before builds were versioned.
        echo "$DATA_DIR/$dataset"
    fi
}

# A hash of every file's path and content under <dir>: the same output publishes as the same build.
content_hash() {
    (cd "$1" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) | sha256sum | cut -c1-12
}

case "${1:-}" in
seed)
    mkdir -p "$3"
    src=$(published_dir "$2")
    if [ -n "$src" ]; then cp -a "$src/." "$3/"; fi
    ;;
view)
    mkdir -p "$2"
    for pointer in "$DATA_DIR"/*/; do
        dataset=$(basename "$pointer")
        ln -sfn "$(published_dir "$dataset")" "$2/$dataset"
    done
    ;;
publish)
    shift
    declare -A builds
    for dataset in "$@"; do builds[$dataset]=$(content_hash "$OUT_DIR/$dataset"); done

    cd "$DATA_DIR"
    git config user.name github-actions
    git config user.email github-actions@users.noreply.github.com
    # The branch holds exactly one commit, so publishing amends it. --force-with-lease refuses if it moved
    # while we were building; we then re-apply our datasets onto the new tip and retry, never overwriting
    # another run. The new build and its current.json land in one commit, so Pages never serves one without
    # the other.
    for attempt in 1 2 3; do
        git fetch --depth=1 origin data
        git reset -q --hard origin/data
        for dataset in "$@"; do
            build=${builds[$dataset]}
            rm -rf "$dataset"
            mkdir -p "$dataset"
            cp -a "$OUT_DIR/$dataset" "$dataset/$build"
            printf '{"build":"%s"}\n' "$build" > "$dataset/current.json"
            git add -A "$dataset"
        done
        if git diff --cached --quiet; then
            echo "No data change; nothing to publish."
            exit 0
        fi
        git commit -q --amend --no-edit --reset-author
        if git push --force-with-lease=data:"$(git rev-parse origin/data)" origin data; then
            for dataset in "$@"; do echo "Published $dataset as ${builds[$dataset]} on attempt $attempt."; done
            exit 0
        fi
        echo "Branch moved while building; retrying ($attempt)."
    done
    echo "Could not publish after 3 attempts." >&2
    exit 1
    ;;
*)
    echo "usage: $0 seed <dataset> <dir> | view <dir> | publish <dataset>..." >&2
    exit 2
    ;;
esac
