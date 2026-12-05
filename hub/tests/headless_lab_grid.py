"""End-to-end check of the Strategy Lab grid in a real browser (no Playwright needed).

Drives the shell (hub.html) over the DevTools protocol against a deep A-share M15 series and checks that
  * the panel reads the script's inputs and offers a 5 x 5 default sweep,
  * a narrowed grid runs to completion and every cell is filled,
  * `inputs` really reach the engine (the metric must vary across the grid, otherwise every cell is the same run),
  * the metric re-colours the picture without a second run,
  * Stop keeps the cells already finished,
  * no script is left on the chart afterwards.

Usage:
  1) start the hub:            .venv/Scripts/python.exe hub/server.py
  2) start headless Chrome:    chrome --headless=new --remote-debugging-port=9222 --user-data-dir=<tmp> about:blank
  3) run this:                 .venv/Scripts/python.exe hub/tests/headless_lab_grid.py [url]

Only the stdlib and `websockets` (already a hub dependency) are used.
"""
import asyncio
import base64
import json
import os
import sys
import urllib.parse
import urllib.request

CDP = "http://127.0.0.1:9222"
PAGE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8770/hub.html"
SHOTS = os.path.join(os.path.dirname(__file__), "..", "..", "data", ".tmp_shots")

STRATEGY = """//@version=5
strategy("Grid strat", overlay=true, initial_capital=100000)
fast = input.int(9, "Fast Length", minval=1)
slow = input.int(21, "Slow Length", minval=2)
f = ta.sma(close, fast)
s = ta.sma(close, slow)
if ta.crossover(f, s)
    strategy.entry("Long", strategy.long, 1)
if ta.crossunder(f, s)
    strategy.close("Long")
"""

fails = []


def check(name, ok, detail=""):
    print(("  ok   " if ok else "  FAIL ") + name + (f"  [{detail}]" if detail else ""))
    if not ok:
        fails.append(name)


def page_target(url):
    # One fresh tab per run. A tab that has been navigated many times (the other tests in this suite) can leave the
    # Pine worker wedged: the first run of a newly added script then never arrives. Creating a tab (never closing
    # every page at once) avoids both that and the close/create race.
    try:
        req = urllib.request.Request(f"{CDP}/json/new?{urllib.parse.quote(url, safe=':/?=&')}", method="PUT")
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.loads(r.read())["webSocketDebuggerUrl"]
    except Exception:
        with urllib.request.urlopen(f"{CDP}/json/list", timeout=10) as r:
            for t in json.loads(r.read()):
                if t.get("type") == "page":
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
        if r.get("exceptionDetails"):
            raise RuntimeError("JS exception: " + json.dumps(r["exceptionDetails"].get("exception", {}))[:400])
        return r.get("result", {}).get("value")

    async def until(self, expr, want=None, tries=40, delay=1.0):
        last = None
        for _ in range(tries):
            try:
                last = await self.eval(expr)
            except Exception as e:
                last, self.last_error = None, f"{type(e).__name__}: {str(e)[:160]}"
            if (want is None and last) or (want is not None and last == want):
                return last
            await asyncio.sleep(delay)
        return last

    async def shot(self, name):
        r = await self.call("Page.captureScreenshot", {"format": "png"})
        os.makedirs(SHOTS, exist_ok=True)
        with open(os.path.join(SHOTS, name), "wb") as f:
            f.write(base64.b64decode(r["data"]))
        print("       shot " + name)


