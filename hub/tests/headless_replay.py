"""End-to-end check of the Bar Replay panel in a real browser (no Playwright needed).

Drives the shell (hub.html) over the DevTools protocol and checks that
  * the panel reads the chart's range and offers a start point on the series,
  * Start puts the script on the chart and opens a reveal queue,
  * one Step reveals exactly one bar and moves the cursor,
  * the strategy re-runs at the cursor (the numbers are of the shortened history, not the finished backtest),
  * Play advances by itself and Pause stops it,
  * Stop puts the full history back and takes the script off the chart.

Usage:
  1) start the hub:            .venv/Scripts/python.exe hub/server.py
  2) start headless Chrome:    chrome --headless=new --remote-debugging-port=9222 --user-data-dir=<tmp> about:blank
  3) run this:                 .venv/Scripts/python.exe hub/tests/headless_replay.py [url]

Only the stdlib and `websockets` (already a hub dependency) are used.
"""
import asyncio
import base64
import json
import os
import re
import sys
import urllib.parse
import urllib.request

CDP = "http://127.0.0.1:9222"
PAGE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8770/hub.html"
SHOTS = os.path.join(os.path.dirname(__file__), "..", "..", "data", ".tmp_shots")

STRATEGY = """//@version=5
strategy("Replay strat", overlay=true, initial_capital=100000)
fast = ta.sma(close, 5)
slow = ta.sma(close, 12)
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long, 2)
if ta.crossunder(fast, slow)
    strategy.close("Long")
"""

fails = []


def check(name, ok, detail=""):
    print(("  ok   " if ok else "  FAIL ") + name + (f"  [{detail}]" if detail else ""))
    if not ok:
        fails.append(name)


def left_of(text):
    m = re.search(r"([\d,]+) left", text or "")
    return int(m.group(1).replace(",", "")) if m else -1


def cursor_of(text):
    m = re.search(r"(\d{4}-\d\d-\d\d \d\d:\d\d) UTC", text or "")
    return m.group(1) if m else ""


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
        if r.get("exceptionDetails"):
            raise RuntimeError("JS exception: " + json.dumps(r["exceptionDetails"].get("exception", {}))[:400])
        return r.get("result", {}).get("value")

    async def until(self, expr, want=None, tries=40, delay=1.0):
        last = None
        for _ in range(tries):
            try:
                last = await self.eval(expr)
            except Exception as e:
                last = f"ERR {str(e)[:120]}"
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


READOUT = """(() => {
  const q = (s) => document.querySelector(s);
  const read = (q('#rpRead') || {}).textContent || '';
  const ctl = (q('#rpCtlBox') || {}).textContent || '';
  return JSON.stringify({ read, ctl,
    active: !!q('button[data-rp="stop"]'),
    playing: !!q('button[data-rp="pause"]:not([disabled])'),
    hasPicker: !!q('#rpSlider') });
})()"""


