"""Real-panel regression for Settings > Font > Font size (2026-12-11).

The page originally had no font-size control. This drives the actual slider, then checks that:
  * the value is saved in chartHubTheme and survives a reload,
  * px font sizes in the shell (dock) AND in the chart iframe scale by the same factor,
  * layout (panel padding, chart frame rectangle) is unchanged -- it is a font change, not page zoom,
  * 100% restores the original computed sizes.

Usage (after starting the hub and a headless Chrome with --remote-debugging-port=9222):
  .venv/Scripts/python.exe hub/tests/font_size_ui.py
"""
import asyncio
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from color_hex_input import Session, page_target

HUB = "http://127.0.0.1:8770/hub.html"

MEASURE = r"""JSON.stringify((() => {
  const d = document, f = d.querySelector('#frame'), w = f && f.contentWindow, id = w && w.document;
  const fs = (el) => { const x = el && getComputedStyle(el).fontSize; return x ? parseFloat(x) : null; };
  const r = (el) => { const b = el && el.getBoundingClientRect(); return b ? [Math.round(b.width), Math.round(b.height)] : null; };
  return {
    saved: HubSettingsLoad().fontScale,
    label: fs(d.querySelector('.set label')),
    h3: fs(d.querySelector('#dock h3')),
    preview: fs(d.querySelector('[data-tx-font-preview]')),
    innerTop: id ? fs(id.querySelector('#top')) : null,
    padding: d.querySelector('.set') ? getComputedStyle(d.querySelector('.set')).paddingLeft : null,
    frameRect: r(f)
  };
})())"""


async def wait_ready(s: Session):
    for _ in range(80):
        if await s.eval("!!(window.HubSettingsLoad && document.querySelector('#frame'))") is True:
            inner = await s.eval("(() => { const f=document.querySelector('#frame'); return !!(f.contentWindow && f.contentDocument && f.contentDocument.querySelector('#top')); })()")
            if inner:
                return True
        await asyncio.sleep(0.25)
    return False


def close(a, b, tol=0.26):
    return a is not None and b is not None and abs(a - b) <= tol


async def main():
    import websockets

    failures = []

    def check(name, ok, detail=""):
        print(("PASS  " if ok else "FAIL  ") + name + (f"  [{detail}]" if detail else ""))
        if not ok:
            failures.append(name)

    async with websockets.connect(page_target(HUB), max_size=None) as ws:
        s = Session(ws)
        await s.call("Page.enable")
        await s.call("Runtime.enable")
        await s.call("Page.navigate", {"url": HUB})
        if not await wait_ready(s):
            check("page and chart frame ready", False)
            print("\nFAIL: page and chart frame ready")
            return 1
        check("page and chart frame ready", True)

        await s.eval("localStorage.removeItem('chartHubTheme'); location.reload(); true")
        await asyncio.sleep(1.5)
        if not await wait_ready(s):
            check("ready after clean reload", False)
            return 1
        await s.eval("document.querySelector('[data-panel=settings]').click(); true")
        await asyncio.sleep(0.4)
        slider = await s.eval("!!document.querySelector('[data-tx-font-size]')")
        check("font size slider present", slider is True)

        before = json.loads(await s.eval(MEASURE) or "{}")
        check("default is 100%", before.get("saved") == 100, str(before))
        # Vela injects part of its CSS after theme.js; give the scheduled refresh a moment.
        await s.eval("(() => { const f=document.querySelector('#frame'); return !!f.contentWindow.HubFontScaleRefresh && f.contentWindow.HubFontScaleRefresh() >= 0; })()")
        await asyncio.sleep(0.2)
        before = json.loads(await s.eval(MEASURE) or "{}")

        await s.eval("(() => { const i=document.querySelector('[data-tx-font-size]'); i.value='125'; i.dispatchEvent(new Event('input',{bubbles:true})); return true; })()")
        await asyncio.sleep(0.5)
        after = json.loads(await s.eval(MEASURE) or "{}")
        check("saved at 125%", after.get("saved") == 125, str(after))
        check("shell label scaled", close(after.get("label"), before.get("label", 12) * 1.25), f"{before.get('label')} -> {after.get('label')}")
        check("shell heading scaled", close(after.get("h3"), before.get("h3", 11) * 1.25), f"{before.get('h3')} -> {after.get('h3')}")
        check("chart UI scaled", close(after.get("innerTop"), before.get("innerTop", 13) * 1.25), f"{before.get('innerTop')} -> {after.get('innerTop')}")
        check("preview scaled", close(after.get("preview"), before.get("preview", 15) * 1.25), f"{before.get('preview')} -> {after.get('preview')}")
        check("layout not zoomed", after.get("padding") == before.get("padding") and after.get("frameRect") == before.get("frameRect"),
              f"padding {before.get('padding')}->{after.get('padding')}, frame {before.get('frameRect')}->{after.get('frameRect')}")

        await s.eval("location.reload(); true")
        await asyncio.sleep(1.5)
        if not await wait_ready(s):
            check("ready after reload", False)
            return 1
        await s.eval("document.querySelector('[data-panel=settings]').click(); true")
        await asyncio.sleep(0.4)
        persisted = json.loads(await s.eval(MEASURE) or "{}")
        check("font size survives reload", persisted.get("saved") == 125 and close(persisted.get("label"), before.get("label", 12) * 1.25), str(persisted))
        value = await s.eval("document.querySelector('[data-tx-font-size]').value")
        check("slider reflects saved value", str(value) == "125", str(value))

        await s.eval("(() => { const i=document.querySelector('[data-tx-font-size]'); i.value='100'; i.dispatchEvent(new Event('input',{bubbles:true})); return true; })()")
        await asyncio.sleep(0.4)
        restored = json.loads(await s.eval(MEASURE) or "{}")
        check("100% restores original size", restored.get("saved") == 100 and close(restored.get("label"), before.get("label", 12)) and close(restored.get("innerTop"), before.get("innerTop", 13)), str(restored))
        await s.eval("localStorage.removeItem('chartHubTheme'); true")

    print("\n" + ("PASS" if not failures else "FAIL: " + ", ".join(failures)))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
