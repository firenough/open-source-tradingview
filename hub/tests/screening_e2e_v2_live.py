"""Stage v2 live smoke: real hub + real SINA pool/bars + real headless Chrome/worker.

The retired screening_e2e_live.py still asserts the v1 A/B DOM, the breaker-fvg script and
fields.json hashes, so it cannot validate Stage v2. This smaller live test exercises the paths the
offline v2 suites mock:

  * real /api/health, /api/screening/pool (currently listed month contracts, count/version/type);
  * real /api/own-scripts: the registered screen copies AND the original scripts (real chart path);
  * real parameter bridge: an original-script chart instance is read through the hash alias;
  * real /api/bars?closed=1 + real Pine worker: Lux initial run on one real product;
  * real refine: only the retained symbols are requested (bar URLs captured in the page);
  * real forward log written under <TRADEX_DATA>/screening_log.jsonl;
  * stage-view matched row -> real chart link + overlay;
  * named list saved to the real <TRADEX_DATA>/screening_lists.json.

Isolated: spare ports, throwaway TRADEX_DATA and Chrome profile; it never touches the user's hub
(8770), runtime-data, repo data/ or my-pine files. Needs the SINA network.

Run: python hub/tests/screening_e2e_v2_live.py   (writes .verify-1221/v2-live/)
Optional full-pool benchmark: add --full-pool (runs only the initial stage on every real pool
contract and prints the end-to-end time; no refine/list checks in that mode).
"""
import asyncio
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

import websockets

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
REPO = os.path.dirname(HUB)
ROOT = os.path.dirname(REPO)
sys.path.insert(0, HERE)
import screening_ui as base  # noqa: E402  (reuse Session/Chrome helpers only)

OUTDIR = os.path.join(ROOT, ".verify-1221", "v2-live")
UNI_HASH = "cab94de6455824ea301db4408ff5d7f1d33b9d38900fc30d000c899e295216d9"
LUX_HASH = "e993785794097441e76551c67bc194113465cc22f03e2484d49f5bf74454ce20"
UNI_ORIG_HASH = "e44fd85bb99b98b0b62934a758000ed6c66c8dff1f17a5725139cc3c3867fb13"
LUX_ORIG_HASH = "9f4b5a9da61f7498801a987cd8836420c72be3230a7641a9b3057bbad80ad621"
LUX_BB = "script:lux-breaker-signals#SIG_LUX_BB_BULL"
LUX_BEAR = "script:lux-breaker-signals#SIG_LUX_BB_BEAR"
LIVE_TF = "M15"
WITHIN = 600
RESULTS = []
HTTP_BASE = ""
FULL_POOL = "--full-pool" in sys.argv


class StopLive(Exception):
    """Ends the live flow after the optional full-pool benchmark has been recorded."""


def check(name, cond, detail=""):
    ok = bool(cond)
    RESULTS.append({"name": name, "ok": ok, "detail": "" if ok else str(detail)[:1200]})
    print(("  ok   " if ok else "  FAIL ") + name + ("" if ok else "  [" + str(detail)[:700] + "]"), flush=True)
    return ok


