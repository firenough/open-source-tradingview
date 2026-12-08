"""Real-data evidence for 建议 3 (random baseline).

Runs the real hub, the real engine and a real headless Chrome:
  1. backtests a real strategy on a real series (the same A-share M15 series the cost-model evidence uses),
  2. runs the random baseline TWICE (two independent seed bases) on the same window, same props, same cost model,
  3. reports N, the 5% / 50% / 95% quantiles, the seconds it took, and where the strategy's own net sits.

The baseline is a generated Pine strategy run by the same engine, so fills, commission, slippage and the cost model
are identical; only the entry bar and the holding time are random. Nothing is simulated in this script.

    .venv/Scripts/python.exe scripts/evidence_random_baseline.py

Writes docs/acceptance/2026-12-08/random_baseline_summary.json and random_baseline_nets.csv.
"""
import asyncio
import csv
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "docs", "acceptance", "2026-12-08")
PY = os.path.join(ROOT, ".venv", "Scripts", "python.exe")
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
CDP_PORT = 9234
CDP = f"http://127.0.0.1:{CDP_PORT}"
HTTP_PORT, WS_PORT = 8797, 8798
SYMBOL, TF = "SINAC_sh600519", "M15"
N = int(os.environ.get("RB_N", "200"))

STRATEGY = """//@version=5
strategy("Random baseline evidence", overlay=true, initial_capital=1000000)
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
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})

    async def eval(self, expr, await_promise=False):
        r = await self.call("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": await_promise})
        if r.get("exceptionDetails"):
            raise RuntimeError("JS: " + json.dumps(r["exceptionDetails"].get("exception", {}))[:400])
        return r.get("result", {}).get("value")

    async def until(self, expr, tries=60, delay=1.0, label=""):
        last = None
        for i in range(tries):
            try:
                last = await self.eval(expr)
            except Exception as e:
                last = None
                if label and i % 10 == 0:
                    print(f"  {label}: {type(e).__name__} {str(e)[:120]}", flush=True)
            if last:
                return last
            if label and i % 10 == 0:
                print(f"  {label}: waiting ({i}/{tries})", flush=True)
            await asyncio.sleep(delay)
        return last


async def main():
    import websockets

    os.makedirs(OUT, exist_ok=True)
    base = f"http://127.0.0.1:{HTTP_PORT}"
    env = dict(os.environ, HUB_HTTP_PORT=str(HTTP_PORT), HUB_WS_PORT=str(WS_PORT), TRADEX_PRIVATE="0")
    server = chrome = None
    if up(base + "/api/status"):
        raise SystemExit(f"port {HTTP_PORT} is already serving something: stop it first")
    print(f"starting hub/server.py on {HTTP_PORT} ...")
    server = subprocess.Popen([PY, os.path.join(ROOT, "hub", "server.py")], cwd=ROOT, env=env,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if not wait(base + "/api/status", 120):
        raise SystemExit("the hub did not answer")
    if up(f"{CDP}/json/version"):
        raise SystemExit(f"port {CDP_PORT} is already serving a browser: stop it first")
    print("starting headless Chrome ...")
    profile = tempfile.mkdtemp(prefix="tradex-evidence-")
    chrome = subprocess.Popen([CHROME, "--headless=new", f"--remote-debugging-port={CDP_PORT}", f"--user-data-dir={profile}",
                               "--no-first-run", "--disable-gpu", "--window-size=1440,900", "about:blank"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if not wait(f"{CDP}/json/version", 60):
        raise SystemExit("Chrome did not open a DevTools port")

    out = {}
    try:
        req = urllib.request.Request(f"{CDP}/json/new?about:blank", method="PUT")
        with urllib.request.urlopen(req, timeout=10) as r:
            target = json.loads(r.read())["webSocketDebuggerUrl"]
        async with websockets.connect(target, max_size=None) as ws:
            s = Session(ws)
            await s.call("Runtime.enable")
            await s.call("Page.enable")
            await s.call("Page.navigate", {"url": base + "/hub.html"})
            await s.until("document.readyState === 'complete'", tries=30)
            await s.eval("localStorage.setItem('chartHubLayoutAutosave','0')")
            await s.call("Page.reload")
            await s.until("document.readyState === 'complete'", tries=30)
            if not await s.until("!!(document.querySelector('#frame') && document.querySelector('#frame').contentWindow.labChart)", tries=90):
                raise SystemExit("the chart engine never became ready")

            find_key = (f"(DATA.instruments.find(i => i.brokers && i.brokers.sina_cn && "
                        f"i.brokers.sina_cn.some(o => o.ticker === {json.dumps(SYMBOL)})) || {{}}).key")
            key = None
            for _ in range(60):
                await s.eval("loadInstruments().then(() => true)", await_promise=True)
                key = await s.eval(find_key)
                if key:
                    break
                await asyncio.sleep(1.0)
            if not key:
                raise SystemExit(f"{SYMBOL} is not in the instrument table")
            await s.eval("(document.querySelector('[data-panel=\"strategy\"]').click(), true)")
            await s.eval(f"(Object.assign(st, {{key: {json.dumps(key)}, broker: 'sina_cn', ticker: {json.dumps(SYMBOL)}, tf: {json.dumps(TF)}}}), save(), paint(), push(), true)")
            if not await s.until(f"!!(BT_RANGE && BT_RANGE.bars > 500 && BT_RANGE.symbol === {json.dumps(SYMBOL)})", tries=120, delay=1.5):
                raise SystemExit(f"the chart never loaded {SYMBOL}")
            print(f"chart loaded {SYMBOL} {TF}: {await s.eval('BT_RANGE.bars')} bars", flush=True)

            await s.eval("(BT.override = true, BT.capital = 1000000, BT.commType = 'percent', BT.commValue = 0.05, BT.slippage = 1, BT.margin = 100, "
                         "BT.pyramiding = 0, BT.depth = 0, BT.costModel = 'auto', BT.costRates = {}, btSave(), true)")
            await s.eval(f"(ED.name = 'Random baseline evidence', ED.source = {json.dumps(STRATEGY)}, BT_SRC = '__editor', renderStrategy(), true)")
            print("running the strategy backtest ...", flush=True)
            await s.eval("(document.querySelector('#dock .st-bar .btn.primary').click(), true)")
            if not await s.until("!BT_BUSY && !!BTR && BTR.ok && BTR.trades && BTR.trades.length", tries=300, delay=2.0, label="backtest"):
                raise SystemExit("the backtest did not produce trades")
            strat = json.loads(await s.eval("JSON.stringify({net: btFacts().net, trades: btClosedRows().length, range: BTR.range, "
                                            "model: btCostModel().spec && btCostModel().spec.label, plan: rbPlan()})"))
            print(f"strategy: net {strat['net']:,.4f} over {strat['trades']} closed trades; plan {strat['plan']}", flush=True)

            runs = []
            for tag, seed0 in (("A", 1000), ("B", 9000)):
                await s.eval(f"(RB.n = {N}, RB.seed0 = {seed0}, RB.sum = null, RB.note = '', renderStrategy(), true)")
                await s.eval("(document.querySelector('#dock .rb-btn').click(), true)")
                t0 = time.time()
                ok = await s.until("!RB.busy", tries=int(N * 6) + 120, delay=2.0, label=f"baseline {tag}")
                wall = time.time() - t0
                res = json.loads(await s.eval("JSON.stringify({sum: RB.sum, note: RB.note, secs: RB.secs, verdict: RB.verdict, "
                                              "strategyNet: RB.strategyNet, nets: RB.nets, plan: RB.plan})"))
                res.update({"tag": tag, "seed0": seed0, "wall_seconds": round(wall, 1)})
                print(f"baseline {tag}: N={res['sum'] and res['sum']['n']} p5={res['sum'] and res['sum']['p5']} "
                      f"p50={res['sum'] and res['sum']['p50']} p95={res['sum'] and res['sum']['p95']} "
                      f"engine_seconds={res['secs']:.1f} wall={wall:.1f}s note={res['note']!r}", flush=True)
                runs.append(res)
            out = {"symbol": SYMBOL, "tf": TF, "n_requested": N, "strategy": strat, "baselines": runs}
            try:
                await s.call("Page.close")
            except Exception:
                pass
    finally:
        if chrome:
            chrome.terminate()
        if server:
            server.terminate()

    if not out:
        raise SystemExit("no result")
    a, b = out["baselines"][0], out["baselines"][1]
    stable = None
    if a.get("sum") and b.get("sum"):
        def rel(x, y):
            return abs(x - y) / max(1e-9, abs(x))
        stable = {"p5": rel(a["sum"]["p5"], b["sum"]["p5"]), "p50": rel(a["sum"]["p50"], b["sum"]["p50"]),
                  "p95": rel(a["sum"]["p95"], b["sum"]["p95"])}
        stable["within_10pct"] = all(v < 0.1 for v in (stable["p5"], stable["p50"], stable["p95"]))
    out["stability"] = stable
    # The 60 s budget: what N actually fits, measured rather than guessed.
    for r in out["baselines"]:
        if r.get("sum") and r["sum"]["n"]:
            per = r["secs"] / r["sum"]["n"]
            r["seconds_per_run"] = round(per, 3)
            r["n_within_60s"] = int(60 // per) if per > 0 else None
    with open(os.path.join(OUT, "random_baseline_summary.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    with open(os.path.join(OUT, "random_baseline_nets.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["# " + SYMBOL + " " + TF + " random baseline nets (one row per seed)"])
        w.writerow(["run", "seed", "net"])
        for r in out["baselines"]:
            for i, v in enumerate(r.get("nets") or []):
                w.writerow([r["tag"], r["seed0"] + i, v])
    print("\n--- summary ---")
    print(f"strategy net {out['strategy']['net']:,.4f} ({out['strategy']['trades']} closed trades, model: {out['strategy']['model']})")
    for r in out["baselines"]:
        sm = r.get("sum")
        print(f"  baseline {r['tag']} (seed0 {r['seed0']}): " + (f"N={sm['n']} p5={sm['p5']:,.2f} p50={sm['p50']:,.2f} p95={sm['p95']:,.2f}"
              f" in {r['secs']:.1f} s" if sm else f"NOT DONE: {r['note']}"))
        if r.get("verdict"):
            print("    " + r["verdict"]["text"])
    for r in out["baselines"]:
        if r.get("seconds_per_run"):
            print(f"  baseline {r['tag']}: {r['seconds_per_run']:.2f} s per run -> N = {r['n_within_60s']} fits the 60 s budget")
    if stable:
        print(f"  quantile drift between the two baselines: p5 {stable['p5']:.1%} p50 {stable['p50']:.1%} p95 {stable['p95']:.1%} "
              f"-> {'stable (<10%)' if stable['within_10pct'] else 'NOT stable'}")
    print(f"\nwritten to {OUT}")


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
