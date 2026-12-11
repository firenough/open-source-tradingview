"""Indicator settings dialog must show all controls, even with long input labels (2026-12-11).

Vela hard-codes .vela-ind-dialog to 640px. Scripts such as "ICT Unicorn (M1D)" have a very long
input label; Vela sizes the first grid column to max-content and clips overflow-x, so the value
boxes on the right were cut off (see the user's screenshots). vela.html widens the dialog to 760px
(capped to the chart frame). This test adds a script with a deliberately long label, opens its
settings dialog and checks that every control sits inside the dialog's right edge.

Usage: start the hub and headless Chrome (see color_hex_input.py), then:
  .venv/Scripts/python.exe hub/tests/indicator_dialog_width.py
"""
import asyncio
import json
import sys
import urllib.parse
import urllib.request

CDP = "http://127.0.0.1:9222"
HUB = "http://127.0.0.1:8770/hub.html"

fails = []


def check(name, ok, detail=""):
    print(("  ok   " if ok else "  FAIL ") + name + (f"  [{detail}]" if detail else ""), flush=True)
    if not ok:
        fails.append(name)


def page_target(url):
    req = urllib.request.Request(f"{CDP}/json/new?{urllib.parse.quote(url, safe=':/?=&')}", method="PUT")
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())["webSocketDebuggerUrl"]


async def main():
    import websockets
    async with asyncio.timeout(180):
        async with websockets.connect(page_target(HUB), max_size=None) as ws:
            n = 0

            async def call(method, params=None):
                nonlocal n
                n += 1
                mid = n
                await ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
                while True:
                    msg = json.loads(await ws.recv())
                    if msg.get("id") == mid:
                        if "error" in msg:
                            raise RuntimeError(f"{method}: {msg['error']}")
                        return msg.get("result", {})

            async def ev(expr):
                r = await call("Runtime.evaluate", {"expression": expr, "returnByValue": True,
                                                    "awaitPromise": True, "userGesture": True})
                if r.get("exceptionDetails"):
                    raise RuntimeError("JS: " + json.dumps(r["exceptionDetails"])[:300])
                return r.get("result", {}).get("value")

            await call("Page.enable")
            await call("Runtime.enable")
            await call("Page.navigate", {"url": HUB})
            for _ in range(40):
                if await ev("!!(document.getElementById('frame') && document.getElementById('frame').contentWindow.ws"
                            " && document.getElementById('frame').contentWindow.ws.chart)") is True:
                    break
                await asyncio.sleep(0.5)
            await asyncio.sleep(2)

            # A deliberately long label (the exact failure mode from ICT Unicorn M1D), self-contained.
            pine = ('//@version=6\nindicator("Long label probe", overlay=true)\n'
                    "x = input.int(8, 'Order block rally-away (x block height, ICT 2 to 3; 0 = off)')\n"
                    "y = input.string('America/New_York', 'Session Timezone', options=['America/New_York','UTC'])\n"
                    "plot(close)\n")
            # Store the source in the frame's localStorage, then add it from there — no JS string escaping.
            await ev("(() => { const w = document.querySelector('#frame').contentWindow; "
                     "w.localStorage.setItem('__txProbe', " + json.dumps(pine) + "); return 1; })()")
            await ev("(() => { const w = document.querySelector('#frame').contentWindow; return w.eval("
                     "\"window.__h = ws.chart.addIndicator(localStorage.getItem('__txProbe'), {})\"); })()")
            await asyncio.sleep(3)
            await ev("(() => { const w = document.querySelector('#frame').contentWindow; return w.eval("
                     "\"ws.chart.renderer.openIndicatorSettings(window.__h.id)\"); })()")
            await asyncio.sleep(1.3)

            probe = r"""(() => { const d = document.querySelector('#frame').contentDocument;
              const p = [...d.querySelectorAll('[data-slot="dialog-positioner"]')]
                .find(x => getComputedStyle(x).display !== 'none');
              if (!p) return JSON.stringify({err:'no dialog'});
              const c = p.querySelector('[data-slot="dialog-content"]');
              const cr = c.getBoundingClientRect();
              const rights = [...c.querySelectorAll('.vela-ind-hug, input, select')]
                .map(h => h.getBoundingClientRect().right);
              return JSON.stringify({w: Math.round(cr.width), right: Math.round(cr.right),
                worst: Math.round(Math.max(...rights)), vw: d.defaultView.innerWidth});
            })()"""
            data = json.loads(await ev(probe))
            if "err" in data:
                check("indicator settings dialog opens", False, str(data))
            else:
                check("indicator settings dialog opens", True)
                check("dialog widened to 760px", data["w"] >= 750, str(data))
                check("dialog stays within the chart frame", data["right"] <= data["vw"], str(data))
                check("all controls fit inside the dialog", data["worst"] <= data["right"], str(data))
            await call("Page.close")

    print("PASS" if not fails else "FAIL: " + ", ".join(fails))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
