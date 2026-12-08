"""End-to-end check of the Strategy Tester panel in a real browser (no Playwright needed).

Drives the shell (hub.html) over the DevTools protocol: opens the Strategy panel, runs a Pine strategy through
labChart.backtest, and checks that
  * the data range and the fill assumptions are echoed,
  * the report has the four tabs and a trade table,
  * the assumptions really reach the engine (2% commission must lower net profit than 0.05%),
  * a broken script reports an error and leaves nothing on the chart.

Usage:
  1) start the hub:            .venv/Scripts/python.exe hub/server.py
  2) start headless Chrome:    chrome --headless=new --remote-debugging-port=9222 --user-data-dir=<tmp> about:blank
  3) run this:                 .venv/Scripts/python.exe hub/tests/headless_strategy.py [url]

Only the stdlib and `websockets` (already a hub dependency) are used.
"""
import asyncio
import json
import sys
import urllib.parse
import urllib.request

CDP = "http://127.0.0.1:9222"
PAGE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8770/hub.html"

STRATEGY = """//@version=5
strategy("Panel strat", overlay=true, initial_capital=1000000)
fast = ta.sma(close, 5)
slow = ta.sma(close, 10)
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long, 2)
if ta.crossunder(fast, slow)
    strategy.close("Long")
"""

BROKEN = """//@version=5
strategy("Broken", overlay=true)
if no_such_function(close) > 1
    strategy.entry("Long", strategy.long)
"""

fails = []


def check(name, ok, detail=""):
    print(("  ok   " if ok else "  FAIL ") + name + (f"  [{detail}]" if detail else ""))
    if not ok:
        fails.append(name)


def page_target(url):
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


class Session:
    def __init__(self, ws):
        self.ws, self.n, self.last_error = ws, 0, ""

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

    async def until(self, expr, want=None, tries=40, delay=1.0):
        """Poll an expression until it is truthy (or equals `want`). Returns the last value."""
        last = None
        for i in range(tries):
            try:
                last = await self.eval(expr)
            except Exception as e:
                last, self.last_error = None, f"{type(e).__name__}: {str(e)[:160]}"
            if (want is None and last) or (want is not None and last == want):
                return last
            await asyncio.sleep(delay)
        return last


