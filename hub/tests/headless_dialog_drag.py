"""Drag test for the floating dialogs, in a real browser (no Playwright needed).

Checks the two places a dialog can appear:
  * hub.html's own "Indicators, metrics, and strategies" panel (#indDlg .dlg) - header drag, saved offset,
    clamping to the window, close button still closes, double-click recentres.
  * vela.html's bundle dialogs ([data-slot="dialog-positioner"]) - the dialog-drag.js shim gives the same
    behaviour to Vela's own panels (indicator settings, chart settings, compare symbol ...).

Usage:
  1) start the hub:            .venv/Scripts/python.exe hub/server.py
  2) start headless Chrome:    chrome --headless=new --remote-debugging-port=9222 --user-data-dir=<tmp> about:blank
  3) run this:                 .venv/Scripts/python.exe hub/tests/headless_dialog_drag.py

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
HUB = "http://127.0.0.1:8770/hub.html"
VELA = "http://127.0.0.1:8770/vela.html"
SHOTS = os.path.join(os.path.dirname(__file__), "..", "..", "data", ".tmp_shots")

fails = []


def check(name, ok, detail=""):
    print(("  ok   " if ok else "  FAIL ") + name + (f"  [{detail}]" if detail else ""))
    if not ok:
        fails.append(name)


def page_target(url):
    req = urllib.request.Request(f"{CDP}/json/new?{urllib.parse.quote(url, safe=':/?=&')}", method="PUT")
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())["webSocketDebuggerUrl"]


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
            raise RuntimeError("JS exception: " + json.dumps(r["exceptionDetails"])[:300])
        return r.get("result", {}).get("value")

    async def until(self, expr, tries=45, delay=1.0):
        last = None
        for _ in range(tries):
            try:
                last = await self.eval(expr)
            except Exception as e:
                last = f"ERR {str(e)[:100]}"
            if last:
                return last
            await asyncio.sleep(delay)
        return last

    async def shot(self, name):
        os.makedirs(SHOTS, exist_ok=True)
        r = await self.call("Page.captureScreenshot", {"format": "png"})
        with open(os.path.join(SHOTS, name), "wb") as f:
            f.write(base64.b64decode(r["data"]))

    async def move(self, x, y, buttons=0, button="none"):
        await self.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y, "button": button, "buttons": buttons})

    async def drag(self, x0, y0, dx, dy, steps=10):
        await self.call("Input.dispatchMouseEvent", {"type": "mousePressed", "x": x0, "y": y0,
                                                     "button": "left", "buttons": 1, "clickCount": 1})
        for i in range(1, steps + 1):
            await self.move(round(x0 + dx * i / steps), round(y0 + dy * i / steps), 1, "left")
            await asyncio.sleep(0.02)
        await self.call("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": round(x0 + dx), "y": round(y0 + dy),
                                                     "button": "left", "buttons": 0, "clickCount": 1})
        await asyncio.sleep(0.2)

    async def dblclick(self, x, y):
        for n in (1, 2):
            await self.call("Input.dispatchMouseEvent", {"type": "mousePressed", "x": x, "y": y,
                                                         "button": "left", "buttons": 1, "clickCount": n})
            await self.call("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": x, "y": y,
                                                         "button": "left", "buttons": 0, "clickCount": n})
            await asyncio.sleep(0.04)
        await asyncio.sleep(0.3)

    async def click(self, x, y):
        await self.call("Input.dispatchMouseEvent", {"type": "mousePressed", "x": x, "y": y,
                                                     "button": "left", "buttons": 1, "clickCount": 1})
        await self.call("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": x, "y": y,
                                                     "button": "left", "buttons": 0, "clickCount": 1})
        await asyncio.sleep(0.25)


BOX = """(() => {
  const el = %s;
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
          tr: getComputedStyle(el).translate || "none"};
})()"""

GEO = """(() => { const w = innerWidth, h = innerHeight; return {vw: w, vh: h}; })()"""


async def hub_checks(s):
    print("hub.html / #indDlg", flush=True)
    await s.call("Page.navigate", {"url": HUB})
    ok = await s.until("!!(document.getElementById('frame') && document.getElementById('frame').contentWindow.labChart "
                       "&& document.getElementById('frame').contentWindow.labChart.barCount()>1000)")
    if not ok:
        check("chart loaded", False, str(ok)[:80])
        return
    check("chart loaded", True)
    await s.eval("localStorage.removeItem('chartHubIndDlgPos')")

    await s.eval("document.querySelector('[data-panel=indicators]').click()")
    await s.until("!!document.querySelector('#indDlg .dlg')")
    await asyncio.sleep(0.4)
    geo = await s.eval(GEO)
    start = await s.eval(BOX % "document.querySelector('#indDlg .dlg')")
    check("dialog opens", bool(start) and start["w"] > 400, str(start))
    # the panel is centred to start with, and the chart behind it shows through a light scrim
    check("opens centred", abs(start["l"] + start["w"] / 2 - geo["vw"] / 2) <= 3,
          f'{start["l"]}+{start["w"]}/2 vs {geo["vw"]}/2')
    scrim = await s.eval("getComputedStyle(document.getElementById('indDlg')).backgroundColor")
    check("scrim is light enough to read the chart", "rgba" in scrim and float(scrim.split(",")[3].strip(" )")) <= 0.35, scrim)

    head = await s.eval(BOX % "document.querySelector('#indDlg .dlg-h')")
    hx, hy = head["l"] + 220, head["t"] + head["h"] // 2          # title area, far from the close button
    await s.drag(hx, hy, 300, 90)
    moved = await s.eval(BOX % "document.querySelector('#indDlg .dlg')")
    check("header drag moves the panel", abs(moved["l"] - start["l"] - 300) <= 2 and abs(moved["t"] - start["t"] - 90) <= 2,
          f'{moved["l"] - start["l"]},{moved["t"] - start["t"]}')
    saved = await s.eval("localStorage.getItem('chartHubIndDlgPos')")
    check("offset is remembered", saved and [round(v) for v in json.loads(saved)] == [300, 90], str(saved))
    await s.shot("33_ind_dlg_dragged.png")

    # close with the X, then reopen: it comes back where it was left
    x = await s.eval(BOX % "document.querySelector('#indDlg .dlg-x')")
    await s.click(x["l"] + x["w"] // 2, x["t"] + x["h"] // 2)
    check("X still closes", await s.eval("document.getElementById('indDlg').hidden") is True)
    await s.eval("document.querySelector('[data-panel=indicators]').click()")
    await asyncio.sleep(0.4)
    again = await s.eval(BOX % "document.querySelector('#indDlg .dlg')")
    check("reopens at the saved spot", abs(again["l"] - moved["l"]) <= 2 and abs(again["t"] - moved["t"]) <= 2,
          f'{again["l"]},{again["t"]} vs {moved["l"]},{moved["t"]}')

    # a drag past the edge cannot park the panel out of reach
    head = await s.eval(BOX % "document.querySelector('#indDlg .dlg-h')")
    await s.drag(head["l"] + 220, head["t"] + head["h"] // 2, -3000, -2000)
    far = await s.eval(BOX % "document.querySelector('#indDlg .dlg')")
    check("drag is clamped to the window", far["l"] >= 8 - 1 and far["t"] >= 8 - 1, f'{far["l"]},{far["t"]}')
    await s.drag(far["l"] + 220, far["t"] + 22, 3000, 3000)
    corner = await s.eval(BOX % "document.querySelector('#indDlg .dlg')")
    check("clamped at the far corner too", corner["l"] + corner["w"] <= geo["vw"] - 8 + 2 and corner["t"] + 44 <= geo["vh"],
          f'{corner["l"] + corner["w"]} <= {geo["vw"] - 8}, top {corner["t"]}')

    # double-click the title bar: back to the centre, stored offset cleared
    corner = await s.eval(BOX % "document.querySelector('#indDlg .dlg')")
    hx, hy = corner["l"] + 220, corner["t"] + 22
    await s.dblclick(hx, hy)
    home = await s.eval(BOX % "document.querySelector('#indDlg .dlg')")
    check("double-click recentres", abs(home["l"] - start["l"]) <= 2 and abs(home["t"] - start["t"]) <= 2,
          f'{home["l"]},{home["t"]} vs {start["l"]},{start["t"]}')
    check("double-click clears the stored offset", await s.eval("localStorage.getItem('chartHubIndDlgPos')") is None)

    # a drag that starts on the close button is not a drag: the panel must stay put
    # (the drag ends inside the panel - a release out on the scrim is a click on the scrim, i.e. a close)
    before = await s.eval(BOX % "document.querySelector('#indDlg .dlg')")
    x = await s.eval(BOX % "document.querySelector('#indDlg .dlg-x')")
    await s.drag(x["l"] + x["w"] // 2, x["t"] + x["h"] // 2, -300, 0)
    after = await s.eval(BOX % "document.querySelector('#indDlg .dlg')")
    check("a drag starting on the X does not move the panel",
          abs(after["l"] - before["l"]) <= 1 and abs(after["t"] - before["t"]) <= 1,
          f'{after["l"]},{after["t"]} vs {before["l"]},{before["t"]}')

    # the dialog body still scrolls / selects: a drag that starts in the list must not move the panel
    body = await s.eval(BOX % "document.querySelector('#indDlg .dlg-list')")
    before = await s.eval(BOX % "document.querySelector('#indDlg .dlg')")
    await s.drag(body["l"] + 40, body["t"] + 40, 120, 120)
    still = await s.eval(BOX % "document.querySelector('#indDlg .dlg')")
    check("dragging the list does not move the panel", still["l"] == before["l"] and still["t"] == before["t"],
          f'{still["l"]},{still["t"]} vs {before["l"]},{before["t"]}')

    await s.eval("document.getElementById('indDlg').hidden = true")


async def vela_checks(s):
    print("vela.html / Vela's own dialogs (bundle drag, unchanged)", flush=True)
    await s.call("Page.navigate", {"url": VELA})
    await s.until("!!document.querySelector('canvas')")
    await asyncio.sleep(3)
    # Vela's bundle already moves its own dialogs (transform on the content). This test is here as a
    # guard: we must not add a second drag on top of it, or the dialog travels twice as far as the mouse.
    check("no extra drag layer on Vela dialogs", await s.eval("!!window.TxDialogDrag") is False)
    await s.eval("""window.VIS = () => [...document.querySelectorAll('[data-slot="dialog-positioner"]')]
      .find((p) => getComputedStyle(p).display !== 'none') || null; 1""")

    opened = await s.eval("(() => { const b = document.querySelector('.vela-widget-indicators'); if (!b) return 'no button';"
                          " b.click(); return 'ok'; })()")
    check("vela indicator dialog opens", opened == "ok", str(opened))
    await asyncio.sleep(1.0)
    content = "VIS().querySelector('[data-slot=\"dialog-content\"]')"
    start = await s.eval(BOX % content)
    check("dialog visible", bool(start) and start["w"] > 200, str(start))

    head = await s.eval(BOX % "VIS().querySelector('[data-slot=\"dialog-header\"]')")
    await s.drag(head["l"] + 120, head["t"] + head["h"] // 2, -180, 120)
    moved = await s.eval(BOX % content)
    check("Vela's own drag still moves it exactly once",
          abs(moved["l"] - start["l"] + 180) <= 2 and abs(moved["t"] - start["t"] - 120) <= 2,
          f'{moved["l"] - start["l"]},{moved["t"] - start["t"]}')
    await s.shot("34_vela_dlg_dragged.png")

    # the close button is still a close button, not a grip
    cx = await s.eval(BOX % "VIS().querySelector('.vela-dialog-close')")
    if cx:
        await s.click(cx["l"] + cx["w"] // 2, cx["t"] + cx["h"] // 2)
        await asyncio.sleep(0.4)
        check("Vela dialog closes with its X", await s.eval("!VIS()") is True)
    else:
        check("Vela dialog has a close button", False)


async def main():
    async with asyncio.timeout(600):
        async with __import__("websockets").connect(page_target(HUB), max_size=None) as ws:
            s = Session(ws)
            await s.call("Page.enable")
            await s.call("Runtime.enable")
            try:
                await hub_checks(s)
                await vela_checks(s)
            finally:
                await s.shot("35_dialog_drag_final.png")
                try:
                    await s.call("Page.close")
                except Exception:
                    pass
    print("PASS" if not fails else "FAIL: " + ", ".join(fails))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
