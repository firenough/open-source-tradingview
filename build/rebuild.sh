#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

bash bootstrap_engines.sh

if [ ! -f ../hub/vela.bundle.js.p0-bak ]; then
  cp ../hub/vela.bundle.js ../hub/vela.bundle.js.p0-bak
  echo "backed up current bundle to hub/vela.bundle.js.p0-bak"
fi

echo "== building pinets =="
(cd ../engine/pinets && npm install && npm run build:prod:all)

echo "== building vela-pinets =="
(cd ../engine/vela-pinets && npm install && npm run build)

echo "== installing build dependencies =="
npm install

echo "== rebuilding hub/vela.bundle.js =="
npm run build
npm run vendor

echo "== comparing with baseline =="
node check_engine.mjs --compare
