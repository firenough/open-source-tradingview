"""The Personal list and the Pine Editor read a folder on disk, in a real browser (no Playwright needed).

Proves the four claims the folder was introduced for:
  * a script saved in the editor becomes a *.pine file, and the dialog lists it from the folder;
  * clearing localStorage (a "clear site data" in the browser) no longer loses anything - a reload still lists it;
  * a file changed outside the browser is not silently overwritten: the other side keeps its file and your text is
    saved next to it as "name (2)";
  * what sits on the chart is the file, not a copy of it: the indicator stores only the file name, and editing the
    file changes what runs (a deleted file is reported instead of drawn from a stale copy).

Usage (needs the hub on 8770 and headless Chrome on 9222):
  1) .venv/Scripts/python.exe hub/server.py
  2) chrome --headless=new --remote-debugging-port=9222 --user-data-dir=<tmp> --window-size=1600,1000 about:blank
  3) .venv/Scripts/python.exe hub/tests/own_scripts_ui.py
Only the stdlib and `websockets` (already a hub dependency) are used. Everything it creates is removed again.
"""
import asyncio
import json
import os
import shutil
import sys
import time
import urllib.parse
import urllib.request

import websockets

CDP = "http://127.0.0.1:9222"
HUB = "http://127.0.0.1:8770/hub.html"
API = "http://127.0.0.1:8770/api/own-scripts"
HERE = os.path.dirname(os.path.abspath(__file__))
FOLDER = os.path.realpath(os.path.join(HERE, "..", "..", "..", "my-pine"))

fails = []


def check(name, ok, detail=""):
    print(("  ok   " if ok else "  FAIL ") + name + (f"  [{detail}]" if detail else ""))
    if not ok:
        fails.append(name)


def api_post(action, body):
    req = urllib.request.Request(API + "/" + action, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())


def api_list():
    with urllib.request.urlopen(API, timeout=10) as r:
        return json.loads(r.read())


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

    async def until(self, expr, tries=40, delay=0.5):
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


READY = "!!(window.OwnScripts && OwnScripts.dir)"   # the dialog is built on first open, so it cannot be the probe


