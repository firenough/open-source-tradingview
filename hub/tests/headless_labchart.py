"""End-to-end check of the Pine backtest data port in a real browser (no Playwright needed).

Drives an already-running headless Chrome over the DevTools protocol: opens vela.html, waits for a chart
with candles, then calls labChart.backtest / validate / dataRange and prints the outcome.

Usage:
  1) start the hub:            .venv/Scripts/python.exe hub/server.py
  2) start headless Chrome:    chrome --headless=new --remote-debugging-port=9222 --user-data-dir=<tmp> about:blank
  3) run this:                 .venv/Scripts/python.exe hub/tests/headless_labchart.py [url]

Only the stdlib and `websockets` (already a hub dependency) are used.
"""
import asyncio
import json
import sys
import urllib.request

CDP = "http://127.0.0.1:9222"
PAGE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8770/vela.html?pineDebug=1"

STRATEGY = """//@version=5
strategy("Cross strat", overlay=true, initial_capital=100000)
fast = ta.sma(close, 5)
slow = ta.sma(close, 10)
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long, 2)
if ta.crossunder(fast, slow)
    strategy.close("Long", comment="Bye")
"""

BROKEN = """//@version=5
indicator("broken")
plot(no_such_function(close))
"""


def page_target(url):
    """Create/open a tab for `url` and return its CDP websocket URL."""
    try:
        req = urllib.request.Request(f"{CDP}/json/new?{urllib.parse.quote(url, safe=':/?=&')}", method="PUT")
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.loads(r.read())["webSocketDebuggerUrl"]
    except Exception:
        with urllib.request.urlopen(f"{CDP}/json/list", timeout=10) as r:
            for t in json.loads(r.read()):
                if t.get("type") == "page" and t.get("url", "").startswith(url.split("?")[0]):
                    return t["webSocketDebuggerUrl"]
    raise SystemExit("no CDP page target (is Chrome running with --remote-debugging-port=9222?)")


import urllib.parse  # noqa: E402  (after the docstring helpers, keeps the import list short)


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
        r = await self.call("Runtime.evaluate", {"expression": expr, "returnByValue": True,
                                                "awaitPromise": await_promise, "userGesture": True})
        res = r.get("result", {})
        if r.get("exceptionDetails"):
            raise RuntimeError("JS exception: " + json.dumps(r["exceptionDetails"].get("exception", {}))[:400])
        return res.get("value")


async def main():
    import websockets

    async with websockets.connect(page_target(PAGE), max_size=None) as ws:
        s = Session(ws)
        await s.call("Runtime.enable")
        await s.call("Page.enable")
        await s.call("Page.navigate", {"url": PAGE})

        # The chart needs its history over /api/bars plus a WS tick; wait for it to have candles.
        bars = 0
        for _ in range(60):
            await asyncio.sleep(1)
            try:
                bars = await s.eval("window.labChart && window.labChart.barCount ? window.labChart.barCount() : 0") or 0
            except Exception:
                bars = 0
            if bars and bars > 100:
                break
        if not bars:
            print("FAIL: chart never got candles (barCount = 0)")
            return 1
        print(f"chart ready: {bars} bars")

        rng = await s.eval("JSON.stringify(window.labChart.dataRange())")
        print("dataRange:", rng)

        res = await s.eval(f"window.labChart.backtest({json.dumps(STRATEGY)})", await_promise=True)
        if not res or not res.get("ok"):
            print("FAIL backtest:", json.dumps(res)[:500])
            return 1
        stats = res.get("stats") or {}
        trades = res.get("trades") or []
        eq = res.get("equity") or {}
        print(f"backtest: title={res.get('title')!r} kind={res.get('kind')} bars={res.get('bar')} "
              f"complete={res.get('complete')} ms={res.get('ms')}")
        print(f"  warnings={len(res.get('warnings') or [])} plots={res.get('plots')}")
        print(f"  trades={stats.get('trades')} (open {stats.get('open')}) wins={stats.get('wins')} "
              f"losses={stats.get('losses')} winRate={stats.get('winRate')}")
        print(f"  netPnl={stats.get('netPnl')} grossProfit={stats.get('grossProfit')} grossLoss={stats.get('grossLoss')} "
              f"profitFactor={stats.get('profitFactor')} maxDD={stats.get('maxDrawdown')} equity={stats.get('equity')}")
        print(f"  equity points={len(eq.get('points') or [])} endPnl={eq.get('endPnl')}")
        if trades:
            t = trades[0]
            print(f"  first trade: {t['side']} qty={t['qty']} entry={t['entry'] and t['entry']['time']} "
                  f"exit={t['exit'] and t['exit']['time']} pnl={t['pnl']}")

        # The script must NOT be left on the chart (plan 4.1).
        left = await s.eval("window.labChart.onChart().filter(h => /Cross strat/.test(h.title)).length")
        print(f"  left on chart: {left} (must be 0)")

        val = await s.eval(f"window.labChart.validate({json.dumps(STRATEGY)})", await_promise=True)
        print(f"validate: ok={val.get('ok')} kind={val.get('kind')} warnings={len(val.get('warnings') or [])}")

        bad = await s.eval(f"window.labChart.validate({json.dumps(BROKEN)})", await_promise=True)
        print(f"broken script: ok={bad.get('ok')} error={str(bad.get('error'))[:120]}")

        # A-share M15 through the local bar store (deep history), the plan's acceptance market.
        switched = await s.eval("(window.labChart.setMarket('SINAC_sh600519','M15'), true)")
        abars = 0
        for _ in range(60):
            await asyncio.sleep(1)
            try:
                dr = json.loads(await s.eval("JSON.stringify(window.labChart.dataRange())"))
            except Exception:
                continue
            if dr.get("symbol") == "SINAC_sh600519" and (dr.get("bars") or 0) > 100:
                abars, arange = dr["bars"], dr
                break
        a_ok = False
        if abars:
            print(f"A-share M15: {abars} bars, {arange['from']}..{arange['to']} ({arange['days']} days)")
            ares = await s.eval(f"window.labChart.backtest({json.dumps(STRATEGY)})", await_promise=True)
            ast = (ares or {}).get("stats") or {}
            print(f"  backtest on A-share: ok={ares.get('ok')} ms={ares.get('ms')} trades={ast.get('trades')} "
                  f"netPnl={ast.get('netPnl')} maxDD={ast.get('maxDrawdown')} bars={ares.get('bar')}")
            a_ok = bool(ares.get("ok")) and (ast.get("trades") or 0) > 0
        else:
            print("A-share M15: skipped (symbol never loaded)")

        # Close this run's tab: a leaked hub tab keeps a chart and its Pine worker alive, and a pile of them
        # starves the next run (the chart engine then never reports ready).
        try:
            await s.call("Page.close")
        except Exception:
            pass

        ok = (stats.get("trades") or 0) > 0 and left == 0 and val.get("ok") and not bad.get("ok") and a_ok
        print("PASS" if ok else "FAIL")
        return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
