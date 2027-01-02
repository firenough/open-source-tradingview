"""Screen v2 staged-drawer browser test in a real headless Chrome (self-launching).

Covers docs/screening/panel_design_requirements.md sections 2.1-2.6 against the shipped v2 UI with
the real Vela bundle + PineWorkerEngine + the real Unicorn (HTF) and Lux scripts:

  * pool scope: exchanges + dynamic product narrowing from the pool response (no hard-coded products),
    contract type / pool version / as-of shown;
  * stage 1 (initial): script -> timeframe -> signal labels/direction from the registry, unverified period
    labels/warnings, within, OR group summary, parameter bridge source (chart script instance Pine inputs /
    registered defaults, with the explicit no_chart_instance fallback and a cross-period warning when the
    chart timeframe differs); the chart instance is the ORIGINAL Unicorn script (what users really run),
    matched through the registered original-source hash alias;
  * initial run lands straight in the Current Result List (no save needed); stage record + counts snapshot;
    changing a stage condition marks stale without auto re-running and reverts when changed back;
  * manual remove / restore / undo on the current list (interactive only, nothing persisted);
  * stage 2 (refine): own script/timeframe/signals/within/parameters; scans ONLY the retained symbols
    (asserted on the /api/bars requests); stage-1 record is immutable; current rows show stage/script/signal/
    direction/signal bar time+price;
  * save to a named list (create / append dedupe by exact contract code), persisted via the real
    lists_store.py; delete; saved entry records carry runs, stages, parameters and hit bar/direction;
  * chart link: exact contract code + stage timeframe, link summary with stage/script/signal/direction/bar;
    overlay added through pine:add with the recorded parameters; when the script cannot be loaded the
    navigation and signal summary stay and the reason is shown;
  * reruns: a second refine and a second initial run append unique stage records (recordId = runId); the
    stage bar/dropdown keep every run distinct and older records stay readable with their own rows;
  * closing the drawer disposes the runtime and workers.

Self-contained: mock HTTP + real lists_store with a throwaway TRADEX_DATA, spare ports, throwaway Chrome
profile. Never touches runtime-data, my-pine or the user's hub/Chrome ports.
"""
import asyncio
import importlib.util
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
ORIGINALS = os.path.join(HERE, "fixtures", "screening-originals")
UNICORN_SOURCE = open(os.path.join(V11, "unicorn-model-fxraptor-alpha.pine"), encoding="utf-8", newline="").read()
LUX_SOURCE = open(os.path.join(V11, "lux-breaker-signals.pine"), encoding="utf-8", newline="").read()
# Real chart instances normally hold the ORIGINAL scripts; the screen copies are what the engine runs.
UNICORN_ORIGINAL_SOURCE = open(os.path.join(ORIGINALS, "unicorn-model-fxraptor-original.pine"), encoding="utf-8", newline="").read()
LUX_ORIGINAL_SOURCE = open(os.path.join(ORIGINALS, "lux-breaker-original.pine"), encoding="utf-8", newline="").read()
BARS = json.load(open(os.path.join(V11, "ma2701_bars.json"), encoding="utf-8"))["bars"]
MATCH_SYMBOLS = {"SINA_AP2704", "SINA_AG2706"}          # Unicorn bull event within 5 on these only
# Switch the mock /api/bars cut for the refine phase so the Lux Breaker event (fixture index 481)
# falls inside the stage-2 lookback window (within 3).
PHASE = {"lux_refine": False}
UNI_LONG = "script:fxraptor-unicorn#SIG_UNI_BULL"
UNI_SHORT = "script:fxraptor-unicorn#SIG_UNI_BEAR"
LUX_BB = "script:lux-breaker-signals#SIG_LUX_BB_BULL"
LUX_SIG = "script:lux-breaker-signals#SIG_LUX_SIGNAL_UP"
UNI_HASH = "cab94de6455824ea301db4408ff5d7f1d33b9d38900fc30d000c899e295216d9"
LUX_HASH = "e993785794097441e76551c67bc194113465cc22f03e2484d49f5bf74454ce20"
UNI_ORIG_HASH = "e44fd85bb99b98b0b62934a758000ed6c66c8dff1f17a5725139cc3c3867fb13"
LUX_ORIG_HASH = "9f4b5a9da61f7498801a987cd8836420c72be3230a7641a9b3057bbad80ad621"
UNI_PARAMS = {"unicornMode": True, "historyCount": 1, "htfMode": "Automatic"}
T0 = 1797000000000
RESULTS = []
LISTS_DIR = tempfile.mkdtemp(prefix="tradex-v2-lists-")
os.environ["TRADEX_DATA"] = LISTS_DIR

_ls_spec = importlib.util.spec_from_file_location("v2_lists_store", os.path.join(REPO, "hub", "screen", "lists_store.py"))
LIST_MOD = importlib.util.module_from_spec(_ls_spec)
_ls_spec.loader.exec_module(LIST_MOD)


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
            code, obj = LIST_MOD.handle_get(q)
            return self._json(obj, code)
        if path != "/api/bars":
            return super()._api_get(path, q)
        sym = q.get("symbol", "").replace("lab:", "")
        tf = q.get("tf", "M15")
        if str(q.get("closed", "")) != "1":
            # chart history request (no closed): serve valid bars so the linked chart stays alive
            src = BARS.get(tf) or BARS["M15"]
            return self._json([{"time": b["time"] // 1000, "open": b["open"], "high": b["high"], "low": b["low"],
                                "close": b["close"], "volume": b["volume"]} for b in src])
        if tf not in ("M15", "H4", "D1"):
            return self._json({"error": "unsupported timeframe " + tf}, 400)
        bars = list(BARS[tf])
        # Real Unicorn event indices on this fixture: last SIG_UNI_BULL = 589 (within 5 at index 589;
        # outside within 5 at index 599). No-match symbols stop at 580.
        # Real Lux SIG_LUX_BB_BULL indices: 136, 169, 338, 398, 481 -> cut at 482 during the refine phase.
        if PHASE["lux_refine"] and sym == "SINA_AG2706":
            cut = BARS["M15"][482]["time"]
        else:
            cut = BARS["M15"][589 if sym in MATCH_SYMBOLS else 579]["time"]
        bars = [b for b in bars if b["time"] <= cut]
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
        if path.startswith("/api/screening/lists/"):
            code, obj = LIST_MOD.handle_post(path, raw)
            return self._json(obj, code)
        if path == "/api/screening/log":
            return self._json({"ok": True, "id": "mock-log-entry"})
        return self._json({"ok": True})


base.STATE.__init__()   # fresh request log for this suite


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


async def until_state(s, pred, timeout=60, desc=""):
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
        extra = await s.eval("JSON.stringify({cfg:document.querySelector('#scrConfigErr')?document.querySelector('#scrConfigErr').textContent:'',prog:document.querySelector('#scrProgress')?document.querySelector('#scrProgress').textContent:''})")
    except Exception:
        pass
    raise TimeoutError("timeout waiting state %s (%s); last=%s extra=%s" % (desc, timeout, json.dumps(last, ensure_ascii=False)[:700], extra))


