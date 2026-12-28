"""S6 live end-to-end acceptance: real SINA feed + real hub process + real headless Chrome + forward.py.

This is NOT part of check_release.py (it needs the network: Sina futures listing/quotes and my-pine script).
It starts an isolated hub (free HUB_HTTP_PORT / HUB_WS_PORT, own TRADEX_DATA temp dir, BYBIT=0 BINANCE=0
TRADEX_PRIVATE=0) and never touches the user's hub (8770), runtime-data, repo data/ or my-pine files.

Covers:
  * feature flag OFF on the real hub: no rail / no screen modules / no pool/bars/log request / no log file;
  * flag ON: real /api/screening/pool, real /api/bars?closed=1&now=dataCutoff over all real pool targets,
    real forward log POST to the real hub -> <TRADEX_DATA>/screening_log.jsonl;
  * runId idempotency (200 duplicate, 409 conflict, file untouched), 400/403/413/415/404 guards on the real server;
  * forward.py on the real log at the real clock (pending, pending excluded from stats, idempotent re-run);
  * forward.py T+N ready on real bars from the live bars.db (a real-data trigger 12 bars back, demo dir);
  * script field run (real /api/own-scripts + real Pine worker in Chrome) on a subset exchange + overlay click;
  * panel switch + final close (dispose) on the real hub;
  * forward.py again after the script run; repo data/ and runtime-data untouched.

Run: python hub/tests/screening_e2e_live.py   (writes evidence to .verify-1221/s6/)
"""
import asyncio
import base64
import hashlib
import importlib.util
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone, timedelta

import websockets

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
REPO = os.path.dirname(HUB)
ROOT = os.path.dirname(REPO)
OUTDIR = os.path.join(ROOT, ".verify-1221", "s6")
CHROME = os.environ.get("CHROME") or r"C:/Program Files/Google/Chrome/Application/chrome.exe"
SCRIPT_FILE = os.path.join(REPO, "..", "my-pine", "screen", "unicorn-breaker-block.pine")
FIELDS_DOC = json.load(open(os.path.join(REPO, "docs", "screening", "fields.json"), encoding="utf-8"))
BRK_FIELD = next(f for f in FIELDS_DOC["fields"] if f["fieldId"] == "script:breaker-fvg#SIG_UNI_FORM")
EXPECTED_SHASH = BRK_FIELD["scriptHash"]
EXPECTED_PARAMS = BRK_FIELD["parameters"]
EXPECTED_PHASH = BRK_FIELD["parametersHash"]

RESULTS = []


def check(name, cond, detail=""):
    ok = bool(cond)
    RESULTS.append({"name": name, "ok": ok, "detail": ("" if ok else str(detail)[:600])})
    print(("  ok   " if ok else "  FAIL ") + name + ("" if ok else "  [" + str(detail)[:500] + "]"), flush=True)
    return ok


def info(text):
    print("  ..   " + str(text), flush=True)


def free_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def dir_sig(path):
    """Top-level signature of a directory: file names + sizes + mtimes (missing -> None)."""
    try:
        out = []
        for e in sorted(os.scandir(path), key=lambda x: x.name):
            try:
                st = e.stat()
                out.append([e.name, st.st_size, int(st.st_mtime_ns)])
            except OSError:
                out.append([e.name, None, None])
        return out
    except OSError:
        return None


# ---- CDP (same approach as hub/tests/screening_ui.py) -----------------------------------------------------
class Session:
    def __init__(self, ws):
        self.ws = ws
        self.n = 0
        self.events = []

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
            if msg.get("method") in ("Runtime.exceptionThrown", "Runtime.consoleAPICalled", "Log.entryAdded"):
                self.events.append(msg)

    async def eval(self, expr, await_promise=False):
        r = await self.call("Runtime.evaluate", {"expression": expr, "returnByValue": True,
                                                 "awaitPromise": await_promise, "userGesture": True})
        if r.get("exceptionDetails"):
            raise RuntimeError("JS exception: " + json.dumps(r["exceptionDetails"])[:600])
        return r.get("result", {}).get("value")

    def exceptions(self):
        out = []
        for m in self.events:
            if m.get("method") != "Runtime.exceptionThrown":
                continue
            d = (m.get("params") or {}).get("exceptionDetails") or {}
            out.append({"text": ((d.get("exception") or {}).get("description") or d.get("text") or "")[:400],
                        "url": d.get("url") or "", "line": d.get("lineNumber")})
        return out


PROBE_JS = r"""
(() => {
  try {
    const W = window.Worker;
    if (!window.__probe) window.__probe = { workersCreated: 0, workersTerminated: 0, liveWorkers: new Set() };
    if (!W || W.__s5wrapped) return;
    function Wrapped(url, opts) {
      const w = new W(url, opts);
      window.__probe.workersCreated++;
      window.__probe.liveWorkers.add(w);
      const t = w.terminate.bind(w);
      w.terminate = function () {
        if (window.__probe.liveWorkers.has(w)) { window.__probe.liveWorkers.delete(w); window.__probe.workersTerminated++; }
        return t();
      };
      return w;
    }
    Wrapped.prototype = W.prototype;
    Wrapped.__s5wrapped = true;
    try { Object.setPrototypeOf(Wrapped, W); } catch (_) {}
    window.Worker = Wrapped;
  } catch (e) { window.__probe = { error: String(e) }; }
})();
"""

PAGE_READY = r"""(() => {
  try {
    const f = document.getElementById("frame");
    const w = f && f.contentWindow;
    return !!(window.HubScreenHost && typeof DATA !== "undefined" && DATA && DATA.instruments && DATA.instruments.length &&
      w && w.LabSymbols && w.LabSymbols.length && w.labChart);
  } catch (e) { return false; }
})()"""

