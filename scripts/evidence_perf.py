"""Performance before/after for the acceptance rules that ask for a ratio, not a claim.

Two of the general rules in docs/ACCEPTANCE_2026-12-08.md are ratios against the locked baseline d6c54ee:
  * GET /api/bars, same interval, <= 1.5x the baseline
  * a 10 000-bar backtest, <= 1.2x the baseline wall clock

This measures both, in the same browser, on the same local series, with the baseline extracted with `git archive`
and pointed at the SAME data directory (TRADEX_DATA) so the two trees answer the identical query.

    python scripts/evidence_perf.py

Writes docs/acceptance/2026-12-08/perf_summary.json. Needs the hub and headless Chrome; the offline tests do not.
"""
import asyncio
import io
import json
import os
import statistics
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "docs", "acceptance", "2026-12-08")
BASELINE = "d6c54ee"
PY = os.path.join(ROOT, ".venv", "Scripts", "python.exe")
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
CDP_PORT = 9237
CDP = f"http://127.0.0.1:{CDP_PORT}"
SYMBOL = "SINAC_sh600519"
TF = "M15"
BARS = 10000

STRATEGY = """//@version=5
strategy("Perf probe", overlay=true, initial_capital=1000000)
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


def wait(url, secs=120):
    t0 = time.time()
    while time.time() - t0 < secs:
        if up(url):
            return True
        time.sleep(0.5)
    return False


def baseline_tree():
    d = tempfile.mkdtemp(prefix="tradex_perf_base_")
    p = subprocess.run(["git", "-C", ROOT, "archive", BASELINE], capture_output=True)
    if p.returncode:
        raise SystemExit(f"git archive {BASELINE} failed: {p.stderr.decode(errors='replace').strip()}")
    with tarfile.open(fileobj=io.BytesIO(p.stdout)) as t:
        t.extractall(d)
    return d


def time_bars(port, n=7):
    """Median of n identical /api/bars calls. urllib is used on both sides, so the client is not the variable."""
    url = (f"http://127.0.0.1:{port}/api/bars?symbol={SYMBOL}&tf={TF}&limit={BARS}&source=sina_cn")
    samples = []
    status = None
    rows = None
    for _ in range(n):
        t0 = time.perf_counter()
        with urllib.request.urlopen(url, timeout=120) as r:
            body = r.read()
            status = r.status
        samples.append(time.perf_counter() - t0)
        payload = json.loads(body)          # /api/bars answers with a bare list of bars
        rows = len(payload) if isinstance(payload, list) else len(payload.get("bars", []))
    return {"status": status, "bars": rows, "samples": [round(x, 4) for x in samples],
            "median": round(statistics.median(samples), 4), "min": round(min(samples), 4)}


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


async def backtest_timings(base, port, runs=3):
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
        find_key = (f"(DATA.instruments.find(i => i.brokers && i.brokers.sina_cn && "
                    f"i.brokers.sina_cn.some(o => o.ticker === {json.dumps(SYMBOL)})) || {{}}).key")
        key = None
        for _ in range(60):
            await s.ev("loadInstruments().then(() => true)", True)
            key = await s.ev(find_key)
            if key:
                break
            await asyncio.sleep(1.0)
        if not key:
            raise SystemExit("sh600519 is not in the instrument table")
        await s.ev(f"(Object.assign(st, {{key: {json.dumps(key)}, broker: 'sina_cn', ticker: {json.dumps(SYMBOL)}, tf: {json.dumps(TF)}}}), save(), paint(), push(), true)")
        if not await s.until(f"!!(BT_RANGE && BT_RANGE.bars > 500 && BT_RANGE.symbol === {json.dumps(SYMBOL)})", 120, 1.5):
            dbg = await s.ev("JSON.stringify({range: BT_RANGE, st: st && {key: st.key, ticker: st.ticker, tf: st.tf, broker: st.broker}, "
                             "bars: document.querySelector('#frame').contentWindow.labChart.barCount(), "
                             "status: document.querySelector('#hud') && document.querySelector('#hud').textContent})")
            raise SystemExit("the chart never loaded the series: " + str(dbg))
        await s.ev("(BT.override = true, BT.capital = 1000000, BT.commType = 'percent', BT.commValue = 0.05, "
                   "BT.slippage = 1, BT.margin = 100, BT.pyramiding = 0, BT.depth = 0, btSave(), true)")
        await s.ev(f"(ED.name = 'Perf probe', ED.source = {json.dumps(STRATEGY)}, BT_SRC = '__editor', renderStrategy(), true)")
        out = []
        for _ in range(runs):
            await s.ev("(BTR = null, true)")
            t0 = time.perf_counter()
            await s.ev("(document.querySelector('#dock .st-bar .btn.primary').click(), true)")
            ok = await s.until("!BT_BUSY && !!BTR && BTR.ok", 300, 0.2)
            dt = time.perf_counter() - t0
            if not ok:
                raise SystemExit("the backtest did not finish")
            out.append(round(dt, 3))
        state = json.loads(await s.ev("JSON.stringify({bars: BT_RANGE && BT_RANGE.bars, trades: BTR && BTR.trades && BTR.trades.length, "
                                      "net: BTR && BTR.stats && BTR.stats.netPnl})"))
        try:
            await s.call("Page.close")
        except Exception:
            pass
        return {"runs": out, "median": round(statistics.median(out), 3), **state}


async def main():
    os.makedirs(OUT, exist_ok=True)
    base_tree = baseline_tree()
    work_port, base_port = 8823, 8821
    env_work = dict(os.environ, HUB_HTTP_PORT=str(work_port), HUB_WS_PORT=str(work_port + 1), TRADEX_PRIVATE="0")
    env_base = dict(os.environ, HUB_HTTP_PORT=str(base_port), HUB_WS_PORT=str(base_port + 1), TRADEX_PRIVATE="0",
                    TRADEX_DATA=os.path.join(ROOT, "data"))
    servers = []
    chrome = None
    try:
        for port, tree, env, tag in ((base_port, base_tree, env_base, "baseline"), (work_port, ROOT, env_work, "working tree")):
            if up(f"http://127.0.0.1:{port}/api/status"):
                raise SystemExit(f"port {port} is already serving something: stop it first")
            print(f"starting {tag} hub/server.py on {port} ...", flush=True)
            servers.append(subprocess.Popen([PY, os.path.join(tree, "hub", "server.py")], cwd=tree, env=env,
                                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
            if not wait(f"http://127.0.0.1:{port}/api/status", 180):
                raise SystemExit(f"the {tag} hub did not answer on {port}")

        if up(f"{CDP}/json/version"):
            raise SystemExit(f"port {CDP_PORT} is already serving a browser: stop it first")
        profile = tempfile.mkdtemp(prefix="tradex-perf-")
        chrome = subprocess.Popen([CHROME, "--headless=new", f"--remote-debugging-port={CDP_PORT}", f"--user-data-dir={profile}",
                                   "--no-first-run", "--disable-gpu", "--window-size=1440,900", "about:blank"],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not wait(f"{CDP}/json/version", 60):
            raise SystemExit("Chrome did not open a DevTools port")

        bars_base = time_bars(base_port)
        bars_work = time_bars(work_port)
        print(f"/api/bars  baseline {bars_base['median']} s  ({bars_base['bars']} bars)  "
              f"working {bars_work['median']} s  ({bars_work['bars']} bars)  "
              f"ratio {bars_work['median'] / bars_base['median']:.2f}x", flush=True)

        bt_base = await backtest_timings(f"http://127.0.0.1:{base_port}", base_port)
        bt_work = await backtest_timings(f"http://127.0.0.1:{work_port}", work_port)
        print(f"backtest   baseline {bt_base['median']} s ({bt_base['bars']} bars, {bt_base['trades']} trades)  "
              f"working {bt_work['median']} s ({bt_work['bars']} bars, {bt_work['trades']} trades)  "
              f"ratio {bt_work['median'] / bt_base['median']:.2f}x", flush=True)

        res = {
            "baseline": BASELINE,
            "symbol": SYMBOL, "tf": TF, "bars_requested": BARS,
            "note": "both trees read the SAME data directory (TRADEX_DATA), same browser, same machine, cold-ish cache: "
                    "the first call of each side is included in the samples and reported as min/median",
            "api_bars": {"baseline": bars_base, "working": bars_work,
                         "ratio": round(bars_work["median"] / bars_base["median"], 3), "limit": 1.5},
            "backtest": {"baseline": bt_base, "working": bt_work,
                         "ratio": round(bt_work["median"] / bt_base["median"], 3), "limit": 1.2},
        }
        with open(os.path.join(OUT, "perf_summary.json"), "w", encoding="utf-8") as f:
            json.dump(res, f, ensure_ascii=False, indent=2)
        print("written: docs/acceptance/2026-12-08/perf_summary.json")
    finally:
        if chrome:
            chrome.terminate()
        for p in servers:
            p.terminate()


if __name__ == "__main__":
    asyncio.run(main())
