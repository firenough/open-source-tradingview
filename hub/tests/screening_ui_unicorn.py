"""v1.1 Unicorn screening UI smoke in a real headless Chrome (self-launching).

Covers the shipped v1.1 changes:
  * screen entry is on by default (no ?screen=1 required); only two model signals in A/B;
    no base-field thresholds, no margin/draft notice, logic selector for AND/OR;
  * results default to matched + issue rows only, with an optional "show unmatched" toggle;
    counts and forward log still include the full run;
  * real Unicorn script through the real bundle + PineWorkerEngine + fetchSeries (H4/D1);
  * OR change marks the previous snapshot stale and runs successfully.

Self-contained: starts its own HTTP mock + headless Chrome, never touches runtime-data or my-pine.
"""
import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request

import websockets

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
ROOT = os.path.dirname(REPO)
sys.path.insert(0, HERE)
import screening_ui as base

OUTDIR = os.path.join(ROOT, ".verify-1221", "unicorn-screen")
SCRIPT = os.path.join(HERE, "fixtures", "screening", "v11", "unicorn-model-fxraptor-alpha.pine")
SOURCE = open(SCRIPT, encoding="utf-8", newline="").read()
LUX_SCRIPT = os.path.join(HERE, "fixtures", "screening", "v11", "lux-breaker-signals.pine")
LUX_SOURCE = open(LUX_SCRIPT, encoding="utf-8", newline="").read()
BARS = json.load(open(os.path.join(HERE, "fixtures", "screening", "v11", "ma2701_bars.json"), encoding="utf-8"))["bars"]
MATCH_SYMBOLS = {"SINA_AP2704", "SINA_AG2706"}
ID_BULL = "script:fxraptor-unicorn#SIG_UNI_BULL"
ID_BEAR = "script:fxraptor-unicorn#SIG_UNI_BEAR"
ID_LUX_BB_BULL = "script:lux-breaker-signals#SIG_LUX_BB_BULL"
ALL_FIELDS = [ID_BULL, ID_BEAR, ID_LUX_BB_BULL,
              "script:lux-breaker-signals#SIG_LUX_BB_BEAR",
              "script:lux-breaker-signals#SIG_LUX_SIGNAL_UP",
              "script:lux-breaker-signals#SIG_LUX_SIGNAL_DN"]
RESULTS = []


def check(name, cond, detail=""):
    ok = bool(cond)
    RESULTS.append({"name": name, "ok": ok, "detail": "" if ok else str(detail)[:800]})
    print(("  ok   " if ok else "  FAIL ") + name + ("" if ok else "  [" + str(detail)[:500] + "]"), flush=True)


def own_scripts():
    return {"dir": os.path.dirname(SCRIPT), "scripts": [{
        "id": "screen/unicorn-model-fxraptor-alpha", "name": "unicorn-model-fxraptor-alpha",
        "group": "screen", "source": SOURCE, "pine": "unicorn-model-fxraptor-alpha.pine",
        "mtime": 1797834000000, "updated": 1797834000000,
    }, {
        "id": "screen/lux-breaker-signals", "name": "lux-breaker-signals",
        "group": "screen", "source": LUX_SOURCE, "pine": "lux-breaker-signals.pine",
        "mtime": 1797834000000, "updated": 1797834000000,
    }]}


base.own_scripts = own_scripts


class Handler(base.Handler):
    def _api_get(self, path, q):
        if path != "/api/bars":
            return super()._api_get(path, q)
        sym = q.get("symbol", "").replace("lab:", "")
        tf = q.get("tf", "M15")
        if tf not in ("M15", "H4", "D1"):
            return self._json({"error": "unsupported timeframe " + tf}, 400)
        bars = list(BARS[tf])
        if str(q.get("closed", "")) != "1":
            return self._json({"ok": True})
        # real Unicorn event indexes on this fixture: last SIG_UNI_BULL = 589 (within=5 at
        # index 589; not within=5 at index 599). No-match symbols stop at 580.
        cut = BARS["M15"][589 if sym in MATCH_SYMBOLS else 579]["time"]
        bars = [b for b in bars if b["time"] <= cut]
        limit = int(q.get("limit") or len(bars))
        bars = bars[-limit:]
        return self._json([{"time": b["time"] // 1000, "open": b["open"], "high": b["high"], "low": b["low"],
                            "close": b["close"], "volume": b["volume"]} for b in bars])