def http_json(method, path, body=None, timeout=60):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json", "Origin": HTTP_BASE, "Referer": HTTP_BASE + "/hub.html"} if data is not None else {}
    req = urllib.request.Request(HTTP_BASE + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw


HELPER = r"""
(() => {
  const q = (sel) => document.querySelector(sel);
  const fire = (el, t) => el.dispatchEvent(new Event(t, { bubbles: true }));
  window.__lv = {
    stageSel(scope, k) { return '.scr-stage[data-stage="' + scope + '"] [data-k="' + k + '"]'; },
    setSel(sel, v) { const el = q(sel); if (!el) throw new Error("missing " + sel); el.value = v; fire(el, "change"); return el.value; },
    setInput(sel, v) { const el = q(sel); if (!el) throw new Error("missing " + sel); el.value = String(v); fire(el, "input"); fire(el, "change"); return el.value; },
    stageUi(scope) {
      const root = q('.scr-stage[data-stage="' + scope + '"]'); if (!root) return null;
      return { script: root.querySelector('[data-k="script"]').value,
        tfs: [...root.querySelectorAll('[data-k="tf"] option')].map((o) => o.value),
        tfLabels: [...root.querySelectorAll('[data-k="tf"] option')].map((o) => o.textContent),
        tf: root.querySelector('[data-k="tf"]').value,
        within: root.querySelector('[data-k="within"]').value,
        checked: [...root.querySelectorAll('input[data-k="signals"]:checked')].map((cb) => cb.value),
        paramMode: root.querySelector('[data-k="parammode"]').value };
    },
    paramInfo(scope) {
      const el = q('.scr-stage[data-stage="' + scope + '"] [data-k="paraminfo"]');
      return el ? { mode: el.dataset.mode, fallback: el.dataset.fallback, hash: el.dataset.hash,
        text: el.textContent, tfWarn: (el.querySelector('[data-tf-warn]') || {}).textContent || "",
        periodsLine: (el.querySelector('[data-script-periods]') || {}).textContent || "" } : null;
    },
    link() { const el = q("#scrLink"); if (!el) return null; return { hidden: el.hidden, ds: Object.assign({}, el.dataset), text: el.textContent,
      status: el.dataset.status || "", summary: (el.querySelector("[data-link-summary]") || {}).textContent || "",
      err: (el.querySelector("[data-err]") || {}).textContent || "" }; },
    overview() {
      const s = ScreenUI.getState();
      return { open: s.open, engineState: s.engineState, engineError: s.engineError, pool: s.pool, poolError: s.poolError, listsError: s.listsError,
        poolMeta: (q("#scrPoolMeta") || {}).textContent || "", scope: (q("#scrScopeSummary") || {}).textContent || "",
        prods: [...document.querySelectorAll("#scrProdList input[data-prod]")].map((c) => ({ product: c.dataset.prod, checked: c.checked, count: (c.parentElement.querySelector(".cnt") || {}).textContent || "" })),
        target: (q("#scrTargetCount") || {}).textContent || "", stage1: this.stageUi("s1"), stage2: this.stageUi("s2"),
        param1: this.paramInfo("s1"), param2: this.paramInfo("s2"), bindings: s.bindings,
        stages: s.stages, current: s.current, currentCount: s.currentCount, viewStage: s.viewStage,
        status: { kind: (q("#scrStatusMsg") || {}).dataset ? q("#scrStatusMsg").dataset.kind : null, text: (q("#scrStatusMsg") || {}).textContent || "" },
        stageViewText: (q("#scrStageView") && q("#scrStageView").options[0]) ? q("#scrStageView").options[0].textContent : "",
        stageOptions: [...document.querySelectorAll("#scrStageView option")].map((o) => ({ value: o.value, index: o.dataset.stageIndex || "", text: o.textContent })),
        csvDisabled: q("#scrCsv") ? q("#scrCsv").disabled : null,
        listOpts: [...document.querySelectorAll("#scrListSelect option")].map((o) => ({ value: o.value, text: o.textContent })),
        rows: this.rows(),
        listView: s.listView, listStatus: (q("#scrListStatus") || {}).textContent || "", saveStatus: s.saveStatus,
        link: this.link(), market: window.HubScreenHost.chartMarket() };
    },
    stageRows(sel) { return [...document.querySelectorAll(sel + ' tbody tr[data-symbol]')].map((tr) => ({ symbol: tr.dataset.symbol, state: tr.dataset.state, text: tr.textContent, title: tr.title || "" })); },
    rows() { return [...document.querySelectorAll('#scrTbody tr[data-symbol]')].map((tr) => ({ symbol: tr.dataset.symbol, code: tr.dataset.code, stage: tr.dataset.stage })); },
    hookBars() { if (window.__barsHooked) return true; window.__barsHooked = true; window.__barsReq = []; const f0 = window.fetch;
      window.fetch = function (u, o) { try { if (String(u).includes('/api/bars')) window.__barsReq.push(String(u)); } catch (e) {} return f0.apply(this, arguments); }; return true; },
    barsSince(n) { return (window.__barsReq || []).slice(n); },
  };
  return true;
})()
"""


async def wait_for(s, expr, timeout=60, delay=0.2):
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
            last = repr(e)
        await asyncio.sleep(0.25)
    raise TimeoutError("timeout waiting state %s; last=%s" % (desc, json.dumps(last, ensure_ascii=False)[:900]))


def dir_sig(path):
    out = []
    if not os.path.isdir(path):
        return out
    for root, _dirs, files in os.walk(path):
        for f in files:
            fp = os.path.join(root, f)
            try:
                out.append((os.path.relpath(fp, path), os.path.getsize(fp), int(os.path.getmtime(fp))))
            except OSError:
                pass
    return sorted(out)


async def main():
    global HTTP_BASE
    os.makedirs(OUTDIR, exist_ok=True)
    if not os.path.isfile(base.CHROME):
        print("missing Chrome:", base.CHROME)
        return 2
    runtime_before = dir_sig(os.path.join(ROOT, "runtime-data"))
    repo_data_before = dir_sig(os.path.join(REPO, "data"))

    data_dir = tempfile.mkdtemp(prefix="tradex-v2-live-data-")
    profile = tempfile.mkdtemp(prefix="tradex-v2-live-chrome-")
    http_port, ws_port, cdp_port = base.free_port(), base.free_port(), base.free_port()
    assert len({http_port, ws_port, cdp_port}) == 3
    HTTP_BASE = "http://127.0.0.1:%d" % http_port
    env = os.environ.copy()
    env.update({"TRADEX_DATA": data_dir, "HUB_HTTP_PORT": str(http_port), "HUB_WS_PORT": str(ws_port),
                "BYBIT": "0", "BINANCE": "0", "TRADEX_PRIVATE": "0", "PYTHONUNBUFFERED": "1"})
    hub_log_path = os.path.join(OUTDIR, "hub.log")
    hub_log = open(hub_log_path, "w", encoding="utf-8")
    chrome_log = open(os.path.join(OUTDIR, "chrome.log"), "w", encoding="utf-8")
    hub = subprocess.Popen([sys.executable, "-u", os.path.join(HUB, "server.py")], cwd=REPO, env=env,
                           stdout=hub_log, stderr=subprocess.STDOUT)
    chrome = None
    session = None
    err = None
    try:
        # ---- 1. real hub + real SINA pool ------------------------------------------------------------
        hub_ok = False
        t0 = time.time()
        while time.time() - t0 < 90:
            if hub.poll() is not None:
                raise RuntimeError("hub exited early with code %s" % hub.returncode)
            try:
                st, _health = http_json("GET", "/api/health", timeout=3)
                if st == 200:
                    hub_ok = True
                    break
            except Exception:
                pass
            await asyncio.sleep(0.25)
        check("real hub starts on an isolated port and /api/health -> 200", hub_ok, "hub not healthy in 90s")
        if not hub_ok:
            raise RuntimeError("hub not healthy")
        st, pool = http_json("GET", "/api/screening/pool", timeout=90)
        check("real /api/screening/pool -> 200 listed_month month-contract pool (SINA network)",
              st == 200 and isinstance(pool, dict) and pool.get("contractType") == "listed_month"
              and len(pool.get("instruments") or []) > 20 and pool.get("poolVersion"), (st, str(pool)[:300]))
        if st != 200:
            raise RuntimeError("real pool unavailable")
        instruments = pool["instruments"]
        pool_count = len(instruments)
        prod_counts = {}
        for inst in instruments:
            m = re.match(r"([A-Za-z]+)", inst.get("code", ""))
            if m:
                prod_counts[m.group(1).upper()] = prod_counts.get(m.group(1).upper(), 0) + 1
        chosen = "AP" if "AP" in prod_counts else sorted(prod_counts.items(), key=lambda kv: (kv[1], kv[0]))[0][0]
        chosen_count = prod_counts[chosen]

        # ---- 2. real own-scripts: copies + originals ---------------------------------------------------
        st, own = http_json("GET", "/api/own-scripts")
        scripts = (own or {}).get("scripts") or []
        by_hash = {}
        for sc in scripts:
            src = sc.get("source")
            if isinstance(src, str):
                by_hash[hashlib.sha256(src.encode("utf-8")).hexdigest()] = sc
        check("real /api/own-scripts exposes both registered screen copies with matching sha256",
              st == 200 and UNI_HASH in by_hash and LUX_HASH in by_hash
              and by_hash[UNI_HASH].get("id") == "screen/unicorn-model-fxraptor-alpha"
              and by_hash[LUX_HASH].get("id") == "screen/lux-breaker-signals",
              [x.get("id") for x in scripts if "screen" in str(x.get("id"))])
        check("real /api/own-scripts also exposes the ORIGINAL Unicorn/Lux scripts (normal chart instances)",
              UNI_ORIG_HASH in by_hash and LUX_ORIG_HASH in by_hash,
              {"uni": UNI_ORIG_HASH in by_hash, "lux": LUX_ORIG_HASH in by_hash})
        if not (UNI_ORIG_HASH in by_hash and LUX_ORIG_HASH in by_hash):
            raise RuntimeError("original scripts not found in own-scripts")
        uni_orig_src = by_hash[UNI_ORIG_HASH]["source"]
        lux_orig_src = by_hash[LUX_ORIG_HASH]["source"]

        # ---- 3. real Chrome, real hub page, open the drawer -------------------------------------------
        chrome = subprocess.Popen([
            base.CHROME, "--headless=new", "--remote-debugging-port=%d" % cdp_port,
            "--user-data-dir=" + profile, "--window-size=1600,1000", "--no-first-run",
            "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--disable-sync",
            "--disable-background-networking", "--mute-audio", "about:blank",
        ], stdout=chrome_log, stderr=subprocess.STDOUT)
        for _ in range(100):
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d/json/version" % cdp_port, timeout=1) as r:
                    json.loads(r.read())
                break
            except Exception:
                await asyncio.sleep(0.25)
        else:
            raise RuntimeError("CDP did not start")
        url = HTTP_BASE + "/hub.html?screen=1"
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
            await wait_for(s, "typeof ScreenUI === 'object' && !!document.getElementById('railScreen')", 90)
            await wait_for(s, "typeof HubScreenHost === 'object' && !!document.getElementById('frame') && !!document.getElementById('frame').contentWindow.labChart", 90)
            await s.eval(base.HELPERS_JS)
            bridge_status = await s.eval(base.SPY_JS)
            await s.eval(HELPER)
            # Install the /api/bars recorder BEFORE the drawer builds its runner: the UI injects
            # `fetch: window.fetch.bind(window)` when the runtime starts, so a later patch would only
            # see page fetches, not the runner's per-symbol bar requests.
            await s.eval("window.__lv.hookBars(); true")
            await s.eval("document.getElementById('railScreen').click(); true")
            opened = await until_state(s, lambda x: x.get("open") is True and x.get("engineState") == "ready" and x.get("pool") is not None
                                       and x.get("poolError") is None and x.get("listsError") is None, 120, "drawer ready")
            await asyncio.sleep(0.5)

            ov = json.loads(await s.eval("JSON.stringify(window.__lv.overview())"))
            check("drawer loads the REAL pool: count/type/version match /api/screening/pool",
                  ov["pool"]["count"] == pool_count and "listed_month" in (ov["pool"]["contractType"] or "")
                  and ov["pool"]["poolVersion"] == pool.get("poolVersion") and "月份合约池" in ov["poolMeta"],
                  {"ui": ov["pool"], "api": {"count": pool_count, "version": pool.get("poolVersion")}})
            ui_prods = {p["product"]: int(re.sub(r"[^0-9]", "", p["count"]) or 0) for p in ov["prods"]}
            check("product list is derived from the real pool with matching counts",
                  set(ui_prods.keys()) == set(prod_counts.keys()) and chosen in ui_prods and ui_prods[chosen] == chosen_count,
                  {"ui": ui_prods, "api": prod_counts, "chosen": chosen})

            # ---- 4. parameter bridge with ORIGINAL chart instances ----------------------------------------
            await s.eval("""(() => {
              const mk = (key, mineId, name, source, inputs) => ({ key, kind: 'pine', origin: 'own', mineId, name, source, inputs, props: {}, on: true, inputsAt: Date.now() });
              INDS.push(mk('live-orig-lux', 'Unicorn/Break block with Signals', 'Breaker Blocks', %s, { len: 5 }));
              INDS.push(mk('live-orig-uni', 'Unicorn/unicorn-model fxraptor-alpha', 'Unicorn Model', %s, { unicornMode: true, historyCount: 1, htfMode: 'Automatic' }));
              saveInds(); ScreenUI.onChartInputs(); return INDS.length;
            })()""" % (json.dumps(lux_orig_src), json.dumps(uni_orig_src)))
            await asyncio.sleep(0.3)
            await s.eval("window.__lv.setSel(window.__lv.stageSel('s1', 'script'), 'lux-breaker-signals'); true")
            await asyncio.sleep(0.3)
            await s.eval("(() => { const el = document.querySelector('.scr-stage[data-stage=\"s1\"] input[data-k=\"signals\"][value=' + JSON.stringify(%s) + ']'); if (!el) throw new Error('no BB_BEAR'); el.click(); return true; })()" % json.dumps(LUX_BEAR))
            await s.eval("window.__lv.setInput(window.__lv.stageSel('s1', 'within'), %d); true" % WITHIN)
            await asyncio.sleep(0.3)
            ov = json.loads(await s.eval("JSON.stringify(window.__lv.overview())"))
            check("original Lux chart instance is recognised through the hash alias (real chart source, inputs len=5)",
                  ov["bindings"]["initial"]["mode"] == "chart_instance" and ov["bindings"]["initial"]["sourceAlias"] is True
                  and ov["bindings"]["initial"]["matchedSourceHash"] == LUX_ORIG_HASH
                  and "len=5" in ov["param1"]["text"] and "原始脚本实例" in ov["param1"]["text"]
                  and ov["stage1"]["checked"] == [LUX_BB, LUX_BEAR] and ov["stage1"]["within"] == str(WITHIN),
                  {"bind": ov["bindings"]["initial"], "param": ov["param1"]})
            check("unverified periods stay labelled and verified periods are shown in the real panel",
                  ov["stage1"]["tfLabels"] == ["M15", "M30（未验证）", "H1（未验证）", "H4", "D1（未验证）", "W1"]
                  and "已验证周期：M15/H4/W1" in ov["param1"]["periodsLine"] and ov["param1"]["tfWarn"] == "",
                  {"labels": ov["stage1"]["tfLabels"], "periods": ov["param1"]["periodsLine"]})

            # narrow to one real product to keep the live run small (unless benchmarking the whole pool)
            if not FULL_POOL:
                await s.eval("(() => { const el = document.querySelector('#scrProdList input[data-prod=' + JSON.stringify(%s) + ']'); if (!el) throw new Error('no product'); el.click(); return true; })()" % json.dumps(chosen))
                await asyncio.sleep(0.3)
                ov = json.loads(await s.eval("JSON.stringify(window.__lv.overview())"))
                check("selecting real product %s narrows the initial target count to %d" % (chosen, chosen_count),
                      ("品种：%s" % chosen) in ov["scope"] and ("初筛目标 %d 个" % chosen_count) in ov["scope"]
                      and any(p["product"] == chosen and p["checked"] for p in ov["prods"]), {"scope": ov["scope"], "prods": [p for p in ov["prods"] if p["checked"]]})
            expected_count = pool_count if FULL_POOL else chosen_count
            expected_desc = "the full real pool" if FULL_POOL else ("%d %s contracts" % (chosen_count, chosen))

            # ---- 5. initial run on real bars + real worker -------------------------------------------------
            bench_t0 = time.time()
            await s.eval("document.querySelector('#scrStart').click(); true")
            st1 = await until_state(s, lambda x: x.get("terminalKind") == "done" and not x.get("running")
                                    and x.get("stageCount") == 1 and (FULL_POOL or x.get("currentCount", 0) >= 1),
                                    600 if FULL_POOL else 240, "live initial run")
            bench_elapsed = time.time() - bench_t0
            await asyncio.sleep(0.5)
            ov1 = json.loads(await s.eval("JSON.stringify(window.__lv.overview())"))
            rec1 = st1["stages"][0]
            if FULL_POOL:
                print("BENCH full pool: %d targets, processed %d, matched %d, %.1fs" % (pool_count, rec1["processed"], rec1["matched"], bench_elapsed), flush=True)
            check("real initial run: %s processed, 0 failed%s" % (expected_desc, "" if FULL_POOL else ", at least one Lux hit"),
                  rec1["index"] == 1 and rec1["scriptId"] == "lux-breaker-signals" and rec1["timeframe"] == LIVE_TF
                  and rec1["inputTotal"] == expected_count and rec1["processed"] == expected_count and rec1["failed"] == 0
                  and (rec1["matched"] >= 0 if FULL_POOL else rec1["matched"] >= 1) and st1["currentCount"] == rec1["matched"]
                  and sorted(c["code"] for c in st1["current"]) == sorted(c["code"] for c in ov1["current"]),
                  {"rec": {k: rec1.get(k) for k in ("index", "scriptId", "timeframe", "inputTotal", "processed", "failed", "matched")}, "current": ov1["current"]})
            if not FULL_POOL:
                check("stage 1 record snapshots the original-instance parameters ({len:5}) and real product scope",
                      rec1["parameterSource"] == "chart_instance" and rec1["snapshot"]["scriptConfigs"][0]["parameters"] == {"len": 5}
                      and rec1["snapshot"].get("products") == [chosen]
                      and set(i["exchange"] for i in instruments if i["code"].startswith(chosen)) <= set(rec1["snapshot"].get("exchanges") or []),
                      {"params": rec1["snapshot"]["scriptConfigs"][0]["parameters"], "products": rec1["snapshot"].get("products"), "exchanges": rec1["snapshot"].get("exchanges")})
            else:
                check("full-pool run has no product filter and still snapshots the original-instance parameters ({len:5})",
                      rec1["parameterSource"] == "chart_instance" and rec1["snapshot"]["scriptConfigs"][0]["parameters"] == {"len": 5}
                      and rec1["snapshot"].get("products") is None,
                      {"params": rec1["snapshot"]["scriptConfigs"][0]["parameters"], "products": rec1["snapshot"].get("products")})
            check("initial matched rows are immediately in the current list (no save needed)",
                  len(ov1["rows"]) == rec1["matched"] and all(r["stage"] == "1" for r in ov1["rows"])
                  and len(ov1["listOpts"]) == 1 and ov1["listOpts"][0]["value"] == "", ov1["rows"][:2])

            log_path = os.path.join(data_dir, "screening_log.jsonl")
            found_log = False
            for _ in range(60):
                if os.path.isfile(log_path):
                    try:
                        txt = open(log_path, encoding="utf-8").read()
                        if st1["runId"] and st1["runId"] in txt:
                            found_log = True
                            break
                    except OSError:
                        pass
                await asyncio.sleep(0.25)
            check("real forward log exists under TRADEX_DATA and contains this runId (real POST /api/screening/log)",
                  found_log, {"path": log_path, "exists": os.path.isfile(log_path), "runId": st1.get("runId")})
            if FULL_POOL:
                check("full-pool real benchmark: %d targets / %d matched / %.1fs (Lux M15 within=600, real bars + real worker pool)"
                      % (pool_count, rec1["matched"], bench_elapsed),
                      rec1["processed"] == pool_count and rec1["failed"] == 0 and bench_elapsed > 0,
                      {"processed": rec1["processed"], "matched": rec1["matched"], "elapsed": bench_elapsed})
                raise StopLive()

            # ---- 6. refine on the retained set only -------------------------------------------------------
            await s.eval("window.__lv.setSel(window.__lv.stageSel('s2', 'script'), 'lux-breaker-signals'); true")
            await asyncio.sleep(0.3)
            await s.eval("(() => { const el = document.querySelector('.scr-stage[data-stage=\"s2\"] input[data-k=\"signals\"][value=' + JSON.stringify(%s) + ']'); if (!el) throw new Error('no BB_BEAR'); el.click(); return true; })()" % json.dumps(LUX_BEAR))
            await s.eval("window.__lv.setInput(window.__lv.stageSel('s2', 'within'), %d); true" % WITHIN)
            await asyncio.sleep(0.3)
            ov2pre = json.loads(await s.eval("JSON.stringify(window.__lv.overview())"))
            check("stage 2 also reads the original Lux instance via the alias",
                  ov2pre["bindings"]["refine"]["mode"] == "chart_instance" and ov2pre["bindings"]["refine"]["sourceAlias"] is True,
                  ov2pre["bindings"]["refine"])
            retained_syms = sorted(c["symbol"] for c in st1["current"])
            await s.eval("window.__lv.hookBars(); window.__barsReq.length = 0; true")
            await s.eval("document.querySelector('#scrRefine').click(); true")
            st2 = await until_state(s, lambda x: x.get("terminalKind") == "done" and not x.get("running")
                                    and x.get("stageCount") == 2 and x.get("runId") != st1.get("runId") and x.get("currentCount", 0) >= 1,
                                    240, "live refine")
            await asyncio.sleep(0.4)
            reqs = json.loads(await s.eval("JSON.stringify(window.__lv.barsSince(0))"))
            closed = []
            for u in reqs:
                q = urllib.parse.parse_qs(urllib.parse.urlparse(u).query)
                if str(q.get("closed", [""])[0]) == "1":
                    closed.append((q.get("symbol", [""])[0], q.get("tf", [""])[0]))
            rec2 = st2["stages"][1]
            check("refine requested closed bars ONLY for the retained symbols (no whole-pool rescan)",
                  sorted(set(s for s, _ in closed)) == retained_syms and len(closed) == len(retained_syms)
                  and all(tf == LIVE_TF for _, tf in closed), {"retained": retained_syms, "closed": closed})
            check("stage 2 record is independent and narrows the current list from the retained set",
                  rec2["index"] == 2 and rec2["scriptId"] == "lux-breaker-signals" and rec2["timeframe"] == LIVE_TF
                  and rec2["inputTotal"] == len(retained_syms) and rec2["processed"] == len(retained_syms) and rec2["failed"] == 0
                  and rec2["matched"] >= 1 and st2["currentCount"] == rec2["matched"] and rec2["parameterSource"] == "chart_instance"
                  and st2["stages"][0] == rec1, {"rec2": {k: rec2.get(k) for k in ("index", "inputTotal", "processed", "failed", "matched", "parameterSource")}, "current": st2["currentCount"]})

            # ---- 7. stage record view -> matched row link on the real chart -------------------------------
            ov2 = json.loads(await s.eval("JSON.stringify(window.__lv.overview())"))
            check("stage dropdown/history now carries unique record keys for both real runs",
                  len(ov2["stageOptions"]) == 3 and len({o["value"] for o in ov2["stageOptions"]}) == 3
                  and ov2["stageOptions"][0]["value"] == "current"
                  and [o["index"] for o in ov2["stageOptions"][1:]] == ["1", "2"]
                  and ov2["stageOptions"][1]["value"] == st1["stages"][0]["recordId"]
                  and ov2["stageOptions"][2]["value"] == st2["stages"][1]["recordId"], ov2["stageOptions"])
            await s.eval("window.__lv.setSel('#scrStageView', %s); true" % json.dumps(st1["stages"][0]["recordId"]))
            await asyncio.sleep(0.3)
            stage_rows = json.loads(await s.eval("JSON.stringify(window.__lv.stageRows('#scrStageTable'))"))
            ov_stage = json.loads(await s.eval("JSON.stringify(window.__lv.overview())"))
            check("stage 1 read-only view shows its real matched rows and keeps CSV disabled",
                  len(stage_rows) == rec1["matched"] and all(r["state"] == "st-matched" for r in stage_rows)
                  and all(st1["runId"] in r["title"] for r in stage_rows) and ov_stage["csvDisabled"] is True,
                  {"rows": stage_rows[:2], "csv": ov_stage["csvDisabled"]})
            stage_sym = stage_rows[0]["symbol"]
            await s.eval("window.__posts = []; (() => { const el = document.querySelector('#scrStageTbody tr[data-symbol=' + JSON.stringify(%s) + ']'); if (!el) throw new Error('no stage row'); el.click(); return true; })()" % json.dumps(stage_sym))
            lk_stage = await until_state(s, lambda x: (x.get("link") or {}).get("status") in ("overlay_ok", "overlay_error")
                                         and (x.get("link") or {}).get("symbol") == stage_sym and (x.get("link") or {}).get("stage") == 1
                                         and not x.get("overlayPending"), 60, "stage row chart link")
            await asyncio.sleep(0.3)
            posts = json.loads(await s.eval("JSON.stringify((window.__posts || []).filter(p => p.cmd === 'pine:add' && (p.key || '').startsWith('screen-overlay-')).map(p => ({ key: p.key, sourceHash: p.source ? ScreenContract.sha256Hex(p.source) : null, inputs: p.inputs })))"))
            lkd = json.loads(await s.eval("JSON.stringify({ market: window.HubScreenHost.chartMarket(), link: window.__lv.link() })"))
            lk_s = lkd["link"]
            check("clicking a matched stage-1 row switches the REAL chart to the exact contract + M15 and shows the stage-1 summary",
                  lkd["market"]["symbol"] == stage_sym and lkd["market"]["tf"] == LIVE_TF
                  and "初筛：lux-breaker-signals @M15" in (lk_s.get("summary") or "")
                  and lk_s.get("status") == "overlay_ok" and lk_s.get("ds", {}).get("stage") == "1",
                  {"market": lkd["market"], "summary": lk_s.get("summary"), "status": lk_s.get("status"), "err": lk_s.get("err")})
            check("stage-row overlay carries the recorded screen-copy hash and parameters ({len:5})",
                  len(posts) == 1 and posts[0]["sourceHash"] == LUX_HASH and posts[0]["inputs"] == {"len": 5}, posts)

            # ---- 8. current row -> stage 2 link ------------------------------------------------------------
            await s.eval("window.__lv.setSel('#scrStageView', 'current'); true")
            await asyncio.sleep(0.25)
            cur0 = st2["current"][0]
            await s.eval("window.__posts = []; (() => { const el = document.querySelector('#scrTbody tr[data-symbol=' + JSON.stringify(%s) + ']'); if (!el) throw new Error('no current row'); el.click(); return true; })()" % json.dumps(cur0["symbol"]))
            lk2 = await until_state(s, lambda x: (x.get("link") or {}).get("status") in ("overlay_ok", "overlay_error")
                                    and (x.get("link") or {}).get("symbol") == cur0["symbol"] and (x.get("link") or {}).get("stage") == 2
                                    and not x.get("overlayPending"), 60, "current row stage-2 link")
            await asyncio.sleep(0.3)
            lkd2 = json.loads(await s.eval("JSON.stringify({ market: window.HubScreenHost.chartMarket(), link: window.__lv.link() })"))
            lk2s = lkd2["link"]
            ov_now = json.loads(await s.eval("JSON.stringify(window.__lv.overview())"))
            check("current row opens the exact contract + stage-2 timeframe with the Lux refine summary on the real chart",
                  lkd2["market"]["symbol"] == cur0["symbol"] and lkd2["market"]["tf"] == LIVE_TF
                  and "二筛：lux-breaker-signals @M15" in (lk2s.get("summary") or "")
                  and lk2s.get("status") == "overlay_ok" and ov_now["csvDisabled"] is False,
                  {"market": lkd2["market"], "summary": lk2s.get("summary"), "status": lk2s.get("status"), "err": lk2s.get("err"), "csv": ov_now["csvDisabled"]})

            # ---- 9. save to a REAL named list --------------------------------------------------------------
            await s.eval("window.__lv.setInput('#scrListName', 'live-v2-smoke'); true")
            await asyncio.sleep(0.15)
            await s.eval("document.querySelector('#scrListSave').click(); true")
            sv = await until_state(s, lambda x: len(x.get("lists") or []) == 1 and x.get("saveStatus") and x["saveStatus"]["kind"] == "ok"
                                   and x.get("listView") and x["listView"]["count"] == x.get("currentCount"), 40, "live save list")
            await asyncio.sleep(0.3)
            lists_file = os.path.join(data_dir, "screening_lists.json")
            persisted = json.load(open(lists_file, encoding="utf-8")) if os.path.isfile(lists_file) else {}
            saved = next(iter((persisted.get("lists") or {}).values()), {})
            codes = sorted(e["code"] for e in (saved.get("entries") or []))
            want_codes = sorted(c["code"] for c in st2["current"])
            check("saving creates a real named list under TRADEX_DATA with the exact current codes (listed_month)",
                  os.path.isfile(lists_file) and saved.get("name") == "live-v2-smoke" and saved.get("contractType") == "listed_month"
                  and codes == want_codes and sv["lists"][0]["count"] == len(want_codes)
                  and saved.get("meta", {}).get("savedFrom") == "screen-v2", {"codes": codes, "want": want_codes, "saved": str(saved)[:300]})
            check("persisted entries keep both real stage records (params + hit bar/direction) and exact symbols",
                  all(len(e.get("stages") or []) == 2 and e["stages"][0]["stage"] == 1 and e["stages"][1]["stage"] == 2
                      and e["stages"][0]["scriptId"] == "lux-breaker-signals" and e["stages"][1]["scriptId"] == "lux-breaker-signals"
                      and e["stages"][0]["parameters"] == {"len": 5} and e["stages"][1]["parameters"] == {"len": 5}
                      and e["stages"][0]["hit"]["matchedBar"]["time"] > 0 and e["stages"][1]["hit"]["matchedBar"]["time"] > 0
                      and e["stages"][0]["hit"]["direction"] in ("long", "short") and e["symbol"].startswith("SINA_" + chosen)
                      for e in saved.get("entries") or []),
                  [{"code": e.get("code"), "stages": len(e.get("stages") or [])} for e in saved.get("entries") or []])
            st, lists_api = http_json("GET", "/api/screening/lists")
            check("real GET /api/screening/lists returns the saved list with matching count",
                  st == 200 and len(lists_api.get("lists") or []) == 1 and lists_api["lists"][0]["count"] == len(want_codes),
                  (st, str(lists_api)[:300]))

            # ---- 10. isolation / no page errors -------------------------------------------------------------
            check("repo runtime-data and data/ were not modified by the isolated live run",
                  dir_sig(os.path.join(ROOT, "runtime-data")) == runtime_before and dir_sig(os.path.join(REPO, "data")) == repo_data_before,
                  {"runtime": dir_sig(os.path.join(ROOT, "runtime-data")) == runtime_before, "data": dir_sig(os.path.join(REPO, "data")) == repo_data_before})
            excs = s.exceptions()
            check("no uncaught JS exceptions during the live v2 flow", len(excs) == 0, excs[:3])
            try:
                await s.call("Page.close")
            except Exception:
                pass
    except StopLive:
        pass
    except Exception as e:
        err = repr(e)
        check("harness", False, err)
    finally:
        if session is not None and session.exceptions():
            check("no uncaught JS exceptions during the live v2 flow", False, session.exceptions()[:3])
        try:
            if chrome is not None:
                chrome.terminate()
                chrome.wait(timeout=6)
        except Exception:
            try:
                if chrome is not None:
                    chrome.kill()
            except Exception:
                pass
        try:
            hub.terminate()
            hub.wait(timeout=10)
        except Exception:
            try:
                hub.kill()
            except Exception:
                pass
        hub_log.close()
        chrome_log.close()
        for fname in ("screening_lists.json", "screening_lists.json.bak", "screening_log.jsonl"):
            src = os.path.join(data_dir, fname)
            if os.path.isfile(src):
                try:
                    shutil.copyfile(src, os.path.join(OUTDIR, "live_" + fname))
                except OSError:
                    pass
        shutil.rmtree(profile, ignore_errors=True)
        shutil.rmtree(data_dir, ignore_errors=True)

    failed = [r for r in RESULTS if not r["ok"]]
    report_name = "screening_e2e_v2_live_full_pool_report.json" if FULL_POOL else "screening_e2e_v2_live_report.json"
    report_path = os.path.join(OUTDIR, report_name)
    report = {"ok": not failed and err is None, "checks": RESULTS, "error": err,
              "pool": {"count": locals().get("pool_count"), "product": locals().get("chosen")}}
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print("\n%d checks, %d failed -> %s" % (len(RESULTS), len(failed), report_path))
    if failed:
        print("failed: " + "; ".join(r["name"] for r in failed))
    return 0 if not failed and err is None else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