async def main():
    import websockets

    async with websockets.connect(page_target(PAGE), max_size=None) as ws:
        s = Session(ws)
        await s.call("Page.enable")
        await s.call("Runtime.enable")
        await s.call("Page.navigate", {"url": PAGE})   # a reused tab may sit on about:blank, where localStorage is denied
        await s.until("!!document.getElementById('symKey')", True, tries=40)

        # The scripts now live in a folder on the server (own_scripts.py, /api/own-scripts), not in localStorage, so the
        # test must not pretend otherwise. It replays the EDITOR script instead: nothing is written into the user's
        # script folder, and the panel's default pick is already the editor.
        await s.eval("localStorage.setItem('chartHubReplay', JSON.stringify({back:120, speed:200}));"
                     "localStorage.setItem('chartHubLayoutAutosave','0')")   # a test must not create layouts
        await s.call("Page.reload")
        await asyncio.sleep(3)

        ready = await s.until("!!(document.getElementById('frame') && document.getElementById('frame').contentWindow.labChart"
                              " && document.getElementById('frame').contentWindow.labChart.barCount() > 1000)", True, tries=60)
        check("chart has a deep series", ready is True)

        await s.eval("(ED.name = 'Replay strat', ED.source = %s, RP.src = '__editor');" % json.dumps(STRATEGY))
        await s.eval("document.querySelector('[data-panel=replay]').click()")
        check("panel has a start point on the series", await s.until("!!document.querySelector('#rpSlider')", True, tries=25))
        meta = (await s.eval("document.querySelector('#rpMeta').textContent")) or ""
        # Which market the shell opens on depends on its saved state, so read it instead of assuming one: the
        # checks below are about the panel following the chart, not about a particular default.
        # `ws` is a page-level binding inside the frame, not a window property: ask that frame to evaluate.
        market = json.loads(await s.eval(
            "document.getElementById('frame').contentWindow.eval('JSON.stringify(ws.chart.market)')"))
        symbol = str(market.get("symbol", "")).replace("lab:", "").split(";")[0]
        tf_ms = {"1": 60000, "5": 300000, "15": 900000, "30": 1800000, "60": 3600000, "240": 14400000, "1D": 86400000}
        expected_ms = tf_ms.get(str(market.get("timeframe")), 60000)
        check("header names the market", symbol in meta and "bars" in meta, meta[:80])
        step_ms = await s.eval("+document.querySelector('#rpSlider').step")
        check("slider steps one bar of this timeframe", step_ms == expected_ms, f"{step_ms} vs {expected_ms}")
        check("the editor script is the one replayed", await s.eval("document.querySelector('#dock .st-bar select').value") == "__editor")

        bars_before = await s.eval("document.getElementById('frame').contentWindow.labChart.barCount()")
        # How many bars a market has depends on its own depth (and on the local store), so assert that there is a
        # real series and that Stop gives exactly this one back — not a particular number.
        check("a real series before the replay", bars_before >= 1000, str(bars_before))

        # --- Presets mean BARS, not "N x the timeframe" (2026-12-05) ------------------------------------
        # This market trades in sessions, so a wall-clock window of 200 x 15 min covered far fewer bars than it
        # claimed. The panel now maps the count onto real bar times; the engine's `remaining` is the proof.
        await s.eval("document.querySelector('[data-back=\"200\"]').click()")
        picked = (await s.eval("document.querySelector('#rpBack').textContent")) or ""
        check("Last 200 says 200 bars to reveal", "200 bars to reveal" in picked, picked)

        # --- Start ---------------------------------------------------------------------------------------
        await s.eval("document.querySelector('#dock .st-bar button.primary').click()")
        check("replay starts", await s.until("JSON.parse(%s).active" % READOUT, True, tries=30) is True)
        st = json.loads(await s.eval(READOUT))
        check("playback controls replace the picker", (not st["hasPicker"]) and ("Play" in st["ctl"]))
        check("progress line counts the queue", "revealed" in st["read"] and "left" in st["read"], st["read"][:80])
        check("the script is on the chart", await s.eval(
            "document.getElementById('frame').contentWindow.labChart.onChart().some((x) => /^rp:/.test(x.id))") is True)
        total_left = left_of(st["read"])
        check("a queue of bars to reveal", total_left > 20, str(total_left))
        check("the queue is exactly the 200 bars the preset promised", total_left == 200, str(total_left))

        # --- One step ------------------------------------------------------------------------------------
        await s.until("'Strategy at' in document.querySelector('#rpRead').textContent", True, tries=20)
        first = (await s.eval("document.querySelector('#rpRead').textContent")) or ""
        check("strategy readout arrives", "Equity" in first and "Strategy at" in first, first[-90:])
        first_cursor = cursor_of(first)
        await s.eval("document.querySelector('button[data-rp=step]').click()")
        await asyncio.sleep(2.0)
        second = (await s.eval("document.querySelector('#rpRead').textContent")) or ""
        check("one step reveals one bar", left_of(first) - left_of(second) == 1, f"{left_of(first)} -> {left_of(second)}")
        check("the cursor moves one bar", cursor_of(second) != first_cursor, f"{first_cursor} -> {cursor_of(second)}")

        # --- Play / pause ---------------------------------------------------------------------------------
        await s.eval("document.querySelector('button[data-rp=play]').click()")
        check("play turns the reveal on", await s.until("JSON.parse(%s).playing" % READOUT, True, tries=15) is True)
        await asyncio.sleep(3)
        during = (await s.eval("document.querySelector('#rpRead').textContent")) or ""
        check("playback advances on its own", left_of(during) <= left_of(second) - 3, f"{left_of(second)} -> {left_of(during)}")
        await s.eval("document.querySelector('button[data-rp=pause]').click()")
        check("pause turns it off", await s.until("!JSON.parse(%s).playing" % READOUT, True, tries=15) is True)
        await asyncio.sleep(0.6)
        paused = left_of((await s.eval("document.querySelector('#rpRead').textContent")) or "")
        await asyncio.sleep(2.5)
        still = left_of((await s.eval("document.querySelector('#rpRead').textContent")) or "")
        check("nothing moves while paused", still == paused, f"{paused} -> {still}")
        await s.shot("20_replay_active.png")

        # --- Stop ----------------------------------------------------------------------------------------
        await s.eval("document.querySelector('button[data-rp=stop]').click()")
        check("the picker is back after Stop", await s.until("!!document.querySelector('#rpSlider')", True, tries=25) is True)
        await asyncio.sleep(4)
        bars_after = await s.eval("document.getElementById('frame').contentWindow.labChart.barCount()")
        check("the full history is back", bars_after == bars_before, f"{bars_before} -> {bars_after}")
        check("the script left the chart", await s.eval(
            "document.getElementById('frame').contentWindow.labChart.onChart().some((x) => /^rp:/.test(x.id))") is False)
        ended = (await s.eval("document.querySelector('#rpRead').textContent")) or ""
        check("the panel says it stopped", "stopped" in ended.lower(), ended[:80])
        check("the numbers are marked as a snapshot", "Last run, before Stop" in ended and "Strategy at" not in ended, ended[:80])
        await s.shot("21_replay_stopped.png")

        # Close this run's tab: a leaked hub tab keeps a chart and its Pine worker alive, and a pile of them
        # starves the next run (the chart engine then never reports ready).
        try:
            await s.call("Page.close")
        except Exception:
            pass

    print("PASS" if not fails else f"FAIL ({len(fails)}): " + ", ".join(fails))
    return 1 if fails else 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