async def main():
    import websockets

    async with websockets.connect(page_target(PAGE), max_size=None) as ws:
        s = Session(ws)
        await s.call("Runtime.enable")
        await s.call("Page.enable")
        await s.call("Page.navigate", {"url": PAGE})

        await s.until("document.readyState === 'complete'", tries=30)
        # A test must not write into the user's layout store: with autosave on, each run creates an empty "My layout".
        await s.eval("localStorage.setItem('chartHubLayoutAutosave','0')")
        await s.call("Page.reload")
        await s.until("document.readyState === 'complete'", tries=30)
        ready = await s.until("!!(document.querySelector('#frame') && document.querySelector('#frame').contentWindow.labChart)", tries=60)
        check("hub loads the chart engine", bool(ready), s.last_error or f"ready={ready!r}")
        if not ready:
            return 1

        # The chart needs candles before a range can be reported.
        await s.until("!!(BT_RANGE && BT_RANGE.bars)", tries=45)

        clicked = await s.eval("(document.querySelector('[data-panel=\"strategy\"]'), "
                               "document.querySelector('[data-panel=\"strategy\"]').click(), true)")
        await s.until("((document.querySelector('#dock .st-meta') || {}).textContent || '').includes('bars')", tries=30)
        meta = await s.eval("(document.querySelector('#dock .st-meta') || {}).textContent || ''")
        check("strategy panel opens", bool(clicked) and bool(meta), (meta or "")[:110])
        check("data range is echoed", "bars" in (meta or "") and "→" in (meta or ""), (meta or "")[:110])
        check("fill assumptions are echoed", "commission" in (meta or "") and "slippage" in (meta or ""))

        # A strategy in the editor, then Run. Pin the assumptions first: the panel remembers the last values,
        # and this check has to be true on a machine where someone left 2% commission in the panel.
        await s.eval("(BT.override = true, BT.commType = 'percent', BT.commValue = 0.05, BT.slippage = 1, BT.margin = 100, BT.pyramiding = 0, btSave(), true)")
        await s.eval(f"(ED.name = 'Panel strat', ED.source = {json.dumps(STRATEGY)}, BT_SRC = '__editor', renderStrategy(), true)")
        await s.eval("(document.querySelector('#dock .st-bar .btn.primary').click(), true)")
        await s.until("!BT_BUSY && !!BTR", tries=90)

        res = await s.eval("JSON.stringify({ok:BTR&&BTR.ok, err:BTR&&BTR.error, has:BTR&&BTR.hasStrategy, net:BTR&&BTR.stats&&BTR.stats.netPnl, "
                           "trades:BTR&&BTR.stats&&BTR.stats.trades, props:BTR&&BTR.props, bars:BTR&&BTR.range&&BTR.range.bars})")
        r = json.loads(res or "{}")
        check("backtest runs from the panel", bool(r.get("ok")) and bool(r.get("has")), json.dumps(r)[:160])
        check("props travel to the engine", (r.get("props") or {}).get("commission_value") == 0.05, json.dumps(r.get("props"))[:120])
        check("trades were produced", (r.get("trades") or 0) > 0, f"trades={r.get('trades')}")

        kv = await s.eval("Array.from(document.querySelectorAll('#dock .st-kv > div')).map(d => d.textContent).join(' | ')")
        check("overview shows net profit", "Net profit" in (kv or ""), (kv or "")[:120])
        check("overview shows drawdown", "Max drawdown" in (kv or ""))

        tabs = await s.eval("Array.from(document.querySelectorAll('#dock .st-tabbar [data-tab]')).map(b => b.textContent).join(',')")
        check("four report tabs", all((t or "") in (tabs or "") for t in ["Overview", "Performance", "Trades", "Risk"]), tabs)

        await s.eval("(document.querySelector('#dock [data-tab=\"trades\"]').click(), true)")
        rows = await s.until("document.querySelectorAll('#dock .st-tbl tbody tr').length", tries=10)
        check("trade table renders", (rows or 0) > 0, f"rows={rows}")
        csv_btn = await s.eval("!!document.querySelector('#btCsv')")
        check("CSV button appears on the trades tab", bool(csv_btn))

        await s.eval("(document.querySelector('#dock [data-tab=\"risk\"]').click(), true)")
        risk = await s.eval("Array.from(document.querySelectorAll('#dock .st-kv > div')).map(d => d.textContent).join(' | ')")
        check("risk tab has drawdown and streak", "Longest drawdown" in (risk or "") and "streak" in (risk or ""), (risk or "")[:110])

        # The assumptions must actually change the result: 2% commission costs more than 0.05%.
        first_net = r.get("net")
        await s.eval("(BT.commValue = 2, btSave(), renderStrategy(), true)")
        await s.eval("(document.querySelector('#dock .st-bar .btn.primary').click(), true)")
        await s.until("!BT_BUSY && !!BTR", tries=90)
        second_net = await s.eval("BTR && BTR.stats && BTR.stats.netPnl")
        check("commission override changes the result", second_net is not None and first_net is not None and second_net < first_net,
              f"{first_net} -> {second_net}")
        await s.eval("(BT.commValue = 0.05, btSave(), true)")

        # Slippage override must also reach the engine (props echo), and margins are clamped to 0..100.
        slip = await s.eval("(BT.slippage = 7, btProps().slippage)")
        check("slippage prop is passed as ticks", slip == 7, str(slip))
        margin = await s.eval("(BT.margin = 150, btProps().margin_long)")
        check("margin is clamped to 100", margin == 100, str(margin))
        await s.eval("(BT.slippage = 1, BT.margin = 100, btSave(), true)")

        # A broken script: an error in the panel, nothing on the chart.
        await s.eval(f"(ED.name = 'Broken', ED.source = {json.dumps(BROKEN)}, true)")
        await s.eval("(document.querySelector('#dock .st-bar .btn.primary').click(), true)")
        await s.until("!BT_BUSY && !!BTR", tries=60)
        note = await s.eval("(document.querySelector('#dock .st-note') || {}).textContent || ''")
        ok = await s.eval("!!(BTR && BTR.ok)")
        check("broken script reports an error", (not ok) and bool(note), (note or "")[:100])
        left = await s.eval("(document.querySelector('#frame').contentWindow.labChart.onChart() || []).filter(h => /Panel strat|Broken/.test(h.title)).length")
        check("nothing left on the chart", left == 0, f"left={left}")

        # Close this run's tab: a leaked hub tab keeps a chart and its Pine worker alive, and a pile of them
        # starves the next run (the chart engine then never reports ready).
        try:
            await s.call("Page.close")
        except Exception:
            pass

        print("PASS" if not fails else "FAIL: " + ", ".join(fails))
        return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