async def run(s):
    await s.call("Page.navigate", {"url": HUB})
    if not await s.until(READY, tries=50):
        check("hub shell loads", False)
        return
    check("hub shell loads", True)

    print("the folder is the list", flush=True)
    d = await s.eval("OwnScripts.dir")
    check("OwnScripts.dir is the my-pine folder", str(d).endswith("my-pine"), d)
    ids = await s.eval("MINE.map(m => m.id)")
    check("the file made through the API is listed", "smoke-test" in (ids or []), str(ids))

    await s.eval("openIndDlg(); dlg.sec = 'mine'; dlg.moved = true; dlg.search = null; renderIndDialog(); 'ok'")
    shows = await s.until("(() => { const p = document.querySelector('.dlg-mine .p'); return p ? p.textContent : ''; })()")
    check("the Personal tab shows the folder path", "my-pine" in str(shows), str(shows)[:60])
    names = await s.until("(() => { const r = [...document.querySelectorAll('#indDlg .dlg-row .nm')];"
                          " return r.length ? r.map(x => x.textContent).join(',') : ''; })()")
    check("...and a row for the script on disk", "smoke-test" in str(names), str(names)[:80])
    sub = await s.eval("(document.querySelector('#indDlg .dlg-row .sub') || {}).textContent || ''")
    check("the row says which version and when the file was touched",
          str(sub).startswith("you") and "v6" in str(sub) and "·" in str(sub), str(sub)[:60])
    reload_btn = await s.eval("!!document.querySelector('.dlg-mine button')")
    check("a re-read button sits next to the path", bool(reload_btn))

    print("Save writes the file", flush=True)
    r = await s.eval("(async () => { ED.name = 'ui-test'; ED.source = '//@version=6\\nindicator(\"UI\")\\nplot(close)\\n';"
                     " ED.id = null; ED.mtime = null;"
                     " const m = await edSave(); return m && m.id; })()", await_promise=True)
    check("edSave reports the new script", r == "ui-test", str(r))
    check("the file exists on disk", os.path.isfile(os.path.join(FOLDER, "ui-test.pine")))
    check("...with the editor's text", open(os.path.join(FOLDER, "ui-test.pine"), encoding="utf-8").read().startswith("//@version=6"))

    print("a file changed outside the browser", flush=True)
    time.sleep(0.05)
    future = time.time() + 30                        # a later mtime stands in for "VSCode saved while you were here"
    os.utime(os.path.join(FOLDER, "ui-test.pine"), (future, future))
    log = await s.eval("(async () => { ED.source = '//@version=6\\nplot(high)\\n'; const m = await edSave();"
                       " return [(ED.log[ED.log.length - 1] || {}).text || '', m && m.id, ED.id]; })()", await_promise=True)
    log, new_id, ed_id = (list(log) + ["", "", ""])[:3] if isinstance(log, list) else (log, "", "")
    check("Save notices the file changed and says so", "changed on disk" in str(log), str(log)[:90])
    check("...and keeps both: the text lands in a free name", new_id == "ui-test (2)", str(new_id))
    check("...the editor now points at that new file", ed_id == "ui-test (2)" and
          os.path.isfile(os.path.join(FOLDER, "ui-test (2).pine")), str(ed_id))
    check("...with the browser's text", "plot(high)" in open(os.path.join(FOLDER, "ui-test (2).pine"), encoding="utf-8").read())
    check("...and the other side's file is untouched", "plot(high)" not in open(os.path.join(FOLDER, "ui-test.pine"), encoding="utf-8").read())
    ids = await s.eval("MINE.map(m => m.id)")
    check("both files are listed", "ui-test" in (ids or []) and "ui-test (2)" in (ids or []), str(ids))
    log = await s.eval("(async () => { ED.source = '//@version=6\\nplot(low)\\n'; await edSave();"
                       " return (ED.log[ED.log.length - 1] || {}).text || ''; })()", await_promise=True)
    check("the next Save goes to the new file, not a third one", "Saved \"ui-test (2).pine\"" in str(log), str(log)[:90])
    check("...and the text is on disk there", "plot(low)" in open(os.path.join(FOLDER, "ui-test (2).pine"), encoding="utf-8").read())

    print("clearing site data loses nothing", flush=True)
    await s.eval("localStorage.removeItem('chartHubScripts'); 'ok'")
    await s.call("Page.reload")
    await asyncio.sleep(1.0)
    if not await s.until(READY, tries=50):
        check("reload after clearing localStorage", False)
        return
    ids = await s.eval("MINE.map(m => m.id)")
    check("the list is back from disk alone", "ui-test" in (ids or []) and "ui-test (2)" in (ids or []), str(ids))
    src = await s.eval("(MINE.find(m => m.id === 'ui-test (2)') || {}).source || ''")
    check("...with the edited text", "plot(low)" in str(src))
    pack = await s.eval("!!window.OwnScripts && typeof OwnScripts.load === 'function'")
    check("OwnScripts is reachable for the editor and dialog", bool(pack))

    print("what is on the chart is the file, not a copy of it", flush=True)
    api_post("save", {"name": "lean-test", "source": "//@version=6\nplot(open)\n"})
    src = await s.eval("(async () => { INDS = [{ key: 'own:lean-test:1', mineId: 'lean-test', name: 'lean-test', origin: 'own', on: true }];"
                       " await OwnScripts.load(); ownHydrate(INDS[0]); return INDS[0].source || ''; })()", await_promise=True)
    check("an own script with no text of its own draws the file", "plot(open)" in str(src), str(src)[:60])
    saved = await s.eval("(() => { saveInds(); const x = (JSON.parse(localStorage.getItem('chartHubIndicators') || '[]')[0] || {});"
                         " return [Object.prototype.hasOwnProperty.call(x, 'source'), x.mineId || '', x.origin || '']; })()")
    check("...and what gets written down is only the file name", saved[0] is False and saved[1] == "lean-test", str(saved))
    api_post("save", {"name": "lean-test", "source": "//@version=6\nplot(hl2)\n"})      # edited outside the browser
    src = await s.eval("(async () => { await OwnScripts.load(); ownHydrate(INDS[0]); return INDS[0].source || ''; })()", await_promise=True)
    check("editing the file changes what runs, no re-add needed", "plot(hl2)" in str(src), str(src)[:60])
    mt = await s.eval("[INDS[0].srcMtime === MINE.find(m => m.id === 'lean-test').mtime, typeof refreshOwnInds]")
    check("...and the chart knows which version it read", mt[0] is True and mt[1] == "function", str(mt))
    api_post("delete", {"name": "lean-test"})
    gone = await s.eval("(async () => { await OwnScripts.load(); const ok = ownHydrate(INDS[0]);"
                        " return [ok, INDS[0].on, INDS[0].err || '']; })()", await_promise=True)
    check("a deleted file is reported, not drawn from a stale copy",
          gone[0] is False and gone[1] is False and "not in the scripts folder" in str(gone[2]), str(gone))
    await s.eval("INDS = []; saveInds(); 'ok'")

    print("groups and the filter", flush=True)
    api_post("save", {"name": "grp-test/sub-script", "source": "//@version=6\nplot(close)\n"})
    api_post("save", {"name": "grp-test/other", "source": "//@version=6\nplot(open)\n"})
    await s.eval("(async () => { await OwnScripts.load(); openIndDlg(); dlg.sec = 'mine'; dlg.moved = true;"
                 " dlg.search = null; dlg.mineQ = ''; renderIndDialog(); return 'ok'; })()", await_promise=True)
    grps = await s.until("(() => { const g = [...document.querySelectorAll('#indDlg .dlg-grp')].map(x => x.textContent);"
                        " return g.length ? g.join('|') : ''; })()")
    check("a sub-folder shows up as a group heading", "grp-test" in str(grps), str(grps)[:80])
    names = await s.eval("[...document.querySelectorAll('#indDlg .dlg-row .nm')].map(x => x.textContent)")
    check("...with its scripts under it", "sub-script" in (names or []) and "other" in (names or []), str(names)[:80])
    filtered = await s.eval("(() => { const i = document.querySelector('#indDlg .dlg-s2 input'); i.value = 'other';"
                            " i.dispatchEvent(new Event('input')); return [...document.querySelectorAll('#indDlg .dlg-row .nm')]"
                            ".map(x => x.textContent); })()")
    check("the filter narrows the list", filtered == ["other"], str(filtered))
    bygroup = await s.eval("(() => { const i = document.querySelector('#indDlg .dlg-s2 input'); i.value = 'grp-test';"
                           " i.dispatchEvent(new Event('input')); return [...document.querySelectorAll('#indDlg .dlg-row .nm')]"
                           ".map(x => x.textContent).sort(); })()")
    check("...and a group name finds everything inside it", bygroup == ["other", "sub-script"], str(bygroup))
    trip = await s.eval("(async () => { await OwnScripts.load(); const m = MINE.find((x) => x.id === 'grp-test/sub-script');"
                        " Object.assign(ED, { id: m.id, name: m.id, source: m.source, mtime: m.mtime });"
                        " ED.source = '//@version=6\\nplot(low)\\n'; const r = await edSave();"
                        " return [r && r.id, ED.name]; })()", await_promise=True)
    check("saving a grouped script stays inside its group", trip == ["grp-test/sub-script", "grp-test/sub-script"], str(trip))
    check("...and the file is there on disk", os.path.isfile(os.path.join(FOLDER, "grp-test", "sub-script.pine")))
    await s.eval("(() => { const i = document.querySelector('#indDlg .dlg-s2 input'); i.value = ''; i.dispatchEvent(new Event('input')); return 'ok'; })()")
    solo = await s.eval("(() => { const keep = MINE; MINE = keep.filter((m) => !m.group); dlg.mineQ = ''; renderIndDialog();"
                        " const g = document.querySelectorAll('#indDlg .dlg-grp').length; MINE = keep; return g; })()")
    check("no group headings when everything sits at the top", solo == 0, str(solo))
    seen = await s.eval("(() => { const pick = (sec) => { dlg.sec = sec; renderIndDialog();"
                        " return document.querySelector('#indDlg .dlg-s2').hidden; };"
                        " const r = [pick('lib'), pick('mine')]; closeIndDlg(); return r; })()")
    check("the filter box shows only in Personal", seen == [True, False], str(seen))