async def wait_for(s, expr, timeout=40, delay=0.2):
    t0 = time.time()
    last = None
    while time.time() - t0 < timeout:
        try:
            last = await s.eval(expr)
            if last:
                return last
        except Exception as e:
            last = repr(e)
        await asyncio.sleep(delay)
    raise TimeoutError("timeout waiting: %s; last=%s" % (expr, last))


async def until_run(s, prev_run=None, timeout=120):
    t0 = time.time()
    while time.time() - t0 < timeout:
        st = json.loads(await s.eval("JSON.stringify(ScreenUI.getState())"))
        if st.get("runId") and st.get("runId") != prev_run and st.get("terminalKind") and not st.get("running"):
            return st
        await asyncio.sleep(0.3)
    cfg = await s.eval("JSON.stringify({err:document.querySelector('#scrConfigErr')?.textContent||'', hidden:document.querySelector('#scrConfigErr')?.hidden, progress:document.querySelector('#scrProgress')?.textContent||''})")
    own = await s.eval("fetch('/api/own-scripts').then(r=>r.json()).then(j=>JSON.stringify(j.scripts.map(x=>[x.id,ScreenContract.sha256Hex(x.source),x.source.length])))", await_promise=True)
    raise TimeoutError("run did not finish: " + json.dumps(st)[:500] + " cfg=" + str(cfg) + " own=" + str(own))