HELPER = r"""
(() => {
  const q = (sel) => document.querySelector(sel);
  const fire = (el, t) => el.dispatchEvent(new Event(t, { bubbles: true }));
  window.__v2 = {
    stageSel(scope, k) { return '.scr-stage[data-stage="' + scope + '"] [data-k="' + k + '"]'; },
    setSel(sel, v) { const el = q(sel); if (!el) throw new Error("missing " + sel); el.value = v; fire(el, "change"); return el.value; },
    setInput(sel, v) { const el = q(sel); if (!el) throw new Error("missing " + sel); el.value = String(v); fire(el, "input"); fire(el, "change"); return el.value; },
    click(sel) { const el = q(sel); if (!el) throw new Error("missing " + sel); el.click(); return true; },
    clickRow(sym) { const el = q('#scrTbody tr[data-symbol="' + sym + '"]'); if (!el) throw new Error("no row " + sym); el.click(); return true; },
    clickRemove(sym) { const el = q('#scrTbody button[data-remove="' + sym + '"]'); if (!el) throw new Error("no remove " + sym); el.click(); return true; },
    clickRestore(sym) { const el = q('#scrRemovedWrap button[data-restore="' + sym + '"]'); if (!el) throw new Error("no restore " + sym); el.click(); return true; },
    rows() {
      return [...document.querySelectorAll('#scrTbody tr[data-symbol]')].map((tr) => {
        const td = [...tr.children];
        return { symbol: tr.dataset.symbol, code: tr.dataset.code, stage: tr.dataset.stage, hitField: tr.dataset.hitField,
          direction: tr.dataset.hitDirection, cls: tr.className, cells: td.map((x) => x.textContent),
          barTime: td[7] ? td[7].dataset.barTime : null, barClose: td[8] ? td[8].dataset.barClose : null };
      });
    },
    removed() {
      return [...document.querySelectorAll('#scrRemovedWrap .scr-removedrow')].map((r) => ({ symbol: r.dataset.symbol, code: r.dataset.code, text: r.textContent }));
    },
    stageRows(sel) {
      return [...document.querySelectorAll(sel + ' tbody tr[data-symbol]')].map((tr) => ({ symbol: tr.dataset.symbol, state: tr.dataset.state, text: tr.textContent, title: tr.title || "" }));
    },
    paramInfo(scope) {
      const el = q('.scr-stage[data-stage="' + scope + '"] [data-k="paraminfo"]');
      return el ? { mode: el.dataset.mode, fallback: el.dataset.fallback, hash: el.dataset.hash, requested: el.dataset.requested,
        text: el.textContent, warns: [...el.querySelectorAll('[data-param-warn]')].map((x) => x.dataset.paramWarn + ":" + x.textContent),
        tfWarn: (el.querySelector('[data-tf-warn]') || {}).textContent || "",
        periodsLine: (el.querySelector('[data-script-periods]') || {}).textContent || "" } : null;
    },
    stageUi(scope) {
      const root = q('.scr-stage[data-stage="' + scope + '"]');
      if (!root) return null;
      return {
        scripts: [...root.querySelectorAll('[data-k="script"] option')].map((o) => o.value),
        script: root.querySelector('[data-k="script"]').value,
        tfs: [...root.querySelectorAll('[data-k="tf"] option')].map((o) => o.value),
        tfLabels: [...root.querySelectorAll('[data-k="tf"] option')].map((o) => o.textContent),
        tf: root.querySelector('[data-k="tf"]').value,
        within: root.querySelector('[data-k="within"]').value,
        sigLabels: [...root.querySelectorAll('input[data-k="signals"]')].map((cb) => cb.parentElement.textContent.trim()),
        sigValues: [...root.querySelectorAll('input[data-k="signals"]')].map((cb) => cb.value),
        checked: [...root.querySelectorAll('input[data-k="signals"]:checked')].map((cb) => cb.value),
        combo: root.querySelector('[data-k="combolabel"]').textContent,
        count: root.querySelector('[data-k="sigcount"]').textContent,
        paramMode: root.querySelector('[data-k="parammode"]').value,
      };
    },
    link() {
      const el = q("#scrLink");
      if (!el) return null;
      return { hidden: el.hidden, ds: Object.assign({}, el.dataset), text: el.textContent,
        summary: (el.querySelector("[data-link-summary]") || {}).textContent || "",
        err: (el.querySelector("[data-err]") || {}).textContent || "" };
    },
    overview() {
      return {
        open: ScreenUI.getState().open,
        poolMeta: (q("#scrPoolMeta") || {}).textContent || "",
        scope: (q("#scrScopeSummary") || {}).textContent || "",
        prodState: (q("#scrProdState") || {}).textContent || "",
        exChecked: [...document.querySelectorAll("#scrExList input[data-ex]:checked")].map((c) => c.dataset.ex),
        prods: [...document.querySelectorAll("#scrProdList input[data-prod]")].map((c) => ({ product: c.dataset.prod, checked: c.checked,
          count: (c.parentElement.querySelector(".cnt") || {}).textContent || "" })),
        target: (q("#scrTargetCount") || {}).textContent || "",
        lookback: (q("#scrLookback") || {}).value || "",
        stage1: this.stageUi("s1"), stage2: this.stageUi("s2"),
        param1: this.paramInfo("s1"), param2: this.paramInfo("s2"),
        refineHint: (q("#scrRefineHint") || {}).textContent || "",
        refineDisabled: q("#scrRefine") ? q("#scrRefine").disabled : null,
        startDisabled: q("#scrStart") ? q("#scrStart").disabled : null,
        status: { kind: (q("#scrStatusMsg") || {}).dataset ? q("#scrStatusMsg").dataset.kind : null, text: (q("#scrStatusMsg") || {}).textContent || "" },
        stageViewText: (q("#scrStageView") && q("#scrStageView").options[0]) ? q("#scrStageView").options[0].textContent : "",
        stale: (() => { const st = ScreenUI.getState().stale; return st; })(),
        stages: ScreenUI.getState().stages,
        current: ScreenUI.getState().current,
        removed: this.removed(),
        rows: this.rows(),
        listOpts: [...document.querySelectorAll("#scrListSelect option")].map((o) => ({ value: o.value, text: o.textContent })),
        listViewTitle: (q("#scrListViewTitle") || {}).textContent || "",
        listRows: [...document.querySelectorAll("#scrListView .scr-listrow")].map((r) => ({ code: r.dataset.code, text: r.textContent })),
        listStatus: (q("#scrListStatus") || {}).textContent || "",
        saveInfo: (q("#scrSaveInfo") || {}).textContent || "",
        link: this.link(),
        market: window.HubScreenHost.chartMarket(),
        width: q("#dock") ? q("#dock").getBoundingClientRect().width : 0,
      };
    },
  };
  return true;
})()
"""


