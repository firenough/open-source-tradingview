"""Drives the real Settings panel: upload a palette, save a custom preset, override and reset."""
import asyncio
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from color_hex_input import Session, page_target, PAGE

FIXTURE = str(Path(__file__).resolve().parent / "fixtures" / "palette_ui.json")
HUB = "http://127.0.0.1:8770/hub.html"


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
        await s.call("DOM.enable")
        await s.call("Page.navigate", {"url": HUB})
        for _ in range(60):
            if await s.eval("!!window.TradeXPaletteImport && !!window.HubAllPresets") is True:
                break
            await asyncio.sleep(0.5)
        check("import module loaded", await s.eval("!!window.TradeXPaletteImport") is True)

        await s.eval("localStorage.removeItem('chartHubCustomPresets'); localStorage.removeItem('chartHubPresetOverrides'); localStorage.removeItem('chartHubTheme'); location.reload(); true")
        await asyncio.sleep(1.5)
        await s.eval("document.querySelector('[data-panel=settings]').click(); true")
        await asyncio.sleep(0.3)

        root = (await s.call("DOM.getDocument"))["result"]["root"]["nodeId"]
        q = await s.call("DOM.querySelector", {"nodeId": root, "selector": ".set input[type=file]"})
        node = q["result"]["nodeId"]
        check("file input present", bool(node))

        await s.call("DOM.setFileInputFiles", {"nodeId": node, "files": [FIXTURE]})
        for _ in range(30):
            note = await s.eval("[...document.querySelectorAll('.set .note')].map(n=>n.textContent).join(' | ')") or ""
            if "已解析" in note:
                break
            await asyncio.sleep(0.1)
        check("preview parsed", "已解析 UI Test Amber" in (note or ""), (note or "")[:90])
        enabled = await s.eval("(() => { const b=[...document.querySelectorAll('.set button')].find(x=>x.textContent==='另存为自定义主题'); return !!b && !b.disabled; })()")
        check("save button enabled", enabled is True)

        await s.eval("[...document.querySelectorAll('.set button')].find(x=>x.textContent==='另存为自定义主题').click(); true")
        await asyncio.sleep(0.4)
        state = json.loads(await s.eval("""JSON.stringify({
          custom: Object.keys(JSON.parse(localStorage.getItem('chartHubCustomPresets')||'{}')).length,
          preset: HubSettingsLoad().preset,
          bg: HubTheme.bg
        })""") or "{}")
        check("custom preset saved", state.get("custom") == 1 and str(state.get("preset", "")).startswith("custom_"), str(state))
        check("custom palette applied", state.get("bg") == "#101010", str(state))

        # Switch back to a built-in, then override it with the same file and restore it.
        await s.eval("[...document.querySelectorAll('.set .presets button')].find(b=>b.textContent.includes('Kyoto')).click(); true")
        await asyncio.sleep(0.4)
        before = await s.eval("HubTheme.bg")
        root = (await s.call("DOM.getDocument"))["result"]["root"]["nodeId"]
        node = (await s.call("DOM.querySelector", {"nodeId": root, "selector": ".set input[type=file]"}))["result"]["nodeId"]
        await s.call("DOM.setFileInputFiles", {"nodeId": node, "files": [FIXTURE]})
        await asyncio.sleep(0.4)
        await s.eval("[...document.querySelectorAll('.set button')].find(x=>x.textContent==='覆盖当前主题').click(); true")
        await asyncio.sleep(0.4)
        overridden = await s.eval("HubTheme.bg")
        check("override changes current preset", overridden == "#101010" and overridden != before, f"{before} -> {overridden}")
        await s.eval("[...document.querySelectorAll('.set button')].find(x=>x.textContent==='Reset colours to theme').click(); true")
        await asyncio.sleep(0.4)
        restored = await s.eval("HubTheme.bg")
        check("reset restores without touching source", restored == before, f"{overridden} -> {restored} / {before}")

    print("\n" + ("PASS" if not failures else "FAIL: " + ", ".join(failures)))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
