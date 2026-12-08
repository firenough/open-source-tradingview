"""Real-data before/after for 建议 4 (per-instrument cost model).

Runs a real strategy on the real A-share series through the real engine and the real Tester panel, then reports the
same run twice: with the cost model off (the baseline report) and on. Nothing about the run changes between the two
— the model re-prices the fills the engine already produced — so the difference is exactly the cost difference.

This is an EVIDENCE generator: it needs the hub (hub/server.py) and headless Chrome. The offline test of the model
itself is hub/tests/cost_model.mjs.

    python scripts/evidence_cost_model.py

Writes docs/acceptance/2026-12-08/cost_model_*.csv and cost_model_summary.json.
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
PAGE = "http://127.0.0.1:8770/hub.html"
CDP = "http://127.0.0.1:9222"
SYMBOL = "SINAC_sh600519"
TF = "M15"
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"

STRATEGY = """//@version=5
strategy("Cost model evidence", overlay=true, initial_capital=1000000)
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


def wait(url, secs=60):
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
    server = chrome = None
    if not up("http://127.0.0.1:8770/api/status"):
        print("starting hub/server.py ...")
        server = subprocess.Popen([os.path.join(ROOT, ".venv", "Scripts", "python.exe"), os.path.join(ROOT, "hub", "server.py")],
                                  cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not wait("http://127.0.0.1:8770/api/status", 90):
            raise SystemExit("the hub did not answer on 8770")
    if not up(f"{CDP}/json/version"):
        print("starting headless Chrome ...")
        profile = tempfile.mkdtemp(prefix="tradex-evidence-")
        chrome = subprocess.Popen([CHROME, "--headless=new", f"--remote-debugging-port=9222", f"--user-data-dir={profile}",
                                   "--no-first-run", "--disable-gpu", "about:blank"],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not wait(f"{CDP}/json/version", 60):
            raise SystemExit("Chrome did not open a DevTools port")

    try:
        req = urllib.request.Request(f"{CDP}/json/new?about:blank", method="PUT")
        with urllib.request.urlopen(req, timeout=10) as r:
            target = json.loads(r.read())["webSocketDebuggerUrl"]
        async with websockets.connect(target, max_size=None) as ws:
            s = Session(ws)
            await s.call("Runtime.enable")
            await s.call("Page.enable")
            await s.call("Page.navigate", {"url": PAGE})
            await s.until("document.readyState === 'complete'", tries=30)
            # never write into the user's layout store from a script
            await s.eval("localStorage.setItem('chartHubLayoutAutosave','0')")
            await s.call("Page.reload")
            await s.until("document.readyState === 'complete'", tries=30)
            if not await s.until("!!(document.querySelector('#frame') && document.querySelector('#frame').contentWindow.labChart)", tries=90):
                raise SystemExit("the chart engine never became ready")

            # the A-share symbol, on its own feed. The plugin's symbol list is loaded by a background thread, so the
            # instrument table can still be missing it for a few seconds after the page is ready.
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
                raise SystemExit(f"{SYMBOL} is not in the instrument table (is the sina_cn source on?)")
            # open the Strategy panel first: BT_RANGE is only read while that panel is drawn
            await s.eval("(document.querySelector('[data-panel=\"strategy\"]').click(), true)")
            await s.eval(f"(Object.assign(st, {{key: {json.dumps(key)}, broker: 'sina_cn', ticker: {json.dumps(SYMBOL)}, tf: {json.dumps(TF)}}}), save(), paint(), push(), true)")
            got = await s.until(f"!!(BT_RANGE && BT_RANGE.bars > 500 && BT_RANGE.symbol === {json.dumps(SYMBOL)})", tries=120, delay=1.5)
            if not got:
                raise SystemExit(f"the chart never loaded {SYMBOL} (BT_RANGE={await s.eval('JSON.stringify(BT_RANGE)')})")

            # every bar the local store has, the panel's own assumptions, the cost model on
            print(f"chart loaded {SYMBOL} {TF}: {await s.eval('BT_RANGE.bars')} bars", flush=True)
            depth = int(os.environ.get("EVIDENCE_DEPTH", "0"))   # 0 = the chart's own 10 000 bars
            await s.eval(f"(BT.override = true, BT.capital = 1000000, BT.commType = 'percent', BT.commValue = 0.05, BT.slippage = 1, BT.margin = 100, "
                         f"BT.pyramiding = 0, BT.depth = {depth}, BT.costModel = 'auto', BT.costRates = {{}}, btSave(), true)")
            await s.eval(f"(ED.name = 'Cost model evidence', ED.source = {json.dumps(STRATEGY)}, BT_SRC = '__editor', renderStrategy(), true)")
            print(f"running the backtest at depth {depth} ...", flush=True)
            await s.eval("(document.querySelector('#dock .st-bar .btn.primary').click(), true)")
            ok = await s.until("!BT_BUSY && !!BTR", tries=300, delay=2.0, label="backtest")
            state = await s.eval("JSON.stringify({busy: BT_BUSY, ok: BTR && BTR.ok, err: BTR && BTR.error, has: BTR && BTR.hasStrategy, "
                                 "trades: BTR && BTR.trades && BTR.trades.length, bars: BT_RANGE && BT_RANGE.bars, "
                                 "btn: !!document.querySelector('#dock .st-bar .btn.primary'), panel: !!document.querySelector('#dock .st-meta')})")
            print("  run state: " + str(state), flush=True)
            if not ok or not json.loads(state).get("ok") or not json.loads(state).get("trades"):
                raise SystemExit("the backtest did not produce trades")

            data = json.loads(await s.eval("JSON.stringify({range: BTR.range, stats: BTR.stats, trades: BTR.trades, "
                                           "model: btCostModel().spec, sum: btCostRun().sum, closed: btCostRun().closed, "
                                           "rows: btCostRun().rows.map(r => ({enginePnl: r.enginePnl, engineComm: r.engineCommission, "
                                           "gross: r.gross, modelPnl: r.modelPnl, total: r.costs.total, "
                                           "entry: r.costs.entry, exit: r.costs.exit, side: r.trade.side, qty: r.trade.qty, "
                                           "open: !!r.trade.open}))})"))
            before = json.loads(await s.eval("(BT.costModel = 'off', BT_COST = null, JSON.stringify({net: btFacts().net, "
                                             "wins: btFacts().wins.length, losses: btFacts().losses.length, "
                                             "gp: btFacts().gp, gl: btFacts().gl, dd: btFacts().dd, label: btCostModel().label}))"))
            after = json.loads(await s.eval("(BT.costModel = 'auto', BT_COST = null, JSON.stringify({net: btFacts().net, "
                                            "wins: btFacts().wins.length, losses: btFacts().losses.length, "
                                            "gp: btFacts().gp, gl: btFacts().gl, dd: btFacts().dd, label: btCostModel().label}))"))
            await s.eval("(BT.costModel = 'auto', btSave(), true)")
            try:
                await s.call("Page.close")
            except Exception:
                pass
    finally:
        if chrome:
            chrome.terminate()
        if server:
            server.terminate()

    # ---- write the evidence ---------------------------------------------------------------------------
    rg, sm = data["range"], data["sum"]
    head = ["side", "qty", "entry_price", "exit_price", "engine_pnl", "engine_commission", "gross",
            "cost_commission", "cost_stamp_duty", "cost_transfer_fee", "cost_total", "net_after_model"]
    for name, rows in (("before", None), ("after", data["rows"])):
        path = os.path.join(OUT, f"cost_model_{name}.csv")
        with open(path, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow([f"# {SYMBOL} {TF} {rg['bars']} bars, {rg.get('from')}..{rg.get('to')}"])
            w.writerow([f"# {'engine basis (model off)' if rows is None else 'cost model: ' + after['label']}"])
            w.writerow(head)
            for i, t in enumerate(data["trades"]):
                if rows is None:
                    w.writerow([t["side"], t["qty"], (t.get("entry") or {}).get("price"), (t.get("exit") or {}).get("price"),
                                t.get("pnl"), t.get("commission"), "", "", "", "", "", ""])
                else:
                    r = rows[i]
                    c = r["entry"] or {}, r["exit"] or {}
                    sum_of = lambda k: (r["entry"] or {}).get(k, 0) + (r["exit"] or {}).get(k, 0)
                    w.writerow([t["side"], t["qty"], (t.get("entry") or {}).get("price"), (t.get("exit") or {}).get("price"),
                                r["enginePnl"], r["engineComm"], r["gross"], sum_of("commission"), sum_of("stamp"),
                                sum_of("transfer"), r["total"], r["modelPnl"]])
    summary = {
        "symbol": SYMBOL, "tf": TF, "bars": rg["bars"], "from": rg.get("from"), "to": rg.get("to"),
        "contract": rg.get("contract"), "model": after["label"],
        "before_net": before["net"], "after_net": after["net"],
        "before_wins_losses": [before["wins"], before["losses"]], "after_wins_losses": [after["wins"], after["losses"]],
        "cost_total_all_legs": sm["total"], "engine_commission_all_legs": sm["engineCommission"],
        "cost_delta": sm["total"] - sm["engineCommission"],
        "stamp_duty_total": sm["stamp"], "commission_total": sm["commission"], "transfer_total": sm["transfer"],
        "open_entry_cost": sm["openCost"], "closed_trades": data["closed"],
    }
    with open(os.path.join(OUT, "cost_model_summary.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=1)

    print(f"{SYMBOL} {TF}: {rg['bars']} bars, {data['closed']} closed trades")
    print(f"  model            : {after['label']}")
    print(f"  BEFORE net       : {before['net']:,.4f}   (engine commission {sm['engineCommission']:,.4f} over all legs)")
    print(f"  AFTER  net       : {after['net']:,.4f}   (model cost {sm['total']:,.4f} over all legs)")
    print(f"  difference       : {after['net'] - before['net']:,.4f}")
    print(f"  cost delta       : {summary['cost_delta']:,.4f}   (model cost - engine commission)")
    print(f"  stamp duty       : {sm['stamp']:,.4f}  (sell legs only: "
          f"{all((r['entry'] or {}).get('stamp', 0) == 0 for r in data['rows'] if r['side'] != 'short')})")
    print(f"  commission       : {sm['commission']:,.4f}   transfer fee {sm['transfer']:,.4f}   open entry cost {sm['openCost']:,.4f}")
    print(f"  wins/losses      : before {before['wins']}/{before['losses']}  after {after['wins']}/{after['losses']}")
    print(f"\nCSV + summary written to {OUT}")


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
