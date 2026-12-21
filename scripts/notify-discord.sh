#!/usr/bin/env bash
# Posts a failed update run to Discord: notify-discord.sh <workflow label>, with the failure runBuild left
# in failure.json when there is one. Does nothing without DISCORD_WEBHOOK_URL.
set -euo pipefail

label=$1
[ -n "${DISCORD_WEBHOOK_URL:-}" ] || { echo "DISCORD_WEBHOOK_URL not set; skipping"; exit 0; }
run_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-}"

LABEL=$label RUN_URL=$run_url node -e '
const fs = require("fs");
const f = fs.existsSync("failure.json") ? JSON.parse(fs.readFileSync("failure.json", "utf8")) : null;
const why = f ? `\`${f.code}\` ${f.detail ?? ""}`.trim() : "chyba workflowu (pozri log)";
const content = `🔴 **${process.env.LABEL} – data build zlyhal**: ${why}\nAppka ide ďalej na poslednom dobrom builde. <${process.env.RUN_URL}>`;
process.stdout.write(JSON.stringify({ username: "departs data", content, allowed_mentions: { parse: [] } }));
' | curl -sS --fail -H 'Content-Type: application/json' --data-binary @- "$DISCORD_WEBHOOK_URL"
