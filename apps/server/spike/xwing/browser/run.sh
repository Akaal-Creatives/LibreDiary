#!/usr/bin/env bash
# LD-19.2: run kat.ts in headless Chromium. Usage: spike/xwing/browser/run.sh <chrome-headless-shell> <out.json>
set -euo pipefail
[ $# -eq 2 ] || { echo "usage: $0 <chrome-headless-shell> <out.json>"; exit 2; }
CHROME=$1; OUT=$2; HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../../../../.." && pwd)
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
cp "$HERE/index.html" "$HERE"/../vectors/*.json "$W/"
cp "$(node -p "require.resolve('libsodium-wrappers-sumo', {paths:['$ROOT/packages/shared']}).replace(/modules-sumo\/.*/, 'modules-sumo-esm/libsodium-wrappers.mjs')")" "$W/sw.mjs"
cp "$(node -p "require.resolve('libsodium-sumo', {paths:[require('path').dirname(require.resolve('libsodium-wrappers-sumo', {paths:['$ROOT/packages/shared']}))]}).replace(/modules-sumo\/.*/, 'modules-sumo-esm/libsodium-sumo.mjs')")" "$W/ls.mjs"
node --no-warnings -e "const m=require('node:module'),fs=require('fs');fs.writeFileSync('$W/kat.mjs',m.stripTypeScriptTypes(fs.readFileSync('$HERE/../kat.ts','utf8')))"
node "$HERE/serve.mjs" "$W" & SP=$!
"$CHROME" --no-sandbox --disable-gpu --user-data-dir="$W/profile" http://127.0.0.1:8766/index.html >/dev/null 2>&1 & CP=$!
for _ in $(seq 1 60); do [ -f "$W/browser.json" ] && break; sleep 1; done
kill "$CP" "$SP" 2>/dev/null || true; wait 2>/dev/null || true
[ -f "$W/browser.json" ] || { echo "NO RESULT from the browser"; exit 1; }
cp "$W/browser.json" "$OUT"; echo "RESULT written to $OUT"