def main():
    """Create the two scripts, run the browser checks, then leave the folder as it was."""
    created = []
    try:
        api_post("save", {"name": "smoke-test", "source": "//@version=6\nindicator(\"Smoke\")\nplot(close)\n"})
        created.append("smoke-test")
        have = {r["id"] for r in api_list()["scripts"]}
        if "ui-test" in have:                        # a leftover from an interrupted run
            api_post("delete", {"name": "ui-test"})
        for leftover in ("ui-test (2)", "ui-test (3)"):
            if leftover in have:
                api_post("delete", {"name": leftover})

        async def go():
            ws_url = page_target("about:blank")
            async with websockets.connect(ws_url, max_size=None) as ws:
                s = Session(ws)
                await s.call("Page.enable")
                await s.call("Runtime.enable")
                await run(s)

        asyncio.run(go())
        created.append("ui-test")
    finally:
        for name in ("lean-test", "ui-test (2)", "ui-test", "smoke-test"):
            try:
                api_post("delete", {"name": name})
            except Exception:
                pass
        shutil.rmtree(os.path.join(FOLDER, "grp-test"), ignore_errors=True)   # the group the test made
        for name in ("lean-test", "ui-test (2)", "ui-test", "smoke-test"):
            for ext in (".pine", ".pine.bak"):
                p = os.path.join(FOLDER, name + ext)
                if os.path.exists(p):
                    try:
                        os.remove(p)
                    except OSError:
                        pass

    print()
    print("-" * 60)
    print(f"{'FAILED: ' + ', '.join(fails) if fails else 'all checks passed'}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