async def main():
    os.makedirs(OUTDIR, exist_ok=True)
    http_port, cdp_port = base.free_port(), base.free_port()
    httpd = QuietServer(("127.0.0.1", http_port), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    hub_url = "http://127.0.0.1:%d" % http_port
    lists_file = os.path.join(LISTS_DIR, "screening_lists.json")
    profile = os.path.join(tempfile.gettempdir(), "tradex-v2-chrome-%d" % os.getpid())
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
            await wait_for(s, "typeof ScreenUI === 'object' && !!document.getElementById('railScreen')", 40)
            await wait_for(s, "typeof HubScreenHost === 'object' && !!document.getElementById('frame') && !!document.getElementById('frame').contentWindow.labChart", 60)
            await s.eval(base.HELPERS_JS)
            check("saved bridge installed on the chart frame", (await s.eval(base.SPY_JS)) in ("installed", "already"), None)
            await s.eval(HELPER)
            await s.eval("document.getElementById('railScreen').click(); true")
            opened = await until_state(s, lambda x: x.get("open") is True and x.get("engineState") == "ready" and x.get("pool") is not None
                                       and x.get("poolError") is None and x.get("listsError") is None, 90, "drawer ready")
            await asyncio.sleep(0.4)

            # ---- 1. panel: pool scope, dynamic products, stage config controls ---------------------------
            ov = json.loads(await s.eval("JSON.stringify(window.__v2.overview())"))
            check("drawer opens on the month-contract pool and shows contract type / version / as-of",
                  "月份合约池" in ov["poolMeta"] and "池版本" in ov["poolMeta"] and "asOf" in ov["poolMeta"], ov["poolMeta"])
            check("scope summary reports listed_month, 5 pool instruments and 5 initial targets",
                  "listed_month" in ov["scope"] and "5 个标的" in ov["scope"] and "初筛目标 5 个" in ov["scope"], ov["scope"])
            check("exchanges default to the four exchanges present in the pool",
                  sorted(ov["exChecked"]) == ["CZCE", "DCE", "INE", "SHFE"], ov["exChecked"])
            check("products are derived from the pool response (AP/AG/AU/M/SC with counts), not hard-coded",
                  sorted(p["product"] for p in ov["prods"]) == ["AG", "AP", "AU", "M", "SC"]
                  and all(p["count"] == "1" for p in ov["prods"]) and ov["prodState"] == "全部品种", ov["prods"])
            check("stage 1 lists the two registered scripts and the six supported periods",
                  ov["stage1"]["scripts"] == ["fxraptor-unicorn", "lux-breaker-signals"]
                  and ov["stage1"]["tfs"] == ["M15", "M30", "H1", "H4", "D1", "W1"] and ov["stage1"]["tf"] == "M15", ov["stage1"])
            check("stage 1 signals come from the selected script with human names + long/short badges",
                  ov["stage1"]["sigValues"] == [UNI_LONG, UNI_SHORT] and ov["stage1"]["checked"] == [UNI_LONG]
                  and any("多头信号" in x and "多" in x for x in ov["stage1"]["sigLabels"])
                  and any("空头信号" in x and "空" in x for x in ov["stage1"]["sigLabels"]), ov["stage1"]["sigLabels"])
            check("parameter bridge falls back explicitly when no chart instance exists (default, labelled)",
                  ov["param1"]["mode"] == "default" and ov["param1"]["fallback"] == "no_chart_instance"
                  and "来源" in ov["param1"]["text"] and "默认参数" in ov["param1"]["text"]
                  and "未找到图表实例" in ov["param1"]["text"] and ov["stage1"]["paramMode"] == "chart_instance",
                  ov["param1"])
            check("no stage records / results yet; save stays disabled on an empty current list",
                  ov["stages"] == [] and ov["current"] == [] and ov["rows"] == [] and len(ov["listOpts"]) == 1
                  and ov["listOpts"][0]["value"] == "", (ov["stages"], ov["listOpts"]))
            check("unverified periods are labelled in the dropdown and the verified set is shown in the parameter area",
                  ov["stage1"]["tfLabels"] == ["M15", "M30（未验证）", "H1（未验证）", "H4", "D1（未验证）", "W1"]
                  and "已验证周期：M15/H4/W1" in ov["param1"]["periodsLine"] and "未验证：M30/H1/D1" in ov["param1"]["periodsLine"]
                  and ov["param1"]["tfWarn"] == "", (ov["stage1"]["tfLabels"], ov["param1"]))
            await s.eval("window.__v2.setSel(window.__v2.stageSel('s1', 'tf'), 'M30'); true")
            await asyncio.sleep(0.15)
            m30 = json.loads(await s.eval("JSON.stringify({ ui: window.__v2.stageUi('s1'), param: window.__v2.paramInfo('s1') })"))
            check("selecting an unverified period (M30) shows an explicit warning while staying runnable",
                  m30["ui"]["tf"] == "M30" and "M30" in m30["param"]["tfWarn"] and "尚未逐周期验证" in m30["param"]["tfWarn"]
                  and "M15/H4/W1" in m30["param"]["tfWarn"], m30["param"])
            await s.eval("window.__v2.setSel(window.__v2.stageSel('s1', 'tf'), 'M15'); true")
            await asyncio.sleep(0.15)

            # product narrowing is interactive and drives the target count
            await s.eval("document.querySelector('#scrProdList input[data-prod=\"AP\"]').click(); true")
            await asyncio.sleep(0.15)
            narrow = json.loads(await s.eval("JSON.stringify(window.__v2.overview())"))
            check("selecting product AP narrows the initial target count to 1",
                  "初筛目标 1 个" in narrow["scope"] and narrow["prodState"] == "已选 1 个品种", (narrow["scope"], narrow["prodState"]))
            await s.eval("document.querySelector('#scrProdList input[data-prod=\"AP\"]').click(); true")
            await asyncio.sleep(0.15)

            # ---- 2. parameter bridge from a chart script instance ---------------------------------------
            await s.eval("(() => { const ind = { key: 'scr-param-uni', kind: 'pine', origin: 'own', mineId: 'Unicorn/unicorn-model fxraptor-alpha',"
                         " name: 'Unicorn Model', source: %s, inputs: %s, props: {}, on: true, inputsAt: 1797000000000 };"
                         " INDS.push(ind); saveInds(); ScreenUI.onChartInputs(); return INDS.length; })()"
                         % (json.dumps(UNICORN_ORIGINAL_SOURCE), json.dumps(UNI_PARAMS)))
            await asyncio.sleep(0.2)
            bridge = json.loads(await s.eval("""JSON.stringify({
              info: window.__v2.paramInfo('s1'),
              bind: ScreenUI.getState().bindings.initial,
              host: window.HubScreenHost.chartIndicators().map(x => ({ id: x.id, hash: x.sourceHash, inputs: x.inputs })),
              market: window.HubScreenHost.chartMarket(),
              expectedHash: ScreenContract.parametersHash(%s)
            })""" % json.dumps(UNI_PARAMS)))
            check("host exposes the chart script instance by source hash with its Pine inputs",
                  any(x["id"] == "scr-param-uni" and x["hash"] == UNI_ORIG_HASH and x["inputs"].get("unicornMode") is True for x in bridge["host"]),
                  bridge["host"])
            check("stage 1 now reads the chart instance inputs unchanged (mode chart_instance + parametersHash)",
                  bridge["bind"]["ok"] and bridge["bind"]["mode"] == "chart_instance" and bridge["bind"]["parametersHash"] == bridge["expectedHash"]
                  and bridge["info"]["mode"] == "chart_instance" and bridge["info"]["fallback"] == ""
                  and bridge["info"]["hash"] == bridge["expectedHash"]
                  and "图表脚本实例" in bridge["info"]["text"] and "unicornMode=true" in bridge["info"]["text"],
                  {k: bridge[k] for k in ("bind", "info")})
            mismatch_expected = bridge["market"]["tf"] != "M15"
            check("period difference between chart and screening period is called out explicitly",
                  (mismatch_expected and any(w.startswith("period:") for w in bridge["info"]["warns"]))
                  or (not mismatch_expected and not any(w.startswith("period:") for w in bridge["info"]["warns"])),
                  {"market": bridge["market"], "warns": bridge["info"]["warns"]})
            check("registered default keys the instance did not report are warned, not silently dropped",
                  any("enableAlerts" in w for w in bridge["bind"]["warnings"]), bridge["bind"]["warnings"])
            check("an original-script chart instance is matched through the registered original hash alias (real chart path)",
                  bridge["bind"]["sourceAlias"] is True and bridge["bind"]["matchedSourceHash"] == UNI_ORIG_HASH
                  and any("原始脚本" in w for w in bridge["bind"]["warnings"]) and "原始脚本实例" in bridge["info"]["text"],
                  {k: bridge[k] for k in ("bind", "info")})

            # user edits the chart instance inputs -> the drawer refreshes the summary + hash
            await s.eval("""(() => { const ind = INDS.find((x) => x.key === 'scr-param-uni'); ind.inputs = Object.assign({}, ind.inputs, { historyCount: 2 });
              ind.inputsAt = 1797000005000; ScreenUI.onChartInputs(); return true; })()""")
            await asyncio.sleep(0.2)
            bridge2 = json.loads(await s.eval("""JSON.stringify({ info: window.__v2.paramInfo('s1'), bind: ScreenUI.getState().bindings.initial,
              expected: ScreenContract.parametersHash(%s) })""" % json.dumps(dict(UNI_PARAMS, historyCount=2))))
            check("editing the chart instance inputs changes the summary and parametersHash",
                  bridge2["bind"]["parametersHash"] == bridge2["expected"] and bridge2["info"]["hash"] == bridge2["expected"]
                  and "historyCount=2" in bridge2["info"]["text"] and bridge2["bind"]["parametersHash"] != bridge["expectedHash"],
                  bridge2)
            # explicit default mode
            await s.eval("window.__v2.setSel(window.__v2.stageSel('s1', 'parammode'), 'default'); true")
            await asyncio.sleep(0.15)
            dp = json.loads(await s.eval("JSON.stringify({ info: window.__v2.paramInfo('s1'), bind: ScreenUI.getState().bindings.initial, expected: ScreenContract.parametersHash(%s) })" % json.dumps({
                "unicornMode": True, "historyCount": 1, "enableAlerts": False, "showRRTarget": False,
                "showAddTargets": False, "showPositionSize": False, "showDashboard": False})))
            check("choosing registered defaults switches the source to default without a fallback flag",
                  dp["bind"]["mode"] == "default" and dp["info"]["mode"] == "default" and dp["info"]["fallback"] == ""
                  and dp["bind"]["parametersHash"] == dp["expected"] and "默认参数" in dp["info"]["text"], dp)
            await s.eval("window.__v2.setSel(window.__v2.stageSel('s1', 'parammode'), 'chart_instance'); true")
            await asyncio.sleep(0.15)

            # ---- 3. initial stage run: results land directly in the current list ------------------------
            await s.eval("document.querySelector('#scrStart').click(); true")
            st1 = await until_state(s, lambda x: x.get("terminalKind") == "done" and not x.get("running") and x.get("stageCount") == 1
                                    and x.get("currentCount") == 2, 180, "initial stage")
            await asyncio.sleep(0.4)
            ov1 = json.loads(await s.eval("JSON.stringify(window.__v2.overview())"))
            check("initial run scanned 5 targets through the real worker (Unicorn + HTF) and matched 2",
                  st1["counts"]["processed"] == 5 and st1["counts"]["succeeded"] == 5 and st1["counts"]["failed"] == 0
                  and st1["stages"][0]["matched"] == 2 and st1["stages"][0]["inputTotal"] == 5
                  and any(r["query"].get("tf") == "H4" for r in base.reqs("/api/bars"))
                  and any(r["query"].get("tf") == "D1" for r in base.reqs("/api/bars")), st1["counts"])
            srec = st1["stages"][0]
            check("stage 1 record snapshots the chart-instance parameters, conditions, signals and product scope",
                  srec["index"] == 1 and srec["kind"] == "initial" and srec["scriptId"] == "fxraptor-unicorn" and srec["timeframe"] == "M15"
                  and srec["signals"] == [UNI_LONG] and srec["within"] == 5 and srec["parameterSource"] == "chart_instance"
                  and srec["snapshot"]["timeframe"] == "M15" and srec["snapshot"].get("products") is None
                  and sorted(srec["snapshot"]["exchanges"]) == ["CZCE", "DCE", "INE", "SHFE"]
                  and srec["snapshot"]["conditions"][0]["field"] == UNI_LONG and srec["snapshot"]["conditions"][0]["within"] == 5
                  and srec["snapshot"]["scriptConfigs"][0]["parametersHash"] == bridge2["expected"], srec)
            check("matches appear immediately in the current list with no save (lists still empty)",
                  sorted(c["code"] for c in ov1["current"]) == ["AG2706", "AP2704"] and len(ov1["listOpts"]) == 1
                  and ov1["rows"] and sorted(r["code"] for r in ov1["rows"]) == ["AG2706", "AP2704"], ov1["current"])
            row_ap = next(r for r in ov1["rows"] if r["code"] == "AP2704")
            check("result row shows stage/script+tf/signal name/direction/signal bar time and price",
                  row_ap["stage"] == "1" and row_ap["hitField"] == UNI_LONG and row_ap["direction"] == "long"
                  and "初筛" in row_ap["cells"][3] and "fxraptor-unicorn · M15" in row_ap["cells"][4]
                  and "多头信号" in row_ap["cells"][5] and "多头" in row_ap["cells"][6]
                  and row_ap["barTime"] and row_ap["barClose"] and row_ap["cells"][7] != "—" and row_ap["cells"][8] != "—", row_ap)
            check("scope summary and status report the current list size after the run",
                  ov1["status"]["kind"] == "done_matched" and "命中 2 / 5" in ov1["status"]["text"]
                  and "当前结果 List（2）" in ov1["stageViewText"], (ov1["status"], ov1["stageViewText"]))

            # stale: change within -> stale (not auto re-run), change back -> not stale
            await s.eval("window.__v2.setInput(window.__v2.stageSel('s1', 'within'), 6); true")
            await asyncio.sleep(0.2)
            du = await state_of(s)
            check("changing a stage condition marks the stage record stale without re-running",
                  du["stale"]["stale"] is True and "conditions" in du["stale"]["changed"] and du["stageCount"] == 1 and not du["running"]
                  and (json.loads(await s.eval("JSON.stringify({hidden:document.querySelector('#scrStale').hidden, text:document.querySelector('#scrStale').textContent})"))["hidden"] is False),
                  du["stale"])
            await s.eval("window.__v2.setInput(window.__v2.stageSel('s1', 'within'), 5); true")
            await asyncio.sleep(0.2)
            du2 = await state_of(s)
            check("reverting the condition clears stale (no new stage record, results kept)",
                  du2["stale"]["stale"] is False and du2["stageCount"] == 1 and du2["currentCount"] == 2, du2["stale"])

            # ---- 4. manual remove / restore / undo ------------------------------------------------------
            await s.eval("window.__v2.clickRemove('SINA_AP2704'); true")
            await asyncio.sleep(0.2)
            r1 = await state_of(s)
            rm1 = json.loads(await s.eval("JSON.stringify(window.__v2.removed())"))
            check("remove takes the row out of the current list and lists it as removable",
                  r1["currentCount"] == 1 and [c["symbol"] for c in r1["current"]] == ["SINA_AG2706"]
                  and len(r1["removed"]) == 1 and r1["removed"][0]["code"] == "AP2704" and r1["undoCount"] == 1
                  and rm1 and "AP2704" in rm1[0]["text"], (r1["removed"], rm1))
            check("listed lists are unaffected by a manual remove (still empty)", r1["lists"] == [], r1["lists"])
            await s.eval("document.querySelector('#scrUndo').click(); true")
            await asyncio.sleep(0.2)
            r2 = await state_of(s)
            check("undo of a remove restores the row to the current list",
                  r2["currentCount"] == 2 and r2["removed"] == [] and r2["undoCount"] == 0, (r2["currentCount"], r2["removed"], r2["undoCount"]))
            await s.eval("window.__v2.clickRemove('SINA_AP2704'); true")
            await asyncio.sleep(0.15)
            await s.eval("window.__v2.clickRestore('SINA_AP2704'); true")
            await asyncio.sleep(0.2)
            r3 = await state_of(s)
            check("restore puts the removed row back (and is itself undoable)",
                  r3["currentCount"] == 2 and r3["removed"] == [] and r3["undoCount"] == 2, (r3["currentCount"], r3["undoCount"]))
            await s.eval("document.querySelector('#scrUndo').click(); true")
            await asyncio.sleep(0.2)
            r4 = await state_of(s)
            check("undo of a restore removes the row again (back to AP removed)",
                  r4["currentCount"] == 1 and [c["symbol"] for c in r4["current"]] == ["SINA_AG2706"]
                  and len(r4["removed"]) == 1 and r4["removed"][0]["code"] == "AP2704" and r4["undoCount"] == 1,
                  (r4["current"], r4["removed"], r4["undoCount"]))

            # ---- 5. stage 2 (refine) on the retained symbols only ---------------------------------------
            await s.eval("window.__v2.setSel(window.__v2.stageSel('s2', 'script'), 'lux-breaker-signals'); true")
            await asyncio.sleep(0.2)
            s2ui = json.loads(await s.eval("JSON.stringify(window.__v2.stageUi('s2'))"))
            check("selecting another script in stage 2 swaps the signal fields (4 Lux signals, 2nd/3rd kind labels)",
                  s2ui["script"] == "lux-breaker-signals" and s2ui["sigValues"] == [LUX_BB, "script:lux-breaker-signals#SIG_LUX_BB_BEAR", LUX_SIG, "script:lux-breaker-signals#SIG_LUX_SIGNAL_DN"]
                  and s2ui["checked"] == [LUX_BB] and s2ui["tfs"] == ["M15", "M30", "H1", "H4", "D1", "W1"]
                  and any("Breaker" in x for x in s2ui["sigLabels"]), s2ui)
            await s.eval("document.querySelector('.scr-stage[data-stage=\"s2\"] input[data-k=\"signals\"][value=\"%s\"]').click(); true" % LUX_SIG)
            await s.eval("window.__v2.setInput(window.__v2.stageSel('s2', 'within'), 3); true")
            await s.eval("window.__v2.setSel(window.__v2.stageSel('s2', 'parammode'), 'default'); true")
            await asyncio.sleep(0.25)
            s2ui2 = json.loads(await s.eval("JSON.stringify({ ui: window.__v2.stageUi('s2'), hint: document.querySelector('#scrRefineHint').textContent, ov: window.__v2.overview() })"))
            check("stage 2 configures an OR group of two Lux signals, within=3, default parameters, independent of stage 1",
                  s2ui2["ui"]["checked"] == [LUX_BB, LUX_SIG] and "所选 2 个信号任一命中即通过（OR）" in s2ui2["ui"]["combo"]
                  and s2ui2["ui"]["within"] == "3" and s2ui2["ui"]["paramMode"] == "default"
                  and s2ui2["ov"]["param2"]["mode"] == "default" and "只扫描当前结果 List 中保留的 1 个标的" in s2ui2["hint"]
                  and s2ui2["ov"]["refineDisabled"] is False and s2ui2["ov"]["stage1"]["script"] == "fxraptor-unicorn", s2ui2)

            bars_before = len(base.reqs("/api/bars"))
            PHASE["lux_refine"] = True
            await s.eval("document.querySelector('#scrRefine').click(); true")
            st2 = await until_state(s, lambda x: x.get("stageCount") == 2 and not x.get("running") and x.get("terminalKind") is not None
                                    and x.get("runId") != st1["runId"], 120, "refine stage")
            PHASE["lux_refine"] = False
            await asyncio.sleep(0.4)
            refine_reqs = [r for r in base.reqs("/api/bars")[bars_before:] if str(r["query"].get("closed", "")) == "1"]
            refine_syms = sorted({r["query"].get("symbol") for r in refine_reqs})
            check("refine stage fetched bars ONLY for the retained symbol (no rescan of the pool)",
                  refine_syms == ["SINA_AG2706"] and len(refine_reqs) == 1 and refine_reqs[0]["query"].get("tf") == "M15", refine_reqs)
            rec2 = st2["stages"][1]
            check("stage 2 record has its own script/timeframe/signals/within/parameters and counts",
                  rec2["index"] == 2 and rec2["kind"] == "refine" and rec2["scriptId"] == "lux-breaker-signals" and rec2["timeframe"] == "M15"
                  and sorted(rec2["signals"]) == sorted([LUX_BB, LUX_SIG]) and rec2["within"] == 3 and rec2["inputTotal"] == 1
                  and rec2["processed"] == 1 and rec2["succeeded"] == 1 and rec2["matched"] == 1
                  and rec2["parameterSource"] == "default" and rec2["snapshot"]["conditions"][0]["within"] == 3
                  and len(rec2["snapshot"]["conditions"][0]["fields"]) == 2, rec2)
            check("refine keeps only the matched retained symbol and records both stages on the entry",
                  st2["currentCount"] == 1 and st2["current"][0]["code"] == "AG2706" and st2["current"][0]["stage"] == 2
                  and st2["current"][0]["stages"] == 2 and rec2["retained"] == ["SINA_AG2706"] and rec2["dropped"] == []
                  and "初筛：fxraptor-unicorn" in st2["current"][0]["summary"] and "二筛：lux-breaker-signals" in st2["current"][0]["summary"],
                  st2["current"])
            check("stage 1 record is unchanged after refine (immutable snapshot, still retains both initial hits)",
                  st2["stages"][0]["retained"] == ["SINA_AG2706", "SINA_AP2704"] and st2["stages"][0]["matched"] == 2
                  and st2["stages"][0]["scriptId"] == "fxraptor-unicorn" and st2["stages"][0]["snapshot"] == srec["snapshot"],
                  st2["stages"][0])
            ov2 = json.loads(await s.eval("JSON.stringify(window.__v2.overview())"))
            row_r = ov2["rows"][0]
            check("current row shows the stage-2 Lux hit with direction, signal bar time and price",
                  len(ov2["rows"]) == 1 and row_r["code"] == "AG2706" and row_r["stage"] == "2"
                  and "二筛" in row_r["cells"][3] and "lux-breaker-signals · M15" in row_r["cells"][4]
                  and row_r["hitField"] in (LUX_BB, LUX_SIG) and row_r["direction"] in ("long", "short")
                  and row_r["barTime"] and row_r["barClose"], row_r)
            check("stage 2 status reports current retained 1 / 1", ov2["status"]["kind"] == "done_matched" and "当前保留 1 / 1" in ov2["status"]["text"], ov2["status"])

            # read-only stage views: stage 1 still shows its own result table
            await s.eval("window.__v2.setSel('#scrStageView', %s); true" % json.dumps(st2["stages"][0]["recordId"]))
            await asyncio.sleep(0.2)
            sv1 = json.loads(await s.eval("JSON.stringify({ curHidden: document.querySelector('#scrCurrentWrap').hidden, viewHidden: document.querySelector('#scrStageViewWrap').hidden, rows: window.__v2.stageRows('#scrStageTable') })"))
            check("stage 1 read-only view shows its 2 matched rows (5 with 'show unmatched')",
                  sv1["curHidden"] is True and sv1["viewHidden"] is False and len(sv1["rows"]) == 2
                  and all(r["state"] == "st-matched" for r in sv1["rows"]), sv1)
            await s.eval("document.querySelector('#scrStageShowAll').click(); true")
            await asyncio.sleep(0.15)
            sv1b = json.loads(await s.eval("JSON.stringify(window.__v2.stageRows('#scrStageTable'))"))
            check("stage 1 view can reveal not-matched rows without changing the run counts",
                  len(sv1b) == 5 and sum(1 for r in sv1b if r["state"] == "st-not_matched") == 3, sv1b)
            await s.eval("document.querySelector('#scrStageShowAll').click(); true")
            await s.eval("window.__v2.setSel('#scrStageView', %s); true" % json.dumps(st2["stages"][1]["recordId"]))
            await asyncio.sleep(0.15)
            sv2 = json.loads(await s.eval("JSON.stringify(window.__v2.stageRows('#scrStageTable'))"))
            check("stage 2 view shows its single matched row", len(sv2) == 1 and sv2[0]["symbol"] == "SINA_AG2706" and sv2[0]["state"] == "st-matched", sv2)
            await s.eval("window.__v2.setSel('#scrStageView', 'current'); true")
            await asyncio.sleep(0.15)

            # ---- 6. chart link from the current row -----------------------------------------------------
            await s.eval("""(() => { window.__setCalls = []; const h = window.HubScreenHost; if (!h.__origSet) { h.__origSet = h.setChartMarket; }
              h.setChartMarket = function (sym, tf) { window.__setCalls.push([sym, tf]); return h.__origSet.apply(h, arguments); }; return true; })()""")
            await s.eval("window.__posts = []; true")
            await s.eval("window.__v2.clickRow('SINA_AG2706'); true")
            lk = await until_state(s, lambda x: x["link"]["status"] in ("overlay_ok", "overlay_error") and x["link"]["symbol"] == "SINA_AG2706"
                                   and not x.get("overlayPending"), 45, "row link")
            await asyncio.sleep(0.3)
            linkdom = json.loads(await s.eval("JSON.stringify({ link: window.__v2.link(), market: window.HubScreenHost.chartMarket(), calls: window.__setCalls, posts: (window.__posts || []).map(p => ({ cmd: p.cmd, key: p.key, drop: p.drop, sourceHash: p.source ? ScreenContract.sha256Hex(p.source) : null, inputs: p.inputs })) })"))
            link = lk["link"]
            check("row click switches the chart to the EXACT contract code + stage timeframe",
                  link["symbol"] == "SINA_AG2706" and link["code"] == "AG2706" and link["tf"] == "M15"
                  and any(c == ["SINA_AG2706", "M15"] for c in linkdom["calls"])
                  and linkdom["market"]["symbol"] == "SINA_AG2706" and linkdom["market"]["tf"] == "M15", linkdom["calls"])
            check("link summary states stage/script/signal/direction/bar time+price for the hit",
                  link["stage"] == 2 and link["scriptId"] == "lux-breaker-signals" and link["signalField"] in (LUX_BB, LUX_SIG)
                  and link["direction"] in ("long", "short") and link["signalBar"] and link["signalBar"]["time"] > 0
                  and "二筛：lux-breaker-signals @M15" in linkdom["link"]["summary"]
                  and "信号 bar" in linkdom["link"]["summary"] and linkdom["link"]["ds"].get("code") == "AG2706"
                  and linkdom["link"]["ds"].get("stage") == "2" and linkdom["link"]["ds"].get("direction") == link["direction"], link)
            pine_adds = [p for p in linkdom["posts"] if p["cmd"] == "pine:add" and (p["key"] or "").startswith("screen-overlay-")]
            check("overlay is added through pine:add with the recorded raw script hash and stage parameters",
                  link["status"] == "overlay_ok" and link["overlayId"] and len(pine_adds) == 1
                  and pine_adds[0]["sourceHash"] == LUX_HASH and pine_adds[0]["inputs"] == {"len": 5},
                  {"status": link["status"], "err": link["error"], "adds": pine_adds})

            # ---- 7. save to a named list (create, append dedupe, delete) --------------------------------
            await s.eval("window.__v2.setInput('#scrListName', 'v2-smoke'); true")
            await asyncio.sleep(0.1)
            await s.eval("document.querySelector('#scrListSave').click(); true")
            sv = await until_state(s, lambda x: len(x.get("lists") or []) == 1 and x.get("saveStatus") and x["saveStatus"]["kind"] == "ok"
                                   and x.get("listView") and x["listView"]["count"] == 1, 30, "save list")
            await asyncio.sleep(0.2)
            lid = sv["lists"][0]["id"]
            ovs = json.loads(await s.eval("JSON.stringify(window.__v2.overview())"))
            check("save creates a named list and shows it with the saved count",
                  sv["lists"][0]["name"] == "v2-smoke" and sv["lists"][0]["count"] == 1 and sv["lists"][0]["contractType"] == "listed_month"
                  and sv["saveStatus"]["text"].startswith("已保存到 List「v2-smoke」：新增 1 个")
                  and "v2-smoke" in ovs["listViewTitle"] and sorted(r["code"] for r in ovs["listRows"]) == ["AG2706"]
                  and sv["listSelected"] == lid, ovs["listStatus"])
            persisted = json.load(open(lists_file, encoding="utf-8"))
            saved = persisted["lists"][lid]
            se = saved["entries"][0]
            st1e, st2e = se["stages"][0], se["stages"][1]
            check("persisted list entry keeps the exact code, both stage records, parameters and hit bar/direction",
                  se["code"] == "AG2706" and se["symbol"] == "SINA_AG2706" and se["contractType"] == "listed_month"
                  and len(se["stages"]) == 2 and se["stage"] == 2
                  and st1e["stage"] == 1 and st1e["scriptId"] == "fxraptor-unicorn" and st1e["timeframe"] == "M15"
                  and st1e["parameterSource"] == "chart_instance" and st1e["hit"]["matchedBar"]["time"] > 0
                  and st1e["hit"]["direction"] == "long" and st1e["signals"] == [UNI_LONG] and st1e["parametersHash"] == bridge2["expected"]
                  and st2e["stage"] == 2 and st2e["scriptId"] == "lux-breaker-signals" and st2e["timeframe"] == "M15"
                  and st2e["parameterSource"] == "default" and st2e["parameters"] == {"len": 5}
                  and sorted(st2e["signals"]) == sorted([LUX_BB, LUX_SIG]) and st2e["within"] == 3
                  and st2e["hit"]["matchedBar"]["time"] > 0 and st2e["hit"]["direction"] in ("long", "short")
                  and se["sourceRunId"] == st2["runId"], {k: se.get(k) for k in ("code", "stage", "stages")})
            check("list metadata records the screen origin", saved.get("meta", {}).get("savedFrom") == "screen-v2", saved.get("meta"))

            # append the same current list again -> deduped by exact contract code
            await s.eval("document.querySelector('#scrListSave').click(); true")
            sv2 = await until_state(s, lambda x: x.get("saveStatus") and "新增 0 个" in x["saveStatus"]["text"], 30, "append duplicate")
            persisted = json.load(open(lists_file, encoding="utf-8"))
            check("saving again appends with exact-code dedupe (skipped duplicate_code, list unchanged)",
                  sv2["lists"][0]["count"] == 1 and len(persisted["lists"][lid]["entries"]) == 1
                  and "跳过 1 个（duplicate_code×1）" in sv2["saveStatus"]["text"], sv2["saveStatus"])

            # second list via the "新建 List" option, then delete it
            await s.eval("window.__v2.setSel('#scrListSelect', ''); true")
            await asyncio.sleep(0.15)
            await s.eval("window.__v2.setInput('#scrListName', 'v2-second'); true")
            await asyncio.sleep(0.1)
            await s.eval("document.querySelector('#scrListSave').click(); true")
            sv3 = await until_state(s, lambda x: len(x.get("lists") or []) == 2, 30, "second list")
            second = next(x for x in sv3["lists"] if x["name"] == "v2-second")
            check("a second named list can be created from the current list",
                  second["count"] == 1 and second["id"] != lid and len(json.load(open(lists_file, encoding="utf-8"))["lists"]) == 2, sv3["lists"])
            await s.eval("window.__v2.setSel('#scrListSelect', %s); true" % json.dumps(second["id"]))
            await until_state(s, lambda x: x.get("listSelected") == second["id"] and x.get("listView") is not None, 20, "select second list")
            await s.eval("document.querySelector('#scrListDelete').click(); true")
            sv4 = await until_state(s, lambda x: len(x.get("lists") or []) == 1 and x.get("listSelected") == "", 30, "delete list")
            persisted = json.load(open(lists_file, encoding="utf-8"))
            check("deleting a list removes it from the UI and the store, keeping the other list",
                  [x["id"] for x in sv4["lists"]] == [lid] and list(persisted["lists"].keys()) == [lid], (sv4["lists"], list(persisted["lists"].keys())))

            # ---- 8. saved-list click, then script-unavailable path keeps navigation + summary ----------
            await s.eval("window.__v2.setSel('#scrListSelect', %s); true" % json.dumps(lid))
            await until_state(s, lambda x: x.get("listSelected") == lid and x.get("listView") and x["listView"]["codes"] == ["AG2706"], 20, "reload first list")
            await wait_for(s, "!!document.querySelector('#scrListView button[data-open-entry=\"AG2706\"]')", 10)
            await s.eval("window.__posts = []; true")
            await s.eval("document.querySelector('#scrListView button[data-open-entry=\"AG2706\"]').click(); true")
            lk2 = await until_state(s, lambda x: x["link"]["status"] in ("overlay_ok", "overlay_error") and x["link"]["symbol"] == "SINA_AG2706"
                                    and not x.get("overlayPending") and x["link"]["seq"] > lk["link"]["seq"], 45, "list entry link")
            await asyncio.sleep(0.2)
            ld2 = json.loads(await s.eval("JSON.stringify({ link: window.__v2.link(), market: window.HubScreenHost.chartMarket(), calls: window.__setCalls })"))
            check("clicking a named-list entry opens the exact contract and stage timeframe with its summary",
                  lk2["link"]["tf"] == "M15" and ld2["link"]["ds"].get("code") == "AG2706"
                  and "二筛：lux-breaker-signals @M15" in ld2["link"]["summary"]
                  and ld2["market"]["symbol"] == "SINA_AG2706" and ld2["market"]["tf"] == "M15", lk2["link"])

            # corrupt the saved entry's stage scriptHash, reload the list view, click the entry:
            # navigation must still happen and the summary must stay, with the concrete reason shown.
            data = json.load(open(lists_file, encoding="utf-8"))
            data["lists"][lid]["entries"][0]["stages"][1]["scriptHash"] = "0" * 64
            with open(lists_file, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
            await s.eval("window.__v2.setSel('#scrListSelect', ''); true")
            await until_state(s, lambda x: x.get("listSelected") == "" and x.get("listView") is None, 10, "clear list selection")
            n_get_before = len([r for r in base.reqs("/api/screening/lists", method="GET") if r["query"].get("id") == lid])
            await s.eval("window.__v2.setSel('#scrListSelect', %s); true" % json.dumps(lid))
            await until_state(s, lambda x: x.get("listSelected") == lid and x.get("listView") is not None, 15, "reload corrupted list")
            n_get = len([r for r in base.reqs("/api/screening/lists", method="GET") if r["query"].get("id") == lid])
            check("the list view was re-fetched from the store after the on-disk edit", n_get > n_get_before, (n_get_before, n_get))
            await asyncio.sleep(0.25)
            await s.eval("window.__posts = []; window.__setCalls = []; true")
            await s.eval("document.querySelector('#scrListView button[data-open-entry=\"AG2706\"]').click(); true")
            lk3 = await until_state(s, lambda x: x["link"]["status"] == "overlay_error" and x["link"]["seq"] > lk2["link"]["seq"]
                                    and not x.get("overlayPending"), 30, "missing script link")
            await asyncio.sleep(0.2)
            ld3 = json.loads(await s.eval("JSON.stringify({ link: window.__v2.link(), market: window.HubScreenHost.chartMarket(), calls: window.__setCalls, posts: (window.__posts || []).map(p => p.cmd) })"))
            check("script unavailable: navigation still switches to the exact contract + timeframe, summary stays, reason shown",
                  ld3["market"]["symbol"] == "SINA_AG2706" and ld3["market"]["tf"] == "M15"
                  and any(c == ["SINA_AG2706", "M15"] for c in ld3["calls"])
                  and "二筛：lux-breaker-signals @M15" in ld3["link"]["summary"]
                  and "script_copy_missing" in ld3["link"]["err"] and "导航与信号摘要已保留" in ld3["link"]["err"]
                  and ld3["link"]["ds"].get("status") == "overlay_error" and "pine:add" not in ld3["posts"], ld3)

            # ---- 8b. reruns append unique stage records; older runs stay readable ----------------------
            PHASE["lux_refine"] = True
            prev_run = st2["runId"]
            await s.eval("document.querySelector('#scrRefine').click(); true")
            st3 = await until_state(s, lambda x: x.get("stageCount") == 3 and not x.get("running") and x.get("terminalKind") == "done"
                                    and x.get("runId") != prev_run, 120, "refine rerun")
            PHASE["lux_refine"] = False
            await asyncio.sleep(0.3)
            check("re-running refine appends a new stage-2 record keyed by its run id and leaves earlier records untouched",
                  st3["stages"][2]["index"] == 2 and st3["stages"][2]["runId"] != st2["stages"][1]["runId"]
                  and len({r["recordId"] for r in st3["stages"]}) == 3
                  and st3["stages"][0]["snapshot"] == srec["snapshot"] and st3["stages"][1]["snapshot"] == st2["stages"][1]["snapshot"]
                  and st3["currentCount"] == 1 and st3["current"][0]["stages"] == 3, st3["stages"])
            bar3 = json.loads(await s.eval("JSON.stringify([...document.querySelectorAll('#scrStageBar .scr-stagerec')].map(x => ({id:x.dataset.recordId, idx:x.dataset.stageIndex, text:x.textContent})))"))
            opts3 = json.loads(await s.eval("JSON.stringify([...document.querySelectorAll('#scrStageView option')].map(o => ({value:o.value, index:o.dataset.stageIndex || '', text:o.textContent})))"))
            check("stage bar and dropdown give every run a unique key (2 initial/refine runs no longer shadow each other)",
                  len(bar3) == 3 and len({b["id"] for b in bar3}) == 3 and [b["idx"] for b in bar3] == ["1", "2", "2"]
                  and len(opts3) == 4 and len({o["value"] for o in opts3}) == 4 and opts3[0]["value"] == "current"
                  and [o["index"] for o in opts3[1:]] == ["1", "2", "2"], (bar3, opts3))
            await s.eval("window.__v2.setSel('#scrStageView', %s); true" % json.dumps(st2["stages"][1]["recordId"]))
            await asyncio.sleep(0.2)
            oldr = json.loads(await s.eval("JSON.stringify({ view: ScreenUI.getState().viewStage, rows: window.__v2.stageRows('#scrStageTable') })"))
            await s.eval("window.__v2.setSel('#scrStageView', %s); true" % json.dumps(st3["stages"][2]["recordId"]))
            await asyncio.sleep(0.2)
            newr = json.loads(await s.eval("JSON.stringify({ view: ScreenUI.getState().viewStage, rows: window.__v2.stageRows('#scrStageTable') })"))
            check("selecting either stage-2 run by its unique key shows that run's own record (run id in the row title)",
                  oldr["view"] == st2["stages"][1]["recordId"] and newr["view"] == st3["stages"][2]["recordId"]
                  and len(oldr["rows"]) == 1 and oldr["rows"][0]["title"].find(st2["stages"][1]["runId"]) >= 0
                  and len(newr["rows"]) == 1 and newr["rows"][0]["title"].find(st3["stages"][2]["runId"]) >= 0
                  and st2["stages"][1]["runId"] != st3["stages"][2]["runId"], (oldr, newr))
            await s.eval("window.__v2.setSel('#scrStageView', 'current'); true")
            await asyncio.sleep(0.15)

            # Narrow the pool scope and re-run the initial stage: the current list starts a new chain,
            # while all earlier stage records (including the old refine runs) remain readable.
            await s.eval("document.querySelector('#scrProdList input[data-prod=\"AP\"]').click(); true")
            await asyncio.sleep(0.2)
            await s.eval("document.querySelector('#scrStart').click(); true")
            st4 = await until_state(s, lambda x: x.get("stageCount") == 4 and not x.get("running") and x.get("terminalKind") == "done"
                                    and x.get("runId") != st3["runId"] and x.get("currentCount") == 1, 180, "initial rerun")
            await asyncio.sleep(0.3)
            check("re-running initial appends a new stage-1 record, replaces the current list, and keeps the old records",
                  st4["stages"][3]["index"] == 1 and st4["stages"][3]["inputTotal"] == 1 and st4["stages"][3]["matched"] == 1
                  and len({r["recordId"] for r in st4["stages"]}) == 4 and st4["stages"][0]["inputTotal"] == 5
                  and st4["stages"][0]["matched"] == 2 and st4["currentCount"] == 1 and st4["current"][0]["code"] == "AP2704"
                  and st4["current"][0]["stages"] == 1, st4["stages"])
            await s.eval("window.__v2.setSel('#scrStageView', %s); true" % json.dumps(st4["stages"][0]["recordId"]))
            await asyncio.sleep(0.2)
            oldi = json.loads(await s.eval("JSON.stringify({ view: ScreenUI.getState().viewStage, rows: window.__v2.stageRows('#scrStageTable') })"))
            await s.eval("window.__v2.setSel('#scrStageView', %s); true" % json.dumps(st4["stages"][3]["recordId"]))
            await asyncio.sleep(0.2)
            newi = json.loads(await s.eval("JSON.stringify({ view: ScreenUI.getState().viewStage, rows: window.__v2.stageRows('#scrStageTable') })"))
            check("after the initial rerun, selecting the old vs new stage-1 record shows the correct rows (2 old / 1 new)",
                  oldi["view"] == st4["stages"][0]["recordId"] and len(oldi["rows"]) == 2 and all(r["state"] == "st-matched" for r in oldi["rows"])
                  and newi["view"] == st4["stages"][3]["recordId"] and len(newi["rows"]) == 1 and newi["rows"][0]["symbol"] == "SINA_AP2704"
                  and oldi["rows"][0]["title"].find(st1["runId"]) >= 0 and newi["rows"][0]["title"].find(st4["stages"][3]["runId"]) >= 0,
                  (oldi, newi))
            await s.eval("window.__v2.setSel('#scrStageView', 'current'); true")
            await asyncio.sleep(0.15)

            # A stage config refresh must not re-enable CSV while a read-only stage record is on screen.
            await s.eval("window.__v2.setSel('#scrStageView', %s); true" % json.dumps(st4["stages"][0]["recordId"]))
            await asyncio.sleep(0.15)
            await s.eval("window.__v2.setInput(window.__v2.stageSel('s1', 'within'), 5); true")
            await asyncio.sleep(0.2)
            csv_stage = json.loads(await s.eval("JSON.stringify({ disabled: document.querySelector('#scrCsv').disabled, view: ScreenUI.getState().viewStage, rows: window.__v2.stageRows('#scrStageTable').length })"))
            check("CSV export stays disabled while viewing a stage record (a stage config refresh cannot re-enable it)",
                  csv_stage["disabled"] is True and csv_stage["view"] == st4["stages"][0]["recordId"] and csv_stage["rows"] == 2, csv_stage)
            # Matched rows in a read-only stage record are clickable: exact contract + that stage's timeframe/summary.
            await s.eval("window.__setCalls = []; document.querySelector('#scrStageTbody tr[data-symbol=\"SINA_AG2706\"]').click(); true")
            slk = await until_state(s, lambda x: (x.get("link") or {}).get("status") in ("overlay_ok", "overlay_error")
                                     and (x.get("link") or {}).get("symbol") == "SINA_AG2706" and (x.get("link") or {}).get("stage") == 1
                                     and not x.get("overlayPending"), 45, "stage view row link")
            await asyncio.sleep(0.25)
            sdom = json.loads(await s.eval("JSON.stringify({ link: window.__v2.link(), market: window.HubScreenHost.chartMarket(), calls: window.__setCalls, rows: window.__v2.stageRows('#scrStageTable').length })"))
            check("clicking a matched row in a read-only stage record opens that contract + stage timeframe with its summary",
                  sdom["market"]["symbol"] == "SINA_AG2706" and sdom["market"]["tf"] == "M15"
                  and any(c == ["SINA_AG2706", "M15"] for c in sdom["calls"])
                  and "初筛：fxraptor-unicorn @M15" in sdom["link"]["summary"] and sdom["rows"] == 2, sdom)
            await s.eval("window.__v2.setSel('#scrStageView', %s); true" % json.dumps(st4["stages"][3]["recordId"]))
            await asyncio.sleep(0.2)

            # ---- 9. closing the drawer disposes runtime/workers -----------------------------------------
            await s.eval("window.HubScreenHost.openPanel(null); true")
            await until_state(s, lambda x: x.get("open") is False, 15, "drawer closed")
            await asyncio.sleep(0.5)
            probe = json.loads(await s.eval("JSON.stringify({ p: window.__probe ? { created: __probe.workersCreated, terminated: __probe.workersTerminated, live: __probe.liveWorkers.size } : null, dock: document.querySelector('#dock').className })"))
            check("closing the drawer disposes the screening worker pool", probe["p"] and probe["p"]["created"] >= 1 and probe["p"]["live"] == 0, probe)

            excs = s.exceptions()
            check("no uncaught JS exceptions during the v2 flow", len(excs) == 0, excs[:3])
            try:
                await s.call("Page.close")
            except Exception:
                pass
    except Exception as e:
        err = repr(e)
        check("harness", False, err)
    finally:
        if session is not None and session.exceptions():
            check("no uncaught JS exceptions during the v2 flow", False, session.exceptions()[:3])
        try:
            chrome.terminate(); chrome.wait(timeout=6)
        except Exception:
            try: chrome.kill()
            except Exception: pass
        httpd.shutdown(); httpd.server_close()
        shutil.rmtree(profile, ignore_errors=True)
        shutil.rmtree(LISTS_DIR, ignore_errors=True)
    failed = [r for r in RESULTS if not r["ok"]]
    report = {"ok": not failed and err is None, "checks": RESULTS, "error": err}
    with open(os.path.join(OUTDIR, "screening_ui_v2_report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print("\n%d checks, %d failed -> %s" % (len(RESULTS), len(failed), os.path.join(OUTDIR, "screening_ui_v2_report.json")))
    if failed:
        print("failed: " + "; ".join(r["name"] for r in failed))
    return 0 if not failed and err is None else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
