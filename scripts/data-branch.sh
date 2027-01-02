#!/usr/bin/env bash
# The published `data` branch, as every workflow reads and writes it. Each dataset (a city, `indoor`,
# `platforms`, `places`) is one build at a time: its files under `<dataset>/<build>/`, where <build> is a hash of
# their content, and `<dataset>/current.json` (`{"build":"<build>"}`) naming it. A build's files never
# change under its path, so a cache may keep them for good; only current.json moves.
#
#   data-branch.sh seed <dataset> <dir>      copy the published build of <dataset> into <dir>
#   data-branch.sh view <dir>                link <dir>/<dataset> to each dataset's published build
#   data-branch.sh publish [--keep-failure] <dataset>...
#                                            publish out/<dataset> as each dataset's new build; a published
#                                            failure is cleared unless --keep-failure (a run that builds only
#                                            part of the dataset, such as points of sale)
#   data-branch.sh fail <dataset> [<file>]   mark the published build as no longer updating, with the failure
#                                            runBuild left in <file> (default failure.json)
#
# A failed build keeps the published one and adds to its current.json
# `"failure":{"code":"<FailureCode>","detail":"…","since":"<ISO time of the first failed run>"}`.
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
    fi
}

# A hash of every file's path and content under <dir>: the same output publishes as the same build.
content_hash() {
    (cd "$1" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) | sha256sum | cut -c1-12
}

# The `failure` object in <dataset>'s published current.json, as JSON; empty if it has none.
read_failure() {
    local pointer="$DATA_DIR/$1/current.json"
    if [ -f "$pointer" ]; then
        node -e 'const f = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).failure; if (f) process.stdout.write(JSON.stringify(f))' "$pointer"
    fi
}

# Writes <dataset>/current.json (in the current directory) naming <build>, with <failure> JSON when given.
write_pointer() {
    local dataset=$1 build=$2 failure=${3:-}
    if [ -n "$failure" ]; then
        printf '{"build":"%s","failure":%s}\n' "$build" "$failure" > "$dataset/current.json"
    else
        printf '{"build":"%s"}\n' "$build" > "$dataset/current.json"
    fi
}

# Runs <apply> <dataset>... in the data branch and amends its one commit with the result.
# --force-with-lease refuses if the branch moved while we were building; we then re-apply onto the new tip
# and retry, never overwriting another run. A build and its current.json land in one commit, so Pages never
# serves one without the other.
commit_and_push() {
    local apply=$1 attempt
    shift
    cd "$DATA_DIR"
    git config user.name github-actions
    git config user.email github-actions@users.noreply.github.com
    for attempt in 1 2 3; do
        git fetch --depth=1 origin data
        git reset -q --hard origin/data
        "$apply" "$@"
        git add -A "$@"
        if git diff --cached --quiet; then
            echo "No data change; nothing to publish."
            exit 0
        fi
        git commit -q --amend --no-edit --reset-author
        if git push --force-with-lease=data:"$(git rev-parse origin/data)" origin data; then return; fi
        echo "Branch moved while building; retrying ($attempt)."
    done
    echo "Could not publish after 3 attempts." >&2
    exit 1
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
    keep_failure=false
    if [ "${1:-}" = --keep-failure ]; then keep_failure=true; shift; fi
    declare -A builds
    for dataset in "$@"; do builds[$dataset]=$(content_hash "$OUT_DIR/$dataset"); done

    apply_publish() {
        local dataset build
        for dataset in "$@"; do
            build=${builds[$dataset]}
            if $keep_failure; then failure=$(read_failure "$dataset"); else failure=; fi
            rm -rf "$dataset"
            mkdir -p "$dataset"
            cp -a "$OUT_DIR/$dataset" "$dataset/$build"
            write_pointer "$dataset" "$build" "$failure"
        done
    }
    commit_and_push apply_publish "$@"
    for dataset in "$@"; do echo "Published $dataset as ${builds[$dataset]}."; done
    ;;
fail)
    dataset=$2
    failure_file=${3:-failure.json}
    [[ $failure_file = /* ]] || failure_file="$PWD/$failure_file"
    apply_fail() {
        local pointer="$1/current.json" build since failure
        if [ ! -f "$pointer" ]; then echo "$1 has no published build; nothing to mark."; return; fi
        build=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).build)' "$pointer")
        since=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).failure?.since ?? new Date().toISOString())' "$pointer")
        failure=$(node -e '
            const fs = require("fs");
            const file = process.argv[1];
            const record = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8"))
                : { code: "build_error", detail: "The build stopped before it ran" };
            process.stdout.write(JSON.stringify({ code: record.code, detail: record.detail, since: process.argv[2] }));
        ' "$failure_file" "$since")
        write_pointer "$1" "$build" "$failure"
    }
    commit_and_push apply_fail "$dataset"
    echo "Marked $dataset as failing."
    ;;
*)
    echo "usage: $0 seed <dataset> <dir> | view <dir> | publish [--keep-failure] <dataset>... | fail <dataset> [<file>]" >&2
    exit 2
    ;;
esac
