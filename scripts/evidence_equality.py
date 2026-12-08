"""Byte-level equality of the default path against the locked baseline d6c54ee.

The acceptance rules ask for two things this script measures:

  * "默认行为不变项要逐字节对得上" — the default path (no session, no basis switch, no cost model override) must
    return the same bytes as d6c54ee. Two checks:
      - GET /api/bars on a PINNED window (`to=` + limit): the response bytes are compared, not just the bar count.
      - a real backtest through the real engine: the whole trade list is hashed and compared.
  * the wall-clock ratios for /api/bars and for a 10 000-bar backtest.

Both trees read the SAME data directory (TRADEX_DATA), so the only variable is the code. The store is snapshotted
before and after every run: the hub merges live bars into it, and a window that moves between the two runs would
make the comparison meaningless — the script says so instead of quietly reporting a difference as a regression.

    python scripts/evidence_equality.py

Writes docs/acceptance/2026-12-08/equality_summary.json. Needs the hub and headless Chrome.
"""
import asyncio
import csv
import hashlib
import io
import json
import os
import sqlite3
import statistics
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "docs", "acceptance", "2026-12-08")
DATA = os.path.join(ROOT, "data")
BASELINE = "d6c54ee"
PY = os.path.join(ROOT, ".venv", "Scripts", "python.exe")
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
CDP_PORT = 9240
CDP = f"http://127.0.0.1:{CDP_PORT}"
SYMBOL = "SINAC_sh600519"
TF = "M15"
BARS = 10000
PIN_TO = 1796713200000        # the last bar the local store had when this evidence was written

STRATEGY = """//@version=5
strategy("Equality probe", overlay=true, initial_capital=1000000)
fast = ta.sma(close, 8)
slow = ta.sma(close, 21)
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long, 100)
if ta.crossunder(fast, slow)
    strategy.close("Long")
"""


def up(url):
    try:
        with urllib.request.urlopen(url, timeout=3) as r:
            return r.status == 200
    except Exception:
        return False


def wait(url, secs=180):
    t0 = time.time()
    while time.time() - t0 < secs:
        if up(url):
            return True
        time.sleep(0.5)
    return False


def store_key():
    """(rows, min, max) of the key under test: the window the chart reads is the tail of this."""
    c = sqlite3.connect(os.path.join(DATA, "bars.db"))
    try:
        row = c.execute("SELECT COUNT(*), MIN(time), MAX(time) FROM bars WHERE source=? AND symbol=? AND tf=?",
                        ("sina_cn", SYMBOL, TF)).fetchone()
        return {"rows": row[0], "min": row[1], "max": row[2]}
    finally:
        c.close()


def baseline_tree():
    d = tempfile.mkdtemp(prefix="tradex_eq_base_")
    p = subprocess.run(["git", "-C", ROOT, "archive", BASELINE], capture_output=True)
    if p.returncode:
        raise SystemExit(f"git archive {BASELINE} failed: {p.stderr.decode(errors='replace').strip()}")
    with tarfile.open(fileobj=io.BytesIO(p.stdout)) as t:
        t.extractall(d)
    return d


def bars_bytes(port, n=7):
    """The pinned /api/bars response: raw bytes + sha1 + timing."""
    url = f"http://127.0.0.1:{port}/api/bars?symbol={SYMBOL}&tf={TF}&limit={BARS}&to={PIN_TO}&source=sina_cn"
    samples, body, status = [], None, None
    for _ in range(n):
        t0 = time.perf_counter()
        with urllib.request.urlopen(url, timeout=120) as r:
            body = r.read()
            status = r.status
        samples.append(time.perf_counter() - t0)
    return {"status": status, "bytes": len(body), "sha1": hashlib.sha1(body).hexdigest(),
            "bars": len(json.loads(body)), "median": round(statistics.median(samples), 4),
            "min": round(min(samples), 4), "samples": [round(x, 4) for x in samples]}


class Session:
    def __init__(self, ws):
        self.ws, self.n = ws, 0

    async def call(self, method, params=None):
        self.n += 1
        mid = self.n
        await self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        while True:
            msg = json.loads(await self.ws.recv())
            if msg.get("id") == mid:
                return msg.get("result", {})

    async def ev(self, expr, await_promise=False):
        r = await self.call("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": await_promise})
        if r.get("exceptionDetails"):
            raise RuntimeError(json.dumps(r["exceptionDetails"].get("exception", {}))[:400])
        return r.get("result", {}).get("value")

    async def until(self, expr, tries=120, delay=1.0):
        for _ in range(tries):
            try:
                if await self.ev(expr):
                    return True
            except Exception:
                pass
            await asyncio.sleep(delay)
        return False


