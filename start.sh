#!/usr/bin/env sh
set -e
cd "$(dirname "$0")"
if [ ! -x .venv/bin/python ]; then
  python3 -m venv .venv
  .venv/bin/python -m pip install -r requirements.txt
fi
# Open the page only once the server answers on both ports (see scripts/open_when_ready.py).
.venv/bin/python scripts/open_when_ready.py &
echo "TradeX is starting; the page opens by itself at http://127.0.0.1:8770/hub.html"
exec .venv/bin/python hub/server.py