async def main():
    os.makedirs(OUTDIR, exist_ok=True)
    http_port, cdp_port = base.free_port(), base.free_port()
    httpd = base.QuietServer(("127.0.0.1", http_port), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    hub_url = "http://127.0.0.1:%d" % http_port
    profile = os.path.join(tempfile.gettempdir(), "tradex-v11-chrome-%d" % os.getpid())
    shutil.rmtree(profile, ignore_errors=True)
    os.makedirs(profile, exist_ok=True)
    chrome = subprocess.Popen([
        base.CHROME, "--headless=new", "--remote-debugging-port=%d" % cdp_port,
        "--user-data-dir=" + profile, "--window-size=1600,1000", "--no-first-run",
        "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--disable-sync",
        "--disable-background-networking", "--mute-audio", "about:blank",
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    session = None
    err = None
    try:
        for _ in range(80):
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d/json/version" % cdp_port, timeout=1) as r:
                    json.loads(r.read())
                break
            except Exception:
                await asyncio.sleep(0.25)
        else:
            raise RuntimeError("CDP did not start")
        url = hub_url + "/hub/hub.html"
        req = urllib.request.Request("http://127.0.0.1:%d/json/new?%s" % (cdp_port, urllib.parse.quote(url, safe=":/?=&")), method="PUT")
        with urllib.request.urlopen(req, timeout=10) as r:
            target = json.loads(r.read())
        async with websockets.connect(target["webSocketDebuggerUrl"], max_size=None) as ws:
            s = base.Session(ws)
            session = s
            await s.call("Page.enable")
            await s.call("Runtime.enable")
            await s.call("Page.addScriptToEvaluateOnNewDocument", {"source": base.PROBE_JS})
            await s.call("Page.navigate", {"url": url})
            await wait_for(s, "typeof ScreenUI === 'object' && !!document.getElementById('railScreen')", 30)
            check("screen entry is available without ?screen=1", True)
            await s.eval("document.getElementById('railScreen').click(); true")
            await wait_for(s, "ScreenUI.getState().open === true && ScreenUI.getState().pool !== null && ScreenUI.getState().poolError === null", 40)
            initial = json.loads(await s.eval("""JSON.stringify({
              aFields:[...document.querySelectorAll('.scr-cond[data-cond=A] [data-k=fields]')].map(o=>o.value),
              bFields:[...document.querySelectorAll('.scr-cond[data-cond=B] [data-k=fields]')].map(o=>o.value),
              a:[...document.querySelectorAll('.scr-cond[data-cond=A] [data-k=fields]:checked')].map(o=>o.value),
              b:[...document.querySelectorAll('.scr-cond[data-cond=B] [data-k=fields]:checked')].map(o=>o.value),
              valueInputs:document.querySelectorAll('.scr-cond [data-k=value]').length,
              opSelects:document.querySelectorAll('.scr-cond [data-k=op]').length,
              logicDisabled:document.querySelector('#scrLogic').disabled,
              logic:document.querySelector('#scrLogic').value,
              notice:document.querySelector('#scrNotice').textContent,
              poolText:document.querySelector('#scrPoolBox').textContent,
              panel:document.querySelector('#scrPanel').innerText,
              width:document.querySelector('#dock').getBoundingClientRect().width
            })"""))
            check("A/B list the two registered model scripts (six signals), not old base/breaker fields",
                  initial["aFields"] == ALL_FIELDS and initial["bFields"] == ALL_FIELDS, initial)
            check("A defaults to long Unicorn, B off; no numeric threshold inputs and no draft/confirmed badge",
                  initial["a"] == [ID_BULL] and initial["b"] == [] and initial["valueInputs"] == 0 and initial["opSelects"] == 0, initial)
            check("logic selector is disabled until B is enabled", initial["logicDisabled"] is True and initial["logic"] == "and", initial)
            check("margin/draft/base-field explanatory copy is gone from the panel",
                  initial["notice"] == "" and "保证金" not in initial["poolText"] and "草案" not in initial["panel"]
                  and "基础字段" not in initial["panel"], {k: initial[k] for k in ("notice", "poolText", "panel")})
            check("panel is wider than the old 600px drawer", initial["width"] >= 900, initial["width"])

            await s.eval("document.querySelector('#scrStart').click(); true")
            st1 = await until_run(s)
            dom1 = json.loads(await s.eval("JSON.stringify({rows:[...document.querySelectorAll('#scrTbody tr[data-symbol]')].map(tr=>({symbol:tr.dataset.symbol,state:tr.dataset.state})),showAll:document.querySelector('#scrShowAll')?.checked,empty:document.querySelector('#scrTbody .scr-emptyrow')?.textContent||null})"))
            check("Unicorn run completes on all five targets through the real worker + H4/D1 fetchSeries",
                  st1["terminalKind"] == "done" and st1["counts"]["processed"] == 5 and st1["counts"]["succeeded"] == 5
                  and any(r["query"].get("tf") == "H4" for r in base.reqs("/api/bars"))
                  and any(r["query"].get("tf") == "D1" for r in base.reqs("/api/bars")), st1)
            check("table hides successful not_matched rows: exactly the two matched symbols are shown",
                  len(dom1["rows"]) == 2 and all(r["state"] == "matched" for r in dom1["rows"])
                  and {r["symbol"] for r in dom1["rows"]} == MATCH_SYMBOLS, dom1)
            check("'show unmatched' toggle defaults off", dom1["showAll"] is False)
            await s.eval("document.querySelector('#scrShowAll').click(); true")
            dom2 = json.loads(await s.eval("JSON.stringify([...document.querySelectorAll('#scrTbody tr[data-symbol]')].map(tr=>tr.dataset.state))"))
            check("toggling 'show unmatched' reveals all five rows including three not_matched",
                  len(dom2) == 5 and dom2.count("matched") == 2 and dom2.count("not_matched") == 3, dom2)
            await s.eval("document.querySelector('#scrShowAll').click(); true")
            check("hiding again keeps the full run counts (5 succeeded) unchanged", st1["counts"]["succeeded"] == 5)

            # A multi-select both Unicorn directions -> one condition group (OR) containing both signals.
            await s.eval("document.querySelector('.scr-cond[data-cond=A] [data-k=fields][value=\"%s\"]').click(); true" % ID_BEAR)
            await s.eval("document.querySelector('#scrStart').click(); true")
            stG = await until_run(s, st1.get("runId"), timeout=60)
            groupDetail = json.loads(await s.eval("JSON.stringify({a:document.querySelector('#scrTbody tr[data-symbol] td[data-cond=A]')?.dataset.field||'', checked:[...document.querySelectorAll('.scr-cond[data-cond=A] [data-k=fields]:checked')].map(o=>o.value), err:document.querySelector('#scrConfigErr')?.textContent||''})"))
            check("A can select both Unicorn directions as one condition group (OR) and run completes",
                  stG["terminalKind"] == "done" and stG["counts"]["succeeded"] == 5
                  and set(groupDetail["checked"]) == {ID_BULL, ID_BEAR}
                  and set(groupDetail["a"].split("|")) == {ID_BULL, ID_BEAR} and groupDetail["err"] == "",
                  {"state": stG, "group": groupDetail})

            # B = Lux Breaker +BB (a different script source), OR; the old snapshot must become stale.
            await s.eval("document.querySelector('.scr-cond[data-cond=B] [data-k=fields][value=\"%s\"]').click(); true" % ID_LUX_BB_BULL)
            await s.eval("(() => { const el=document.querySelector('#scrLogic'); el.value='or'; el.dispatchEvent(new Event('change',{bubbles:true})); return true; })()")
            await asyncio.sleep(0.2)
            st2 = json.loads(await s.eval("JSON.stringify(ScreenUI.getState())"))
            parseConfig = json.loads(await s.eval("JSON.stringify({err:document.querySelector('#scrConfigErr')?.textContent||'', hidden:document.querySelector('#scrConfigErr')?.hidden, startDisabled:document.querySelector('#scrStart')?.disabled, logic:document.querySelector('#scrLogic')?.value, b:[...document.querySelectorAll('.scr-cond[data-cond=B] [data-k=fields]:checked')].map(o=>o.value)})"))
            print("  ..   parseConfig " + json.dumps(parseConfig, ensure_ascii=False), flush=True)
            check("enabling B + OR marks stale due to conditions/logic",
                  st2["stale"]["stale"] is True and "logic" in st2["stale"]["changed"] and "conditions" in st2["stale"]["changed"], {"stale": st2["stale"], "parseConfig": parseConfig})
            await s.eval("document.querySelector('#scrStart').click(); true")
            st3 = await until_run(s, st2.get("runId"), timeout=60)
            check("OR run across Unicorn + Lux script sources completes successfully", st3["terminalKind"] == "done" and st3["counts"]["succeeded"] == 5, st3)
            await asyncio.sleep(0.3)
            rows3 = json.loads(await s.eval("JSON.stringify([...document.querySelectorAll('#scrTbody tr[data-symbol]')].map(tr=>tr.dataset.state))"))
            await s.eval("document.querySelector('#scrShowAll').click(); true")
            all3 = json.loads(await s.eval("JSON.stringify([...document.querySelectorAll('#scrTbody tr[data-symbol]')].map(tr=>({symbol:tr.dataset.symbol,state:tr.dataset.state})))"))
            await s.eval("document.querySelector('#scrShowAll').click(); true")
            check("OR result remains filterable with no non-matched rows shown", "not_matched" not in rows3 and len(rows3) >= 2,
                  {"rows": rows3, "all": all3, "state": st3})
            excs = s.exceptions()
            check("no uncaught JS exceptions during the v1.1 run", len(excs) == 0, excs[:3])
            try:
                await s.call("Page.close")
            except Exception:
                pass
    except Exception as e:
        err = repr(e)
        check("harness", False, err)
    finally:
        if session is not None and session.exceptions():
            check("no uncaught JS exceptions during the v1.1 run", False, session.exceptions()[:3])
        try:
            chrome.terminate(); chrome.wait(timeout=6)
        except Exception:
            try: chrome.kill()
            except Exception: pass
        httpd.shutdown(); httpd.server_close()
        shutil.rmtree(profile, ignore_errors=True)
    failed = [r for r in RESULTS if not r["ok"]]
    report = {"ok": not failed and err is None, "checks": RESULTS, "error": err}
    with open(os.path.join(OUTDIR, "screening_ui_unicorn_report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print("\n%d checks, %d failed -> %s" % (len(RESULTS), len(failed), os.path.join(OUTDIR, "screening_ui_unicorn_report.json")))
    if failed:
        print("failed: " + "; ".join(r["name"] for r in failed))
    return 0 if not failed and err is None else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
