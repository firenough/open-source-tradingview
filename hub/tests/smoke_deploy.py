"""Deployment smoke check against a RUNNING TradeX: both ports, the APIs, the file whitelist, live bars, the guards.

hub/tests/security_guard.py starts its own throwaway instance and tests the guard's rules. This one asks the
instance you actually deploy whether it is serving: start the hub, then run this. It never writes anything.

Run: .venv/Scripts/python.exe hub/tests/smoke_deploy.py
     ... --url http://127.0.0.1:8770 --symbol frxXAUUSD --source deriv
Exit: 0 all checks passed, 1 something failed (each FAIL line says what).
"""
import argparse
import asyncio
import json
import sys
import time
import urllib.error
import urllib.request

import websockets


def get(url, timeout=30):
    """-> (status, body). A refused connection comes back as (0, reason)."""
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")
    except Exception as e:
        return 0, f"{e.__class__.__name__}: {e}"


async def ws_probe(ws_url, origin, request=None):
    """One real WebSocket handshake; returns (status_or_0, first_payload_or_error). A chart request is sent after
    connecting, because the feed pushes nothing until asked (hub.html sends the same {"source","symbol","tf"})."""
    try:
        async with websockets.connect(ws_url, origin=origin, max_size=None, open_timeout=15) as ws:
            if request:
                await ws.send(json.dumps(request))
            try:
                return 101, json.loads(await asyncio.wait_for(ws.recv(), timeout=20))
            except asyncio.TimeoutError:
                return 101, None
    except Exception as e:
        text = str(e)
        return (403 if "403" in text else 0), text


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:8770")
    ap.add_argument("--ws", default="ws://127.0.0.1:8765", help="the data port (HUB_WS_PORT)")
    ap.add_argument("--source", default="deriv")
    ap.add_argument("--symbol", default="frxXAUUSD")
    ap.add_argument("--tf", default="M1")
    args = ap.parse_args()

    base = args.url.rstrip("/")
    ws_url = args.ws
    fails, n = [], 0

    def check(name, ok, detail=""):
        nonlocal n
        n += 1
        print(f"  {'ok  ' if ok else 'FAIL'} {name}" + (f"   {detail}" if not ok and detail else ""))
        if not ok:
            fails.append(name)

    print(f"instance {base}")

    code, body = get(f"{base}/api/health")
    check("GET /api/health -> 200 JSON", code == 200 and body.strip().startswith("{"), f"{code} {body[:80]}")

    # Feeds come up in the background: a restart answers /api/health long before Sina has its symbol list, so
    # give them a bounded moment instead of failing a perfectly healthy instance that was started seconds ago.
    deadline = time.time() + 30
    feeds, down, code = {}, [], 0
    while time.time() < deadline:
        code, body = get(f"{base}/api/status")
        feeds = {}
        if code == 200:
            try:
                feeds = json.loads(body)
            except ValueError:
                pass
        down = [k for k, v in feeds.items() if isinstance(v, dict) and not v.get("ok")]
        if feeds and not down:
            break
        time.sleep(1)
    up = [k for k, v in feeds.items() if isinstance(v, dict) and v.get("ok")]
    check("GET /api/status -> 200 with feeds", code == 200 and bool(feeds), f"{code} {body[:120]}")
    # A single exchange can be down for a minute after one SSL hiccup (the app marks it DOWN until the next
    # successful load), so assert the feed layer works rather than that the whole internet is up: that would make
    # this smoke test a network monitor and fail on a healthy instance.
    check(f"feeds answering ({len(up)}/{len(feeds)})", bool(up), f"none up; down: {down}")
    if down:
        print(f"  note  {len(down)} feed(s) not ok right now, looks transient: {', '.join(sorted(down))}")

    code, body = get(f"{base}/hub.html")
    check("GET /hub.html -> 200 page", code == 200 and "<html" in body.lower(), f"{code}")
    code, body = get(f"{base}/vela.html")
    check("GET /vela.html -> 200 page", code == 200 and "<html" in body.lower(), f"{code}")

    for path in ("/.env", "/hub/server.py", "/README.md", "/hub/vela.bundle.js.bak"):
        code, _ = get(f"{base}{path}")
        check(f"GET {path} -> 404 (not served)", code == 404, code)

    q = f"/api/bars?source={args.source}&symbol={args.symbol}&tf={args.tf}&limit=3"
    code, body = get(f"{base}{q}")
    bars = []
    if code == 200:
        try:
            bars = json.loads(body)
        except ValueError:
            pass
    ok = code == 200 and isinstance(bars, list) and len(bars) == 3 and all(
        {"time", "open", "high", "low", "close"} <= set(b) for b in bars)
    check(f"GET {q} -> 3 candles", ok, f"{code} {body[:120]}")

    status, payload = asyncio.run(ws_probe(ws_url, base, {"source": args.source, "symbol": args.symbol, "tf": args.tf}))
    check("WebSocket from this machine -> 101", status == 101, status)
    bars_seen = 0
    if isinstance(payload, dict):
        bars_seen = len(payload.get("bars") or [])
    check("WebSocket delivers candles for a chart", bars_seen > 0, f"first frame: {str(payload)[:100]}")

    status, _ = asyncio.run(ws_probe(ws_url, "https://evil.example"))
    check("WebSocket from a foreign page -> refused", status == 403, status)

    print(f"\n{'-' * 60}\n{n - len(fails)}/{n} passed" + (f", failed: {', '.join(fails)}" if fails else ""))
    return 1 if fails else 0


sys.exit(main())