HELPERS_JS = r"""
(() => {
  const q = (sel) => document.querySelector(sel);
  const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));
  window.__s5 = {
    setSel(sel, v) { const el = q(sel); if (!el) throw new Error("missing " + sel); el.value = v; fire(el, "change"); return el.value; },
    setInput(sel, v) { const el = q(sel); if (!el) throw new Error("missing " + sel); el.value = String(v); fire(el, "input"); fire(el, "change"); return el.value; },
    click(sel) { const el = q(sel); if (!el) throw new Error("missing " + sel); el.click(); return true; },
    cond(which, field) { return this.setSel('.scr-cond[data-cond="' + which + '"] [data-k="field"]', field); },
    op(which, op) { return this.setSel('.scr-cond[data-cond="' + which + '"] [data-k="op"]', op); },
    val(which, k, v) { return this.setInput('.scr-cond[data-cond="' + which + '"] [data-k="' + k + '"]', v); },
    setTf(tf) { return this.setSel("#scrTf", tf); },
    setLookback(n) { return this.setInput("#scrLookback", n); },
    condRow(which) {
      const row = q('.scr-cond[data-cond="' + which + '"]'); if (!row) return null;
      const fs = row.querySelector('[data-k="field"]'), op = row.querySelector('[data-k="op"]');
      const v = row.querySelector('[data-k="value"]'), v2 = row.querySelector('[data-k="value2"]'), wi = row.querySelector('[data-k="within"]');
      const badge = row.querySelector(".scr-badge");
      return {
        field: fs ? fs.value : null, op: op ? op.value : null, value: v ? v.value : null, value2: v2 ? v2.value : null,
        within: wi ? wi.value : null, placeholder: v ? v.placeholder : null,
        badge: badge ? badge.textContent : null, badgeClass: badge ? badge.className : null,
        opts: fs ? [...fs.options].map((o) => ({ value: o.value, text: o.textContent, group: o.parentElement && o.parentElement.tagName === "OPTGROUP" ? o.parentElement.label : "" })) : [],
        hint: row.querySelector(".scr-hint") ? row.querySelector(".scr-hint").textContent : "",
        body: row.querySelector(".scr-cond-body") ? row.querySelector(".scr-cond-body").textContent : "",
      };
    },
    rows() {
      return [...document.querySelectorAll("#scrTbody tr[data-symbol]")].map((tr) => {
        const tds = [...tr.children];
        const cell = (td) => td ? { text: td.textContent, field: td.dataset.field || null, status: td.dataset.status || null,
          value: td.dataset.value === undefined ? null : td.dataset.value, issue: td.dataset.issue || null, empty: td.dataset.empty || null,
          evalTime: td.dataset.evalTime || null, evalClose: td.dataset.evalClose || null, matchedBars: td.dataset.matchedbars || null } : null;
        return { symbol: tr.dataset.symbol, status: tr.dataset.status, state: tr.dataset.state, matched: tr.dataset.matched, cls: tr.className,
          code: tds[0] ? tds[0].textContent : "", name: tds[1] ? tds[1].textContent : "", exchange: tds[2] ? tds[2].textContent : "",
          a: cell(tds[3]), b: cell(tds[4]), stateText: tds[5] ? tds[5].textContent : "", evaluatedBar: cell(tds[6]), matchedBar: cell(tds[7]) };
      });
    },
    page() {
      const w = q("#frame") && q("#frame").contentWindow;
      let fr = null;
      if (w) {
        let dr = null;
        try { const r = w.labChart.dataRange(); dr = { symbol: r.symbol, tf: r.tf, bars: r.bars }; } catch (e) { dr = { error: String(e) }; }
        let oc = null;
        try { oc = w.labChart.onChart().map((x) => ({ id: x.id, title: x.title, native: x.native || null })); } catch (e) { oc = null; }
        fr = { labDefaultSymbol: w.LabDefaultSymbol || null, defaultTF: w.LabDefaultTF || null, dataRange: dr, onChart: oc };
      }
      return {
        dockHidden: q("#dock").hidden, dockClass: q("#dock").className, hasPanel: !!q("#scrPanel"),
        tf: q("#scrTf") ? q("#scrTf").value : null, tfOpts: q("#scrTf") ? [...q("#scrTf").options].map((o) => o.value) : [],
        lookback: q("#scrLookback") ? q("#scrLookback").value : null, lookbackMax: q("#scrLookback") ? q("#scrLookback").max : null,
        poolMeta: q("#scrPoolMeta") ? q("#scrPoolMeta").textContent : null,
        poolText: q("#scrPoolBox") ? q("#scrPoolBox").textContent : "",
        poolErrCode: q("#scrPoolBox .scr-poolerr") ? q("#scrPoolBox .scr-poolerr").dataset.code : null,
        notice: q("#scrNotice") ? q("#scrNotice").textContent : "",
        panelText: q("#scrPanel") ? q("#scrPanel").innerText : "",
        ex: [...document.querySelectorAll("#scrExList input[data-ex]")].map((cb) => ({ ex: cb.dataset.ex, checked: cb.checked })),
        exAll: q("#scrExAll") ? { checked: q("#scrExAll").checked, indeterminate: q("#scrExAll").indeterminate } : null,
        exAllState: q("#scrExAllState") ? q("#scrExAllState").textContent : null,
        exSummary: q("#scrExSummary") ? q("#scrExSummary").textContent : null,
        exCounts: Object.fromEntries([...document.querySelectorAll("#scrExList .scr-exrow")].map((r) => [r.querySelector("input").dataset.ex, (r.querySelector(".cnt") || {}).textContent || ""])),
        targetCount: q("#scrTargetCount") ? q("#scrTargetCount").dataset.targets : null,
        targetText: q("#scrTargetCount") ? q("#scrTargetCount").textContent : null,
        startDisabled: q("#scrStart") ? q("#scrStart").disabled : null, cancelDisabled: q("#scrCancel") ? q("#scrCancel").disabled : null,
        rerunDisabled: q("#scrRerun") ? q("#scrRerun").disabled : null, csvDisabled: q("#scrCsv") ? q("#scrCsv").disabled : null,
        cfgErrHidden: q("#scrConfigErr") ? q("#scrConfigErr").hidden : null, cfgErrText: q("#scrConfigErr") ? q("#scrConfigErr").textContent : "",
        progress: q("#scrProgress") ? { text: q("#scrProgress").textContent, ds: Object.assign({}, q("#scrProgress").dataset) } : null,
        status: q("#scrStatusMsg") ? { ds: Object.assign({}, q("#scrStatusMsg").dataset), text: q("#scrStatusMsg").textContent, hidden: q("#scrStatusMsg").hidden } : null,
        stale: q("#scrStale") ? { hidden: q("#scrStale").hidden, ds: Object.assign({}, q("#scrStale").dataset), text: q("#scrStale").textContent } : null,
        log: q("#scrLog") ? { ds: Object.assign({}, q("#scrLog").dataset), text: q("#scrLog").textContent } : null,
        link: q("#scrLink") ? { hidden: q("#scrLink").hidden, ds: Object.assign({}, q("#scrLink").dataset), text: q("#scrLink").textContent,
          warn: [...document.querySelectorAll("#scrLink .warn")].map((x) => x.textContent).join(" | "),
          err: [...document.querySelectorAll("#scrLink .err")].map((x) => x.textContent).join(" | ") } : null,
        rows: this.rows(),
        res: performance.getEntriesByType("resource").map((e) => e.name),
        inds: (typeof INDS !== "undefined") ? INDS.length : null, indsRaw: localStorage.getItem("chartHubIndicators"),
        frame: fr,
        posts: (window.__posts || []).map((p) => ({ cmd: p.cmd, key: p.key, symbol: p.symbol, tf: p.tf, id: p.id,
          source: typeof p.source === "string" ? p.source : null, inputs: p.inputs || null, props: p.props || null })),
        probe: window.__probe ? { created: window.__probe.workersCreated, terminated: window.__probe.workersTerminated,
          live: window.__probe.liveWorkers ? window.__probe.liveWorkers.size : -1, error: window.__probe.error || null } : null,
      };
    },
    market() {
      const f = q("#frame"), w = f && f.contentWindow;
      let dr = null;
      try { dr = w && w.labChart ? w.labChart.dataRange() : null; } catch (e) { dr = { error: String(e) }; }
      return { st: (typeof st !== "undefined") ? { ticker: st.ticker, tf: st.tf, key: st.key, broker: st.broker, engine: st.engine } : null,
        host: window.HubScreenHost ? window.HubScreenHost.chartMarket() : null,
        dr: dr ? { symbol: dr.symbol, tf: dr.tf, bars: dr.bars } : null };
    },
  };
  return true;
})()
"""

SPY_JS = r"""
(() => {
  window.__posts = window.__posts || [];
  const f = document.getElementById("frame"), w = f && f.contentWindow;
  if (!w) return "no-frame";
  if (w.__s5spy) return "already";
  const orig = w.postMessage.bind(w);
  w.__s5spy = true;
  w.postMessage = function (m, o) {
    try {
      const rec = { cmd: m && m.cmd, key: m && m.key, symbol: m && m.symbol, tf: m && m.tf, id: m && m.id,
        source: m && typeof m.source === "string" ? m.source : null, inputs: m && m.inputs ? JSON.parse(JSON.stringify(m.inputs)) : null,
        props: m && m.props ? JSON.parse(JSON.stringify(m.props)) : null, drop: false };
      window.__posts.push(rec);
    } catch (_) {}
    return orig(m, o);
  };
  return "installed";
})()
"""


async def until(s, expr, timeout=30, delay=0.15):
    t0 = time.time()
    last = None
    while time.time() - t0 < timeout:
        try:
            v = await s.eval(expr)
            if v:
                return v
        except Exception as e:
            last = e
        await asyncio.sleep(delay)
    raise RuntimeError("timeout %.1fs waiting for %s (%s)" % (timeout, expr[:120], last))


async def state(s):
    txt = await s.eval("window.ScreenUI ? JSON.stringify(ScreenUI.getState()) : null")
    return json.loads(txt) if txt else None


async def until_state(s, pred, timeout=40, desc=""):
    t0 = time.time()
    last = None
    while time.time() - t0 < timeout:
        try:
            last = await state(s)
            if last is not None and pred(last):
                return last
        except Exception as e:
            last = {"error": str(e)}
        await asyncio.sleep(0.15)
    raise RuntimeError("timeout %.1fs waiting state %s; last=%s" % (timeout, desc, json.dumps(last, ensure_ascii=False)[:800]))


async def page(s):
    return json.loads(await s.eval("JSON.stringify(window.__s5.page())"))


async def goto(s, url, timeout=40):
    await s.call("Page.navigate", {"url": url})
    await until(s, PAGE_READY, timeout=timeout)
    await s.eval(HELPERS_JS)
    await s.eval(SPY_JS)


