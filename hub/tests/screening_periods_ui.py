"""Stage v2 per-period validation in a real headless Chrome (H4 and W1).

Complements hub/tests/screening_periods.mjs (Node: Lux signal positions / within semantics on H4+W1)
with the shipped drawer, the real Vela bundle + PineWorkerEngine and the runner's /api/bars pipeline:

  * H4 + Lux (REAL 512-bar H4 fixture): initial run requests only tf=H4 (closed=1) for the 5 targets,
    matches 5/5 at bar 491, records timeframe H4, shows the signal bar time/price, links the chart to
    the exact contract at H4 with the Lux overlay (inputs {len:5});
  * stage 2 on W1 + Lux (150-bar synthetic weekly fixture, flagged synthetic) over the retained set:
    only tf=W1 bars are fetched, BB_BEAR matches 5/5 at bar 138, the stage-1 record is unchanged,
    stage views keep both records, and the stage-2 link switches the chart to W1;
  * W1 + Lux with the cut at the end -> no match, no HTF request, stage view lists 5 not-matched rows;
  * H4 + Unicorn on the REAL H4 fixture: runs through the real worker, auto HTF resolves to W1
    (5 x tf=W1 limit=40), 0 events in 512 bars -> no match, record still complete;
  * H4 + Unicorn hit path with synthetic period data (M15 bars served as H4, H4 bars served as W1 HTF):
    matches 5/5 SIG_UNI_BULL with the recorded bar time/price (within=1000); confirms the H4 config
    executes and persists hits correctly;
  * W1 + Unicorn (M15 bars served as W1, M15 bars served as H1 HTF): W1 auto HTF falls through to the
    script's "60" slot -> 5 x tf=H1 limit=1023 requested; matches 5/5 SIG_UNI_BULL.

The synthetic-data cases prove the H4/W1 period plumbing (timeframe mapping, HTF requests, hit path,
records, thresholds) with the real engine; they are NOT a TradingView comparison of real H4/W1 quotes.
Real H4 bars produce 0 Unicorn events; real W1 bars are not available offline (W1 is synthetic).

Self-contained: mock HTTP, spare ports, throwaway Chrome profile, temp TRADEX_DATA. Never touches
runtime-data, my-pine or the user's hub / Chrome ports.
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

OUTDIR = os.path.join(ROOT, ".verify-1221", "v2-screen")
V11 = os.path.join(HERE, "fixtures", "screening", "v11")
V2 = os.path.join(HERE, "fixtures", "screening", "v2")
UNICORN_SOURCE = open(os.path.join(V11, "unicorn-model-fxraptor-alpha.pine"), encoding="utf-8", newline="").read()
LUX_SOURCE = open(os.path.join(V11, "lux-breaker-signals.pine"), encoding="utf-8", newline="").read()
BARS = json.load(open(os.path.join(V11, "ma2701_bars.json"), encoding="utf-8"))["bars"]
W1DOC = json.load(open(os.path.join(V2, "w1_synth_bars.json"), encoding="utf-8"))
W1 = W1DOC["bars"]["W1"]
H4 = BARS["H4"]
UNI_LONG = "script:fxraptor-unicorn#SIG_UNI_BULL"
UNI_SHORT = "script:fxraptor-unicorn#SIG_UNI_BEAR"
LUX_BB = "script:lux-breaker-signals#SIG_LUX_BB_BULL"
LUX_BEAR = "script:lux-breaker-signals#SIG_LUX_BB_BEAR"
LUX_HASH = "e993785794097441e76551c67bc194113465cc22f03e2484d49f5bf74454ce20"
UNI_DEFAULTS = {"unicornMode": True, "historyCount": 1, "enableAlerts": False, "showRRTarget": False,
                "showAddTargets": False, "showPositionSize": False, "showDashboard": False}
SYMS = ["SINA_AG2706", "SINA_AP2704", "SINA_AU2706", "SINA_M2705", "SINA_SC2704"]
RESULTS = []
LISTS_DIR = tempfile.mkdtemp(prefix="tradex-periods-")
os.environ["TRADEX_DATA"] = LISTS_DIR

MOCK_LOCK = threading.RLock()
MOCK = {"data": {}, "cut": {}}


def reset_mock(data=None, cut=None):
    with MOCK_LOCK:
        MOCK["data"] = dict(data or {"M15": BARS["M15"], "H4": BARS["H4"], "D1": BARS["D1"], "W1": W1})
        MOCK["cut"] = dict(cut or {})


def check(name, cond, detail=""):
    ok = bool(cond)
    RESULTS.append({"name": name, "ok": ok, "detail": "" if ok else str(detail)[:900]})
    print(("  ok   " if ok else "  FAIL ") + name + ("" if ok else "  [" + str(detail)[:600] + "]"), flush=True)
    return ok


def own_scripts():
    return {"dir": V11, "scripts": [{
        "id": "screen/unicorn-model-fxraptor-alpha", "name": "unicorn-model-fxraptor-alpha", "group": "screen",
        "source": UNICORN_SOURCE, "pine": "unicorn-model-fxraptor-alpha.pine", "mtime": 1797834000000, "updated": 1797834000000,
    }, {
        "id": "screen/lux-breaker-signals", "name": "lux-breaker-signals", "group": "screen",
        "source": LUX_SOURCE, "pine": "lux-breaker-signals.pine", "mtime": 1797834000000, "updated": 1797834000000,
    }]}


base.own_scripts = own_scripts


class Handler(base.Handler):
    def _api_get(self, path, q):
        if path == "/api/screening/lists" or path == "/api/screening/lists/get":
            return self._json({"lists": []})
        if path != "/api/bars":
            return super()._api_get(path, q)
        tf = q.get("tf", "M15")
        with MOCK_LOCK:
            data = dict(MOCK["data"])
            cut = dict(MOCK["cut"])
        if str(q.get("closed", "")) != "1":
            # chart history request (no closed flag): keep the linked chart alive
            src = data.get(tf) or data.get("M15")
            return self._json([{"time": b["time"] // 1000, "open": b["open"], "high": b["high"], "low": b["low"],
                                "close": b["close"], "volume": b["volume"]} for b in src])
        src = data.get(tf)
        if src is None:
            return self._json({"error": "unsupported timeframe " + tf}, 400)
        bars = list(src)
        if tf in cut:
            bars = [b for b in bars if b["time"] <= src[min(int(cut[tf]), len(src) - 1)]["time"]]
        limit = int(q.get("limit") or len(bars))
        bars = bars[-limit:]
        return self._json([{"time": b["time"] // 1000, "open": b["open"], "high": b["high"], "low": b["low"],
                            "close": b["close"], "volume": b["volume"]} for b in bars])

    def do_POST(self):
        u = urllib.parse.urlsplit(self.path)
        path = u.path
        q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b""
        try:
            body = json.loads(raw.decode("utf-8")) if raw else None
        except ValueError:
            body = raw.decode("utf-8", "replace")
        base.STATE.add("POST", path, q, body)
        if path == "/api/screening/log":
            return self._json({"ok": True, "id": "mock-log-entry"})
        return self._json({"ok": True})


base.STATE.clear()


class QuietServer(base.QuietServer):
    pass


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
    raise TimeoutError("timeout waiting: %s; last=%s" % (expr[:160], last))


async def state_of(s):
    return json.loads(await s.eval("JSON.stringify(ScreenUI.getState())"))


async def until_state(s, pred, timeout=120, desc=""):
    t0 = time.time()
    last = None
    while time.time() - t0 < timeout:
        try:
            last = await state_of(s)
            if pred(last):
                return last
        except Exception as e:
            last = {"error": repr(e)}
        await asyncio.sleep(0.2)
    extra = ""
    try:
        extra = await s.eval("JSON.stringify({cfg:(document.querySelector('#scrConfigErr')||{}).textContent||'',prog:(document.querySelector('#scrProgress')||{}).textContent||'',st:(document.querySelector('#scrStatusMsg')||{}).textContent||'',errs:window.__errs||[]})")
    except Exception:
        pass
    raise TimeoutError("timeout waiting state %s (%s); last=%s extra=%s" % (desc, timeout, json.dumps(last, ensure_ascii=False)[:700], extra))


HELPER = r"""
(() => {
  const q = (sel) => document.querySelector(sel);
  const fire = (el, t) => el.dispatchEvent(new Event(t, { bubbles: true }));
  window.__p = {
    setSel(sel, v) { const el = q(sel); if (!el) throw new Error("missing " + sel); el.value = v; fire(el, "change"); return el.value; },
    setInput(sel, v) { const el = q(sel); if (!el) throw new Error("missing " + sel); el.value = String(v); fire(el, "input"); fire(el, "change"); return el.value; },
    setSignals(scope, fields) {
      const root = q('.scr-stage[data-stage="' + scope + '"]');
      if (!root) throw new Error("missing stage " + scope);
      let n = 0;
      for (const cb of root.querySelectorAll('input[data-k="signals"]')) {
        const want = fields.indexOf(cb.value) >= 0;
        if (cb.checked !== want) { cb.click(); n++; }
      }
      return n;
    },
    click(sel) { const el = q(sel); if (!el) throw new Error("missing " + sel); el.click(); return true; },
    rows() {
      return [...document.querySelectorAll('#scrTbody tr[data-symbol]')].map((tr) => {
        const td = [...tr.children];
        return { symbol: tr.dataset.symbol, code: tr.dataset.code, stage: tr.dataset.stage, hitField: tr.dataset.hitField,
          direction: tr.dataset.hitDirection, cells: td.map((x) => x.textContent),
          barTime: td[7] ? td[7].dataset.barTime : null, barClose: td[8] ? td[8].dataset.barClose : null };
      });
    },
    stageRows(sel) {
      return [...document.querySelectorAll(sel + ' tbody tr[data-symbol]')].map((tr) => ({ symbol: tr.dataset.symbol, state: tr.dataset.state, text: tr.textContent }));
    },
    link() {
      const el = q("#scrLink");
      if (!el) return null;
      return { hidden: el.hidden, ds: Object.assign({}, el.dataset), text: el.textContent,
        summary: (el.querySelector("[data-link-summary]") || {}).textContent || "",
        err: (el.querySelector("[data-err]") || {}).textContent || "" };
    },
    dom() {
      return {
        statusKind: (q("#scrStatusMsg") || {}).dataset ? q("#scrStatusMsg").dataset.kind : null,
        statusText: (q("#scrStatusMsg") || {}).textContent || "",
        stageViewText: (q("#scrStageView") && q("#scrStageView").options[0]) ? q("#scrStageView").options[0].textContent : "",
        refineHint: (q("#scrRefineHint") || {}).textContent || "",
        refineDisabled: q("#scrRefine") ? q("#scrRefine").disabled : null,
        curHidden: q("#scrCurrentWrap") ? q("#scrCurrentWrap").hidden : null,
        viewHidden: q("#scrStageViewWrap") ? q("#scrStageViewWrap").hidden : null,
      };
    },
  };
  return true;
})()
"""


async def open_drawer(s, url):
    """Fresh page for one scenario: navigate, install spies/helpers, open the drawer and wait until ready."""
    await s.call("Page.navigate", {"url": url})
    await wait_for(s, "typeof ScreenUI === 'object' && !!document.getElementById('railScreen')", 40)
    await wait_for(s, "typeof HubScreenHost === 'object' && !!document.getElementById('frame') && !!document.getElementById('frame').contentWindow.labChart", 60)
    await s.eval("window.__errs = []; window.addEventListener('error', (e) => { window.__errs.push(String(e.message)); }); true")
    await s.eval(base.HELPERS_JS)
    await s.eval(base.SPY_JS)
    await s.eval(HELPER)
    await s.eval("""(() => { window.__setCalls = []; const h = window.HubScreenHost; if (!h.__origSet) { h.__origSet = h.setChartMarket; }
      h.setChartMarket = function (sym, tf) { window.__setCalls.push([sym, tf]); return h.__origSet.apply(h, arguments); }; return true; })()""")
    await s.eval("document.getElementById('railScreen').click(); true")
    await until_state(s, lambda x: x.get("open") is True and x.get("engineState") == "ready" and x.get("pool") is not None
                       and x.get("poolError") is None and x.get("listsError") is None, 90, "drawer ready")
    await asyncio.sleep(0.4)
    base.STATE.clear()


async def configure_stage(s, scope, script, tf, signals, within, parammode="default"):
    sel = lambda k: '.scr-stage[data-stage="%s"] [data-k="%s"]' % (scope, k)
    await s.eval("window.__p.setSel(%s, %s); true" % (json.dumps(sel("script")), json.dumps(script)))
    await asyncio.sleep(0.2)
    await s.eval("window.__p.setSel(%s, %s); true" % (json.dumps(sel("tf")), json.dumps(tf)))
    await asyncio.sleep(0.1)
    await s.eval("window.__p.setInput(%s, %d); true" % (json.dumps(sel("within")), within))
    await s.eval("window.__p.setSignals(%s, %s); true" % (json.dumps(scope), json.dumps(signals)))
    await s.eval("window.__p.setSel(%s, %s); true" % (json.dumps(sel("parammode")), json.dumps(parammode)))
    await asyncio.sleep(0.25)


def closed_reqs_since(n0):
    return [r for r in base.reqs("/api/bars")[n0:] if str(r["query"].get("closed", "")) == "1"]


async def wait_done(s, prev_run=None, stage_count=1, timeout=150, desc=""):
    def pred(x):
        return (x.get("terminalKind") == "done" and not x.get("running") and x.get("stageCount") == stage_count
                and (prev_run is None or x.get("runId") != prev_run))
    st = await until_state(s, pred, timeout, desc)
    await asyncio.sleep(0.35)
    return st


async def open_link(s, sym, want_stage=None):
    await s.eval("window.__setCalls = []; window.__posts.length = 0; true")
    await s.eval("window.__p.click('#scrTbody tr[data-symbol=\"%s\"]'); true" % sym)
    lk = await until_state(s, lambda x: (x.get("link") or {}).get("status") in ("overlay_ok", "overlay_error")
                           and (x.get("link") or {}).get("symbol") == sym and not x.get("overlayPending")
                           and (want_stage is None or (x.get("link") or {}).get("stage") == want_stage), 45, "link " + sym)
    await asyncio.sleep(0.35)
    dom = json.loads(await s.eval("""JSON.stringify({ link: window.__p.link(), market: window.HubScreenHost.chartMarket(), calls: window.__setCalls,
      posts: (window.__posts || []).map(p => ({ cmd: p.cmd, key: p.key, sourceHash: p.source ? ScreenContract.sha256Hex(p.source) : null, inputs: p.inputs })) })"""))
    return lk, dom


def pine_adds(dom):
    return [p for p in dom["posts"] if p["cmd"] == "pine:add" and (p["key"] or "").startswith("screen-overlay-")]


async def main():
    os.makedirs(OUTDIR, exist_ok=True)
    http_port, cdp_port = base.free_port(), base.free_port()
    httpd = QuietServer(("127.0.0.1", http_port), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    hub_url = "http://127.0.0.1:%d" % http_port
    url = hub_url + "/hub/hub.html"
    profile = os.path.join(tempfile.gettempdir(), "tradex-periods-chrome-%d" % os.getpid())
    shutil.rmtree(profile, ignore_errors=True)
    os.makedirs(profile, exist_ok=True)
    chrome = subprocess.Popen([
        base.CHROME, "--headless=new", "--remote-debugging-port=%d" % cdp_port,
        "--user-data-dir=" + profile, "--window-size=1600,1000", "--no-first-run",
        "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--disable-sync",
        "--disable-background-networking", "--mute-audio", "about:blank",
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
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
        req = urllib.request.Request("http://127.0.0.1:%d/json/new?%s" % (cdp_port, urllib.parse.quote(url, safe=":/?=&")), method="PUT")
        with urllib.request.urlopen(req, timeout=10) as r:
            target = json.loads(r.read())
        async with websockets.connect(target["webSocketDebuggerUrl"], max_size=None) as ws:
            s = base.Session(ws)
            await s.call("Page.enable")
            await s.call("Runtime.enable")
            await s.call("Page.addScriptToEvaluateOnNewDocument", {"source": base.PROBE_JS})

            # =============== 1. H4 + Lux initial, then W1 + Lux refine (cross-period two-stage) ===============
            reset_mock(cut={"H4": 493, "W1": 142})
            await open_drawer(s, url)
            await configure_stage(s, "s1", "lux-breaker-signals", "H4", [LUX_BB], 5, "default")
            n0 = len(base.reqs("/api/bars"))
            await s.eval("window.__p.click('#scrStart'); true")
            st1 = await wait_done(s, stage_count=1, desc="H4 Lux initial")
            reqs1 = closed_reqs_since(n0)
            checks1 = await state_of(s)
            rows1 = json.loads(await s.eval("JSON.stringify(window.__p.rows())"))
            dom1 = json.loads(await s.eval("JSON.stringify(window.__p.dom())"))

            check("H4 Lux initial: only tf=H4 bars fetched for the 5 targets (limit 600, closed=1, no HTF)",
                  len(reqs1) == 5 and sorted({r["query"].get("tf") for r in reqs1}) == ["H4"]
                  and sorted(r["query"].get("symbol") for r in reqs1) == SYMS
                  and all(r["query"].get("limit") == "600" for r in reqs1), [(r["query"].get("tf"), r["query"].get("symbol")) for r in reqs1])
            rec1 = st1["stages"][0]
            check("H4 Lux initial: stage record keeps timeframe H4, Lux script, BB_BULL signal, within 5, default params, 5/5 matched",
                  rec1["index"] == 1 and rec1["kind"] == "initial" and rec1["scriptId"] == "lux-breaker-signals"
                  and rec1["timeframe"] == "H4" and rec1["signals"] == [LUX_BB] and rec1["within"] == 5
                  and rec1["parameterSource"] == "default" and rec1["inputTotal"] == 5 and rec1["processed"] == 5
                  and rec1["succeeded"] == 5 and rec1["failed"] == 0 and rec1["matched"] == 5
                  and rec1["retained"] == SYMS and rec1["dropped"] == []
                  and rec1["snapshot"]["timeframe"] == "H4" and rec1["snapshot"]["lookback"] == 600
                  and rec1["snapshot"]["conditions"][0] == {"field": LUX_BB, "op": "is_true", "within": 5}
                  and rec1["snapshot"]["scriptConfigs"][0]["parameters"] == {"len": 5}, json.dumps(rec1)[:600])
            check("H4 Lux initial: 5 current rows at bar 491 (H4 close 3456) with long direction, stage 1 labels and status",
                  len(rows1) == 5 and sorted(r["code"] for r in rows1) == ["AG2706", "AP2704", "AU2706", "M2705", "SC2704"]
                  and all(r["stage"] == "1" and r["hitField"] == LUX_BB and r["direction"] == "long"
                          and r["barTime"] == str(H4[491]["time"]) == "1797465600000" and r["barClose"] == "3456"
                          and "初筛" in r["cells"][3] and "lux-breaker-signals · H4" in r["cells"][4]
                          and "多头 Breaker" in r["cells"][5] and "多头" in r["cells"][6] for r in rows1)
                  and st1["currentCount"] == 5 and st1["statusKind"] == "done_matched" and "命中 5 / 5" in dom1["statusText"]
                  and "当前结果 List（5）" in dom1["stageViewText"], (rows1[:1], dom1))

            # link from an H4 row -> chart switches to H4
            lk, ld = await open_link(s, "SINA_AG2706", want_stage=1)
            lk1 = lk["link"]
            adds = pine_adds(ld)
            check("H4 Lux link: chart switches to SINA_AG2706 @ H4 and the link summary carries the H4 signal bar",
                  lk1["code"] == "AG2706" and lk1["tf"] == "H4" and lk1["stage"] == 1 and lk1["scriptId"] == "lux-breaker-signals"
                  and lk1["signalField"] == LUX_BB and lk1["direction"] == "long" and (lk1.get("signalBar") or {}).get("time", 0) > 0
                  and ["SINA_AG2706", "H4"] in ld["calls"] and ld["market"]["symbol"] == "SINA_AG2706" and ld["market"]["tf"] == "H4"
                  and "初筛：lux-breaker-signals @H4" in ld["link"]["summary"] and "信号 bar" in ld["link"]["summary"]
                  and ld["link"]["ds"].get("code") == "AG2706" and ld["link"]["ds"].get("stage") == "1", {"link": lk1, "calls": ld["calls"]})
            check("H4 Lux link: overlay uses pine:add with the Lux source hash and recorded {len:5}",
                  lk1["status"] == "overlay_ok" and len(adds) == 1 and adds[0]["sourceHash"] == LUX_HASH and adds[0]["inputs"] == {"len": 5},
                  {"status": lk1["status"], "err": lk1.get("error"), "adds": adds})

            # stage 2: W1 + Lux BB_BEAR over the retained 5
            await configure_stage(s, "s2", "lux-breaker-signals", "W1", [LUX_BEAR], 5, "default")
            s2dom = json.loads(await s.eval("JSON.stringify(window.__p.dom())"))
            s1ui = json.loads(await s.eval("JSON.stringify({ tf: document.querySelector('.scr-stage[data-stage=\"s1\"] [data-k=\"tf\"]').value, script: document.querySelector('.scr-stage[data-stage=\"s1\"] [data-k=\"script\"]').value })"))
            check("stage 2 independent config: hint names the 5 retained targets, refine enabled, stage 1 stays H4/Lux",
                  "只扫描当前结果 List 中保留的 5 个标的" in s2dom["refineHint"] and s2dom["refineDisabled"] is False
                  and s1ui == {"tf": "H4", "script": "lux-breaker-signals"}, (s2dom["refineHint"], s1ui))
            n1 = len(base.reqs("/api/bars"))
            await s.eval("window.__p.click('#scrRefine'); true")
            st2 = await wait_done(s, prev_run=st1["runId"], stage_count=2, desc="W1 Lux refine")
            reqs2 = closed_reqs_since(n1)
            rec2 = st2["stages"][1]
            rows2 = json.loads(await s.eval("JSON.stringify(window.__p.rows())"))
            dom2 = json.loads(await s.eval("JSON.stringify(window.__p.dom())"))

            check("W1 refine: scans ONLY the retained set, only tf=W1 bars (5 requests, no H4/D1)",
                  len(reqs2) == 5 and sorted({r["query"].get("tf") for r in reqs2}) == ["W1"]
                  and sorted(r["query"].get("symbol") for r in reqs2) == SYMS, [(r["query"].get("tf"), r["query"].get("symbol")) for r in reqs2])
            check("W1 refine: stage 2 record keeps timeframe W1, BB_BEAR, within 5 and the stage-2 counts",
                  rec2["index"] == 2 and rec2["kind"] == "refine" and rec2["scriptId"] == "lux-breaker-signals"
                  and rec2["timeframe"] == "W1" and rec2["signals"] == [LUX_BEAR] and rec2["within"] == 5
                  and rec2["parameterSource"] == "default" and rec2["inputTotal"] == 5 and rec2["processed"] == 5
                  and rec2["succeeded"] == 5 and rec2["matched"] == 5 and rec2["retained"] == SYMS and rec2["dropped"] == []
                  and rec2["snapshot"]["timeframe"] == "W1"
                  and rec2["snapshot"]["conditions"][0] == {"field": LUX_BEAR, "op": "is_true", "within": 5}
                  and rec2["snapshot"]["scriptConfigs"][0]["parameters"] == {"len": 5}, json.dumps(rec2)[:600])
            s1_before = dict(rec1)
            check("W1 refine leaves the H4 stage-1 record byte-for-byte unchanged",
                  st2["stages"][0] == s1_before and st2["stages"][0]["timeframe"] == "H4" and st2["stages"][0]["matched"] == 5,
                  {"before": s1_before.get("timeframe"), "after": st2["stages"][0].get("timeframe")})
            check("W1 refine: 5 current rows now show the stage-2 W1 hit at bar 138 (short, close) and status 5 / 5",
                  len(rows2) == 5 and all(r["stage"] == "2" and r["hitField"] == LUX_BEAR and r["direction"] == "short"
                                          and r["barTime"] == str(W1[138]["time"]) and r["barClose"] == str(W1[138]["close"])
                                          and "二筛" in r["cells"][3] and "lux-breaker-signals · W1" in r["cells"][4]
                                          and "空头 Breaker" in r["cells"][5] and "空头" in r["cells"][6] for r in rows2)
                  and st2["currentCount"] == 5 and st2["statusKind"] == "done_matched" and "当前保留 5 / 5" in dom2["statusText"],
                  (rows2[:1], dom2))

            # read-only stage views keep both records
            await s.eval("window.__p.setSel('#scrStageView', %s); true" % json.dumps(st2["stages"][0]["recordId"]))
            await asyncio.sleep(0.2)
            v1 = json.loads(await s.eval("JSON.stringify({ dom: window.__p.dom(), rows: window.__p.stageRows('#scrStageTable') })"))
            await s.eval("window.__p.setSel('#scrStageView', %s); true" % json.dumps(st2["stages"][1]["recordId"]))
            await asyncio.sleep(0.2)
            v2 = json.loads(await s.eval("JSON.stringify(window.__p.stageRows('#scrStageTable'))"))
            await s.eval("window.__p.setSel('#scrStageView', 'current'); true")
            await asyncio.sleep(0.25)
            check("read-only stage views: view 1 shows the 5 H4 matched rows, view 2 shows the 5 W1 matched rows",
                  v1["dom"]["curHidden"] is True and v1["dom"]["viewHidden"] is False and len(v1["rows"]) == 5
                  and all(r["state"] == "st-matched" for r in v1["rows"])
                  and len(v2) == 5 and all(r["state"] == "st-matched" for r in v2), (v1["rows"][:1], v2[:1]))

            # stage-2 link -> chart switches to W1
            lk, ld = await open_link(s, "SINA_SC2704", want_stage=2)
            lk2 = lk["link"]
            adds = pine_adds(ld)
            check("W1 stage-2 link: chart switches to SINA_SC2704 @ W1 with the W1 stage-2 summary and overlay",
                  lk2["code"] == "SC2704" and lk2["tf"] == "W1" and lk2["stage"] == 2 and lk2["scriptId"] == "lux-breaker-signals"
                  and lk2["signalField"] == LUX_BEAR and lk2["direction"] == "short"
                  and ["SINA_SC2704", "W1"] in ld["calls"] and ld["market"]["symbol"] == "SINA_SC2704" and ld["market"]["tf"] == "W1"
                  and "二筛：lux-breaker-signals @W1" in ld["link"]["summary"]
                  and lk2["status"] == "overlay_ok" and len(adds) >= 1 and adds[-1]["inputs"] == {"len": 5},
                  {"status": lk2["status"], "summary": (lk2.get("summary") or "")[:200], "domSummary": (ld["link"]["summary"] or "")[:200],
                   "inputs": [a["inputs"] for a in adds], "calls": ld["calls"], "market": ld["market"]})
            errs = json.loads(await s.eval("JSON.stringify(window.__errs || [])"))
            check("H4->W1 scenario: no uncaught page errors", errs == [], errs)

            # =============== 2. W1 + Lux, no match (cut at end) ===============
            reset_mock(cut={"W1": 149})
            await open_drawer(s, url)
            await configure_stage(s, "s1", "lux-breaker-signals", "W1", [LUX_BB], 5, "default")
            n0 = len(base.reqs("/api/bars"))
            await s.eval("window.__p.click('#scrStart'); true")
            st = await wait_done(s, stage_count=1, desc="W1 Lux no-match")
            reqs = closed_reqs_since(n0)
            dom = json.loads(await s.eval("JSON.stringify(window.__p.dom())"))
            rows = json.loads(await s.eval("JSON.stringify(window.__p.rows())"))
            rec = st["stages"][0]
            check("W1 Lux no-match: 5 targets scanned on tf=W1 (no HTF), 0 matched, no rows, status 无命中",
                  len(reqs) == 5 and sorted({r["query"].get("tf") for r in reqs}) == ["W1"]
                  and rec["timeframe"] == "W1" and rec["matched"] == 0 and rec["succeeded"] == 5 and rec["failed"] == 0
                  and rec["retained"] == [] and rec["dropped"] == [] and st["currentCount"] == 0 and rows == []
                  and st["statusKind"] == "no_match" and "无命中" in dom["statusText"], (rec, dom))
            await s.eval("window.__p.setSel('#scrStageView', %s); true" % json.dumps(st["stages"][0]["recordId"]))
            await asyncio.sleep(0.2)
            await s.eval("window.__p.click('#scrStageShowAll'); true")
            await asyncio.sleep(0.2)
            sv = json.loads(await s.eval("JSON.stringify(window.__p.stageRows('#scrStageTable'))"))
            check("W1 Lux no-match: stage view lists all 5 W1 rows as not matched (read-only view)",
                  len(sv) == 5 and all(r["state"] == "st-not_matched" for r in sv), sv[:2])
            errs = json.loads(await s.eval("JSON.stringify(window.__errs || [])"))
            check("W1 Lux no-match: no uncaught page errors", errs == [], errs)

            # =============== 3a. H4 + Unicorn on the REAL H4 fixture: HTF W1 requested, 0 events ===============
            reset_mock(cut={})
            await open_drawer(s, url)
            await configure_stage(s, "s1", "fxraptor-unicorn", "H4", [UNI_LONG, UNI_SHORT], 1000, "default")
            n0 = len(base.reqs("/api/bars"))
            await s.eval("window.__p.click('#scrStart'); true")
            st = await wait_done(s, stage_count=1, desc="H4 Unicorn real fixture")
            reqs = closed_reqs_since(n0)
            by_tf = {}
            for r in reqs:
                by_tf.setdefault(r["query"].get("tf"), []).append(r)
            rec = st["stages"][0]
            check("H4 Unicorn (real 512-bar H4 fixture): auto HTF resolves to W1 (5 x tf=W1 limit=40) beside 5 x tf=H4 limit=600",
                  len(by_tf.get("H4", [])) == 5 and len(by_tf.get("W1", [])) == 5
                  and all(r["query"].get("limit") == "40" for r in by_tf.get("W1", []))
                  and all(r["query"].get("limit") == "600" for r in by_tf.get("H4", []))
                  and set(by_tf.keys()) == {"H4", "W1"}, {k: len(v) for k, v in by_tf.items()})
            check("H4 Unicorn (real H4 fixture): runs to completion (5 succeeded) with 0 events in 512 bars and records H4 + both signals",
                  st["statusKind"] == "no_match" and rec["timeframe"] == "H4" and rec["scriptId"] == "fxraptor-unicorn"
                  and rec["succeeded"] == 5 and rec["failed"] == 0 and rec["matched"] == 0
                  and sorted(rec["signals"]) == sorted([UNI_LONG, UNI_SHORT]) and rec["within"] == 1000
                  and rec["parameterSource"] == "default" and rec["inputTotal"] == 5
                  and rec["snapshot"]["timeframe"] == "H4"
                  and sorted(rec["snapshot"]["conditions"][0]["fields"]) == sorted([UNI_LONG, UNI_SHORT])
                  and rec["snapshot"]["scriptConfigs"][0]["parameters"] == UNI_DEFAULTS, json.dumps(rec)[:700])
            errs = json.loads(await s.eval("JSON.stringify(window.__errs || [])"))
            check("H4 Unicorn (real H4 fixture): no uncaught page errors", errs == [], errs)

            # =============== 3b. H4 + Unicorn hit path with synthetic period data ===============
            # M15 bars served as H4, H4 bars served as the W1 HTF series (within 1000).
            reset_mock(data={"M15": BARS["M15"], "H4": BARS["M15"], "D1": BARS["D1"], "W1": BARS["H4"]}, cut={})
            await open_drawer(s, url)
            await configure_stage(s, "s1", "fxraptor-unicorn", "H4", [UNI_LONG, UNI_SHORT], 1000, "default")
            n0 = len(base.reqs("/api/bars"))
            await s.eval("window.__p.click('#scrStart'); true")
            st = await wait_done(s, stage_count=1, desc="H4 Unicorn synthetic hit")
            reqs = closed_reqs_since(n0)
            tfs = sorted({r["query"].get("tf") for r in reqs})
            rec = st["stages"][0]
            rows = json.loads(await s.eval("JSON.stringify(window.__p.rows())"))
            dom = json.loads(await s.eval("JSON.stringify(window.__p.dom())"))
            check("H4 Unicorn (synthetic period data): H4 + W1(HTF) bars requested, 5/5 SIG_UNI_BULL hits with recorded bar time/price",
                  tfs == ["H4", "W1"] and len([r for r in reqs if r["query"].get("tf") == "H4"]) == 5
                  and len([r for r in reqs if r["query"].get("tf") == "W1"]) == 5
                  and rec["timeframe"] == "H4" and rec["succeeded"] == 5 and rec["matched"] == 5 and rec["retained"] == SYMS
                  and len(rows) == 5 and all(r["stage"] == "1" and r["hitField"] == UNI_LONG and r["direction"] == "long"
                                             and r["barTime"] == "1798206300000" and r["barClose"] == "3414"
                                             and "初筛" in r["cells"][3] and "fxraptor-unicorn · H4" in r["cells"][4]
                                             and "多头信号" in r["cells"][5] and "多头" in r["cells"][6] for r in rows)
                  and st["statusKind"] == "done_matched" and "命中 5 / 5" in dom["statusText"], (rec, rows[:1]))
            errs = json.loads(await s.eval("JSON.stringify(window.__errs || [])"))
            check("H4 Unicorn (synthetic period data): no uncaught page errors", errs == [], errs)

            # =============== 4. W1 + Unicorn hit path: W1 main, H1 HTF via the script's "60" slot ===============
            # M15 bars served as W1, M15 bars served as H1 (the W1 auto mapping falls through to "60").
            reset_mock(data={"M15": BARS["M15"], "H4": BARS["H4"], "D1": BARS["D1"], "W1": BARS["M15"], "H1": BARS["M15"]}, cut={})
            await open_drawer(s, url)
            await configure_stage(s, "s1", "fxraptor-unicorn", "W1", [UNI_LONG, UNI_SHORT], 1000, "default")
            n0 = len(base.reqs("/api/bars"))
            await s.eval("window.__p.click('#scrStart'); true")
            st = await wait_done(s, stage_count=1, desc="W1 Unicorn synthetic hit")
            reqs = closed_reqs_since(n0)
            by_tf = {}
            for r in reqs:
                by_tf.setdefault(r["query"].get("tf"), []).append(r)
            rec = st["stages"][0]
            rows = json.loads(await s.eval("JSON.stringify(window.__p.rows())"))
            dom = json.loads(await s.eval("JSON.stringify(window.__p.dom())"))
            check("W1 Unicorn: W1 auto HTF falls through to the script's default slot -> 5 x tf=H1 limit=1023 beside 5 x tf=W1 limit=600",
                  set(by_tf.keys()) == {"W1", "H1"} and len(by_tf.get("W1", [])) == 5 and len(by_tf.get("H1", [])) == 5
                  and all(r["query"].get("limit") == "1023" for r in by_tf.get("H1", []))
                  and all(r["query"].get("limit") == "600" for r in by_tf.get("W1", [])),
                  {k: [(r["query"].get("limit")) for r in v][:2] for k, v in by_tf.items()})
            check("W1 Unicorn: 5/5 SIG_UNI_BULL hits under timeframe W1 with recorded bar time/price and stage record",
                  rec["timeframe"] == "W1" and rec["scriptId"] == "fxraptor-unicorn" and rec["succeeded"] == 5
                  and rec["matched"] == 5 and rec["retained"] == SYMS and rec["within"] == 1000
                  and rec["snapshot"]["timeframe"] == "W1" and rec["snapshot"]["scriptConfigs"][0]["parameters"] == UNI_DEFAULTS
                  and len(rows) == 5 and all(r["stage"] == "1" and r["hitField"] == UNI_LONG and r["direction"] == "long"
                                             and r["barTime"] == "1797921000000" and r["barClose"] == "3410"
                                             and "初筛" in r["cells"][3] and "fxraptor-unicorn · W1" in r["cells"][4]
                                             and "多头信号" in r["cells"][5] for r in rows)
                  and st["statusKind"] == "done_matched" and "命中 5 / 5" in dom["statusText"],
                  (rec, rows[:1], dom))
            # link from the W1 Unicorn hit -> chart switches to W1, overlay carries the default Unicorn parameters
            lk, ld = await open_link(s, "SINA_M2705", want_stage=1)
            lk3 = lk["link"]
            adds = pine_adds(ld)
            check("W1 Unicorn link: chart switches to SINA_M2705 @ W1; overlay inputs are the registered Unicorn defaults",
                  lk3["code"] == "M2705" and lk3["tf"] == "W1" and lk3["stage"] == 1
                  and lk3["scriptId"] == "fxraptor-unicorn" and lk3["signalField"] == UNI_LONG and lk3["direction"] == "long"
                  and ["SINA_M2705", "W1"] in ld["calls"] and ld["market"]["tf"] == "W1"
                  and "初筛：fxraptor-unicorn @W1" in ld["link"]["summary"]
                  and lk3["status"] == "overlay_ok" and len(adds) == 1 and adds[0]["inputs"] == UNI_DEFAULTS,
                  {"status": lk3["status"], "inputs": [a["inputs"] for a in adds], "summary": (lk3.get("summary") or "")[:160],
                   "calls": ld["calls"], "market": ld["market"]})
            errs = json.loads(await s.eval("JSON.stringify(window.__errs || [])"))
            check("W1 Unicorn (synthetic period data): no uncaught page errors", errs == [], errs)

            passed = sum(1 for c in RESULTS if c["ok"])
            print("\n%d checks, %d failed" % (len(RESULTS), len(RESULTS) - passed), flush=True)
            with open(os.path.join(OUTDIR, "screening_periods_ui_report.json"), "w", encoding="utf-8") as fh:
                json.dump({"checks": RESULTS, "passed": passed, "total": len(RESULTS), "ts": int(time.time())}, fh, ensure_ascii=False, indent=1)
            return 0 if passed == len(RESULTS) else 1
    finally:
        chrome.terminate()
        try:
            chrome.wait(timeout=5)
        except Exception:
            pass


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