async def main():
    import websockets

    async with websockets.connect(page_target(PAGE), max_size=None) as ws:
        s = Session(ws)
        await s.call("Runtime.enable")
        await s.call("Page.enable")
        await s.call("Emulation.setDeviceMetricsOverride", {"width": 1600, "height": 940, "deviceScaleFactor": 1, "mobile": False})
        await s.call("Page.navigate", {"url": PAGE})

        await s.until("document.readyState === 'complete'", tries=30)
        ready = await s.until("!!(document.querySelector('#frame') && document.querySelector('#frame').contentWindow.labChart)", tries=60)
        check("hub loads the chart engine", bool(ready), s.last_error or f"ready={ready!r}")
        if not ready:
            return 1

        # A deep series: a 3 x 3 grid has to be worth running. BT_RANGE only fills once the shell asks for it, and
        # candles arrive after setMarket, so ask again until the range is deep.
        await s.eval("(document.getElementById('frame').contentWindow.labChart.setMarket('SINAC_sh600519','M15'), true)")
        bars = 0
        for _ in range(30):
            bars = await s.eval("btRange().then(r => (r && r.bars) || 0)", await_promise=True) or 0
            if bars > 5000:
                break
            await asyncio.sleep(1.0)
        check("a deep data range is in hand", bars > 5000, f"bars={bars}")

        # The default 5 x 5 grid is a property of a fresh panel; earlier runs leave their own ranges behind.
        await s.eval("(localStorage.removeItem('chartHubLab'), localStorage.removeItem('chartHubLabPar'), LAB_PAR = {}, true)")

        await s.eval("(BT.override = true, BT.commType = 'percent', BT.commValue = 0.05, BT.slippage = 1, BT.margin = 100, "
                     "BT.pyramiding = 0, btSave(), true)")
        await s.eval(f"(ED.name = 'Grid strat', ED.source = {json.dumps(STRATEGY)}, BT_SRC = '__editor', true)")
        await s.eval("(document.querySelector('[data-panel=\"lab\"]').click(), true)")
        await s.until("!!document.querySelector('#dock .lab-par')", tries=20)

        rows = await s.eval("document.querySelectorAll('#dock .lab-prow[data-par]').length")
        check("the panel reads both inputs", rows == 2, f"rows={rows}")
        state = await s.eval("(document.querySelector('#labRunState') || {}).textContent || ''")
        check("two inputs default to a 5 x 5 grid", "5 × 5 = 25 runs" in (state or ""), state[:120])
        names = await s.eval("Array.from(document.querySelectorAll('#dock .lab-prow[data-par] .nm b')).map(b => b.textContent).join(',')")
        check("the axes are named after the variables", names == "fast,slow", names)

        # Narrow to 3 x 3 so the test stays quick, then run it for real.
        await s.eval("(LAB_PAR.fast = {on:true, from:5, to:13, step:4}, LAB_PAR.slow = {on:true, from:11, to:31, step:10}, "
                     "renderLab(), true)")
        state = await s.eval("(document.querySelector('#labRunState') || {}).textContent || ''")
        check("the narrowed grid is announced", "3 × 3 = 9 runs" in (state or ""), state[:120])

        await s.eval("(document.querySelector('#dock .st-bar .btn.primary').click(), true)")
        await s.until("!LAB_BUSY && LAB_RUN && LAB_RUN.rows.length === 9", tries=120, delay=1.0)
        done = await s.eval("JSON.stringify({busy:LAB_BUSY, rows:LAB_RUN?LAB_RUN.rows.length:0, ok:LAB_RUN?LAB_RUN.rows.filter(r=>r.ok).length:0})")
        d = json.loads(done or "{}")
        check("the grid finishes", d.get("rows") == 9 and d.get("ok") == 9, done)
        if d.get("rows") != 9:
            return 1

        cells = await s.eval("document.querySelectorAll('#labBody [data-x]').length")
        check("a cell per run", cells == 9, f"cells={cells}")
        nets = await s.eval("JSON.stringify(LAB_RUN.rows.map(r => Math.round(r.net * 100) / 100))")
        values = json.loads(nets or "[]")
        check("inputs reach the engine (the grid is not nine copies of one run)", len(set(values)) > 2, nets[:140])
        best = await s.eval("!!document.querySelector('#labBody .hc.best')")
        check("the best cell is marked", bool(best))
        det = await s.eval("(document.querySelector('#labBody .lab-det') || {}).textContent || ''")
        check("the picked cell explains itself", "Fast" in (det or "") and "Net" in (det or ""), (det or "")[:110])
        left = await s.eval("(document.querySelector('#frame').contentWindow.labChart.onChart() || []).filter(h => /Grid strat/.test(h.title)).length")
        check("nothing left on the chart", left == 0, f"left={left}")

        await s.shot("11_lab_heat_dark.png")

        # Re-colour without re-running: the runs are the expensive part, the colour is not.
        await s.eval("(() => { const m = document.querySelector('#labMetric'); m.value = 'ddPct';"
                     " m.dispatchEvent(new Event('change')); return true; })()")
        legend = await s.eval("(document.querySelector('#labBody .lab-legend') || {}).textContent || ''")
        again = await s.eval("JSON.stringify({metric:LAB.metric, rows:LAB_RUN.rows.length, busy:LAB_BUSY, prog:LAB_PROG.n})")
        a = json.loads(again or "{}")
        check("the metric switch recolours", a.get("metric") == "ddPct" and "Max drawdown" in (legend or ""), legend[:90])
        check("recolouring does not re-run", a.get("rows") == 9 and a.get("busy") is False and a.get("prog") == 9, again)

        await s.eval("(() => { const m = document.querySelector('#labMetric'); m.value = 'net';"
                     " m.dispatchEvent(new Event('change')); return true; })()")
        await s.eval("(document.querySelector('#labOut [data-labtab=\"rank\"]').click(), true)")
        await s.until("document.querySelectorAll('#labBody .st-tbl tbody tr').length === 9", tries=10)
        rk = await s.eval("JSON.stringify({rows:document.querySelectorAll('#labBody .st-tbl tbody tr').length, "
                          "first:document.querySelector('#labBody .st-tbl tbody tr').textContent.trim()})")
        r2 = json.loads(rk or "{}")
        check("the ranked view lists every run", r2.get("rows") == 9, rk[:120])
        check("the ranked view is sorted, not ordered by loop", r2.get("first", "").startswith("5"), r2.get("first"))
        await s.shot("12_lab_rank_dark.png")

        # Light mode: the same heatmap on a pale theme (before the Stop test, so the grid is still full).
        await s.eval("(HubSettingsSave(Object.assign(HubSettingsLoad(), {mode:'light'})), themeChanged(), true)")
        await s.eval("(Array.from(document.querySelectorAll('#dock .lab-rbar [data-labtab]')).find(b => b.textContent === 'Heatmap').click(), true)")
        await asyncio.sleep(2.5)
        await s.shot("13_lab_heat_light.png")
        tone = await s.eval("JSON.stringify((() => { const c = document.querySelector('#labBody .hc:not(.nil)'); "
                            "return c ? [getComputedStyle(c).backgroundColor, getComputedStyle(c).color] : null; })())")
        check("cells carry a computed colour in light mode", tone and "rgba(0, 0, 0, 0)" not in (tone or ""), (tone or "")[:110])
        await s.eval("(HubSettingsSave(Object.assign(HubSettingsLoad(), {mode:'dark'})), themeChanged(), true)")

        # Stop: keep what is done, do not finish the grid.
        await s.eval("(LAB_PAR.fast = {on:true, from:5, to:13, step:2}, LAB_PAR.slow = {on:true, from:11, to:31, step:5}, "
                     "LAB_PAR.fast = {on:true, from:5, to:13, step:2}, renderLab(), true)")
        await s.eval("(document.querySelector('#dock .st-bar .btn.primary').click(), true)")
        await s.until("LAB_RUN && LAB_RUN.rows.length >= 1", tries=40, delay=0.2)
        await s.eval("(Array.from(document.querySelectorAll('#dock .st-bar .btn')).find(b => b.textContent === 'Stop').click(), true)")
        await s.until("!LAB_BUSY", tries=60, delay=0.5)
        stopped = await s.eval("JSON.stringify({rows:LAB_RUN.rows.length, err:LAB_ERR, total:LAB_PROG.n})")
        st = json.loads(stopped or "{}")
        check("stop keeps the finished cells", 0 < (st.get("rows") or 0) < (st.get("total") or 0), stopped)
        check("stop says where it stopped", "Stopped after" in (st.get("err") or ""), st.get("err") or "")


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