"""Local-font support in Settings, in a real browser (no Playwright needed).

What a page can and cannot do with the fonts installed on the machine:
  * it can use any of them by family name - no download involved;
  * it cannot list them without queryLocalFonts(), so the panel ships a few names plus a free-text field.

Checks:
  * a saved local font reaches --font, --mono (numbers) and the chart iframe;
  * picking "Any installed font..." and typing a family name applies it live and survives a reload;
  * the "use it for numbers too" switch falls back to Cascadia when off;
  * HubFontSafeName() cannot be used to break out of the CSS declaration.

Usage:
  1) start the hub:            .venv/Scripts/python.exe hub/server.py
  2) start headless Chrome:    chrome --headless=new --remote-debugging-port=9222 --user-data-dir=<tmp> --window-size=1600,1000 about:blank
  3) run this:                 .venv/Scripts/python.exe hub/tests/font_local.py

Only the stdlib and `websockets` (already a hub dependency) are used.
"""
import asyncio
import base64
import json
import os
import urllib.parse
import urllib.request

CDP = "http://127.0.0.1:9222"
HUB = "http://127.0.0.1:8770/hub.html"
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


READY = ("!!(document.getElementById('frame') && document.getElementById('frame').contentWindow.labChart "
         "&& document.getElementById('frame').contentWindow.labChart.barCount()>1000)")


async def reload(s):
    """Page.reload returns before the new document exists, so wait out the gap before touching the DOM."""
    await s.call("Page.reload")
    await asyncio.sleep(1.2)
    ok = await s.until(READY) and await s.until("document.readyState === 'complete'")
    if not ok:
        await asyncio.sleep(2.0)
        ok = await s.until(READY)
    return bool(ok)