async def snap(s, name):
    try:
        r = await s.call("Page.captureScreenshot", {"format": "png", "captureBeyondViewport": False})
        with open(os.path.join(OUTDIR, name), "wb") as f:
            f.write(base64.b64decode(r["data"]))
    except Exception as e:
        info("screenshot %s failed: %s" % (name, e))


# ---- HTTP helpers against the real hub ---------------------------------------------------------------------
HTTP_BASE = None


def http_req(method, path, body=None, headers=None, timeout=30):
    url = HTTP_BASE + path
    data = None
    if isinstance(body, (dict, list)):
        data = json.dumps(body).encode()
    elif isinstance(body, bytes):
        data = body
    elif isinstance(body, str):
        data = body.encode()
    h = {"Accept": "application/json"}
    if data is not None:
        h["Content-Type"] = "application/json"
    h.update(headers or {})
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            try:
                return r.status, json.loads(raw)
            except Exception:
                return r.status, raw.decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw.decode("utf-8", "replace")


def forward_cli(data_dir, now_ms, extra=()):
    cmd = [sys.executable, os.path.join(HUB, "screen", "forward.py"), "--data", data_dir, "--now", str(now_ms),
           "--json"] + list(extra)
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    try:
        j = json.loads(p.stdout) if p.returncode == 0 else None
    except Exception:
        j = None
    return p, j


def load_log_lines(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(ln) for ln in f.read().splitlines() if ln.strip()]