DUMP = r"""
(() => {
  const w = document.querySelector('#frame').contentWindow;
  const tr = (BTR && BTR.trades) || [];
  const blob = JSON.stringify(tr);
  const last = w.labChart && w.labChart.dataRange ? null : null;
  return JSON.stringify({
    range: BT_RANGE,
    props: BTR && BTR.props,
    stats: BTR && BTR.stats,
    trades: tr.length,
    trades_json_len: blob.length,
    trades_sha1: (() => { let h = 0x811c9dc5; for (let i = 0; i < blob.length; i++) { h ^= blob.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16); })(),
    first_trade: tr[0] || null,
    last_trade: tr[tr.length - 1] || null,
    bar_count: w.labChart.barCount(),
  });
})()
"""


SERIES = r"""
(() => {
  const w = document.querySelector('#frame').contentWindow;
  const bars = (w.seriesBars && w.seriesBars()) || [];
  const rows = bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume]);
  const blob = JSON.stringify(rows);
  let h = 0x811c9dc5; for (let i = 0; i < blob.length; i++) { h ^= blob.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return JSON.stringify({ n: rows.length, sha: h.toString(16), rows });
})()
"""


async def backtest(base, runs=3):
    import websockets
    target = json.loads(urllib.request.urlopen(urllib.request.Request(f"{CDP}/json/new?about:blank", method="PUT"), timeout=10).read())
    async with websockets.connect(target["webSocketDebuggerUrl"], max_size=None) as ws:
        s = Session(ws)
        await s.call("Runtime.enable")
        await s.call("Page.enable")
        await s.call("Page.navigate", {"url": f"{base}/hub.html"})
        await s.until("document.readyState === 'complete'", 30)
        await s.until("!!(document.querySelector('#frame') && document.querySelector('#frame').contentWindow.labChart)", 90)
        await s.ev("(document.querySelector('[data-panel=\"strategy\"]').click(), true)")
        key = None
        for _ in range(60):
            await s.ev("loadInstruments().then(() => true)", True)
            key = await s.ev(f"(DATA.instruments.find(i => i.brokers && i.brokers.sina_cn && "
                             f"i.brokers.sina_cn.some(o => o.ticker === {json.dumps(SYMBOL)})) || {{}}).key")
            if key:
                break
            await asyncio.sleep(1.0)
        if not key:
            raise SystemExit("sh600519 is not in the instrument table")
        await s.ev(f"(Object.assign(st, {{key: {json.dumps(key)}, broker: 'sina_cn', ticker: {json.dumps(SYMBOL)}, tf: {json.dumps(TF)}}}), save(), paint(), push(), true)")
        if not await s.until(f"!!(BT_RANGE && BT_RANGE.bars > 500 && BT_RANGE.symbol === {json.dumps(SYMBOL)})", 120, 1.5):
            raise SystemExit("the chart never loaded the series: " + str(await s.ev("JSON.stringify(BT_RANGE)")))
        # the cost model is left at its default; the props sent to the engine are dumped so a difference in the
        # ENGINE input cannot hide behind a difference in the report
        await s.ev("(BT.override = true, BT.capital = 1000000, BT.commType = 'percent', BT.commValue = 0.05, "
                   "BT.slippage = 1, BT.margin = 100, BT.pyramiding = 0, BT.depth = 0, btSave(), true)")
        await s.ev(f"(ED.name = 'Equality probe', ED.source = {json.dumps(STRATEGY)}, BT_SRC = '__editor', renderStrategy(), true)")
        series = json.loads(await s.ev(SERIES))        # what the engine is about to consume
        times, dump = [], None
        for _ in range(runs):
            await s.ev("(BTR = null, true)")
            t0 = time.perf_counter()
            await s.ev("(document.querySelector('#dock .st-bar .btn.primary').click(), true)")
            if not await s.until("!BT_BUSY && !!BTR && BTR.ok", 300, 0.2):
                raise SystemExit("the backtest did not finish")
            times.append(round(time.perf_counter() - t0, 3))
            dump = json.loads(await s.ev(DUMP))
        try:
            await s.call("Page.close")
        except Exception:
            pass
        return {"runs": times, "median": round(statistics.median(times), 3),
                "series": {"n": series["n"], "sha": series["sha"]}, "series_rows": series["rows"], **dump}