async def run(s):
    await s.call("Page.navigate", {"url": HUB})
    ok = await s.until(READY)
    if not ok:
        check("chart loads", False, str(ok)[:80])
        return

    print("saved local font", flush=True)
    await s.eval("localStorage.setItem('chartHubTheme', JSON.stringify({preset:'graphite', font:'openmono'}));"
                 " localStorage.removeItem('chartHubFontList'); 'ok'")
    ok = await reload(s)
    check("reload with openmono", ok)
    font = await s.eval("getComputedStyle(document.documentElement).getPropertyValue('--font')")
    mono = await s.eval("getComputedStyle(document.documentElement).getPropertyValue('--mono')")
    body = await s.eval("getComputedStyle(document.body).fontFamily")
    frame = await s.eval("document.getElementById('frame').contentWindow.HubTheme.font")
    check("--font carries OpenMono", "OpenMono" in (font or ""), font)
    check("--mono follows a local face by default", "OpenMono" in (mono or ""), mono)
    check("body renders in OpenMono", "OpenMono" in (body or ""), body[:70])
    check("chart iframe got the same stack", "OpenMono" in (frame or ""), (frame or "")[:70])
    # A name that is not installed must fall through to the stack, not break the layout.
    await s.eval("localStorage.setItem('chartHubTheme', JSON.stringify({preset:'graphite', font:'custom', fontCustom:'No Such Face 99'}));"
                 " 'ok'")
    await reload(s)
    boxes = await s.eval("(() => { const r = document.getElementById('frame').getBoundingClientRect(); return [r.width, r.height]; })()")
    check("unknown family keeps the chart sized", bool(boxes and boxes[0] > 200 and boxes[1] > 100), str(boxes))

    print("settings panel: custom name", flush=True)
    await s.eval("localStorage.setItem('chartHubTheme', JSON.stringify({preset:'graphite', font:'system'})); 'ok'")
    await reload(s)
    await s.eval("document.querySelector('[data-panel=settings]').click(); 'ok'")
    await asyncio.sleep(0.4)
    opts = await s.eval("[...document.querySelectorAll('#dock select[data-tx-font-select] option')].map(o => o.value)")
    check("dropdown lists the local faces", all(k in (opts or []) for k in ("openmono", "berkeley", "f3270", "custom")), str(opts))
    await s.eval("(() => { const q = document.querySelector('#dock select[data-tx-font-select]'); q.value = 'custom';"
                 " q.dispatchEvent(new Event('change', {bubbles:true})); return 'ok'; })()")
    await asyncio.sleep(0.4)
    has_input = await s.eval("!!document.querySelector('#dock input[placeholder^=\"Family name\"]')")
    check("custom pick reveals the family field", bool(has_input))
    has_detect = await s.eval("[...document.querySelectorAll('#dock button')].some(b => b.textContent.startsWith('Detect'))")
    check("detect button present", bool(has_detect))
    await s.eval("(() => { const i = document.querySelector('#dock input[placeholder^=\"Family name\"]');"
                 " i.value = 'Berkeley Mono Trial'; i.dispatchEvent(new Event('input', {bubbles:true})); return 'ok'; })()")
    await asyncio.sleep(0.7)
    v = await s.eval("getComputedStyle(document.documentElement).getPropertyValue('--font')")
    saved = await s.eval("JSON.parse(localStorage.getItem('chartHubTheme')).fontCustom")
    frame = await s.eval("document.getElementById('frame').contentWindow.HubTheme.font")
    check("typing applies without a reload", "Berkeley Mono Trial" in (v or ""), v)
    check("the typed name is saved", saved == "Berkeley Mono Trial", str(saved))
    check("chart follows the typed name", "Berkeley Mono Trial" in (frame or ""), (frame or "")[:70])
    body = await s.eval("getComputedStyle(document.body).fontFamily")
    check("body really switches to Berkeley", "Berkeley Mono Trial" in (body or ""), body[:60])
    await s.shot("36_font_local.png")

    print("installed-font detection", flush=True)
    granted = False
    try:
        r = await s.call("Browser.grantPermissions", {"origin": "http://127.0.0.1:8770", "permissions": ["localFonts"]})
        granted = "error" not in r
    except Exception:
        granted = False
    if not granted:
        print("  skip  localFonts permission cannot be granted here")
    else:
        await s.eval("(() => { const b = [...document.querySelectorAll('#dock button')].find(x => x.textContent.startsWith('Detect'));"
                     " if (b) b.click(); return 'ok'; })()")
        await asyncio.sleep(2.5)
        n_opts = await s.eval("document.querySelectorAll('#dock datalist option').length")
        label = await s.eval("[...document.querySelectorAll('#dock button')].find(x => /found|Unsupported|Blocked/.test(x.textContent))?.textContent || ''")
        cached = await s.eval("(JSON.parse(localStorage.getItem('chartHubFontList') || '[]')).length")
        check("detect lists this machine's fonts", n_opts and n_opts > 20, f"{n_opts} options, button '{label}'")
        check("the list is remembered for next time", cached == n_opts, f"cached {cached}")
        # Picking one of the detected names must apply it, exactly like typing it by hand.
        pick = await s.eval("(() => { const o = [...document.querySelectorAll('#dock datalist option')].map(x => x.value);"
                            " const i = document.querySelector('#dock input[placeholder^=\"Family name\"]');"
                            " if (!o.length || !i) return ''; i.value = o[0]; i.dispatchEvent(new Event('input', {bubbles:true})); return o[0]; })()")
        await asyncio.sleep(0.7)
        v = await s.eval("getComputedStyle(document.documentElement).getPropertyValue('--font')")
        check("a detected name applies on pick", bool(pick) and pick in (v or ""), f"{pick} -> {v}")

    print("numbers switch", flush=True)
    await s.eval("(() => { const b = [...document.querySelectorAll('#dock label')].find(l => l.textContent.includes('for numbers'));"
                 " if (!b) return 'no'; b.querySelector('input').click(); return 'ok'; })()")
    await asyncio.sleep(0.4)
    mono = await s.eval("getComputedStyle(document.documentElement).getPropertyValue('--mono')")
    check("numbers fall back to Cascadia when off", "Cascadia" in (mono or ""), mono)
    nums = await s.eval("JSON.parse(localStorage.getItem('chartHubTheme')).fontNums")
    check("the switch is saved", nums is False, str(nums))

    print("name sanitiser", flush=True)
    got = await s.eval(r"""window.HubFontSafeName('Ev"il; } x\y')""")
    check("quotes/braces/backslash stripped", got == "Evil xy", str(got))
    long = await s.eval("window.HubFontSafeName('A'.repeat(200)).length")
    check("length is capped", long == 60, str(long))
    css = await s.eval("window.HubFontCss('custom', 'a\"; }body{display:none}')")
    check("stack stays inside the quotes", css.startswith('"a') and "}" not in css and ";" not in css, css)


async def main():
    ws = await __import__("websockets").connect(page_target(HUB), max_size=None)
    s = Session(ws)
    await s.call("Page.enable")
    await s.call("Runtime.enable")
    try:
        await run(s)
    finally:
        try:
            await s.call("Page.close")
        except Exception:
            pass
        await ws.close()
    print()
    print(f"{'ALL PASSED' if not fails else str(len(fails)) + ' FAILED'}")
    if fails:
        for f in fails:
            print("  - " + f)
        raise SystemExit(1)


asyncio.run(main())
