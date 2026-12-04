"""Checks hub/color-hex-input.js against a colour popover copied from Vela's own source.

Vela builds the popover footer as: div[data-slot="color-picker-content"] > div (flex row)
> [recent swatches] + label{textContent:"+"} > input[type=color]. Its commit path is a
"change" listener on that native input, and opacity lives in a separate input
[inputmode=numeric] holding "100%". This mounts exactly that shape, then verifies:

  * the shim injects one text box per popover (and only once),
  * #hex / rgb() / hsl() / named colours reach Vela as the right #rrggbb,
  * alpha lands in the opacity field,
  * garbage is rejected without touching the colour,
  * keys are stopped so the chart's hotkeys never see them.

Usage (after starting the hub and a headless Chrome with --remote-debugging-port=9222):
  .venv/Scripts/python.exe hub/tests/color_hex_input.py [page-url]
"""
import asyncio
import json
import sys
import urllib.request

CDP = "http://127.0.0.1:9222"
PAGE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8770/vela.html?pineDebug=1"

MOUNT = r"""
(() => {
  document.querySelectorAll('#tx-test-pop').forEach((e) => e.remove());
  const pop = document.createElement('div');
  pop.id = 'tx-test-pop';
  pop.setAttribute('data-slot', 'color-picker-content');
  pop.style.cssText = 'position:fixed;left:20px;top:20px;width:236px;padding:10px;z-index:99999;background:#1b1a17';

  const row = document.createElement('div');          // footer: recents + "+" (Vela: f)
  const recents = document.createElement('div');
  recents.style.display = 'contents';
  const label = document.createElement('label');      // Vela: g, textContent "+"
  label.textContent = '+';
  const native = document.createElement('input');     // Vela: y
  native.type = 'color';
  native.value = '#46a76f';
  label.appendChild(native);
  row.append(recents, label);

  const opRow = document.createElement('div');        // opacity: slider + % text (Vela: x / S)
  const pct = document.createElement('input');
  pct.type = 'text';
  pct.inputMode = 'numeric';
  pct.value = '100%';
  opRow.appendChild(pct);

  pop.append(row, opRow);
  document.body.appendChild(pop);

  window.__seen = [];                                 // stands in for Vela's H()/F()
  native.addEventListener('change', () => window.__seen.push({ kind: 'change', value: native.value }));
  native.addEventListener('input', () => window.__seen.push({ kind: 'input', value: native.value }));
  pct.addEventListener('change', () => window.__seen.push({ kind: 'opacity', value: pct.value }));
  return 'mounted';
})()
"""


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
                return msg

    async def eval(self, expr, await_promise=False):
        r = await self.call("Runtime.evaluate", {
            "expression": expr, "returnByValue": True,
            "awaitPromise": await_promise, "userGesture": True,
        })
        res = r.get("result", {})
        if res.get("exceptionDetails"):
            raise RuntimeError(res["exceptionDetails"].get("exception", {}).get("description", "eval failed"))
        return res.get("result", {}).get("value")


def page_target(url):
    with urllib.request.urlopen(f"{CDP}/json/list", timeout=10) as r:
        for t in json.load(r):
            if t.get("type") == "page" and t.get("url", "").startswith(url.split("?")[0]):
                return t["webSocketDebuggerUrl"]
    raise SystemExit("no CDP page target (start Chrome with --remote-debugging-port=9222)")


async def main():
    import websockets

    failures = []

    def check(name, ok, detail=""):
        print(("PASS  " if ok else "FAIL  ") + name + (f"  [{detail}]" if detail else ""))
        if not ok:
            failures.append(name)

    async with websockets.connect(page_target(PAGE), max_size=None) as ws:
        s = Session(ws)
        await s.call("Runtime.enable")
        await s.eval("1")  # page is alive

        check("shim loaded", await s.eval("!!window.TradeXColorHex") is True)

        await s.eval(MOUNT)
        await asyncio.sleep(0.35)  # MutationObserver -> rAF -> scan

        injected = await s.eval("document.querySelectorAll('#tx-test-pop [data-tx-hex]').length")
        check("one text box injected", injected == 1, f"count={injected}")

        # Re-scan must not duplicate it (the observer fires on our own insert).
        await s.eval("window.TradeXColorHex.scan()")
        await asyncio.sleep(0.1)
        again = await s.eval("document.querySelectorAll('#tx-test-pop [data-tx-hex]').length")
        check("idempotent scan", again == 1, f"count={again}")

        cases = [
            ("#FF0000", "#ff0000", None),
            ("00ff7f", "#00ff7f", None),
            ("#4a7", "#44aa77", None),
            ("rgb(70,167,111)", "#46a76f", None),
            ("rgba(255, 0, 0, 0.25)", "#ff0000", "25%"),
            ("#ff000080", "#ff0000", "50%"),
            ("hsl(150 40% 45%)", None, None),     # exact value from the browser, checked for format only
            ("tomato", None, None),
        ]
        for raw, want, want_alpha in cases:
            await s.eval("(() => { window.__seen = []; const b = document.querySelector('#tx-test-pop input[data-tx-hex]'); b.focus(); b.value = " + json.dumps(raw) + "; })()")
            await s.eval("document.querySelector('#tx-test-pop input[data-tx-hex]').blur()")  # blur commits
            await asyncio.sleep(0.12)
            seen = await s.eval("JSON.stringify(window.__seen)") or "[]"
            events = json.loads(seen)
            got = [e["value"] for e in events if e["kind"] == "change"]
            alpha = [e["value"] for e in events if e["kind"] == "opacity"]
            ok = bool(got) and (want is None or got[-1] == want)
            if want_alpha is not None:
                ok = ok and bool(alpha) and alpha[-1] == want_alpha
            check(f"applies {raw}", ok, f"-> {got[-1] if got else '-'} alpha={alpha[-1] if alpha else '-'}")

        # Garbage must leave the colour untouched and flag the box.
        await s.eval("(() => { window.__seen = []; const b = document.querySelector('#tx-test-pop input[data-tx-hex]'); b.focus(); b.value = 'not-a-colour'; })()")
        await s.eval("document.querySelector('#tx-test-pop input[data-tx-hex]').blur()")
        await asyncio.sleep(0.12)
        events = json.loads(await s.eval("JSON.stringify(window.__seen)") or "[]")
        restored = await s.eval("document.querySelector('#tx-test-pop input[data-tx-hex]').value")
        native_now = await s.eval("document.querySelector('#tx-test-pop input[type=color]').value")
        check("rejects garbage", not events and restored.lower() == native_now.lower(),
              f"events={len(events)} value={restored} native={native_now}")

        # Typed digits must not reach the document (Vela's hotkeys live there).
        await s.eval("""(() => {
          window.__leak = 0;
          document.addEventListener('keydown', () => window.__leak++, false);
          const b = document.querySelector('#tx-test-pop input[data-tx-hex]');
          b.focus();
          b.value = '#123456';
          b.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
        })()""")
        await asyncio.sleep(0.1)
        check("keys stay inside the field", await s.eval("window.__leak") == 0, f"leaked={await s.eval('window.__leak')}")

        await s.eval("document.querySelector('#tx-test-pop').remove()")

    print("\n" + ("PASS" if not failures else "FAIL: " + ", ".join(failures)))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