async def main():
    global HTTP_BASE
    os.makedirs(OUTDIR, exist_ok=True)
    if not os.path.isfile(CHROME):
        print("missing Chrome:", CHROME)
        return 2
    if not os.path.isfile(SCRIPT_FILE):
        print("missing my-pine script:", SCRIPT_FILE)
        return 2
    if hashlib.sha256(open(SCRIPT_FILE, encoding="utf-8").read().encode("utf-8")).hexdigest() != EXPECTED_SHASH:
        print("my-pine script sha256 does not match fields.json scriptHash; real script run cannot be verified")
        return 2

    repo_data = os.path.join(REPO, "data")
    runtime_data = os.path.join(ROOT, "runtime-data")
    ext_before = {"repo_data": dir_sig(repo_data), "runtime_data": dir_sig(runtime_data)}

    data_dir = tempfile.mkdtemp(prefix="tradex-s6-live-data-")
    profile = tempfile.mkdtemp(prefix="tradex-s6-live-chrome-")
    http_port, ws_port, cdp_port = free_port(), free_port(), free_port()
    assert len({http_port, ws_port, cdp_port}) == 3
    HTTP_BASE = "http://127.0.0.1:%d" % http_port
    hub_url = HTTP_BASE
    hub_log_path = os.path.join(OUTDIR, "hub_live.log")
    hub_log = open(hub_log_path, "w", encoding="utf-8")
    env = os.environ.copy()
    env.update({
        "TRADEX_DATA": data_dir, "HUB_HTTP_PORT": str(http_port), "HUB_WS_PORT": str(ws_port),
        "BYBIT": "0", "BINANCE": "0", "TRADEX_PRIVATE": "0", "PYTHONUNBUFFERED": "1",
    })
    hub = subprocess.Popen([sys.executable, "-u", os.path.join(HUB, "server.py")], cwd=REPO, env=env,
                           stdout=hub_log, stderr=subprocess.STDOUT)
    chrome_log = open(os.path.join(OUTDIR, "chrome_live.log"), "w", encoding="utf-8")
    chrome = None
    meta = {"startedAt": datetime.now(timezone.utc).isoformat(), "dataDir": data_dir,
            "ports": {"http": http_port, "ws": ws_port, "cdp": cdp_port}}
    excs = []
    try:
        # ---- 1. real hub up ----
        print("\n[1] real hub process (isolated) + real SINA pool", flush=True)
        t0 = time.time()
        health = None
        while time.time() - t0 < 45:
            if hub.poll() is not None:
                raise RuntimeError("hub exited early with code %s" % hub.returncode)
            try:
                code, obj = http_req("GET", "/api/health", timeout=3)
                if code == 200:
                    health = obj
                    break
            except Exception:
                pass
            await asyncio.sleep(0.25)
        check("real hub started on isolated port and /api/health -> 200", health is not None, "no health in 45s")
        if health is None:
            raise RuntimeError("hub not healthy")
        t_pool = time.time()
        pcode, pool = http_req("GET", "/api/screening/pool", timeout=60)
        pool_dt = time.time() - t_pool
        n_pool = len(pool.get("instruments", [])) if isinstance(pool, dict) else -1
        info("real pool: HTTP %s contractType=%s n=%d %.2fs version=%s" % (
            pcode, pool.get("contractType") if isinstance(pool, dict) else None, n_pool, pool_dt,
            (pool.get("poolVersion") or "")[:16] if isinstance(pool, dict) else None))
        check("GET /api/screening/pool real SINA -> 200 listed_month, instruments > 0",
              pcode == 200 and pool.get("contractType") == "listed_month" and pool.get("source") == "sina"
              and n_pool > 0 and pool.get("fallbackReason") is None, (pcode, str(pool)[:200]))
        ex_of = {i["symbol"]: i["exchange"] for i in pool.get("instruments", []) if i.get("status") == "active"}
        pool_exchanges = sorted(set(ex_of.values()))
        pool_version = pool.get("poolVersion")
        ccode, own = http_req("GET", "/api/own-scripts", timeout=20)
        own_hit = None
        if ccode == 200 and isinstance(own, dict):
            for sc in own.get("scripts", []):
                if sc.get("id") == "screen/unicorn-breaker-block" or (sc.get("group") == "screen" and sc.get("name") == "unicorn-breaker-block"):
                    own_hit = sc
                    break
        check("real /api/own-scripts exposes screen/unicorn-breaker-block with sha256 == fields.json scriptHash",
              own_hit is not None and hashlib.sha256((own_hit.get("source") or "").encode("utf-8")).hexdigest() == EXPECTED_SHASH,
              (ccode, own_hit.get("id") if own_hit else None))
        meta.update({"pool": {"contractType": pool.get("contractType"), "count": n_pool, "poolVersion": pool_version,
                              "exchanges": pool_exchanges, "byExchange": {e: sum(1 for v in ex_of.values() if v == e) for e in pool_exchanges},
                              "fetchSeconds": round(pool_dt, 2)},
                     "ownScript": {"id": own_hit.get("id") if own_hit else None, "sha256": EXPECTED_SHASH}})

        # ---- 2. real log path ----
        log_path = os.path.join(data_dir, "screening_log.jsonl")
        check("before any run: no screening_log.jsonl in the isolated data dir", not os.path.exists(log_path))

        # ---- 3. headless Chrome ----
        print("\n[2] headless Chrome: flag OFF on the real hub (zero side effects)", flush=True)
        chrome = subprocess.Popen([CHROME, "--headless=new", "--remote-debugging-port=%d" % cdp_port,
                                   "--user-data-dir=" + profile, "--window-size=1600,1000", "--no-first-run",
                                   "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--disable-sync",
                                   "--disable-background-networking", "--mute-audio", "about:blank"],
                                  stdout=chrome_log, stderr=chrome_log)
        t0 = time.time()
        ver = None
        while time.time() - t0 < 25:
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d/json/version" % cdp_port, timeout=1) as r:
                    ver = json.loads(r.read())
                    break
            except Exception:
                await asyncio.sleep(0.25)
        if not ver:
            raise RuntimeError("CDP not reachable on %d" % cdp_port)
        tgt = None
        t0 = time.time()
        while time.time() - t0 < 10 and not tgt:
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d/json/list" % cdp_port, timeout=2) as r:
                    lst = json.loads(r.read())
                tgt = next((t for t in lst if t.get("type") == "page"), None)
            except Exception:
                pass
            if not tgt:
                await asyncio.sleep(0.25)
        if not tgt:
            raise RuntimeError("no page target")

        async with websockets.connect(tgt["webSocketDebuggerUrl"], max_size=None) as ws:
            s = Session(ws)
            await s.call("Page.enable")
            await s.call("Runtime.enable")
            await s.call("Page.addScriptToEvaluateOnNewDocument", {"source": PROBE_JS})

            await goto(s, hub_url + "/hub.html")
            await asyncio.sleep(2.0)
            off = json.loads(await s.eval(
                "JSON.stringify({ui: typeof ScreenUI, vela: typeof VelaLab, rail: !!document.getElementById('railScreen'),"
                " css: !!document.querySelector('link[data-screen-ui]'), mods: document.querySelectorAll('script[data-screen-module]').length,"
                " panel: !!document.getElementById('scrPanel'), dockHidden: document.getElementById('dock').hidden,"
                " res: performance.getEntriesByType('resource').map(e => e.name)})"))
            bad_res = [u for u in off["res"] if "/screen/" in u or "/api/screening/" in u]
            check("flag OFF: no ScreenUI, no rail, no ui.css / screen modules, no #scrPanel, dock hidden",
                  off["ui"] == "undefined" and off["vela"] == "undefined" and not off["rail"] and not off["css"]
                  and off["mods"] == 0 and not off["panel"] and off["dockHidden"] is True, off)
            check("flag OFF: zero /screen/ or /api/screening/ resource requests on the real hub", bad_res == [], bad_res[:5])
            check("flag OFF: still no screening_log.jsonl, hub log has no 'screening log:' line",
                  not os.path.exists(log_path) and "screening log:" not in open(hub_log_path, encoding="utf-8", errors="replace").read())

            print("\n[3] flag ON: real pool in the drawer", flush=True)
            await goto(s, hub_url + "/hub.html?screen=1")
            await until(s, "typeof ScreenUI === 'object' && !!document.getElementById('railScreen')")
            await asyncio.sleep(0.5)
            await s.eval("document.getElementById('railScreen').click(); true")
            st = await until_state(s, lambda x: x["open"] and x["engineState"] == "ready" and x["pool"] is not None, 45, "real pool open")
            await asyncio.sleep(0.3)
            p = await page(s)
            check("open: real pool loaded (contractType listed_month, count matches API, poolVersion matches)",
                  st["pool"]["contractType"] == "listed_month" and st["pool"]["count"] == n_pool
                  and st["pool"].get("poolVersion") == pool_version, st["pool"])
            ex_ui = p["ex"]
            check("open: 6 exchange rows, checked == the real pool exchanges, zero-count exchanges unchecked, targets == pool count",
                  sorted(e["ex"] for e in ex_ui if e["checked"]) == pool_exchanges
                  and len(ex_ui) == 6 and p["targetCount"] == str(n_pool)
                  and p["tf"] == "M15", (ex_ui, p["targetCount"], p["tf"]))
            res_ui = [u for u in p["res"] if "/screen/" in u or "/api/screening/" in u or "/vela.bundle.js" in u]
            check("open: real hub served /screen/*.js modules + /vela.bundle.js + /api/screening/pool",
                  any("/screen/ui.js" in u for u in res_ui) and any(u.endswith("/vela.bundle.js") for u in p["res"])
                  and any("/api/screening/pool" in u for u in res_ui), res_ui[:8])
            await snap(s, "01_live_drawer_pool.png")

            # ---- 4. base-field run over every real target ----
            print("\n[4] base run over the real pool: A bar.close > 0", flush=True)
            await s.eval("__s5.op('A', 'gt'); __s5.val('A', 'value', '0'); true")
            await asyncio.sleep(0.25)
            p = await page(s)
            check("config: A bar.close gt 0 valid, start enabled", p["startDisabled"] is False and p["cfgErrHidden"] is True,
                  (p["cfgErrText"], p["startDisabled"]))
            t_run = time.time()
            await s.eval("__s5.click('#scrStart'); true")
            st = await until_state(s, lambda x: bool(x["runId"]) and x["terminalKind"] == "done" and not x["running"]
                                   and x["log"] is not None and x["log"].get("status") == "ok", 300, "real base run done")
            run1 = st["runId"]
            run_dt = time.time() - t_run
            await asyncio.sleep(0.3)
            p = await page(s)
            info("base run %s took %.1fs, counts=%s" % (run1, run_dt, st["counts"]))
            check("base run: all real targets succeeded (total=processed=succeeded=%d, skipped/failed 0)" % n_pool,
                  st["counts"] == {"total": n_pool, "processed": n_pool, "succeeded": n_pool, "skipped": 0, "failed": 0}
                  and st["statusKind"] == "done_matched" and st["rows"] == n_pool
                  and len(p["rows"]) == n_pool and all(r["state"] == "matched" for r in p["rows"]), (st["counts"], st["statusKind"], st["rows"]))
            check("base run UI: log ok with HTTP 200 + runId, progress terminal processed=N",
                  p["log"]["ds"].get("status") == "ok" and "已提交" in p["log"]["text"] and "HTTP 200" in p["log"]["text"]
                  and run1 in p["log"]["text"] and p["progress"]["ds"].get("processed") == str(n_pool), (p["log"], p["progress"]))
            await snap(s, "02_live_base_run.png")

            # ---- 5. log file on disk ----
            print("\n[5] real JSONL on disk (base run record) validated", flush=True)
            check("screening_log.jsonl created in the isolated data dir only", os.path.isfile(log_path))
            lines = load_log_lines(log_path)
            run_rec = lines[0]
            trg_recs = lines[1:]
            meta["baseRun"] = {"runId": run1, "seconds": round(run_dt, 2), "records": len(lines),
                               "triggers": len(trg_recs), "dataCutoff": run_rec.get("dataCutoff")}
            check("base-field (metric) run logs 1 run record + 0 trigger records (metric conditions never carry matchedBar)",
                  len(lines) == 1 and run_rec.get("kind") == "run" and trg_recs == [], len(lines))
            exp_conds = [{"field": "bar.close", "op": "gt", "value": 0}]
            check("run record: schemaVersion/source/contractType/fallback/poolVersion/exchanges/poolActiveTotal/timeframe/lookback",
                  run_rec.get("schemaVersion") == "screen-forward-log-v1" and run_rec.get("runId") == run1
                  and run_rec.get("source") == "sina" and run_rec.get("contractType") == "listed_month"
                  and run_rec.get("fallbackReason") is None and run_rec.get("poolVersion") == pool_version
                  and run_rec.get("exchanges") == pool_exchanges and run_rec.get("poolActiveTotal") == n_pool
                  and run_rec.get("timeframe") == "M15" and run_rec.get("lookback") == 600,
                  {k: run_rec.get(k) for k in ("source", "contractType", "poolVersion", "exchanges", "poolActiveTotal", "timeframe", "lookback")})
            check("run record: conditions/scriptConfigs/counts/targetBars/denominator (scanned 173 passed 173 pendingOutcomes 0)",
                  run_rec.get("conditions") == exp_conds and run_rec.get("scriptConfigs") == []
                  and run_rec.get("counts") == {"total": n_pool, "processed": n_pool, "succeeded": n_pool, "skipped": 0, "failed": 0}
                  and len(run_rec.get("targetBars", [])) == n_pool
                  and run_rec.get("denominator") == {"scanned": n_pool, "passed": n_pool, "pendingOutcomes": 0}
                  and {"symbol", "barsCount", "firstBarTime", "lastBarTime", "barsHash"} == set(run_rec["targetBars"][0].keys())
                  and all(isinstance(tb.get("barsHash"), str) and len(tb["barsHash"]) == 64 for tb in run_rec["targetBars"])
                  and isinstance(run_rec.get("engineVersion"), str) and run_rec["engineVersion"]
                  and isinstance(run_rec.get("dataCutoff"), int) and run_rec.get("startedAt", 0) <= run_rec.get("endedAt", -1),
                  {k: run_rec.get(k) for k in ("conditions", "scriptConfigs", "counts", "denominator")})
            tb_ok = ({tb["symbol"] for tb in run_rec["targetBars"]} == set(ex_of)
                     and all(tb["barsCount"] > 0 and isinstance(tb["barsHash"], str) and len(tb["barsHash"]) == 64
                             and isinstance(tb["firstBarTime"], int) and isinstance(tb["lastBarTime"], int)
                             and tb["firstBarTime"] <= tb["lastBarTime"] <= run_rec["dataCutoff"]
                             for tb in run_rec["targetBars"]))
            check("run record targetBars cover every active pool symbol with real bar counts/times/64-hex hashes",
                  tb_ok, run_rec["targetBars"][:1])
            meta["baseRun"]["runRecord"] = run_rec

            # ---- 6. idempotency / conflict / guards against the real server ----
            print("\n[6] real server: runId idempotency, conflict and request guards", flush=True)
            envelope = {"schemaVersion": "screen-forward-log-v1", "runId": run1, "records": lines}
            file_before = open(log_path, "rb").read()
            o = {"Origin": hub_url}
            code, resp = http_req("POST", "/api/screening/log", envelope, headers=o)
            check("duplicate POST (same runId, identical records) -> 200 ok duplicate true, appended 0, records 1",
                  code == 200 and resp.get("ok") is True and resp.get("duplicate") is True and resp.get("appended") == 0
                  and resp.get("records") == 1, (code, resp))
            check("duplicate POST did not modify the file", open(log_path, "rb").read() == file_before)
            bcode = await s.eval(
                "(async () => { const r = await fetch('/api/screening/log', {method: 'POST', headers: {'Content-Type': 'application/json'},"
                " body: JSON.stringify(%s)}); return JSON.stringify({status: r.status, body: await r.json()}); })()" % json.dumps(envelope),
                await_promise=True)
            bj = json.loads(bcode)
            check("duplicate POST from the real page origin (browser fetch) -> HTTP 200 duplicate true",
                  bj["status"] == 200 and bj["body"].get("duplicate") is True and bj["body"].get("appended") == 0, bj)
            conflict = json.loads(json.dumps(envelope))
            conflict["records"][0]["lookback"] = 601
            code, resp = http_req("POST", "/api/screening/log", conflict, headers=o)
            check("same runId with different content -> 409 runid_conflict, file unchanged",
                  code == 409 and resp.get("error") == "runid_conflict" and open(log_path, "rb").read() == file_before, (code, resp))
            code, resp = http_req("POST", "/api/screening/log", "{", headers=o)
            check("malformed JSON -> 400 invalid_json", code == 400 and resp.get("error") == "invalid_json", (code, resp))
            code, resp = http_req("POST", "/api/screening/log",
                                  {"schemaVersion": "screen-forward-log-v1", "runId": "x", "records": []}, headers=o)
            check("schema-invalid envelope -> 400 invalid_payload", code == 400 and resp.get("error") == "invalid_payload", (code, resp))
            code, resp = http_req("POST", "/api/screening/log", envelope, headers={"Origin": hub_url, "Content-Type": "text/plain"})
            check("Content-Type text/plain -> 415", code == 415, (code, resp))
            code, resp = http_req("POST", "/api/screening/log", envelope, headers={"Origin": "http://evil.example"})
            check("foreign Origin -> 403", code == 403, (code, resp))
            big = b'{"x":"' + b"a" * 1100000 + b'"}'
            code, resp = http_req("POST", "/api/screening/log", big, headers={"Origin": hub_url, "Content-Type": "application/json"}, timeout=60)
            check("body > 1 MiB -> 413", code == 413, (code, str(resp)[:120]))
            code, _ = http_req("GET", "/api/screening/log")
            c1, _ = http_req("GET", "/screening_log.jsonl")
            c2, _ = http_req("GET", "/data/screening_log.jsonl")
            check("GET /api/screening/log and /screening_log.jsonl, /data/screening_log.jsonl -> 404 (log not web-exposed)",
                  code == 404 and c1 == 404 and c2 == 404, (code, c1, c2))
            check("all refused requests left the log file byte-identical", open(log_path, "rb").read() == file_before)

            # ---- 7. forward.py on the base-only log: no triggers -> no outcomes ----
            print("\n[7] forward.py on the base-only log (run-level denominator, zero triggers -> zero outcomes)", flush=True)
            now1 = int(time.time() * 1000)
            proc, fj = forward_cli(data_dir, now1)
            meta["forwardBaseOnly"] = {"exit": proc.returncode, "update": (fj or {}).get("update")}
            check("forward.py --json exit 0; base-only run (0 triggers) appends 0 outcomes; stats runs=1 triggers=0",
                  proc.returncode == 0 and fj is not None and fj["update"].get("appended") == 0
                  and fj["update"].get("changes") == 0 and fj["stats"].get("runs") == 1
                  and fj["stats"].get("triggers") == 0
                  and all(fj["stats"]["byHorizon"][h].get("pending") == 0 for h in ("T+1", "T+5", "T+10"))
                  and len(load_log_lines(log_path)) == 1, (proc.stderr[-300:], (fj or {}).get("update"),
                                                            (fj or {}).get("stats", {}).get("triggers")))

            # ---- 8. real-bars ready demo in a separate data dir ----
            print("\n[8] forward.py T+N ready on real bars (separate demo dir, real M15 bars from this run)", flush=True)
            db_path = os.path.join(data_dir, "bars.db")
            conn = sqlite3.connect("file:%s?mode=ro" % db_path.replace("\\", "/"), uri=True)
            order = [s for s in pool.get("instruments", []) if s["symbol"] == "SINA_AP2704"]
            cand = [s["symbol"] for s in order] + sorted(ex_of)[:50]
            demo = None
            for sym in cand:
                rows = conn.execute("SELECT time, close FROM bars WHERE source='sina' AND symbol=? AND tf='M15' ORDER BY time", (sym,)).fetchall()
                if len(rows) >= 30:
                    demo = (sym, rows)
                    break
            conn.close()
            check("real bars.db has a symbol with >= 30 M15 bars for the ready demo", demo is not None)
            if demo:
                sym, rows = demo
                j = len(rows) - 13          # 12 closed future bars after the trigger: T+1, T+5, T+10 all ready
                t_ms, trg_close = rows[j][0] * 1000, float(rows[j][1])
                fut = [(rows[j + k][0] * 1000, float(rows[j + k][1])) for k in (1, 5, 10)]
                last_ms = rows[-1][0] * 1000
                demo_dir = tempfile.mkdtemp(prefix="tradex-s6-demo-")
                shutil.copy2(db_path, os.path.join(demo_dir, "bars.db"))
                demo_run = json.loads(json.dumps(run_rec))
                demo_run.update({"runId": "real-data-demo-1", "loggedAt": now1, "exchanges": [ex_of[sym]], "poolActiveTotal": 1,
                                 "conditions": [{"field": "bar.close", "op": "gt", "value": 0}],
                                 "counts": {"total": 1, "processed": 1, "succeeded": 1, "skipped": 0, "failed": 0},
                                 "targetBars": [{"symbol": sym, "barsCount": len(rows), "firstBarTime": rows[0][0] * 1000,
                                                 "lastBarTime": last_ms, "barsHash": "0" * 63 + "1"}],
                                 "denominator": {"scanned": 1, "passed": 1, "pendingOutcomes": 1},
                                 "dataCutoff": last_ms, "startedAt": now1 - 1000, "endedAt": now1})
                demo_trg = {"schemaVersion": "screen-forward-log-v1", "kind": "trigger",
                            "triggerId": "real-data-demo-1:%s:bar.close:%d" % (sym, t_ms), "runId": "real-data-demo-1",
                            "loggedAt": now1, "symbol": sym, "code": sym.replace("SINA_", ""), "exchange": ex_of[sym],
                            "field": "bar.close", "condition": {"field": "bar.close", "op": "gt", "value": 0},
                            "matchedBar": {"time": t_ms, "close": trg_close}, "evaluatedBar": {"time": last_ms, "close": float(rows[-1][1])},
                            "triggerPrice": trg_close, "direction": "unknown", "directionRule": "event_direction_not_exported_v1",
                            "barsHash": "0" * 63 + "1"}
                with open(os.path.join(demo_dir, "screening_log.jsonl"), "w", encoding="utf-8") as f:
                    f.write(json.dumps(demo_run, ensure_ascii=False) + "\n" + json.dumps(demo_trg, ensure_ascii=False) + "\n")
                pth = subprocess.run([sys.executable, os.path.join(HUB, "screen", "forward.py"), "--data", demo_dir,
                                      "--now", str(now1), "--json"], capture_output=True, text=True, timeout=60)
                dj = json.loads(pth.stdout) if pth.returncode == 0 else None
                dl = load_log_lines(os.path.join(demo_dir, "screening_log.jsonl"))
                douts = {(o["horizon"]): o for o in dl if o.get("kind") == "outcome"}
                want = {}
                for k in (1, 5, 10):
                    pct = round((float(rows[j + k][1]) - trg_close) / trg_close * 100, 9)
                    want["T+%d" % k] = {"time": rows[j + k][0] * 1000, "close": float(rows[j + k][1]), "returnPct": pct}
                ok_demo = pth.returncode == 0 and len(douts) == 3
                if ok_demo:
                    for h, w in want.items():
                        o = douts.get(h) or {}
                        ok_demo = ok_demo and o.get("status") == "ready" and o.get("reason") is None \
                            and o.get("evaluatedAt") == w["time"] and o.get("bar") == {"time": w["time"], "close": w["close"]} \
                            and o.get("returnPct") == w["returnPct"]
                check("real-bars demo: T+1/T+5/T+10 all ready with evaluatedAt/bar/returnPct from actual SINA closes",
                      ok_demo, {"symbol": sym, "rows": len(rows), "outs": douts, "want": want})
                dbyh = (dj or {}).get("stats", {}).get("byHorizon", {})
                check("real-bars demo stats: each horizon ready=1, completed=1, avg=returnPct, winRate 1/0 by sign",
                      all(dbyh.get(h, {}).get("ready") == 1 and dbyh[h].get("completed") == 1
                          and dbyh[h].get("avgReturnPct") == want[h]["returnPct"]
                          and dbyh[h].get("winRate") == (1.0 if want[h]["returnPct"] > 0 else 0.0)
                          for h in want), dbyh)
                meta["readyDemo"] = {"symbol": sym, "bars": len(rows), "trigger": {"time": t_ms, "close": trg_close},
                                     "outcomes": douts, "stats": (dj or {}).get("stats", {}).get("byHorizon")}
                shutil.rmtree(demo_dir, ignore_errors=True)

                # same real bars: trigger at the last closed bar -> pending at the real clock, then unavailable after expiry
                pend_dir = tempfile.mkdtemp(prefix="tradex-s6-pending-")
                shutil.copy2(db_path, os.path.join(pend_dir, "bars.db"))
                last_t, last_c = rows[-1][0] * 1000, float(rows[-1][1])
                pend_run = json.loads(json.dumps(demo_run))
                pend_run.update({"runId": "real-data-pending-1", "loggedAt": now1, "denominator": {"scanned": 1, "passed": 1, "pendingOutcomes": 1}})
                pend_trg = json.loads(json.dumps(demo_trg))
                pend_trg.update({"triggerId": "real-data-pending-1:%s:bar.close:%d" % (sym, last_t), "runId": "real-data-pending-1",
                                 "matchedBar": {"time": last_t, "close": last_c}, "evaluatedBar": {"time": last_t, "close": last_c},
                                 "triggerPrice": last_c})
                with open(os.path.join(pend_dir, "screening_log.jsonl"), "w", encoding="utf-8") as f:
                    f.write(json.dumps(pend_run, ensure_ascii=False) + "\n" + json.dumps(pend_trg, ensure_ascii=False) + "\n")
                p1 = subprocess.run([sys.executable, os.path.join(HUB, "screen", "forward.py"), "--data", pend_dir,
                                     "--now", str(now1), "--json"], capture_output=True, text=True, timeout=60)
                pj1 = json.loads(p1.stdout) if p1.returncode == 0 else None
                pl1 = [o for o in load_log_lines(os.path.join(pend_dir, "screening_log.jsonl")) if o.get("kind") == "outcome"]
                pb1 = (pj1 or {}).get("stats", {}).get("byHorizon", {})
                check("real last-bar trigger at the real clock: T+1/T+5/T+10 pending, completed 0, avg/winRate None, pending not counted",
                      p1.returncode == 0 and len(pl1) == 3
                      and all(o["status"] == "pending" and o["reason"] == "insufficient_future_closed_bars"
                              and o["evaluatedAt"] is None and o["bar"] is None and o["returnPct"] is None for o in pl1)
                      and all(pb1.get(h, {}).get("pending") == 1 and pb1[h].get("completed") == 0
                              and pb1[h].get("avgReturnPct") is None and pb1[h].get("winRate") is None
                              for h in ("T+1", "T+5", "T+10")), (pl1[:1], pb1))
                future_ms = int(datetime(2027, 6, 1, tzinfo=timezone(timedelta(hours=8))).timestamp() * 1000)
                p2 = subprocess.run([sys.executable, os.path.join(HUB, "screen", "forward.py"), "--data", pend_dir,
                                     "--now", str(future_ms), "--json"], capture_output=True, text=True, timeout=60)
                pj2 = json.loads(p2.stdout) if p2.returncode == 0 else None
                pl2 = load_log_lines(os.path.join(pend_dir, "screening_log.jsonl"))
                latest = {(o["triggerId"], o["horizon"]): o for o in pl2 if o.get("kind") == "outcome"}
                pb2 = (pj2 or {}).get("stats", {}).get("byHorizon", {})
                check("after contract expiry (future clock): %s pending -> unavailable contract_expired_before_horizon, still not in avg/winRate" % sym,
                      p2.returncode == 0 and len(latest) == 3
                      and all(o["status"] == "unavailable" and o["reason"] == "contract_expired_before_horizon"
                              and o["evaluatedAt"] is None and o["bar"] is None and o["returnPct"] is None for o in latest.values())
                      and all(pb2.get(h, {}).get("unavailable") == 1 and pb2[h].get("completed") == 0
                              and pb2[h].get("avgReturnPct") is None and pb2[h].get("winRate") is None
                              for h in ("T+1", "T+5", "T+10")), (list(latest.values())[:1], pb2))
                meta["pendingDemo"] = {"symbol": sym, "trigger": {"time": last_t, "close": last_c},
                                       "realClock": (pj1 or {}).get("stats", {}).get("byHorizon"),
                                       "afterExpiry": (pj2 or {}).get("stats", {}).get("byHorizon")}
                shutil.rmtree(pend_dir, ignore_errors=True)

            # ---- 9. script field run on SHFE only + overlay ----
            print("\n[9] script field run (breaker-fvg, real own-scripts + real Pine worker) on SHFE only + overlay", flush=True)
            sub_ex = min(pool_exchanges, key=lambda e: sum(1 for v in ex_of.values() if v == e))
            n_sub = sum(1 for v in ex_of.values() if v == sub_ex)
            for e in pool_exchanges:
                if e != sub_ex:
                    await s.eval("document.querySelector('#scrExList input[data-ex=\"%s\"]').click(); true" % e)
                    await asyncio.sleep(0.12)
            await asyncio.sleep(0.25)
            p = await page(s)
            sel_ex = [e["ex"] for e in p["ex"] if e["checked"]]
            check("exchange filter: only %s selected (%d targets)" % (sub_ex, n_sub),
                  sel_ex == [sub_ex] and p["targetCount"] == str(n_sub), (sel_ex, p["targetCount"]))
            await s.eval("__s5.setTf('M15'); __s5.setLookback(600); __s5.cond('A', 'script:breaker-fvg#SIG_UNI_FORM'); true")
            await asyncio.sleep(0.3)
            await s.eval("__s5.val('A', 'within', '600'); true")
            await asyncio.sleep(0.2)
            cr = json.loads(await s.eval("JSON.stringify(__s5.condRow('A'))"))
            p = await page(s)
            check("script config: A breaker-fvg is_true within 600 over 600 M15 bars, start enabled",
                  cr["field"] == "script:breaker-fvg#SIG_UNI_FORM" and cr["within"] == "600"
                  and p["lookback"] == "600" and p["startDisabled"] is False and p["cfgErrHidden"] is True,
                  (cr["field"], cr["within"], p["lookback"], p["cfgErrText"]))
            t_run = time.time()
            await s.eval("__s5.click('#scrStart'); true")
            st = await until_state(s, lambda x: bool(x["runId"]) and x["runId"] != run1 and x["terminalKind"] == "done"
                                   and not x["running"] and x["log"] is not None and x["log"].get("status") == "ok", 300, "real script run done")
            run2 = st["runId"]
            run2_dt = time.time() - t_run
            await asyncio.sleep(0.3)
            p = await page(s)
            info("script run %s took %.1fs counts=%s" % (run2, run2_dt, st["counts"]))
            skipped_rows = [r["symbol"] for r in p["rows"] if r["state"] == "insufficient"]
            info("script run skipped (insufficient bars): %s" % skipped_rows)
            check("script run: all %d %s targets processed (succeeded+skipped=%d, failed 0), done, log ok, real worker created" % (n_sub, sub_ex, n_sub),
                  st["counts"]["total"] == n_sub and st["counts"]["processed"] == n_sub
                  and st["counts"]["succeeded"] + st["counts"]["skipped"] == n_sub and st["counts"]["failed"] == 0
                  and st["terminalKind"] == "done" and st["rows"] == n_sub
                  and st["log"]["status"] == "ok" and p["probe"]["created"] >= 1,
                  (st["counts"], st["terminalKind"], st["statusKind"], p["probe"], st["log"]))
            lines3 = load_log_lines(log_path)
            # find the run2 run record and its triggers
            idx2 = next(i for i, r in enumerate(lines3) if r.get("kind") == "run" and r.get("runId") == run2)
            run2_rec = lines3[idx2]
            trg2 = [t for t in lines3 if t.get("kind") == "trigger" and t.get("runId") == run2]
            check("script run record: exchanges [%s], conditions is_true within 600, scriptConfig fixed parameters, counts %d" % (sub_ex, n_sub),
                  run2_rec.get("exchanges") == [sub_ex] and run2_rec.get("poolActiveTotal") == n_pool
                  and run2_rec.get("conditions") == [{"field": "script:breaker-fvg#SIG_UNI_FORM", "op": "is_true", "within": 600}]
                  and run2_rec.get("scriptConfigs") == [{"scriptId": "breaker-fvg", "scriptHash": EXPECTED_SHASH,
                                                         "parameters": EXPECTED_PARAMS, "parametersHash": EXPECTED_PHASH}]
                  and run2_rec.get("counts", {}).get("total") == n_sub and run2_rec.get("denominator", {}).get("scanned") == n_sub
                  and run2_rec.get("denominator", {}).get("pendingOutcomes") == len(trg2),
                  {k: run2_rec.get(k) for k in ("exchanges", "conditions", "scriptConfigs", "denominator")})
            matched_rows = [r for r in p["rows"] if r["state"] == "matched"]
            check("script run triggers match matched rows; every trigger direction unknown + barsHash 64 hex + event field",
                  len(trg2) >= len(matched_rows) and all(t.get("field") == "script:breaker-fvg#SIG_UNI_FORM"
                                                          and t.get("direction") == "unknown"
                                                          and t.get("directionRule") == "event_direction_not_exported_v1"
                                                          and len(t.get("barsHash", "")) == 64 for t in trg2)
                  and sorted({t["symbol"] for t in trg2}) == sorted(r["symbol"] for r in matched_rows),
                  (len(trg2), len(matched_rows)))
            meta["scriptRun"] = {"runId": run2, "seconds": round(run2_dt, 2), "exchanges": [sub_ex], "targets": n_sub,
                                 "counts": st["counts"], "matchedRows": len(matched_rows), "triggers": len(trg2),
                                 "scriptConfigs": run2_rec.get("scriptConfigs")}
            await snap(s, "03_live_script_run.png")

            if matched_rows:
                sym_click = matched_rows[0]["symbol"]
                await s.eval("window.__posts = []; true")
                await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"%s\"]').click(); true" % sym_click)
                stl = await until_state(s, lambda x: x["link"]["status"] in ("overlay_ok", "overlay_error")
                                        and x["link"]["symbol"] == sym_click and not x.get("overlayPending"), 30, "real overlay")
                await asyncio.sleep(0.3)
                p = await page(s)
                adds = [x for x in p["posts"] if x["cmd"] == "pine:add" and (x["key"] or "").startswith("screen-overlay-")]
                link = stl["link"]
                mkt = json.loads(await s.eval("JSON.stringify(__s5.market())"))
                check("overlay on real hub: overlay_ok, pine:add key screen-overlay-<seq>, raw copy sha256 == expected, fixed parameters",
                      link["status"] == "overlay_ok" and link.get("overlayId") and len(adds) == 1
                      and adds[0]["key"] == "screen-overlay-%d" % link["seq"]
                      and hashlib.sha256((adds[0]["source"] or "").encode("utf-8")).hexdigest() == EXPECTED_SHASH
                      and adds[0]["inputs"] == EXPECTED_PARAMS and adds[0]["props"] == {},
                      (link.get("status"), link.get("error"), link.get("warning"), [(a["key"], a["inputs"]) for a in adds]))
                check("overlay on real hub: chart iframe switched to %s M15; INDS untouched; expected/actual hashes agree" % sym_click,
                      mkt["dr"] and mkt["dr"]["symbol"] == sym_click and mkt["dr"]["tf"] == "M15"
                      and p["inds"] == 0 and p["indsRaw"] in (None, "[]")
                      and link.get("expected", {}).get("scriptHash") == EXPECTED_SHASH
                      and link.get("actual", {}).get("scriptHash") == EXPECTED_SHASH
                      and link.get("warning") == "", (mkt["dr"], link))
                await snap(s, "04_live_overlay.png")
                # second click: replace the screening overlay only
                prev = link
                sym2 = matched_rows[1]["symbol"] if len(matched_rows) > 1 else sym_click
                await s.eval("window.__posts = []; true")
                await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"%s\"]').click(); true" % sym2)
                stl2 = await until_state(s, lambda x: x["link"]["seq"] > prev["seq"] and x["link"]["status"] == "overlay_ok"
                                         and x["link"]["overlayId"] != prev["overlayId"] and not x.get("overlayPending"), 30, "second overlay")
                await asyncio.sleep(0.3)
                p2 = await page(s)
                ids = [x["id"] for x in p2["frame"]["onChart"] if not x.get("native")]
                adds2 = [x for x in p2["posts"] if x["cmd"] == "pine:add" and (x["key"] or "").startswith("screen-overlay-")]
                check("overlay replace on real hub: new overlay id, old removed, exactly one screening overlay, INDS untouched",
                      stl2["link"]["overlayId"] and prev["overlayId"] not in ids and ids == [stl2["link"]["overlayId"]]
                      and len(adds2) == 1 and p2["inds"] == 0, (ids, prev["overlayId"], stl2["link"].get("overlayId"), len(adds2)))
                meta["overlay"] = {"symbol": sym_click, "secondSymbol": sym2, "expectedSha256": EXPECTED_SHASH,
                                   "overlayId": stl2["link"]["overlayId"]}
            else:
                info("script run produced no matched row; overlay click covered by screening_ui.py")
                meta["overlay"] = None

            # ---- 10. panel switch + close on the real hub ----
            print("\n[10] panel switch and final close on the real hub", flush=True)
            await s.eval("document.querySelector('#rail button[data-panel=settings]').click(); true")
            await until_state(s, lambda x: (not x["open"]) and x["engineState"] == "idle", 12, "closed after settings")
            await asyncio.sleep(0.4)
            d = json.loads(await s.eval(
                "JSON.stringify({hidden: document.getElementById('dock').hidden, dockClass: document.getElementById('dock').className,"
                " dockText: document.getElementById('dock').innerText, hasScrPanel: !!document.getElementById('scrPanel'),"
                " panelOn: Array.from(document.querySelectorAll('#rail button.on')).map(b => b.dataset.panel)})"))
            pa = await page(s)
            check("panel switch: settings content stays in dock, #scrPanel gone, drawer closed, engine idle, no live worker",
                  d["hidden"] is False and "settings" in d["dockText"].lower() and not d["hasScrPanel"]
                  and d["panelOn"] == ["settings"] and "screen" not in d["dockClass"].split()
                  and pa["probe"]["live"] == 0, (d["hidden"], d["hasScrPanel"], d["panelOn"], pa["probe"]))
            await s.eval("document.getElementById('railScreen').click(); true")
            st3 = await until_state(s, lambda x: x["open"] and x["engineState"] == "ready" and x["pool"] is not None, 40, "reopen after settings")
            await asyncio.sleep(0.3)
            p3 = await page(s)
            check("reopen screening from settings: drawer open, real pool reloaded (listed_month count N), panel visible",
                  p3["hasPanel"] and p3["dockHidden"] is False and "screen" in p3["dockClass"].split()
                  and st3["pool"]["contractType"] == "listed_month" and st3["pool"]["count"] == n_pool, (st3["pool"], p3["hasPanel"]))
            await s.eval("document.getElementById('railScreen').click(); true")
            st4 = await until_state(s, lambda x: (not x["open"]) and x["engineState"] == "idle", 12, "final close")
            await asyncio.sleep(0.5)
            p4 = await page(s)
            check("final close: drawer closed, dock hidden, #scrPanel removed, engine idle, zero live workers, chart alive",
                  (not p4["hasPanel"]) and p4["dockHidden"] and "screen" not in p4["dockClass"].split()
                  and st4["pool"] is None and p4["probe"]["live"] == 0 and p4["frame"]["dataRange"] is not None,
                  (st4["engineState"], p4["hasPanel"], p4["probe"]))

            # ---- 11. forward.py after the script run: real mixed ready/pending ----
            print("\n[11] forward.py after the script run (real mixed ready/pending outcomes)", flush=True)
            now2 = int(time.time() * 1000)
            proc3, fj3 = forward_cli(data_dir, now2)
            meta["forwardAfterScript"] = {"exit": proc3.returncode, "now": now2, "stats": (fj3 or {}).get("stats")}
            check("forward.py after script run exit 0; stats runs=2, triggers=script triggers (base run had none)",
                  proc3.returncode == 0 and fj3 is not None and fj3["stats"].get("runs") == 2
                  and fj3["stats"].get("triggers") == len(trg2) and len(trg2) > 0,
                  (proc3.stderr[-300:], (fj3 or {}).get("stats", {}).get("runs"),
                   (fj3 or {}).get("stats", {}).get("triggers"), len(trg2)))
            lines4 = load_log_lines(log_path)
            # fold outcomes (latest per (triggerId, horizon))
            folded = {}
            for r in lines4:
                if r.get("kind") == "outcome":
                    folded[(r["triggerId"], r["horizon"])] = r
            byh3 = fj3["stats"]["byHorizon"]
            check("stats consistency: ready+pending+unavailable == total triggers for every horizon; completed == ready",
                  all(byh3[h]["ready"] + byh3[h]["pending"] + byh3[h]["unavailable"] == len(trg2)
                      and byh3[h]["completed"] == byh3[h]["ready"] for h in ("T+1", "T+5", "T+10")), byh3)
            # recompute every script trigger's expected outcome from the same rules (closed future bars in bars.db, contract expiry)
            conn = sqlite3.connect("file:%s?mode=ro" % db_path.replace("\\", "/"), uri=True)
            ok_script = True
            bad_script = None
            for t in trg2:
                rows = conn.execute("SELECT time, close FROM bars WHERE source='sina' AND symbol=? AND tf='M15' AND time*1000 > ?"
                                    " ORDER BY time ASC", (t["symbol"], t["matchedBar"]["time"])).fetchall()
                price = float(t["triggerPrice"])
                for n, h in ((1, "T+1"), (5, "T+5"), (10, "T+10")):
                    o = folded.get((t["triggerId"], h))
                    if o is None:
                        ok_script, bad_script = False, ("missing", t["triggerId"], h)
                        break
                    # only bars closed at now2 are usable (M15: time <= now2)
                    avail = [(tm, float(c)) for tm, c in rows if tm * 1000 <= now2]
                    if len(avail) >= n:
                        tm, cl = avail[n - 1]
                        exp = {"status": "ready", "evaluatedAt": tm * 1000, "bar": {"time": tm * 1000, "close": cl},
                               "returnPct": round((cl - price) / price * 100, 9), "reason": None}
                    else:
                        exp = {"status": "pending", "evaluatedAt": None, "bar": None, "returnPct": None,
                               "reason": "insufficient_future_closed_bars"}
                    got = {k: o.get(k) for k in exp}
                    if got != exp:
                        ok_script, bad_script = False, {"trigger": t["triggerId"], "h": h, "got": got, "exp": exp}
                        break
                if not ok_script:
                    break
            conn.close()
            check("every script-run trigger outcome matches an independent recomputation from the real bars.db (ready or pending)",
                  ok_script, bad_script)
            check("pending outcomes never contribute to avg/winRate: avg equals mean of ready returns only",
                  all((byh3[h]["avgReturnPct"] is None) == (byh3[h]["ready"] == 0) for h in ("T+1", "T+5", "T+10"))
                  and all(abs(byh3[h]["avgReturnPct"] - round(
                      sum(o["returnPct"] for (tid, hh), o in folded.items() if hh == h and o["status"] == "ready")
                      / byh3[h]["ready"], 9)) < 1e-9 for h in ("T+1", "T+5", "T+10") if byh3[h]["ready"] > 0),
                  {h: (byh3[h]["avgReturnPct"], byh3[h]["ready"], byh3[h]["pending"]) for h in ("T+1", "T+5", "T+10")})
            info("after script run: T+1 %s / T+5 %s / T+10 %s" % tuple(
                {k: byh3[h][k] for k in ("ready", "pending", "unavailable")} for h in ("T+1", "T+5", "T+10")))
            with open(os.path.join(OUTDIR, "forward_after_script.json"), "w", encoding="utf-8") as f:
                json.dump({"update": fj3["update"], "stats": fj3["stats"]}, f, ensure_ascii=False, indent=1)

            # real hub backend log ring: the screening log route logs stored / duplicate lines
            code_ring, logring = http_req("GET", "/api/logs?since=0", timeout=20)
            ring = logring.get("lines", []) if isinstance(logring, dict) else []
            sl_lines = [r.get("msg") for r in ring if "screening log:" in (r.get("msg") or "")]
            meta["hubLogScreening"] = sl_lines[:12]
            check("real hub /api/logs ring: screening log stored (run1, run2) + duplicate entries logged",
                  code_ring == 200
                  and any(("screening log: run %s stored" % run1) in m for m in sl_lines)
                  and any(("screening log: run %s stored" % run2) in m for m in sl_lines)
                  and any(("screening log: run %s duplicate" % run1) in m for m in sl_lines), sl_lines[:8])

            excs = s.exceptions()
            check("no uncaught JS exception in the real page during the whole live run", len(excs) == 0, excs[:3])
            try:
                await s.call("Page.close")
            except Exception:
                pass

        # copy evidence out of the temp data dir
        shutil.copy2(log_path, os.path.join(OUTDIR, "screening_log_real_e2e.jsonl"))
        sample = {"note": "real run records (run-level logs) + first triggers + first outcomes from the isolated live hub run",
                  "runs": [r for r in lines4 if r.get("kind") == "run"],
                  "triggers": [r for r in lines4 if r.get("kind") == "trigger"][:3],
                  "outcomes": [r for r in lines4 if r.get("kind") == "outcome"][:3]}
        with open(os.path.join(OUTDIR, "screening_log_real_sample.json"), "w", encoding="utf-8") as f:
            json.dump(sample, f, ensure_ascii=False, indent=1)
        meta["logFile"] = {"path": log_path, "lines": len(lines4)}
    except Exception as e:
        check("live harness completed without exception", False, repr(e))
        import traceback
        traceback.print_exc()
    finally:
        for p in (chrome, hub):
            if p and p.poll() is None:
                try:
                    p.terminate()
                    p.wait(timeout=8)
                except Exception:
                    try:
                        p.kill()
                    except Exception:
                        pass
        try:
            chrome_log.close()
        except Exception:
            pass
        try:
            hub_log.close()
        except Exception:
            pass
        shutil.rmtree(profile, ignore_errors=True)

    # ---- 12. external data untouched ----
    ext_after = {"repo_data": dir_sig(repo_data), "runtime_data": dir_sig(runtime_data)}
    print("\n[12] isolation: repo data/ and user runtime-data unchanged", flush=True)
    check("repo data/ and runtime-data/ top-level signatures unchanged after the live run",
          ext_before == ext_after, {"before": ext_before, "after": ext_after})
    try:
        hub_txt = open(hub_log_path, encoding="utf-8", errors="replace").read()
    except Exception:
        hub_txt = ""
    check("hub stdout has no Python traceback (no server error during the live run)",
          "Traceback (most recent call last)" not in hub_txt, hub_txt[-400:])
    shutil.rmtree(data_dir, ignore_errors=True)

    fails = [r for r in RESULTS if not r["ok"]]
    report = {"ok": len(fails) == 0, "total": len(RESULTS), "failed": len(fails), "results": RESULTS,
              "meta": meta, "finishedAt": datetime.now(timezone.utc).isoformat()}
    with open(os.path.join(OUTDIR, "s6_live_e2e_report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=1)
    print("\n%d checks, %d failed -> %s" % (len(RESULTS), len(fails), os.path.join(OUTDIR, "s6_live_e2e_report.json")), flush=True)
    if fails:
        print("failed: " + "; ".join(r["name"] for r in fails), flush=True)
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