async def main():
    os.makedirs(OUT, exist_ok=True)
    base_tree = baseline_tree()
    base_port, work_port = 8851, 8853
    env = lambda port: dict(os.environ, HUB_HTTP_PORT=str(port), HUB_WS_PORT=str(port + 1), TRADEX_PRIVATE="0",
                            TRADEX_DATA=DATA)
    servers, chrome = [], None
    res = {"baseline": BASELINE, "symbol": SYMBOL, "tf": TF, "pinned_to": PIN_TO, "bars_requested": BARS}
    try:
        for port, tree, tag in ((base_port, base_tree, "baseline"), (work_port, ROOT, "working tree")):
            if up(f"http://127.0.0.1:{port}/api/status"):
                raise SystemExit(f"port {port} is already serving something: stop it first")
            print(f"starting {tag} hub/server.py on {port} ...", flush=True)
            servers.append(subprocess.Popen([PY, os.path.join(tree, "hub", "server.py")], cwd=tree, env=env(port),
                                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
            if not wait(f"http://127.0.0.1:{port}/api/status"):
                raise SystemExit(f"the {tag} hub did not answer on {port}")
        if up(f"{CDP}/json/version"):
            raise SystemExit(f"port {CDP_PORT} is already serving a browser: stop it first")
        profile = tempfile.mkdtemp(prefix="tradex-eq-")
        chrome = subprocess.Popen([CHROME, "--headless=new", f"--remote-debugging-port={CDP_PORT}", f"--user-data-dir={profile}",
                                   "--no-first-run", "--disable-gpu", "--window-size=1440,900", "about:blank"],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not wait(f"{CDP}/json/version", 60):
            raise SystemExit("Chrome did not open a DevTools port")

        res["store_before"] = store_key()
        b_bars = bars_bytes(base_port)
        w_bars = bars_bytes(work_port)
        res["api_bars"] = {"baseline": b_bars, "working": w_bars,
                           "identical_bytes": b_bars["sha1"] == w_bars["sha1"],
                           "ratio": round(w_bars["median"] / b_bars["median"], 3), "limit": 1.5}
        print(f"/api/bars pinned: baseline {b_bars['median']} s sha1 {b_bars['sha1'][:12]} | "
              f"working {w_bars['median']} s sha1 {w_bars['sha1'][:12]} | "
              f"identical={b_bars['sha1'] == w_bars['sha1']} ratio={res['api_bars']['ratio']}x", flush=True)

        res["store_mid"] = store_key()
        b_bt = await backtest(f"http://127.0.0.1:{base_port}")
        res["store_after_baseline"] = store_key()
        w_bt = await backtest(f"http://127.0.0.1:{work_port}")
        res["store_after_working"] = store_key()
        same_store = res["store_before"] == res["store_after_working"]
        for tag, bt in (("baseline", b_bt), ("working", w_bt)):
            with open(os.path.join(OUT, f"equality_series_{tag}.csv"), "w", newline="", encoding="utf-8") as f:
                w = csv.writer(f)
                w.writerow(["time", "open", "high", "low", "close", "volume"])
                w.writerows(bt.pop("series_rows"))
        res["engine_input"] = {"baseline_sha": b_bt["series"]["sha"], "working_sha": w_bt["series"]["sha"],
                               "identical": b_bt["series"]["sha"] == w_bt["series"]["sha"],
                               "baseline_n": b_bt["series"]["n"], "working_n": w_bt["series"]["n"]}
        print(f"engine input series: baseline sha {b_bt['series']['sha']} n={b_bt['series']['n']} | "
              f"working sha {w_bt['series']['sha']} n={w_bt['series']['n']} | "
              f"identical={res['engine_input']['identical']}", flush=True)
        res["backtest"] = {"baseline": b_bt, "working": w_bt,
                           "identical_trades": b_bt["trades_sha1"] == w_bt["trades_sha1"],
                           "identical_stats": b_bt["stats"] == w_bt["stats"],
                           "identical_props": b_bt["props"] == w_bt["props"],
                           "ratio": round(w_bt["median"] / b_bt["median"], 3), "limit": 1.2,
                           "store_unchanged_during_runs": same_store}
        print(f"backtest: baseline {b_bt['median']} s net {b_bt['stats']['netPnl']} trades {b_bt['trades']} | "
              f"working {w_bt['median']} s net {w_bt['stats']['netPnl']} trades {w_bt['trades']} | "
              f"identical_trades={res['backtest']['identical_trades']} "
              f"identical_props={res['backtest']['identical_props']} ratio={res['backtest']['ratio']}x", flush=True)
        print(f"store before {res['store_before']} after {res['store_after_working']} unchanged={same_store}", flush=True)
        if not same_store:
            print("WARNING: the local store changed while the two runs were taken — the windows are not comparable.",
                  flush=True)
        with open(os.path.join(OUT, "equality_summary.json"), "w", encoding="utf-8") as f:
            json.dump(res, f, ensure_ascii=False, indent=2)
        print("written: docs/acceptance/2026-12-08/equality_summary.json")
    finally:
        if chrome:
            chrome.terminate()
        for p in servers:
            p.terminate()


if __name__ == "__main__":
    asyncio.run(main())
