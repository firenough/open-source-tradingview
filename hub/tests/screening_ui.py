"""v1 LEGACY S5 screening UI browser test — kept for historical reference only.

The shipped v1.1 panel (Unicorn signals, OR, result filter, default-on entry) is covered by
`screening_ui_unicorn.py`, which replaced this file in check_release.py. This legacy file still
asserts the retired base-field/draft/breaker-fvg UI and is expected to fail against v1.1 code.

--- original v1 description ---
S5 screening drawer UI + chart linkage, in a real headless browser (CDP, no Playwright).

Isolated: this test starts its own static+API mock server on a free localhost port and its own headless Chrome
profile on a free CDP port. It never touches the user's hub (8770), Chrome debug port (9222), runtime-data,
layouts or my-pine files (the script copy is read only).

Covers docs/screening/S5_ui_api.md and plan v1.4 section 2:
  * feature flag off: no rail entry, no screen/*.js or ui.css, top VelaLab undefined, no worker, no pool /
    screening bars / log / root vela.bundle.js requests;
  * flag on: bundle + pool only when the drawer opens; runtime (ScreenExecutor/BrowserWorker) created on open,
    disposed on close (and closing mid-run cancels);
  * fields (11 base draft thresholds never prefilled + 4 confirmed breaker-fvg columns only M15), ops, within,
    panel timeframe (M15 default, remembered, only 9 open periods), exchanges (six with counts / all /
    indeterminate / zero / none), lookback, validation errors;
  * start / cancel / rerun, progress counts, done / all_failed / partial failure / insufficient all+partial /
    no match / no targets / cancelled; result table, sorting, CSV; stale on panel config change (never auto
    rerun) and NOT stale on chart timeframe/symbol change;
  * forward log status ok / failed / skipped / pending;
  * row click -> chart switch to snapshot timeframe + row symbol; base fields never add a script overlay;
    script fields add the fixed-parameter raw-copy overlay through pine:add (sha256 + parametersHash checked),
    repeated clicks replace only the screening overlay and keep user indicators; overlay mismatch warning,
    missing copy, chart rejection and 15 s no-reply timeout are never shown as success; overlay removed with
    the drawer;
  * main-continuous fallback pool: 409 -> offer -> explicit confirm checkbox -> start.

Run: .venv/Scripts/python.exe hub/tests/screening_ui.py   (self-contained; writes evidence to .verify-1221/s5/)
"""
import asyncio
import base64
import csv
import hashlib
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import websockets

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
REPO = os.path.dirname(HUB)
ROOT = os.path.dirname(REPO)
OUTDIR = os.path.join(ROOT, ".verify-1221", "s5")
MY_PINE = os.path.realpath(os.path.join(REPO, "..", "my-pine"))
SCRIPT_PATH = os.path.join(MY_PINE, "screen", "unicorn-breaker-block.pine")
SCRIPT_SOURCE = open(SCRIPT_PATH, encoding="utf-8").read()
SCRIPT_SHA = hashlib.sha256(SCRIPT_SOURCE.encode("utf-8")).hexdigest()
FIXTURE_BARS = json.load(open(os.path.join(HERE, "fixtures", "screening", "s3", "bars.json"), encoding="utf-8"))["bars"]
FIELDS_DOC = json.load(open(os.path.join(REPO, "docs", "screening", "fields.json"), encoding="utf-8"))
BRK_FIELD = next(f for f in FIELDS_DOC["fields"] if f["fieldId"] == "script:breaker-fvg#SIG_UNI_FORM")
EXPECTED_SHASH = BRK_FIELD["scriptHash"]
EXPECTED_PARAMS = BRK_FIELD["parameters"]
EXPECTED_PHASH = BRK_FIELD["parametersHash"]
CHROME = os.environ.get("CHROME") or r"C:/Program Files/Google/Chrome/Application/chrome.exe"

PERIODS = ["M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1", "MO1"]
PERIOD_DEPTH = {"M1": 1023, "M5": 1023, "M15": 1023, "M30": 1023, "H1": 1023, "H4": 512, "D1": 189, "W1": 40, "MO1": 10}
MOCK_POOL_VERSION = "sina-listed_month-mock-20261222T000000Z-margin-2026-12-18-v1"
MOCK_MAIN_VERSION = "sina-main_continuous-mock-20261222T000000Z-margin-2026-12-18-v1"
MOCK_ASOF = 1797834365000
MOCK_MARGIN = {"lots": 3, "maxMarginYuan": 20000, "rateBasis": "company",
               "marginSource": "国金期货《客户保证金基数表20261218》", "marginVersion": "2026-12-18-v1",
               "marginTableDate": "2026-12-18", "priceField": "trade"}

SPECS = [
    dict(symbol="SINA_AP2704", code="AP2704", name="苹果2704", exchange="CZCE", group="agriculture", mult=10, price=8000, scale=1.0),
    dict(symbol="SINA_AG2706", code="AG2706", name="白银2706", exchange="SHFE", group="precious_metals", mult=15, price=7600, scale=2.0),
    dict(symbol="SINA_AU2706", code="AU2706", name="黄金2706", exchange="SHFE", group="precious_metals", mult=1000, price=560, scale=1.5),
    dict(symbol="SINA_SC2704", code="SC2704", name="原油2704", exchange="INE", group="energy", mult=1000, price=540, scale=0.5),
    dict(symbol="SINA_M2705", code="M2705", name="豆粕2705", exchange="DCE", group="agriculture", mult=10, price=3100, scale=0.8),
]
MAIN_SPECS = [
    dict(symbol="SINA_AG0", code="AG0", name="白银连续", exchange="SHFE", group="precious_metals", mult=15, price=7600, scale=2.0),
    dict(symbol="SINA_AP0", code="AP0", name="苹果连续", exchange="CZCE", group="agriculture", mult=10, price=8000, scale=1.0),
]
SCALES = {s["symbol"]: s["scale"] for s in SPECS + MAIN_SPECS}


def build_instrument(spec):
    m3 = round(spec["price"] * spec["mult"] * 0.12 * 3, 2)
    return {
        "symbol": spec["symbol"], "code": spec["code"], "name": spec["name"], "exchange": spec["exchange"],
        "group": spec["group"], "assetClass": "commodity", "status": "active", "available": True, "liquidity": "normal",
        "periods": list(PERIODS), "periodDepth": dict(PERIOD_DEPTH), "minBars": 1, "contractMultiplier": spec["mult"],
        "marginRate": 0.12, "marginPerLot": round(spec["price"] * spec["mult"] * 0.12, 2), "margin3Lots": m3,
        "marginSource": MOCK_MARGIN["marginSource"], "marginVersion": MOCK_MARGIN["marginVersion"], "turnover": 123456.0,
    }


MONTH_INSTRUMENTS = [build_instrument(s) for s in SPECS]
MAIN_INSTRUMENTS = [build_instrument(s) for s in MAIN_SPECS]


def pool_listed():
    return {"source": "sina", "contractType": "listed_month", "fallbackReason": None, "poolVersion": MOCK_POOL_VERSION,
            "asOf": MOCK_ASOF, "marginPolicy": dict(MOCK_MARGIN), "instruments": [dict(x) for x in MONTH_INSTRUMENTS]}


def pool_main():
    return {"source": "sina", "contractType": "main_continuous", "fallbackReason": "month_list_unavailable",
            "poolVersion": MOCK_MAIN_VERSION, "asOf": MOCK_ASOF, "marginPolicy": dict(MOCK_MARGIN),
            "instruments": [dict(x) for x in MAIN_INSTRUMENTS]}


def scaled_bars(symbol, count=None):
    scale = SCALES.get(symbol, 1.0)
    out = []
    for b in FIXTURE_BARS[: count or len(FIXTURE_BARS)]:
        out.append({"time": b["time"] // 1000, "open": round(b["open"] * scale, 4), "high": round(b["high"] * scale, 4),
                    "low": round(b["low"] * scale, 4), "close": round(b["close"] * scale, 4), "volume": b["volume"]})
    return out


class MockState:
    def __init__(self):
        self.lock = threading.RLock()
        self.requests = []
        self.pool_mode = "months"          # months | 409_offer_fallback
        self.bars_mode = "ok"              # ok | fail_all | few_all
        self.bars_fail_symbols = set()
        self.bars_few_symbols = set()
        self.bars_delay_ms = 0
        self.bars_delay_symbols = {}
        self.log_mode = "ok"               # ok | fail
        self.own_mode = "real"             # real | missing | tampered | broken
        self.own_delay_ms = 0              # artificial delay for /api/own-scripts (double-click guard test)
        self.log_posts = []

    def add(self, method, path, q, body=None):
        with self.lock:
            self.requests.append({"method": method, "path": path, "query": q or {}, "body": body})

    def all_reqs(self):
        with self.lock:
            return [dict(r) for r in self.requests]

    def clear(self):
        with self.lock:
            self.requests = []


STATE = MockState()


def reqs(path=None, method=None):
    out = []
    for r in STATE.all_reqs():
        if path is not None and r["path"] != path:
            continue
        if method is not None and r["method"] != method:
            continue
        out.append(r)
    return out


def runner_bar_reqs():
    return [r for r in reqs("/api/bars") if str(r["query"].get("closed", "")) == "1"]


def own_scripts():
    mode = STATE.own_mode
    if mode == "missing":
        return {"dir": MY_PINE, "scripts": []}
    src = SCRIPT_SOURCE
    if mode == "tampered":
        src = SCRIPT_SOURCE + "\n// S5 test: tampered copy (hash differs from the confirmed catalog)\n"
    elif mode == "broken":
        src = '//@version=6\nindicator("Broken S5")\nplot(close +\n'
    return {"dir": MY_PINE, "scripts": [{"id": "screen/unicorn-breaker-block", "name": "unicorn-breaker-block",
                                         "group": "screen", "source": src, "pine": "unicorn-breaker-block.pine",
                                         "mtime": 1797834000000, "updated": 1797834000000}]}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _file(self, path):
        if not os.path.isfile(path):
            return self._json({"error": "not found"}, 404)
        data = open(path, "rb").read()
        ext = os.path.splitext(path)[1].lower()
        ctype = {".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
                 ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
                 ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon"}.get(ext, "application/octet-stream")
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _api_get(self, path, q):
        if path == "/api/instruments":
            insts = []
            for s in SPECS + MAIN_SPECS:
                insts.append({"key": s["code"], "name": s["name"], "group": s["group"], "cat": "commodity",
                              "brokers": {"sina": [{"ticker": s["symbol"], "label": ""}]}})
            return self._json({"brokers": [{"id": "sina", "name": "新浪期货", "short": "SINA"}],
                               "cats": [{"id": "commodity", "name": "Futures"}], "instruments": insts})
        if path == "/api/symbols":
            syms = [{"ticker": s["symbol"], "name": s["name"], "group": s["group"], "key": s["code"], "source": "sina"}
                    for s in SPECS + MAIN_SPECS]
            return self._json({"symbols": syms, "mt5": "off", "arm": "off", "deriv": 0, "bybit": 0, "ws_port": 9})
        if path == "/api/status":
            return self._json({"sina": {"ok": True, "msg": "mock"}})
        if path == "/api/logs":
            return self._json({"boot": "mock-boot", "problems": {}, "errors_15m": 0, "lines": [], "last": 0})
        if path == "/api/bars":
            sym = q.get("symbol", "")
            if sym.startswith("lab:"):
                sym = sym[4:]
            if sym.startswith("SINA_") or sym in SCALES or sym in ("frxXAUUSD", "XAUUSD"):
                pass
            if str(q.get("closed", "")) == "1":
                with STATE.lock:
                    fail = STATE.bars_mode == "fail_all" or sym in STATE.bars_fail_symbols
                    few = STATE.bars_mode == "few_all" or sym in STATE.bars_few_symbols
                    delay = STATE.bars_delay_symbols.get(sym, STATE.bars_delay_ms)
                if delay:
                    time.sleep(delay / 1000.0)
                if fail:
                    return self._json({"error": "mock bars failure " + sym}, 500)
                return self._json(scaled_bars(sym, 10 if few else None))
            return self._json(scaled_bars(sym))
        if path == "/api/own-scripts":
            if STATE.own_delay_ms:
                time.sleep(STATE.own_delay_ms / 1000.0)
            return self._json(own_scripts())
        if path == "/api/screening/pool":
            ct = q.get("contractType")
            mode = STATE.pool_mode
            if ct == "main_continuous":
                if mode == "409_offer_fallback":
                    return self._json(pool_main())
                return self._json(pool_main())
            if mode == "409_offer_fallback":
                return self._json({"error": "month listing unavailable (mock pool_unavailable)"}, 409)
            return self._json(pool_listed())
        if path.startswith("/api/screening"):
            return self._json({"error": "not found"}, 404)
        return self._json({"ok": True})

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        path = u.path
        q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
        STATE.add("GET", path, q)
        if path == "/favicon.ico":
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if path.startswith("/api/"):
            return self._api_get(path, q)
        if path == "/vela.bundle.js":
            return self._file(os.path.join(HUB, "vela.bundle.js"))
        if path.startswith("/hub/"):
            rel = path[5:]
            target = os.path.realpath(os.path.join(HUB, rel))
            if not (target == os.path.realpath(HUB) or target.startswith(os.path.realpath(HUB) + os.sep)):
                return self._json({"error": "forbidden"}, 403)
            return self._file(target)
        return self._json({"error": "not found: " + path}, 404)

    def do_POST(self):
        u = urllib.parse.urlsplit(self.path)
        path = u.path
        q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n).decode("utf-8", "replace") if n else ""
        try:
            body = json.loads(raw) if raw else None
        except ValueError:
            body = raw
        STATE.add("POST", path, q, body)
        if path == "/api/screening/log":
            if STATE.log_mode == "fail":
                return self._json({"error": "mock forward log failure"}, 500)
            return self._json({"ok": True, "id": "mock-log-entry"})
        return self._json({"ok": True})


httpd = None


class QuietServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        pass


def free_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


# ---- CDP session ------------------------------------------------------------------------------------------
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
            txt = (d.get("exception") or {}).get("description") or d.get("text") or ""
            url = (d.get("url") or "")
            out.append({"text": txt[:400], "url": url, "line": d.get("lineNumber")})
        return out


RESULTS = []


def check(name, cond, detail=""):
    ok = bool(cond)
    RESULTS.append({"name": name, "ok": ok, "detail": ("" if ok else str(detail)[:600])})
    print(("  ok   " if ok else "  FAIL ") + name + ("" if ok else "  [" + str(detail)[:500] + "]"), flush=True)
    return ok


def info(text):
    print("  ..   " + str(text), flush=True)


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
        poolBox: q("#scrPoolBox") ? q("#scrPoolBox").innerHTML : "", poolText: q("#scrPoolBox") ? q("#scrPoolBox").textContent : "",
        poolErrCode: q("#scrPoolBox .scr-poolerr") ? q("#scrPoolBox .scr-poolerr").dataset.code : null,
        fallbackBox: q(".scr-fallback") ? { text: q(".scr-fallback").textContent, ds: Object.assign({}, q(".scr-fallback").dataset) } : null,
        confirmFallback: q("#scrConfirmFallback") ? q("#scrConfirmFallback").checked : null,
        hasFallbackBtn: !!q("#scrUseFallback"), hasRetryPoolBtn: !!q("#scrRetryPool"),
        notice: q("#scrNotice") ? q("#scrNotice").textContent : "",
        panelText: q("#scrPanel") ? q("#scrPanel").innerText : "",
        ex: [...document.querySelectorAll("#scrExList input[data-ex]")].map((cb) => ({ ex: cb.dataset.ex, checked: cb.checked })),
        exAll: q("#scrExAll") ? { checked: q("#scrExAll").checked, indeterminate: q("#scrExAll").indeterminate } : null,
        exAllState: q("#scrExAllState") ? q("#scrExAllState").textContent : null,
        exSummary: q("#scrExSummary") ? q("#scrExSummary").textContent : null,
        exZero: [...document.querySelectorAll("#scrExList .scr-exrow.zero")].map((r) => r.querySelector("input").dataset.ex),
        exCounts: Object.fromEntries([...document.querySelectorAll("#scrExList .scr-exrow")].map((r) => [r.querySelector("input").dataset.ex, (r.querySelector(".cnt") || {}).textContent || ""])),
        targetCount: q("#scrTargetCount") ? q("#scrTargetCount").dataset.targets : null,
        targetText: q("#scrTargetCount") ? q("#scrTargetCount").textContent : null,
        startDisabled: q("#scrStart") ? q("#scrStart").disabled : null, cancelDisabled: q("#scrCancel") ? q("#scrCancel").disabled : null,
        rerunDisabled: q("#scrRerun") ? q("#scrRerun").disabled : null, csvDisabled: q("#scrCsv") ? q("#scrCsv").disabled : null,
        cfgErrHidden: q("#scrConfigErr") ? q("#scrConfigErr").hidden : null, cfgErrText: q("#scrConfigErr") ? q("#scrConfigErr").textContent : "",
        progress: q("#scrProgress") ? { text: q("#scrProgress").textContent, ds: Object.assign({}, q("#scrProgress").dataset) } : null,
        status: q("#scrStatusMsg") ? { ds: Object.assign({}, q("#scrStatusMsg").dataset), text: q("#scrStatusMsg").textContent, hidden: q("#scrStatusMsg").hidden } : null,
        stale: q("#scrStale") ? { hidden: q("#scrStale").hidden, ds: Object.assign({}, q("#scrStale").dataset), text: q("#scrStale").textContent, hasBtn: !!q("#scrStaleRerun"), btnDisabled: q("#scrStaleRerun") ? q("#scrStaleRerun").disabled : null } : null,
        log: q("#scrLog") ? { ds: Object.assign({}, q("#scrLog").dataset), text: q("#scrLog").textContent } : null,
        link: q("#scrLink") ? { hidden: q("#scrLink").hidden, ds: Object.assign({}, q("#scrLink").dataset), text: q("#scrLink").textContent,
          warn: [...document.querySelectorAll("#scrLink .warn")].map((x) => x.textContent).join(" | "),
          err: [...document.querySelectorAll("#scrLink .err")].map((x) => x.textContent).join(" | ") } : null,
        issues: [...document.querySelectorAll("#scrIssues .it")].map((x) => ({ symbol: x.dataset.symbol, kind: x.dataset.kind, text: x.textContent })),
        csvStatus: q("#scrCsvStatus") ? q("#scrCsvStatus").textContent : null,
        emptyRow: q("#scrTbody .scr-emptyrow") ? q("#scrTbody .scr-emptyrow").textContent : null,
        frame: fr, inds: (typeof INDS !== "undefined") ? INDS.length : null, indsRaw: localStorage.getItem("chartHubIndicators"),
        rows: this.rows(),
        tfStore: localStorage.getItem("chartHubScreenTf"),
        posts: (window.__posts || []).map((p) => ({ cmd: p.cmd, key: p.key, symbol: p.symbol, tf: p.tf, id: p.id, drop: !!p.drop,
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
        dr: dr ? { symbol: dr.symbol, tf: dr.tf, bars: dr.bars } : null,
        labDefaultSymbol: w ? w.LabDefaultSymbol : null, labDefaultTF: w ? w.LabDefaultTF : null };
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
      if (window.__dropPineAdd && m && m.cmd === "pine:add") rec.drop = true;
      window.__posts.push(rec);
    } catch (_) {}
    if (window.__dropPineAdd && m && m.cmd === "pine:add") return;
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


def log_posts():
    return reqs("/api/screening/log", method="POST")


async def start_new_run(s, pred, timeout=90, desc="", selector="#scrStart"):
    prev = (await state(s))["runId"]
    await s.eval("__s5.click('%s'); true" % selector)
    return await until_state(s, lambda x: x["runId"] != prev and pred(x), timeout, desc)


# ---- the test ----------------------------------------------------------------------------------------------
async def section_off(s, hub_url):
    print("\n[0] feature flag OFF: no entry, no modules, no side effects", flush=True)
    STATE.clear()
    await goto(s, hub_url + "/hub/hub.html")
    await s.eval(HELPERS_JS)
    await asyncio.sleep(1.8)
    p = await s.eval("JSON.stringify({ui: typeof ScreenUI, vela: typeof VelaLab, probe: window.__probe ? {c: window.__probe.workersCreated, l: window.__probe.liveWorkers ? window.__probe.liveWorkers.size : -1} : null,"
                     " rail: !!document.getElementById('railScreen'), css: !!document.querySelector('link[data-screen-ui]'),"
                     " modules: document.querySelectorAll('script[data-screen-module]').length,"
                     " panel: !!document.getElementById('scrPanel'), dockHidden: document.getElementById('dock').hidden,"
                     " ls: localStorage.getItem('chartHubScreen'), panelsScreen: !!(typeof PANELS !== 'undefined' && PANELS.screen)})")
    d = json.loads(p)
    check("off: ScreenUI not loaded", d["ui"] == "undefined", d)
    check("off: VelaLab not loaded in top window", d["vela"] == "undefined", d)
    check("off: no screening rail button", not d["rail"], d)
    check("off: no ui.css / no screen modules", (not d["css"]) and d["modules"] == 0, d)
    check("off: dock stays hidden, no #scrPanel, PANELS.screen absent", d["dockHidden"] and (not d["panel"]) and (not d["panelsScreen"]), d)
    check("off: no worker created", d["probe"] is not None and d["probe"]["c"] == 0 and d["probe"]["l"] == 0, d)
    check("off: chart iframe still loads the normal shell (frame ready)", True)
    check("off: no pool request", len(reqs("/api/screening/pool")) == 0, len(reqs("/api/screening/pool")))
    check("off: no screening bars request (closed=1)", len(runner_bar_reqs()) == 0, len(runner_bar_reqs()))
    check("off: no forward log request", len(reqs("/api/screening/log")) == 0)
    check("off: no root /vela.bundle.js request", len(reqs("/vela.bundle.js")) == 0,
          [r["path"] for r in reqs() if "bundle" in r["path"]])
    info("off requests: bars=%d, bundle-root=%d, bundle-frame=%d" % (
        len(reqs("/api/bars")), len(reqs("/vela.bundle.js")), len(reqs("/hub/vela.bundle.js"))))


async def section_open_and_layout(s, hub_url):
    print("\n[1] flag ON (?screen=1): modules + rail mounted, runtime only when drawer opens", flush=True)
    STATE.clear()
    await goto(s, hub_url + "/hub/hub.html?screen=1")
    await s.call("Runtime.enable")
    await until(s, "typeof ScreenUI === 'object' && !!document.getElementById('railScreen')")
    await asyncio.sleep(0.8)
    pre = await state(s)
    p = await page(s)
    check("on: ScreenUI mounted, rail button present", pre is not None and (await s.eval("!!document.querySelector('#railScreen[data-panel=screen]')")), pre)
    check("on: drawer closed initially, engine idle", pre["open"] is False and pre["engineState"] == "idle" and not p["hasPanel"], pre)
    check("on: no worker before any run/open", p["probe"] and p["probe"]["created"] == 0, p["probe"])
    check("on: no pool request before drawer opens", len(reqs("/api/screening/pool")) == 0)
    check("on: no root vela.bundle.js before drawer opens", len(reqs("/vela.bundle.js")) == 0,
          [r["path"] for r in reqs() if "bundle" in r["path"]])
    check("on: top VelaLab still undefined before drawer opens", (await s.eval("typeof VelaLab")) == "undefined")
    check("on: chart normal shell loaded bundle only inside iframe (relative path)",
          len(reqs("/hub/vela.bundle.js")) >= 1)
    check("on: flag persisted in localStorage", p["tfStore"] is None and (await s.eval("localStorage.getItem('chartHubScreen')")) == "1")

    print("\n[2] open drawer -> executor + runner + pool", flush=True)
    STATE.clear()
    await s.eval("document.getElementById('railScreen').click(); true")
    st = await until_state(s, lambda x: x["open"] and x["engineState"] == "ready" and x["pool"] is not None, 40, "open ready pool")
    await until(s, "typeof VelaLab !== 'undefined' && !!document.querySelector('#scrTf')")
    await asyncio.sleep(0.3)
    p = await page(s)
    check("open: state open/ready/pool months 5", st["pool"]["contractType"] == "listed_month" and st["pool"]["count"] == 5, st["pool"])
    check("open: dock visible with screen class and panel", (not p["dockHidden"]) and "screen" in p["dockClass"].split() and p["hasPanel"], p["dockClass"])
    check("open: exactly one root bundle request, pool request without contractType",
          len(reqs("/vela.bundle.js")) == 1 and len(reqs("/api/screening/pool")) == 1 and reqs("/api/screening/pool")[0]["query"] == {},
          [r["path"] for r in reqs()])
    check("open: top VelaLab now defined", (await s.eval("typeof VelaLab")) == "object")
    check("open: executor does not spawn a worker before run (lazy prepare)", p["probe"] and p["probe"]["created"] == 0, p["probe"])
    check("open: no screening bars/log request yet", len(runner_bar_reqs()) == 0 and len(reqs("/api/screening/log")) == 0)
    check("layout: panel tf default M15, exactly 9 open periods, lookback 600 (max 1023)",
          p["tf"] == "M15" and p["tfOpts"] == PERIODS and p["lookback"] == "600" and str(p["lookbackMax"]) == "1023", (p["tf"], p["tfOpts"], p["lookback"]))
    a = await s.eval("JSON.stringify(__s5.condRow('A'))")
    b = await s.eval("JSON.stringify(__s5.condRow('B'))")
    a = json.loads(a); b = json.loads(b)
    base_opts = [o for o in a["opts"] if o["group"].startswith("基础字段")]
    script_opts = [o for o in a["opts"] if "脚本字段" in o["group"]]
    check("fields: A select lists 11 draft base fields + 4 confirmed breaker-fvg columns (15, no empty)",
          len(base_opts) == 11 and len(script_opts) == 4 and len(a["opts"]) == 15 and all(o["value"] for o in a["opts"]), a["opts"])
    check("fields: base field label says 阈值草案 / 未确认, script label says 已确认（仅 M15）",
          all("阈值草案" in o["text"] for o in base_opts) and all("已确认" in o["text"] and "M15" in o["text"] for o in script_opts),
          (base_opts[:2], script_opts[:2]))
    check("fields: B select has empty option first (16 options)", len(b["opts"]) == 16 and b["opts"][0]["value"] == "", b["opts"][:2])
    check("draft: A starts on bar.close with EMPTY value (not prefilled with draft threshold 0)",
          a["field"] == "bar.close" and a["value"] == "" and "未确认，请填写" in (a["placeholder"] or ""), a)
    check("draft: badge says 草案阈值·未确认", a["badge"] == "草案阈值·未确认" and "scr-draft" in (a["badgeClass"] or ""), a)
    check("draft: hint shows minBars/nullSemantics + default 草案（未确认）",
          "minBars=1" in a["hint"] and "invalid_bars issue" in a["hint"] and "默认阈值草案（未确认）" in a["hint"] and "gt (>) 0" in a["hint"], a["hint"])
    check("B: disabled initially with 0 conditions and dim text", b["field"] == "" and "未启用 B" in b["body"] and "不短路" in b["body"], b["body"])
    check("notice: margin basis/source/version/lots/cap/no switch + limits + draft + period independence",
          all(x in p["notice"] for x in ["保证金口径", "公司基础保证金率", "3 手", "20000", "国金期货", "2026-12-18-v1", "不提供关闭开关",
                                         "临近交割月", "个人账户", "草案（未确认）", "面板周期与图表周期相互独立"]), p["notice"])
    check("exchanges: six rows with counts, zero rows marked, 4 selected, all box indeterminate 部分（4/6）",
          p["exZero"] == ["CFFEX", "GFEX"] and p["exCounts"].get("SHFE", "").startswith("2") and p["exCounts"].get("CFFEX", "").startswith("0")
          and p["exAll"] == {"checked": False, "indeterminate": True} and p["exAllState"] == "部分（4/6）"
          and p["exSummary"] == "已选 4 / 6 个交易所" and len(p["ex"]) == 6, (p["exZero"], p["exCounts"], p["exAll"], p["exSummary"]))
    check("targets: 5 targets in selected 4 exchanges", p["targetText"] == "目标 5 个" and p["targetCount"] == "5", p["targetText"])
    check("buttons: start enabled; cancel/rerun/csv disabled; progress idle; log empty",
          p["startDisabled"] is False and p["cancelDisabled"] is True and p["rerunDisabled"] is True and p["csvDisabled"] is True
          and p["progress"]["ds"].get("state") == "idle" and "未运行" in p["progress"]["text"] and p["log"]["ds"].get("status") == "empty",
          (p["startDisabled"], p["cancelDisabled"], p["rerunDisabled"], p["csvDisabled"], p["progress"], p["log"]))
    check("no AI entry anywhere in the screening panel", not __import__("re").search(r"(?i)\bAI\b|人工智能|AI\s*入口|智能生成", p["panelText"]),
          p["panelText"][:200])
    await snap(s, "01_drawer_open.png")
    return a, b, p


async def section_validation(s, hub_url):
    print("\n[3] validation + field controls (draft values, within, between, period support)", flush=True)
    before = len(runner_bar_reqs())
    await s.eval("__s5.click('#scrStart')")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("start with empty draft A value is refused (invalid_value, no run)",
          p["cfgErrHidden"] is False and "请填写有效数值" in p["cfgErrText"] and "invalid_value" in p["cfgErrText"]
          and (await state(s))["running"] is False and (await state(s))["terminalKind"] is None, p["cfgErrText"])
    check("refusal sends no screening bars request", len(runner_bar_reqs()) == before)

    await s.eval("__s5.setLookback(2000)")
    await asyncio.sleep(0.15)
    p = await page(s)
    check("lookback 2000 refused (1-1023)", "1–1023" in p["cfgErrText"], p["cfgErrText"])
    await s.eval("__s5.setLookback(600)")
    await asyncio.sleep(0.1)
    p = await page(s)
    check("lookback back to 600 clears the lookback error", "1–1023" not in p["cfgErrText"], p["cfgErrText"])

    # metric op between: two inputs
    await s.eval("__s5.op('A', 'between')")
    await asyncio.sleep(0.15)
    cr = json.loads(await s.eval("JSON.stringify(__s5.condRow('A'))"))
    check("metric op between renders two value inputs (value, value2)", cr["op"] == "between" and cr["value2"] == "",
          await s.eval("document.querySelector('.scr-cond[data-cond=A] .scr-cond-body').innerHTML"))
    await s.eval("__s5.val('A', 'value', '90'); __s5.val('A', 'value2', '200')")
    await asyncio.sleep(0.1)
    p = await page(s)
    check("between with both bounds valid shows no config error", p["cfgErrHidden"] is True, p["cfgErrText"])
    await s.eval("__s5.op('A', 'gt'); __s5.val('A', 'value', '100')")
    await asyncio.sleep(0.15)
    cr = json.loads(await s.eval("JSON.stringify(__s5.condRow('A'))"))
    check("A back to gt 100", cr["op"] == "gt" and cr["value"] == "100" and cr["value2"] is None, cr)

    # B: bar.high lt 50
    await s.eval("__s5.cond('B', 'bar.high')")
    await asyncio.sleep(0.15)
    await s.eval("__s5.op('B', 'lt'); __s5.val('B', 'value', '160')")
    await asyncio.sleep(0.15)
    p = await page(s)
    rws = p["rows"]
    check("B enabled adds second condition; target count still 5", p["targetCount"] == "5" and len(rws) == 0, p["targetCount"])

    # switch A to confirmed event field
    await s.eval("__s5.cond('A', 'script:breaker-fvg#SIG_UNI_FORM')")
    await asyncio.sleep(0.2)
    cr = json.loads(await s.eval("JSON.stringify(__s5.condRow('A'))"))
    check("event field: only is_true + within, badge 已确认, within default 5",
          cr["badge"] == "已确认" and "scr-ok" in (cr["badgeClass"] or "") and cr["op"] is None and cr["within"] == "5"
          and "is_true" in cr["body"], cr)
    check("event hint: fixed params, minBars 21, scriptHash/parametersHash, M15 only, no unsupported warning at M15",
          all(x in cr["hint"] for x in ["固定参数 pivLen=5", "minSweep=0.1", "fvgWait=5", "minZone=0.15", "maxWait=60", "maxRun=120",
                                        "minBars=21", "scriptHash 01c904443133", "parametersHash 553a9354679f"])
          and "不受支持" not in cr["hint"], cr["hint"])
    bcr = json.loads(await s.eval("JSON.stringify(__s5.condRow('B'))"))
    check("event A resets B when kinds differ? B is metric so B row untouched", bcr["field"] == "bar.high", bcr)

    await s.eval("__s5.setTf('M5')")
    await asyncio.sleep(0.2)
    cr = json.loads(await s.eval("JSON.stringify(__s5.condRow('A'))"))
    check("event field at panel tf M5 warns current period unsupported (M15 only)",
          "当前面板周期 M5 不受支持（仅 M15）" in cr["hint"], cr["hint"])
    check("tf remembered in localStorage", (await s.eval("localStorage.getItem('chartHubScreenTf')")) == "M5")
    await s.eval("__s5.setTf('M15')")
    await asyncio.sleep(0.15)

    await s.eval("__s5.val('A', 'within', '0')")
    await s.eval("__s5.click('#scrStart')")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("within 0 refused (1-1000)", "within 须为 1–1000 的整数" in p["cfgErrText"], p["cfgErrText"])
    await s.eval("__s5.val('A', 'within', '2000'); __s5.click('#scrStart')")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("within 2000 refused", "within 须为 1–1000 的整数" in p["cfgErrText"], p["cfgErrText"])
    await s.eval("__s5.val('A', 'within', '5')")
    await asyncio.sleep(0.15)
    check("validation never started a run or sent bars", len(runner_bar_reqs()) == before and (await state(s))["terminalKind"] is None)
    # leave A = base bar.close gt 100, B = bar.high lt 50 for the base run
    await s.eval("__s5.cond('A', 'bar.close'); __s5.op('A', 'gt'); __s5.val('A', 'value', '100')")
    await asyncio.sleep(0.2)


async def section_base_run(s, hub_url):
    print("\n[4] run with A + B base fields: both evaluated, table, CSV, sorting, base link", flush=True)
    # make sure panel tf is M15 and config valid
    await s.eval("__s5.setTf('M15')")
    await asyncio.sleep(0.1)
    p0 = await page(s)
    if p0["cfgErrHidden"] is False:
        await s.eval("__s5.click('#scrStart')")
        await asyncio.sleep(0.2)
    STATE.clear()
    st = await start_new_run(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["log"] is not None
                             and x["log"].get("status") == "ok", 45, "base run done+log")
    run1 = st["runId"]
    check("base run: done with 5/5 succeeded, 0 failed/skipped", st["counts"] == {"total": 5, "processed": 5, "succeeded": 5, "skipped": 0, "failed": 0}, st["counts"])
    p_after_base = await page(s)
    check("base-fields-only run never spawns a Pine worker (lazy BrowserWorker.prepare)",
          p_after_base["probe"]["created"] == 0 and p_after_base["probe"]["live"] == 0, p_after_base["probe"])
    check("base run: status done_matched (only AP passes A and B: 1 of 5)", st["statusKind"] == "done_matched" and "命中 1 / 5" in st["statusText"], (st["statusKind"], st["statusText"]))
    bars = runner_bar_reqs()
    check("base run: one closed=1 bars request per target (5), M15, lookback 600, to=cutoff, now=cutoff, source=sina",
          len(bars) == 5 and all(r["query"].get("tf") == "M15" and r["query"].get("limit") == "600" and r["query"].get("closed") == "1"
                                 and r["query"].get("source") == "sina" and r["query"].get("to")
                                 and r["query"].get("now") == r["query"].get("to") for r in bars), bars[:2])
    check("base run: every target of the run shares the same cutoff clock (now == to across all 5 requests)",
          len(bars) == 5 and len({r["query"].get("to") for r in bars}) == 1 and len({r["query"].get("now") for r in bars}) == 1,
          [(r["query"].get("symbol"), r["query"].get("to"), r["query"].get("now")) for r in bars])
    check("base run: bars requested for the 5 pool symbols only (parallel, any arrival order)",
          sorted(r["query"].get("symbol") for r in bars) == sorted(["SINA_AG2706", "SINA_AP2704", "SINA_AU2706", "SINA_M2705", "SINA_SC2704"]),
          [r["query"].get("symbol") for r in bars])
    lp = log_posts()
    check("base run: forward log posted once and UI says submitted", len(lp) == 1, len(lp))
    body = lp[0]["body"] if lp else {}
    records = body.get("records") if isinstance(body, dict) else None
    rr = next((x for x in (records or []) if x.get("kind") == "run"), {})
    check("log payload: envelope + run record (conditions A+B, scriptConfigs [], poolVersion, exchanges sorted)",
          isinstance(records, list) and body.get("runId") == run1 and rr.get("runId") == run1
          and rr.get("source") == "sina" and rr.get("contractType") == "listed_month" and rr.get("timeframe") == "M15"
          and rr.get("lookback") == 600 and rr.get("poolVersion") == MOCK_POOL_VERSION
          and rr.get("exchanges") == ["CZCE", "DCE", "INE", "SHFE"] and rr.get("scriptConfigs") == []
          and rr.get("conditions") == [{"field": "bar.close", "op": "gt", "value": 100}, {"field": "bar.high", "op": "lt", "value": 160}],
          json.dumps(body, ensure_ascii=False)[:600])
    p = await page(s)
    rows = p["rows"]
    check("table: 5 rows in default code-ascending order (AG2706, AP2704, AU2706, M2705, SC2704)",
          [r["symbol"] for r in rows] == ["SINA_AG2706", "SINA_AP2704", "SINA_AU2706", "SINA_M2705", "SINA_SC2704"]
          and [r["code"] for r in rows] == ["AG2706", "AP2704", "AU2706", "M2705", "SC2704"], [(r["code"], r["symbol"]) for r in rows])
    by = {r["symbol"]: r for r in rows}
    ag = by["SINA_AG2706"]; sc = by["SINA_SC2704"]; ap = by["SINA_AP2704"]; au = by["SINA_AU2706"]; mm = by["SINA_M2705"]
    check("row AG: A 212.6 matched, B 213.5 not_matched, row 未命中 (both evaluated, no short-circuit)",
          abs(float(ag["a"]["value"]) - 212.6) < 1e-6 and ag["a"]["status"] == "matched" and ag["a"]["field"] == "bar.close"
          and abs(float(ag["b"]["value"]) - 213.5) < 1e-6 and ag["b"]["status"] == "not_matched" and ag["b"]["field"] == "bar.high"
          and ag["state"] == "not_matched" and ag["matched"] == "0" and ag["stateText"] == "未命中", ag)
    check("row AP: A 106.3 matched AND B 106.75 matched -> 命中 (only row passing both)",
          abs(float(ap["a"]["value"]) - 106.3) < 1e-6 and ap["a"]["status"] == "matched"
          and abs(float(ap["b"]["value"]) - 106.75) < 1e-6 and ap["b"]["status"] == "matched"
          and ap["state"] == "matched" and ap["matched"] == "1" and ap["stateText"] == "命中", ap)
    check("row AU: A 159.45 matched, B 160.125 not_matched -> 未命中; SC: A 53.15 not_matched, B matched -> 未命中",
          au["a"]["status"] == "matched" and abs(float(au["a"]["value"]) - 159.45) < 1e-6 and au["b"]["status"] == "not_matched"
          and abs(float(au["b"]["value"]) - 160.125) < 1e-6 and au["state"] == "not_matched"
          and sc["a"]["status"] == "not_matched" and abs(float(sc["a"]["value"]) - 53.15) < 1e-6 and sc["b"]["status"] == "matched"
          and sc["state"] == "not_matched", (au, sc))
    check("row M: A 85.04 not_matched, B 85.4 matched -> row still 未命中", mm["a"]["status"] == "not_matched" and mm["b"]["status"] == "matched"
          and mm["state"] == "not_matched", mm)
    eb = ag["evaluatedBar"]
    last = FIXTURE_BARS[-1]
    check("evaluatedBar is the last closed bar of the symbol (time/close)", str(eb["evalTime"]) == str(last["time"]) and abs(float(eb["evalClose"]) - 212.6) < 1e-6,
          eb)
    check("matchedBar cells empty for close/high metric conditions",
          all(r["matchedBar"]["matchedBars"] == "[]" for r in rows), [r["matchedBar"] for r in rows])
    check("status cell text 命中/未命中 matches data-state (1 matched, 4 not)",
          sum(1 for r in rows if r["state"] == "matched") == 1 and sum(1 for r in rows if r["stateText"] == "未命中") == 4
          and sum(1 for r in rows if r["stateText"] == "命中") == 1)
    check("progress view: terminal state, processed 5/5", p["progress"]["ds"].get("state") == "terminal" and p["progress"]["ds"].get("processed") == "5"
          and p["progress"]["ds"].get("total") == "5" and "完成" in p["progress"]["text"], p["progress"])
    check("log view: ok with HTTP 200 and runId", p["log"]["ds"].get("status") == "ok" and "已提交" in p["log"]["text"] and "HTTP 200" in p["log"]["text"]
          and run1 in p["log"]["text"], p["log"])
    check("buttons after done: start enabled, cancel disabled, rerun enabled, csv enabled",
          p["startDisabled"] is False and p["cancelDisabled"] is True and p["rerunDisabled"] is False and p["csvDisabled"] is False,
          (p["startDisabled"], p["cancelDisabled"], p["rerunDisabled"], p["csvDisabled"]))
    await snap(s, "02_base_result.png")

    print("  csv", flush=True)
    await s.eval("__s5.click('#scrCsv')")
    await asyncio.sleep(0.25)
    st2 = await state(s)
    csv_text = st2.get("csv") or ""
    rd = list(csv.reader(io.StringIO(csv_text)))
    check("csv: header + 5 rows", len(rd) == 6 and rd[0][:6] == ["runId", "symbol", "code", "name", "exchange", "status"], rd[:2])
    hdr = rd[0]
    crow = {r[hdr.index("symbol")]: dict(zip(hdr, r)) for r in rd[1:]}
    check("csv: row values/criteria/snapshot columns",
          crow["SINA_AG2706"]["runId"] == run1 and crow["SINA_AG2706"]["a_field"] == "bar.close" and crow["SINA_AG2706"]["a_status"] == "matched"
          and abs(float(crow["SINA_AG2706"]["a_value"]) - 212.6) < 1e-6 and crow["SINA_AG2706"]["b_status"] == "not_matched"
          and crow["SINA_AG2706"]["status"] == "ok"
          and crow["SINA_AP2704"]["status"] == "ok" and crow["SINA_AP2704"]["b_status"] == "matched"
          and crow["SINA_AU2706"]["a_value"] == "159.45" and crow["SINA_AG2706"]["timeframe"] == "M15"
          and crow["SINA_AG2706"]["lookback"] == "600" and crow["SINA_AG2706"]["poolVersion"] == MOCK_POOL_VERSION
          and crow["SINA_AG2706"]["scriptHash"] == "" and crow["SINA_AG2706"]["evaluatedBar_time"] == str(last["time"]),
          crow.get("SINA_AG2706"))
    p = await page(s)
    check("csv: DOM status reports export (5 rows)", "已生成 CSV" in p["csvStatus"] and "5" in p["csvStatus"], p["csvStatus"])

    print("  sort", flush=True)
    await s.eval("document.querySelector('th[data-sort=a]').click()")
    await asyncio.sleep(0.15)
    rows_s = (await page(s))["rows"]
    check("sort A asc: SC(53.15) M(85.04) AP(106.3) AU(159.45) AG(212.6), arrow up",
          [r["symbol"] for r in rows_s] == ["SINA_SC2704", "SINA_M2705", "SINA_AP2704", "SINA_AU2706", "SINA_AG2706"]
          and (await s.eval("document.querySelector('th[data-sort=a] .arr').textContent")) == "▲", [r["symbol"] for r in rows_s])
    await s.eval("document.querySelector('th[data-sort=a]').click()")
    await asyncio.sleep(0.15)
    rows_s = (await page(s))["rows"]
    check("sort A desc: AG first, arrow down", rows_s[0]["symbol"] == "SINA_AG2706" and rows_s[-1]["symbol"] == "SINA_SC2704"
          and (await s.eval("document.querySelector('th[data-sort=a] .arr').textContent")) == "▼", [r["symbol"] for r in rows_s])
    await s.eval("document.querySelector('th[data-sort=status]').click()")
    await asyncio.sleep(0.15)
    rows_s = (await page(s))["rows"]
    check("sort status asc: matched row AP first, then not_matched (tie by symbol)",
          [r["symbol"] for r in rows_s] == ["SINA_AP2704", "SINA_AG2706", "SINA_AU2706", "SINA_M2705", "SINA_SC2704"]
          and [r["state"] for r in rows_s] == ["matched", "not_matched", "not_matched", "not_matched", "not_matched"],
          [(r["symbol"], r["state"]) for r in rows_s])
    await s.eval("document.querySelector('th[data-sort=status]').click()")
    await asyncio.sleep(0.15)
    rows_s = (await page(s))["rows"]
    check("sort status desc: not_matched rows first, matched last",
          [r["state"] for r in rows_s][:4] == ["not_matched"] * 4 and rows_s[-1]["state"] == "matched"
          and (await state(s))["sort"] == {"key": "status", "dir": -1}, (await state(s))["sort"])
    await s.eval("(() => { let n = 0; while ((ScreenUI.getState().sort.key !== 'code' || ScreenUI.getState().sort.dir !== 1) && n++ < 5) document.querySelector('th[data-sort=code]').click(); return true; })()")
    await asyncio.sleep(0.15)

    print("  base link", flush=True)
    await s.eval("window.__posts = []; true")
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_AG2706\"]').click(); true")
    stl = await until_state(s, lambda x: x["link"]["status"] == "linked_base" and x["link"]["symbol"] == "SINA_AG2706" and x["link"]["tf"] == "M15", 15, "base link")
    await asyncio.sleep(0.6)
    mkt = json.loads(await s.eval("JSON.stringify(__s5.market())"))
    p = await page(s)
    check("base link: host chart market moved to row symbol + snapshot tf (M15)",
          mkt["st"]["ticker"] == "SINA_AG2706" and mkt["st"]["tf"] == "M15" and mkt["st"]["key"] == "AG2706"
          and mkt["host"]["symbol"] == "SINA_AG2706" and mkt["host"]["tf"] == "M15", mkt)
    check("base link: chart iframe actually switched (dataRange symbol/tf)",
          mkt["dr"] and mkt["dr"]["symbol"] == "SINA_AG2706" and mkt["dr"]["tf"] == "M15", mkt["dr"])
    check("base link: status linked_base, no mismatch/error, note says base fields never overlay",
          stl["link"]["mismatch"] is False and (stl["link"].get("error") or "") == "" and stl["link"]["overlayId"] is None
          and "基础字段条件：不叠加脚本 overlay" in p["link"]["text"] and p["link"]["ds"].get("status") == "linked_base", p["link"])
    check("base link: no pine:add / pine:remove posted; cmd=set carries row symbol + snapshot tf",
          all(x["cmd"] not in ("pine:add", "pine:remove") for x in p["posts"])
          and any(x["cmd"] == "set" and x["symbol"] == "SINA_AG2706" and x["tf"] == "M15" for x in p["posts"]), p["posts"])
    check("base link: chart has no screening overlay (only native indicators); INDS untouched",
          all(x["native"] for x in p["frame"]["onChart"]) and p["inds"] == 0 and p["indsRaw"] in (None, "[]"),
          (p["frame"]["onChart"], p["inds"], p["indsRaw"]))
    check("base link does not mark results stale", stl["stale"] == {"stale": False, "changed": [], "reason": None}, stl["stale"])
    check("base link: row selected class on linked row", "selected" in next(r["cls"] for r in p["rows"] if r["symbol"] == "SINA_AG2706"), [r["cls"] for r in p["rows"]])
    return run1


async def section_stale(s, hub_url):
    print("\n[5] stale: panel config edits stale (no auto rerun); chart tf/symbol do not", flush=True)
    p = await page(s)
    check("pre: no stale bar visible after done", p["stale"]["hidden"] is True and p["stale"]["ds"].get("stale") == "0", p["stale"])
    # chart-only change: chart timeframe button in hub top bar -> M5
    STATE.clear()
    await s.eval("(() => { const b = [...document.querySelectorAll('#tfs button')].find(x => x.dataset.id === 'M5'); b.click(); return true; })()")
    await until(s, "(() => { try { return document.getElementById('frame').contentWindow.labChart.dataRange().tf === 'M5'; } catch (e) { return false; } })()", 15)
    await asyncio.sleep(0.8)
    st = await state(s)
    p = await page(s)
    check("chart tf change to M5 does NOT mark stale; no screening bars/log request",
          st["stale"]["stale"] is False and p["stale"]["hidden"] is True and len(runner_bar_reqs()) == 0 and len(log_posts()) == 0,
          (st["stale"], len(runner_bar_reqs()), len(log_posts())))
    check("chart tf change keeps terminal result and rows", st["terminalKind"] == "done" and st["rows"] == 5 and not st["running"], (st["terminalKind"], st["rows"]))
    # panel tf -> M5 = stale
    await s.eval("__s5.setTf('M5')")
    st = await until_state(s, lambda x: x["stale"].get("stale") is True, 8, "stale tf")
    p = await page(s)
    check("panel tf M5 -> stale, changed=[timeframe], no auto rerun, rows kept",
          "timeframe" in st["stale"]["changed"] and not st["running"] and st["terminalKind"] == "done" and st["rows"] == 5
          and len(runner_bar_reqs()) == 0 and len(log_posts()) == 0, (st["stale"], st["running"], len(runner_bar_reqs())))
    check("stale bar visible with text '不会自动重跑' + 重新筛选 button enabled",
          p["stale"]["ds"].get("stale") == "1" and "不会自动重跑" in p["stale"]["text"] and "配置已变更" in p["stale"]["text"]
          and p["stale"]["hasBtn"] and p["stale"]["btnDisabled"] is False, p["stale"])
    await s.eval("__s5.setTf('M15')")
    st = await until_state(s, lambda x: x["stale"].get("stale") is False and x["stale"].get("reason") != "no_snapshot", 8, "stale tf back")
    p = await page(s)
    check("panel tf back to snapshot M15 -> not stale, bar hidden", p["stale"]["hidden"] is True and p["stale"]["ds"].get("stale") == "0", p["stale"])
    # lookback
    STATE.clear()
    await s.eval("__s5.setLookback(601)")
    st = await until_state(s, lambda x: x["stale"].get("stale") is True, 8, "stale lookback")
    check("panel lookback 601 -> stale changed lookback, no request", "lookback" in st["stale"]["changed"] and len(runner_bar_reqs()) == 0, st["stale"])
    await s.eval("__s5.setLookback(600)")
    await until_state(s, lambda x: x["stale"].get("stale") is False and x["stale"].get("reason") != "no_snapshot", 8, "stale lookback back")
    # condition value
    await s.eval("__s5.val('A', 'value', '101')")
    st = await until_state(s, lambda x: x["stale"].get("stale") is True, 8, "stale conditions")
    check("panel condition value edit -> stale changed conditions", "conditions" in st["stale"]["changed"], st["stale"])
    await s.eval("__s5.val('A', 'value', '100')")
    await until_state(s, lambda x: x["stale"].get("stale") is False and x["stale"].get("reason") != "no_snapshot", 8, "stale cond back")
    # exchanges: uncheck INE -> stale; recheck -> not stale
    await s.eval("document.querySelector('#scrExList input[data-ex=\"INE\"]').click(); true")
    st = await until_state(s, lambda x: x["stale"].get("stale") is True, 8, "stale exchanges")
    check("panel exchange change -> stale changed exchanges, target count updates",
          "exchanges" in st["stale"]["changed"] and (await page(s))["targetCount"] == "4", (st["stale"], (await page(s))["targetCount"]))
    await s.eval("document.querySelector('#scrExList input[data-ex=\"INE\"]').click(); true")
    await until_state(s, lambda x: x["stale"].get("stale") is False and x["stale"].get("reason") != "no_snapshot", 8, "stale ex back")
    # stale rerun button starts a new run with current config
    await s.eval("__s5.setTf('M30')")
    await until_state(s, lambda x: x["stale"].get("stale") is True, 8, "stale for rerun")
    prev_run = (await state(s))["runId"]
    STATE.clear()
    await s.eval("__s5.click('#scrStaleRerun')")
    st = await until_state(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["runId"] != prev_run
                           and x["log"] is not None and x["log"].get("status") == "ok", 45, "stale rerun done")
    check("重新筛选 starts a new run with panel tf M30, rows 5, stale cleared",
          st["runId"] != prev_run and st["rows"] == 5 and st["stale"]["stale"] is False
          and len(runner_bar_reqs()) == 5 and all(r["query"].get("tf") == "M30" for r in runner_bar_reqs()),
          (st["runId"], prev_run, st["stale"], [r["query"].get("tf") for r in runner_bar_reqs()]))
    return st["runId"]


async def section_cancel_and_close(s, hub_url):
    print("\n[6] cancel mid-run, close drawer mid-run (dispose), reopen", flush=True)
    await s.eval("__s5.setTf('M15'); __s5.setLookback(600); true")
    await asyncio.sleep(0.2)
    # ---- cancel ----
    STATE.bars_delay_symbols = {"SINA_AG2706": 100, "SINA_AP2704": 150, "SINA_AU2706": 200,
                                "SINA_M2705": 2500, "SINA_SC2704": 2500}
    STATE.clear()
    await s.eval("__s5.click('#scrStart')")
    st = await until_state(s, lambda x: x["running"] and x["counts"]["processed"] >= 3, 15, "running processed 3")
    pd = await page(s)
    check("running: progress says 正在筛选 with counts, cancel enabled, start disabled",
          "正在筛选" in pd["progress"]["text"] and pd["progress"]["ds"].get("state") == "running" and pd["progress"]["ds"].get("running") == "1"
          and pd["cancelDisabled"] is False and pd["startDisabled"] is True, (pd["progress"], pd["cancelDisabled"]))
    check("running: log view shows pending forward-record message",
          pd["log"]["ds"].get("status") == "pending" and "运行完成后提交" in pd["log"]["text"] and st["log"] is None, pd["log"])
    await s.eval("__s5.click('#scrCancel')")
    st = await until_state(s, lambda x: x["terminalKind"] == "cancelled" and not x["running"] and x["log"] is not None, 15, "cancelled")
    await asyncio.sleep(0.3)
    p = await page(s)
    check("cancel: terminal cancelled with processed 3, remaining 2, counts conserved",
          st["counts"] == {"total": 5, "processed": 3, "succeeded": 3, "skipped": 0, "failed": 0}
          and st["statusKind"] == "cancelled" and "已取消（user）" in st["statusText"] and "剩余 2" in st["statusText"],
          (st["counts"], st["statusKind"], st["statusText"]))
    check("cancel: progress view shows 已取消（原因：user） with processed 3/5; table keeps the 3 finished rows",
          "已取消（原因：user）" in p["progress"]["text"] and "已处理 3 / 5" in p["progress"]["text"] and p["progress"]["ds"].get("state") == "terminal"
          and len(p["rows"]) == 3, (p["progress"], [r["symbol"] for r in p["rows"]]))
    check("cancel: log skipped with run_cancelled, no forward log POST",
          st["log"]["status"] == "skipped" and p["log"]["ds"].get("status") == "skipped"
          and "未提交（run_cancelled）" in p["log"]["text"] and len(log_posts()) == 0, (st["log"], p["log"], len(log_posts())))
    check("cancel: buttons start/rerun enabled again, cancel disabled",
          p["cancelDisabled"] is True and p["startDisabled"] is False and p["rerunDisabled"] is False,
          (p["startDisabled"], p["cancelDisabled"], p["rerunDisabled"]))
    STATE.bars_delay_symbols = {}
    await asyncio.sleep(0.3)

    # ---- rerun supersedes/replaces: start a new run from the rerun button ----
    prev_run = st["runId"]
    STATE.clear()
    await s.eval("__s5.setLookback(40)")
    await asyncio.sleep(0.1)
    await s.eval("__s5.click('#scrRerun')")
    st2 = await until_state(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["runId"] != prev_run
                            and x["log"] is not None and x["log"].get("status") == "ok", 30, "rerun done")
    check("rerun: new runId, lookback 40 in bars requests, old rows replaced",
          st2["runId"] != prev_run and st2["rows"] == 5 and len(runner_bar_reqs()) == 5
          and all(r["query"].get("limit") == "40" for r in runner_bar_reqs()), (st2["runId"], prev_run, len(runner_bar_reqs())))
    await s.eval("__s5.setLookback(600); true")
    await asyncio.sleep(0.15)

    # ---- close drawer mid-run ----
    STATE.bars_delay_symbols = {"SINA_AG2706": 1800, "SINA_AP2704": 1800, "SINA_AU2706": 1800, "SINA_M2705": 1800, "SINA_SC2704": 1800}
    STATE.clear()
    await s.eval("__s5.click('#scrStart')")
    await until_state(s, lambda x: x["running"], 10, "running before close")
    await until(s, "document.querySelector('#scrProgress').dataset.state === 'running'", 10)
    before_posts = len(log_posts())
    bundle_before = len(reqs("/vela.bundle.js"))
    await s.eval("document.getElementById('railScreen').click(); true")
    st3 = await until_state(s, lambda x: (not x["open"]) and x["engineState"] == "idle", 15, "closed drawer")
    await asyncio.sleep(1.0)
    p = await page(s)
    st4 = await state(s)
    check("close mid-run: drawer closed, state reset, no #scrPanel, dock hidden",
          st4["open"] is False and st4["running"] is False and st4["terminalKind"] is None and st4["runId"] is None
          and st4["rows"] == 0 and st4["pool"] is None and (not p["hasPanel"]) and p["dockHidden"] and "screen" not in p["dockClass"].split(),
          (st4, p["hasPanel"], p["dockHidden"], p["dockClass"]))
    check("close mid-run: no live worker left, no forward log POST for the disposed run",
          p["probe"]["live"] == 0 and len(log_posts()) == before_posts, (p["probe"], len(log_posts()), before_posts))
    check("close mid-run: engineError cleared, state clean", st4["engineError"] == "" and st4["log"] is None
          and st4["link"]["status"] == "" and st4["counts"] == {"total": 0, "processed": 0, "succeeded": 0, "skipped": 0, "failed": 0}, st4)
    STATE.bars_delay_symbols = {}
    # reopen: fresh runtime, bundle + pool fetched again, clean state
    await s.eval("document.getElementById('railScreen').click(); true")
    st5 = await until_state(s, lambda x: x["open"] and x["engineState"] == "ready" and x["pool"] is not None, 40, "reopen ready")
    await asyncio.sleep(0.3)
    p = await page(s)
    check("reopen: fresh runtime (bundle already loaded in top, loadVelaBundle early-returns), clean state",
          len(reqs("/vela.bundle.js")) == bundle_before and st5["terminalKind"] is None and st5["rows"] == 0
          and st5["stale"]["stale"] is False and st5["log"] is None and st5["link"]["status"] == ""
          and p["hasPanel"] and len(p["rows"]) == 0 and p["emptyRow"] == "尚未运行"
          and p["startDisabled"] is False,
          (len(reqs("/vela.bundle.js")), bundle_before, st5, p["emptyRow"]))
    check("reopen: pool request repeated on reopen (no polling, only on open)",
          len(reqs("/api/screening/pool")) == 1, len(reqs("/api/screening/pool")))
    return st5


async def section_script_and_overlay(s, hub_url):
    print("\n[7] script field run (breaker-fvg) + chart overlay linkage", flush=True)
    await s.eval("__s5.setTf('M15'); __s5.setLookback(30); __s5.cond('A', 'script:breaker-fvg#SIG_UNI_FORM'); true")
    await asyncio.sleep(0.25)
    await s.eval("__s5.val('A', 'within', '5'); true")
    await asyncio.sleep(0.15)
    cr = json.loads(await s.eval("JSON.stringify(__s5.condRow('A'))"))
    check("script config: A = breaker-fvg event within 5, B empty, tf M15, lookback 30",
          cr["field"] == "script:breaker-fvg#SIG_UNI_FORM" and cr["within"] == "5", cr)
    STATE.clear()
    STATE.own_delay_ms = 400       # G5 non-blocking: slow /api/own-scripts so a double click lands inside the await
    t0 = time.time()
    await s.eval("(() => { const b = document.querySelector('#scrStart'); b.click(); b.click(); return true; })()")
    st = await until_state(s, lambda x: bool(x["runId"]) and x["terminalKind"] == "done" and not x["running"]
                             and x["log"] is not None and x["log"].get("status") == "ok", 90, "script run done")
    info("script run took %.1fs" % (time.time() - t0))
    check("double-click Start while awaiting /api/own-scripts: guarded (1 own-scripts request, 1 run, 5 bars requests)",
          len(reqs("/api/own-scripts")) == 1 and len(runner_bar_reqs()) == 5 and len(log_posts()) == 1,
          (len(reqs("/api/own-scripts")), len(runner_bar_reqs()), len(log_posts()), st["runId"]))
    STATE.own_delay_ms = 0
    dbg = await s.eval("JSON.stringify({wrapped: !!(window.Worker && window.Worker.__s5wrapped), workerStr: String(window.Worker).slice(0,90), probe: window.__probe ? {c: window.__probe.workersCreated, t: window.__probe.workersTerminated, l: window.__probe.liveWorkers ? window.__probe.liveWorkers.size : -1} : null, vela: typeof VelaLab})")
    info("probe debug after script run: " + str(dbg))
    p_probe = await page(s)
    check("script run spawns independent PineWorkerEngine worker(s) in the top window",
          p_probe["probe"]["created"] >= 1 and p_probe["probe"]["live"] >= 1, p_probe["probe"])
    try:
        manual = await s.eval("(() => { const w = new Worker(URL.createObjectURL(new Blob(['self.onmessage=()=>{}'], {type:'application/javascript'}))); w.terminate(); return JSON.stringify({c: window.__probe.workersCreated, t: window.__probe.workersTerminated, l: window.__probe.liveWorkers.size}); })()")
        info("probe after manual Worker: " + str(manual))
    except Exception as e:
        info("manual Worker error: " + str(e))
    await asyncio.sleep(0.2)
    run_id = st["runId"]
    check("script run: 5/5 succeeded, rows 5", st["counts"] == {"total": 5, "processed": 5, "succeeded": 5, "skipped": 0, "failed": 0} and st["rows"] == 5, st["counts"])
    lp = log_posts()
    recs = lp[-1]["body"].get("records", []) if lp else []
    rr = next((x for x in recs if x.get("kind") == "run"), {})
    check("script log record: is_true within 5 + fixed scriptConfig (scriptId/hash/parameters/parametersHash)",
          rr.get("conditions") == [{"field": "script:breaker-fvg#SIG_UNI_FORM", "op": "is_true", "within": 5}]
          and rr.get("scriptConfigs") == [{"scriptId": "breaker-fvg", "scriptHash": EXPECTED_SHASH,
                                           "parameters": EXPECTED_PARAMS, "parametersHash": EXPECTED_PHASH}],
          json.dumps(rr.get("conditions"), ensure_ascii=False) + " | " + json.dumps(rr.get("scriptConfigs"), ensure_ascii=False))
    p = await page(s)
    rows = p["rows"]
    matched_rows = [r for r in rows if r["state"] == "matched"]
    check("script table: 5 rows, A cell is the confirmed event field with value 0/1 and status matched/not_matched; B cell empty",
          len(rows) == 5 and all(r["a"]["field"] == "script:breaker-fvg#SIG_UNI_FORM" and r["a"]["value"] in ("0", "1")
                                 and r["a"]["status"] in ("matched", "not_matched") and r["b"]["empty"] == "1" for r in rows),
          [(r["symbol"], r["a"], r["b"]) for r in rows][:2])
    check("script table: matched state agrees with A matched and value 1; status text 命中/未命中",
          all((r["state"] == "matched") == (r["a"]["status"] == "matched" and r["a"]["value"] == "1") for r in rows)
          and all(r["stateText"] in ("命中", "未命中") for r in rows),
          [(r["symbol"], r["state"], r["stateText"], r["a"]["value"], r["a"]["status"]) for r in rows])
    ok_bars = True
    for r in matched_rows:
        try:
            mb = json.loads(r["matchedBar"]["matchedBars"])
            ok_bars = ok_bars and len(mb) == 1 and mb[0]["which"] == "A" and mb[0]["field"] == "script:breaker-fvg#SIG_UNI_FORM" \
                and isinstance(mb[0]["time"], int) and isinstance(mb[0]["close"], (int, float))
        except Exception:
            ok_bars = False
    check("script table: matched rows carry matchedBar JSON (A, field, time, close); non-matched rows have []",
          ok_bars and all(r["matchedBar"]["matchedBars"] == "[]" for r in rows if r["state"] != "matched"),
          [(r["symbol"], r["matchedBar"]["matchedBars"]) for r in rows])
    check("script run status matches count: %s" % st["statusKind"],
          (matched_rows == [] and st["statusKind"] == "no_match") or (matched_rows != [] and st["statusKind"] == "done_matched"),
          (st["statusKind"], st["statusText"], len(matched_rows)))
    if matched_rows and len(recs) > 1:
        trg = [x for x in recs if x.get("kind") == "trigger"]
        check("script triggers logged for matched event bars with direction unknown (rule event_direction_not_exported_v1)",
              len(trg) >= 1 and all(t.get("direction") == "unknown" and t.get("directionRule") == "event_direction_not_exported_v1"
                                    and t.get("field") == "script:breaker-fvg#SIG_UNI_FORM" for t in trg), len(trg))
    await snap(s, "03_script_result.png")
    check("INDS untouched after script run", p["inds"] == 0 and p["indsRaw"] in (None, "[]"), (p["inds"], p["indsRaw"]))

    print("  add a user indicator, then click rows", flush=True)
    # user indicator added through the same pine:add channel but without the screening key
    user = await s.eval(r'''new Promise((resolve) => {
      const w = document.getElementById("frame").contentWindow;
      const key = "user-ind-1";
      const src = '//@version=6\nindicator("UserKeep")\nplot(close)\n';
      const timer = setTimeout(() => resolve({ ok: false, timeout: true }), 15000);
      const onMsg = (e) => { if (e.data && e.data.evt === "pine" && e.data.key === key) {
        clearTimeout(timer); window.removeEventListener("message", onMsg);
        resolve({ ok: !!e.data.ok, id: e.data.id, title: e.data.title, error: e.data.error || null }); } };
      window.addEventListener("message", onMsg);
      w.postMessage({ cmd: "pine:add", key: key, source: src, inputs: {}, props: {} }, location.origin);
    })''', await_promise=True)
    check("user indicator added for preservation test", isinstance(user, dict) and user.get("ok") and user.get("id"), user)
    user_id = user.get("id") if isinstance(user, dict) else None
    await asyncio.sleep(0.2)
    p = await page(s)
    check("chart before link: user indicator present", any(x["id"] == user_id for x in p["frame"]["onChart"]), p["frame"]["onChart"])

    def non_native(pp):
        return [x for x in pp["frame"]["onChart"] if not x["native"]]

    # helper to click a row by symbol and wait for a link result
    async def click_row(sym):
        await s.eval("window.__posts = []; true")
        await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"%s\"]').click(); true" % sym)
        return await state(s)

    # ---- first script overlay ----
    await s.eval("window.__posts = []; true")
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_AP2704\"]').click(); true")
    stl = await until_state(s, lambda x: x["link"]["status"] in ("overlay_ok", "overlay_error") and x["link"]["symbol"] == "SINA_AP2704"
                            and not x["overlayPending"], 30, "first overlay")
    await asyncio.sleep(0.3)
    p = await page(s)
    link = stl["link"]
    pine_adds = [x for x in p["posts"] if x["cmd"] == "pine:add" and (x["key"] or "").startswith("screen-overlay-")]
    check("overlay: status overlay_ok with overlay id/title, no mismatch/error",
          stl["link"]["status"] == "overlay_ok" and link["overlayId"] and link["title"] and link["mismatch"] is False
          and p["link"]["ds"].get("status") == "overlay_ok" and p["link"]["ds"].get("mismatch") == "0"
          and "已叠加脚本 overlay" in p["link"]["text"], (link, p["link"]))
    check("overlay: pine:add posts the overlay key, raw copy bytes (sha256 matches catalog) and fixed snapshot parameters",
          len(pine_adds) == 1 and pine_adds[0]["key"] == "screen-overlay-%d" % link["seq"]
          and hashlib.sha256((pine_adds[0]["source"] or "").encode("utf-8")).hexdigest() == EXPECTED_SHASH
          and pine_adds[0]["inputs"] == EXPECTED_PARAMS and pine_adds[0]["props"] == {}, pine_adds[:1])
    check("overlay: command set moved the chart to row symbol + snapshot tf M15",
          any(x["cmd"] == "set" and x["symbol"] == "SINA_AP2704" and x["tf"] == "M15" for x in p["posts"]),
          [x for x in p["posts"] if x["cmd"] == "set"])
    check("overlay: state expected/actual hashes + parametersHash agree with snapshot",
          link["expected"] == {"scriptId": "breaker-fvg", "scriptHash": EXPECTED_SHASH, "parameters": EXPECTED_PARAMS, "parametersHash": EXPECTED_PHASH}
          and link["actual"] == {"scriptId": "breaker-fvg", "scriptHash": EXPECTED_SHASH, "parametersHash": EXPECTED_PHASH}
          and link["warning"] == "", link)
    nonn = non_native(p)
    overlay_ids = [x["id"] for x in nonn if x["id"] != user_id]
    check("overlay: chart holds the user indicator + exactly one screening overlay (link.overlayId)",
          overlay_ids == [link["overlayId"]] and any(x["id"] == user_id for x in nonn), nonn)
    check("overlay: INDS still untouched (overlay never enters user indicators)", p["inds"] == 0 and p["indsRaw"] in (None, "[]"),
          (p["inds"], p["indsRaw"]))
    mkt = json.loads(await s.eval("JSON.stringify(__s5.market())"))
    check("overlay: chart iframe actually on SINA_AP2704 M15", mkt["dr"] and mkt["dr"]["symbol"] == "SINA_AP2704" and mkt["dr"]["tf"] == "M15", mkt["dr"])
    check("overlay: clicking a row does not stale the screening result", stl["stale"]["stale"] is False, stl["stale"])

    # ---- repeated click: replace only the screening overlay ----
    prev = link
    await s.eval("window.__posts = []; true")
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_AP2704\"]').click(); true")
    stl2 = await until_state(s, lambda x: x["link"]["seq"] > prev["seq"] and x["link"]["status"] == "overlay_ok"
                             and x["link"]["overlayId"] != prev["overlayId"] and not x["overlayPending"], 30, "second overlay")
    await asyncio.sleep(0.3)
    p = await page(s)
    link2 = stl2["link"]
    rems = [x for x in p["posts"] if x["cmd"] == "pine:remove"]
    adds = [x for x in p["posts"] if x["cmd"] == "pine:add" and (x["key"] or "").startswith("screen-overlay-")]
    nonn = non_native(p)
    check("repeat click: old overlay removed by its own id, new pine:add with next key",
          any(x["id"] == prev["overlayId"] for x in rems) and len(adds) == 1 and adds[0]["key"] == "screen-overlay-%d" % link2["seq"], (rems, adds))
    check("repeat click: chart keeps the user indicator and exactly ONE screening overlay (new id); old id gone",
          any(x["id"] == user_id for x in nonn) and [x["id"] for x in nonn if x["id"] != user_id] == [link2["overlayId"]]
          and not any(x["id"] == prev["overlayId"] for x in nonn), nonn)
    check("repeat click: raw bytes + parameters identical on replacement",
          hashlib.sha256((adds[0]["source"] or "").encode("utf-8")).hexdigest() == EXPECTED_SHASH and adds[0]["inputs"] == EXPECTED_PARAMS, adds[:1])

    # ---- click another row ----
    await s.eval("window.__posts = []; true")
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_SC2704\"]').click(); true")
    stl3 = await until_state(s, lambda x: x["link"]["symbol"] == "SINA_SC2704" and x["link"]["status"] == "overlay_ok"
                             and x["link"]["overlayId"] != link2["overlayId"] and not x["overlayPending"], 30, "third overlay")
    await asyncio.sleep(0.3)
    p = await page(s)
    link3 = stl3["link"]
    nonn = non_native(p)
    check("row switch: chart SINA_SC2704 M15 with user indicator + one overlay, old overlay removed",
          any(x["cmd"] == "pine:remove" and x["id"] == link2["overlayId"] for x in p["posts"])
          and any(x["id"] == user_id for x in nonn) and [x["id"] for x in nonn if x["id"] != user_id] == [link3["overlayId"]]
          and p["frame"]["dataRange"]["symbol"] == "SINA_SC2704" and p["frame"]["dataRange"]["tf"] == "M15",
          (p["posts"], nonn, p["frame"]["dataRange"]))

    # ---- chart removes the overlay -> ind:removed ----
    await s.eval("document.getElementById('frame').contentWindow.labChart.removePine(%s); true" % json.dumps(link3["overlayId"]))
    stl4 = await until_state(s, lambda x: x["link"]["status"] == "overlay_removed", 10, "overlay_removed event")
    await asyncio.sleep(0.2)
    p = await page(s)
    check("ind:removed from chart: link status overlay_removed, note shown, user indicator kept",
          p["link"]["ds"].get("status") == "overlay_removed" and "图表已移除筛选 overlay" in p["link"]["text"]
          and any(x["id"] == user_id for x in non_native(p)) and len([x for x in non_native(p) if x["id"] != user_id]) == 0,
          (p["link"], non_native(p)))
    # restore an overlay for the following checks
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_SC2704\"]').click(); true")
    stl5 = await until_state(s, lambda x: x["link"]["symbol"] == "SINA_SC2704" and x["link"]["status"] == "overlay_ok"
                             and not x["overlayPending"] and x["link"]["overlayId"] != link3["overlayId"], 30, "restore overlay")

    # ---- link-time mismatch (copy changed after the run) ----
    print("  link-time mismatch / missing / rejected / timeout", flush=True)
    STATE.own_mode = "tampered"
    await s.eval("window.__posts = []; true")
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_AU2706\"]').click(); true")
    stm = await until_state(s, lambda x: x["link"]["symbol"] == "SINA_AU2706" and x["link"]["status"] in ("overlay_ok", "overlay_error")
                            and not x["overlayPending"] and x["link"]["seq"] > stl5["link"]["seq"], 30, "tampered link")
    await asyncio.sleep(0.3)
    p = await page(s)
    lm = stm["link"]
    check("mismatch: tampered copy still adds overlay but flags mismatch + warning '无法保证逐值复现' (sha256)",
          lm["status"] == "overlay_ok" and lm["mismatch"] is True and "无法保证逐值复现" in (lm.get("warning") or "")
          and "sha256" in (lm.get("warning") or "") and p["link"]["ds"].get("mismatch") == "1"
          and "无法保证逐值复现" in p["link"]["text"] and "无法保证逐值复现" in (p["link"].get("warn") or ""), (lm, p["link"]))
    check("mismatch: actual scriptHash differs from expected snapshot scriptHash",
          lm["actual"]["scriptHash"] != lm["expected"]["scriptHash"] and lm["expected"]["scriptHash"] == EXPECTED_SHASH, (lm["actual"], lm["expected"]))
    STATE.own_mode = "real"

    # ---- missing copy ----
    STATE.own_mode = "missing"
    await s.eval("window.__posts = []; true")
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_M2705\"]').click(); true")
    stx = await until_state(s, lambda x: x["link"]["symbol"] == "SINA_M2705" and x["link"]["status"] == "overlay_error"
                            and not x["overlayPending"], 30, "missing copy link")
    await asyncio.sleep(0.3)
    p = await page(s)
    lx = stx["link"]
    check("missing copy: overlay_error script_copy_missing, never shown as success; no pine:add sent for it",
          "读取脚本副本失败" in (lx.get("error") or "") and "script_copy_missing" in (lx.get("error") or "")
          and p["link"]["ds"].get("status") == "overlay_error" and "读取脚本副本失败" in (p["link"].get("err") or "")
          and not any(x["cmd"] == "pine:add" for x in p["posts"]) and any(x["cmd"] == "pine:remove" for x in p["posts"]),
          (lx, p["posts"]))
    nonn = non_native(p)
    check("missing copy: previous screening overlay removed; only the user indicator remains on the chart",
          [x["id"] for x in nonn] == [user_id], nonn)
    STATE.own_mode = "real"

    # ---- chart rejects the script (broken source, hash also differs) ----
    STATE.own_mode = "broken"
    await s.eval("window.__posts = []; true")
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_AP2704\"]').click(); true")
    stb = await until_state(s, lambda x: x["link"]["symbol"] == "SINA_AP2704" and x["link"]["status"] == "overlay_error"
                            and x["link"]["seq"] > lx["seq"] and not x["overlayPending"], 40, "broken add")
    await asyncio.sleep(0.3)
    p = await page(s)
    lb = stb["link"]
    info("after broken add non-native: " + json.dumps([x for x in p["frame"]["onChart"] if not x["native"]], ensure_ascii=False))
    check("chart rejection: overlay_error '脚本 overlay 叠加失败', mismatch flagged, no overlayId claimed (no fake success)",
          "脚本 overlay 叠加失败" in (lb.get("error") or "") and lb["mismatch"] is True and lb["overlayId"] is None
          and p["link"]["ds"].get("status") == "overlay_error" and "脚本 overlay 叠加失败" in (p["link"].get("err") or ""),
          (lb, p["link"], p["frame"]["onChart"]))
    STATE.own_mode = "real"
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_AP2704\"]').click(); true")
    strr = await until_state(s, lambda x: x["link"]["symbol"] == "SINA_AP2704" and x["link"]["status"] == "overlay_ok"
                             and not x["overlayPending"] and x["link"]["mismatch"] is False, 30, "restored overlay")
    check("restore after rejection: clean overlay_ok again", strr["link"]["status"] == "overlay_ok" and not strr["link"]["mismatch"], strr["link"])

    # ---- timeout: chart never replies to pine:add (15 s) ----
    before_timeout_inds = [x["id"] for x in non_native(await page(s))]
    info("non-native before timeout: " + json.dumps(before_timeout_inds))
    await s.eval("window.__dropPineAdd = true; window.__posts = []; true")
    t0 = time.time()
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_AU2706\"]').click(); true")
    add_pending = await until_state(s, lambda x: x["link"]["symbol"] == "SINA_AU2706" and x["overlayPending"] is True, 15, "overlay pending")
    stto = await until_state(s, lambda x: x["link"]["symbol"] == "SINA_AU2706" and x["link"]["status"] == "overlay_error"
                             and not x["overlayPending"] and "15 s" in (x["link"].get("error") or ""), 25, "overlay timeout")
    await asyncio.sleep(0.3)
    p = await page(s)
    lt = stto["link"]
    check("timeout: no reply within 15 s -> overlay_error '未在 15 s 内确认' (not success), pending cleared",
          "脚本 overlay 未在 15 s 内确认" in (lt.get("error") or "") and "不视为成功" in (lt.get("error") or "")
          and "不视为成功" in p["link"]["text"] + p["link"].get("err", "") and not stto["overlayPending"]
          and any(x["cmd"] == "pine:add" and x["drop"] for x in p["posts"]), (lt, time.time() - t0))
    await s.eval("window.__dropPineAdd = false; true")
    # G5-2: the chart replies late (after the 15 s timeout) with ok:true + an id -> the orphan overlay must be removed by id
    add_key = next((x.get("key") for x in p["posts"] if x["cmd"] == "pine:add" and x["drop"]), None)
    check("timeout: dropped pine:add carried a screening key", bool(add_key) and add_key.startswith("screen-overlay-"), add_key)
    if add_key:
        await s.eval("window.dispatchEvent(new MessageEvent('message',{data:{evt:'pine',key:%s,ok:true,id:'late-orphan-1',title:'LateOrphan'},origin:location.origin})); true" % json.dumps(add_key))
        await asyncio.sleep(0.4)
        st_late = await state(s)
        p_late = await page(s)
        late_removes = [x for x in p_late["posts"] if x["cmd"] == "pine:remove" and x["id"] == "late-orphan-1"]
        check("timeout then late ok reply: orphan removed via pine:remove(id) so no hidden overlay stays; link stays overlay_error/overlayId null",
              len(late_removes) == 1 and st_late["link"]["status"] == "overlay_error" and not st_late["link"].get("overlayId")
              and "15 s" in (st_late["link"].get("error") or ""),
              (late_removes, st_late["link"], p_late["posts"][-4:]))
    nonn = non_native(p)
    info("timeout posts: " + json.dumps(p["posts"], ensure_ascii=False)[:500])
    info("timeout non-native: " + json.dumps(nonn, ensure_ascii=False)[:500])
    nonn_ids = [x["id"] for x in nonn]
    check("timeout: no new indicator added by the dropped pine:add; the old overlay was removed; user indicator kept",
          user_id in nonn_ids and strr["link"]["overlayId"] not in nonn_ids
          and len(nonn_ids) == len(before_timeout_inds) - 1,
          (nonn_ids, before_timeout_inds, strr["link"]["overlayId"]))
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_AU2706\"]').click(); true")
    stre = await until_state(s, lambda x: x["link"]["symbol"] == "SINA_AU2706" and x["link"]["status"] == "overlay_ok"
                             and not x["overlayPending"] and x["link"]["seq"] > lt["seq"], 30, "overlay after timeout")
    check("after timeout: next click adds the overlay normally", stre["link"]["status"] == "overlay_ok" and stre["link"]["overlayId"], stre["link"])

    # ---- stale with scriptConfigs ----
    await s.eval("__s5.val('A', 'within', '6'); true")
    await asyncio.sleep(0.2)
    stc = await until_state(s, lambda x: x["stale"].get("stale") is True, 8, "stale script within")
    check("script config edit (within 6) -> stale changed conditions; no auto rerun",
          "conditions" in stc["stale"]["changed"] and stc["running"] is False and stc["terminalKind"] == "done", stc["stale"])
    await s.eval("__s5.val('A', 'within', '5'); true")
    await until_state(s, lambda x: x["stale"].get("stale") is False and x["stale"].get("reason") != "no_snapshot", 8, "stale script back")
    await s.eval("__s5.cond('A', 'bar.close'); true")
    await asyncio.sleep(0.25)
    stc2 = await until_state(s, lambda x: x["stale"].get("stale") is True and "scriptConfigs" in x["stale"]["changed"], 8, "stale scriptConfigs")
    check("changing A to a base field -> stale changed conditions + scriptConfigs; no auto rerun",
          "conditions" in stc2["stale"]["changed"] and "scriptConfigs" in stc2["stale"]["changed"] and stc2["running"] is False, stc2["stale"])
    await s.eval("__s5.cond('A', 'script:breaker-fvg#SIG_UNI_FORM'); __s5.val('A', 'within', '5'); true")
    await asyncio.sleep(0.25)
    await until_state(s, lambda x: x["stale"].get("stale") is False and x["stale"].get("reason") != "no_snapshot", 8, "stale script restored")
    check("restoring the script config -> not stale again (scriptConfigs reconstruction matches snapshot)", True)
    return user_id


async def section_fallback_and_exchanges(s, hub_url):
    print("\n[8] pool 409 / retry / main-continuous fallback confirmation; exchange selection", flush=True)
    # close after the script run: executor/dispose must terminate the Pine workers
    pb = await page(s)
    check("before close: script workers are live in the top window", pb["probe"]["created"] >= 1 and pb["probe"]["live"] >= 1, pb["probe"])
    st_pre = await state(s)
    pre_nonn = [x["id"] for x in pb["frame"]["onChart"] if not x.get("native")]
    user_keep = [x for x in pre_nonn if x != st_pre["link"].get("overlayId")]
    # G5-2: close the drawer while a pine:add is in flight; a late ok reply after close must still be removed by id
    await s.eval("window.__posts = []; window.__dropPineAdd = true; true")
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_AU2706\"]').click(); true")
    pend = await until_state(s, lambda x: x["overlayPending"] is True, 15, "overlay pending before close")
    p_pend = await page(s)
    addp = next((x for x in p_pend["posts"] if x["cmd"] == "pine:add" and x["drop"]), None)
    check("close during in-flight pine:add: screening key posted and pending set",
          addp is not None and (addp.get("key") or "").startswith("screen-overlay-") and pend["overlayPending"], (addp, pend["overlayPending"]))
    await s.eval("document.getElementById('railScreen').click(); true")
    await until_state(s, lambda x: (not x["open"]) and x["engineState"] == "idle", 10, "closed before pool tests")
    if addp:
        await s.eval("window.dispatchEvent(new MessageEvent('message',{data:{evt:'pine',key:%s,ok:true,id:'late-close-1',title:'LateClose'},origin:location.origin})); true" % json.dumps(addp["key"]))
        await asyncio.sleep(0.5)
    pa = await page(s)
    close_removes = [x for x in pa["posts"] if x["cmd"] == "pine:remove" and x["id"] == "late-close-1"]
    after_nonn = [x["id"] for x in pa["frame"]["onChart"] if not x.get("native")]
    check("close with in-flight pine:add: late ok reply after close still removed by returned id; non-screening indicators unchanged",
          bool(addp) and len(close_removes) == 1 and after_nonn == user_keep and len(user_keep) >= 1,
          (close_removes, after_nonn, user_keep, pa["posts"][-5:]))
    await s.eval("window.__dropPineAdd = false; true")
    await asyncio.sleep(0.4)
    check("close after script run: all Pine workers terminated (live 0, terminated == created)",
          pa["probe"]["live"] == 0 and pa["probe"]["terminated"] == pa["probe"]["created"] and pa["probe"]["created"] >= 1, pa["probe"])
    STATE.pool_mode = "409_offer_fallback"
    STATE.clear()
    await s.eval("document.getElementById('railScreen').click(); true")
    st = await until_state(s, lambda x: x["open"] and x["engineState"] == "ready" and x["poolError"] is not None and x["pool"] is None, 30, "pool 409")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("pool 409: poolError pool_unavailable, offer fallback + retry buttons, no pool, start disabled",
          st["poolError"]["code"] == "pool_unavailable" and p["poolErrCode"] == "pool_unavailable"
          and p["hasFallbackBtn"] and p["hasRetryPoolBtn"] and "池不可用" in (p["poolMeta"] or "")
          and p["startDisabled"] is True and st["selectedExchanges"] == [], (st["poolError"], p["poolErrCode"], p["poolMeta"], p["startDisabled"]))
    # retry succeeds once the listing is back
    STATE.pool_mode = "months"
    await s.eval("__s5.click('#scrRetryPool'); true")
    st = await until_state(s, lambda x: x["poolError"] is None and x["pool"] is not None and x["pool"]["contractType"] == "listed_month", 20, "retry ok")
    await asyncio.sleep(0.2)
    p = await page(s)
    check("retry months: pool loaded, selection re-initialised to 4 active exchanges, target 5, start enabled",
          st["pool"]["count"] == 5 and st["selectedExchanges"] == ["SHFE", "INE", "DCE", "CZCE"] and p["targetCount"] == "5"
          and p["startDisabled"] is False and p["hasFallbackBtn"] is False, (st["selectedExchanges"], p["targetCount"], p["startDisabled"]))
    # refresh -> 409 -> fallback offer -> main pool
    STATE.pool_mode = "409_offer_fallback"
    await s.eval("__s5.click('#scrPoolRefresh'); true")
    await until_state(s, lambda x: x["poolError"] is not None and x["pool"] is None, 15, "refresh 409")
    await s.eval("__s5.click('#scrUseFallback'); true")
    st = await until_state(s, lambda x: x["pool"] is not None and x["pool"]["contractType"] == "main_continuous", 20, "fallback pool")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("fallback pool: contractType main_continuous, 2 instruments, fallback notice + unchecked confirm checkbox",
          st["pool"]["count"] == 2 and st["pool"]["fallbackReason"] == "month_list_unavailable"
          and p["fallbackBox"] is not None and p["fallbackBox"]["ds"].get("fallback") == "1"
          and "主连回退池" in p["fallbackBox"]["text"] and "month_list_unavailable" in p["fallbackBox"]["text"]
          and "我已知晓并使用主连回退池" in p["fallbackBox"]["text"] and p["confirmFallback"] is False
          and "主连回退池" in (p["poolMeta"] or "") and st["selectedExchanges"] == ["SHFE", "CZCE"] and p["targetCount"] == "2",
          (st["pool"], p["fallbackBox"], p["confirmFallback"], st["selectedExchanges"], p["targetCount"]))
    # start without confirmation is refused locally (no bars)
    await s.eval("__s5.setTf('M15'); __s5.setLookback(30); __s5.cond('A', 'script:breaker-fvg#SIG_UNI_FORM'); true")
    await asyncio.sleep(0.25)
    await s.eval("__s5.val('A', 'within', '5'); true")
    await asyncio.sleep(0.1)
    STATE.clear()
    await s.eval("__s5.click('#scrStart')")
    await asyncio.sleep(0.35)
    st0 = await state(s)
    p = await page(s)
    check("fallback start without checkbox refused: message names main-continuous pool + confirm checkbox; no run, no bars",
          "主连回退池" in p["cfgErrText"] and "请先勾选" in p["cfgErrText"] and "确认" in p["cfgErrText"]
          and st0["running"] is False and st0["terminalKind"] is None and len(runner_bar_reqs()) == 0, (p["cfgErrText"], st0["terminalKind"]))
    # confirm -> start ok
    await s.eval("document.getElementById('scrConfirmFallback').click(); true")
    st = await until_state(s, lambda x: x["fallbackConfirmed"] is True, 5, "fallback confirmed")
    STATE.clear()
    st = await start_new_run(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["log"] is not None
                             and x["log"].get("status") == "ok", 90, "fallback run done")
    bars = runner_bar_reqs()
    lp = log_posts()
    recs = lp[-1]["body"].get("records", []) if lp else []
    rr = next((x for x in recs if x.get("kind") == "run"), {})
    check("fallback run after confirm: 2 rows for SINA_AG0/SINA_AP0, snapshot main_continuous in log record",
          st["rows"] == 2 and st["counts"]["total"] == 2 and st["counts"]["succeeded"] == 2
          and sorted(r["query"].get("symbol") for r in bars) == ["SINA_AG0", "SINA_AP0"]
          and rr.get("contractType") == "main_continuous" and rr.get("fallbackReason") == "month_list_unavailable"
          and rr.get("exchanges") == ["CZCE", "SHFE"], (st["counts"], [r["query"].get("symbol") for r in bars], rr.get("contractType"), rr.get("fallbackReason")))
    # back to months pool
    STATE.pool_mode = "months"
    await s.eval("__s5.click('#scrPoolRefresh'); true")
    st = await until_state(s, lambda x: x["pool"] is not None and x["pool"]["contractType"] == "listed_month"
                           and x["fallbackConfirmed"] is False, 20, "back to months")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("back to months pool: 5 instruments, 4 active exchanges selected, fallback block gone, target 5",
          st["pool"]["count"] == 5 and st["selectedExchanges"] == ["SHFE", "INE", "DCE", "CZCE"] and p["fallbackBox"] is None
          and p["targetCount"] == "5", (st["pool"], st["selectedExchanges"], p["targetCount"]))

    # ---- six-exchange selection controls ----
    await s.eval("document.querySelector('#scrExList input[data-ex=\"SHFE\"]').click(); true")
    await asyncio.sleep(0.15)
    p = await page(s)
    check("uncheck SHFE: 3 selected, summary 已选 3 / 6, all-box indeterminate 部分（3/6）, targets 3",
          p["exSummary"] == "已选 3 / 6 个交易所" and p["exAll"] == {"checked": False, "indeterminate": True}
          and p["exAllState"] == "部分（3/6）" and p["targetCount"] == "3"
          and [x["ex"] for x in p["ex"] if x["checked"]] == ["INE", "DCE", "CZCE"], (p["exSummary"], p["exAll"], p["exAllState"], p["targetCount"]))
    await s.eval("document.getElementById('scrExAll').click(); true")
    await asyncio.sleep(0.15)
    p = await page(s)
    check("all box (part->all): six exchanges selected, state 全选, targets back to 5 (zero-count CFFEX/GFEX add none)",
          p["exAll"] == {"checked": True, "indeterminate": False} and p["exAllState"] == "全选"
          and all(x["checked"] for x in p["ex"]) and p["targetCount"] == "5" and p["exSummary"] == "已选 6 / 6 个交易所",
          (p["exAll"], p["exAllState"], p["targetCount"], p["exSummary"]))
    await s.eval("document.getElementById('scrExAll').click(); true")
    await asyncio.sleep(0.15)
    p = await page(s)
    check("all box (all->none): none selected, state 未选, targets 0", p["exAll"] == {"checked": False, "indeterminate": False}
          and p["exAllState"] == "未选" and p["exSummary"] == "未选交易所" and p["targetCount"] == "0" and not any(x["checked"] for x in p["ex"]),
          (p["exAll"], p["exAllState"], p["exSummary"], p["targetCount"]))
    STATE.clear()
    await s.eval("__s5.click('#scrStart')")
    await asyncio.sleep(0.3)
    p = await page(s)
    check("start with zero exchanges refused locally (至少选择一个交易所), no bars", "至少选择一个交易所" in p["cfgErrText"] and len(runner_bar_reqs()) == 0, p["cfgErrText"])

    # zero-target run: select only CFFEX + GFEX (no instruments)
    await s.eval("document.querySelector('#scrExList input[data-ex=\"CFFEX\"]').click(); document.querySelector('#scrExList input[data-ex=\"GFEX\"]').click(); true")
    await asyncio.sleep(0.2)
    p = await page(s)
    check("zero-count exchanges only: 2 selected, target count 0", p["targetCount"] == "0" and p["exSummary"] == "已选 2 / 6 个交易所", p["targetCount"])
    STATE.clear()
    st = await start_new_run(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["log"] is not None
                             and x["log"].get("status") == "ok" and x["counts"]["total"] == 0, 25, "empty target run")
    await asyncio.sleep(0.2)
    p = await page(s)
    check("empty target run: total 0 processed 0, status no_targets text, zero closed=1 bars requests",
          st["counts"]["total"] == 0 and st["counts"]["processed"] == 0 and st["statusKind"] == "no_targets"
          and "空结果：所选交易所范围内无标的" in st["statusText"] and "未发 bars 请求" in st["statusText"]
          and len(runner_bar_reqs()) == 0 and len(p["rows"]) == 0 and p["emptyRow"] == "无结果行",
          (st["counts"], st["statusKind"], st["statusText"], len(runner_bar_reqs()), p["emptyRow"]))
    lp = log_posts()
    recs = lp[-1]["body"].get("records", []) if lp else []
    rr = next((x for x in recs if x.get("kind") == "run"), {})
    check("empty target run still logged: exchanges CFFEX/GFEX, poolActiveTotal 5, total 0",
          rr.get("exchanges") == ["CFFEX", "GFEX"] and rr.get("poolActiveTotal") == 5 and (rr.get("counts") or {}).get("total") == 0,
          (rr.get("exchanges"), rr.get("poolActiveTotal"), rr.get("counts")))
    check("empty target run: CSV enabled and exports header only", p["csvDisabled"] is False, p["csvDisabled"])
    await s.eval("__s5.click('#scrCsv'); true")
    await asyncio.sleep(0.25)
    stcsv = await state(s)
    lines = [l for l in (stcsv.get("csv") or "").splitlines() if l.strip()]
    p = await page(s)
    check("empty result CSV: header line only, DOM says 0 行", len(lines) == 1 and lines[0].startswith("runId,symbol,code,name,exchange,status")
          and "0 行" in (p["csvStatus"] or ""), (lines[:2], p["csvStatus"]))
    # restore the four active exchanges
    await s.eval("for (const ex of ['CFFEX', 'GFEX']) document.querySelector('#scrExList input[data-ex=\"' + ex + '\"]').click(); true")
    await s.eval("for (const ex of ['SHFE', 'INE', 'DCE', 'CZCE']) document.querySelector('#scrExList input[data-ex=\"' + ex + '\"]').click(); true")
    await asyncio.sleep(0.2)
    p = await page(s)
    check("restore 4 active exchanges (SHFE/INE/DCE/CZCE) -> targets 5",
          p["exSummary"] == "已选 4 / 6 个交易所" and p["targetCount"] == "5"
          and [x["ex"] for x in p["ex"] if x["checked"]] == ["SHFE", "INE", "DCE", "CZCE"], (p["exSummary"], p["targetCount"]))
    return st["runId"]


async def section_panel_switch(s, hub_url):
    print("\n[9] G5-1: switching to settings/feeds while the drawer is open (no dock wipe; runtime disposed; reopen works)", flush=True)
    await s.eval("__s5.setTf('M15'); __s5.setLookback(30); __s5.cond('A', 'script:breaker-fvg#SIG_UNI_FORM'); true")
    await asyncio.sleep(0.25)
    await s.eval("__s5.val('A', 'within', '5'); true")
    await asyncio.sleep(0.15)
    STATE.clear()
    st = await start_new_run(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["log"] is not None
                             and x["log"].get("status") == "ok", 90, "script run before panel switch")
    await asyncio.sleep(0.2)
    pb = await page(s)
    base_nonn = [x["id"] for x in pb["frame"]["onChart"] if not x.get("native")]
    check("panel switch setup: script run done with live workers",
          st["rows"] == 5 and pb["probe"]["live"] >= 1, (st["counts"], pb["probe"]))
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_AP2704\"]').click(); true")
    stov = await until_state(s, lambda x: x["link"]["status"] == "overlay_ok" and not x["overlayPending"], 25, "overlay before switch")
    ov1 = stov["link"].get("overlayId")
    bundle_before = len(reqs("/vela.bundle.js"))
    # user clicks settings in the rail while the screening drawer is open
    await s.eval("document.querySelector('#rail button[data-panel=settings]').click(); true")
    await until_state(s, lambda x: (not x["open"]) and x["engineState"] == "idle", 12, "closed after settings click")
    await asyncio.sleep(0.4)
    d = json.loads(await s.eval("JSON.stringify({hidden: document.getElementById('dock').hidden, dockClass: document.getElementById('dock').className, dockText: document.getElementById('dock').innerText, dockChildren: document.getElementById('dock').children.length, hasScrPanel: !!document.getElementById('scrPanel'), panelOn: Array.from(document.querySelectorAll('#rail button.on')).map(b => b.dataset.panel), open: ScreenUI.getState().open})"))
    pa = await page(s)
    dt = d["dockText"].lower()
    check("G5-1 settings: Settings panel content stays in dock (non-empty), rail on settings, #scrPanel gone, drawer closed",
          d["hidden"] is False and d["dockChildren"] > 0 and "settings" in dt and "theme" in dt
          and d["hasScrPanel"] is False and d["panelOn"] == ["settings"] and d["open"] is False,
          (d["hidden"], d["dockChildren"], d["dockText"][:120], d["hasScrPanel"], d["panelOn"], d["open"]))
    check("G5-1 settings: screening runtime disposed (idle, no live workers, terminated==created, screen class removed)",
          pa["probe"]["live"] == 0 and pa["probe"]["terminated"] == pa["probe"]["created"]
          and "screen" not in d["dockClass"].split() and pa["frame"]["onChart"] is not None,
          (pa["probe"], d["dockClass"]))
    # settings -> feeds keeps the feeds content too
    await s.eval("document.querySelector('#rail button[data-panel=feeds]').click(); true")
    await asyncio.sleep(0.35)
    d2 = json.loads(await s.eval("JSON.stringify({hidden: document.getElementById('dock').hidden, dockText: document.getElementById('dock').innerText, dockChildren: document.getElementById('dock').children.length, hasScrPanel: !!document.getElementById('scrPanel'), panelOn: Array.from(document.querySelectorAll('#rail button.on')).map(b => b.dataset.panel), open: ScreenUI.getState().open})"))
    p2 = await page(s)
    check("G5-1 feeds: Feeds panel content rendered and visible, #scrPanel absent, runtime idle, no live workers",
          d2["hidden"] is False and d2["dockChildren"] > 0 and "feeds" in d2["dockText"].lower()
          and d2["hasScrPanel"] is False and d2["panelOn"] == ["feeds"] and d2["open"] is False and p2["probe"]["live"] == 0,
          (d2["hidden"], d2["dockChildren"], d2["dockText"][:120], d2["hasScrPanel"], d2["panelOn"], p2["probe"]))
    # switch back to screening from feeds
    await s.eval("document.getElementById('railScreen').click(); true")
    st2 = await until_state(s, lambda x: x["open"] and x["engineState"] == "ready" and x["pool"] is not None, 40, "screen opened from feeds")
    await asyncio.sleep(0.3)
    p3 = await page(s)
    check("G5-1 back to screening: drawer opens with pool loaded, panel visible, start enabled, no top bundle refetch",
          p3["hasPanel"] and "screen" in p3["dockClass"].split() and p3["dockHidden"] is False
          and st2["pool"]["count"] == 5 and p3["startDisabled"] is False and len(reqs("/vela.bundle.js")) == bundle_before,
          (p3["hasPanel"], p3["dockClass"], p3["dockHidden"], st2["pool"], p3["startDisabled"], len(reqs("/vela.bundle.js")), bundle_before))
    # config is rebuilt draft-safe on reopen; set the script condition again and verify the next row click overlays normally
    await s.eval("__s5.setTf('M15'); __s5.setLookback(30); __s5.cond('A', 'script:breaker-fvg#SIG_UNI_FORM'); true")
    await asyncio.sleep(0.25)
    await s.eval("__s5.val('A', 'within', '5'); true")
    await asyncio.sleep(0.15)
    STATE.clear()
    await start_new_run(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["log"] is not None
                        and x["log"].get("status") == "ok", 90, "script run after panel switch")
    await asyncio.sleep(0.2)
    pbundle = len(reqs("/vela.bundle.js"))
    await s.eval("document.querySelector('#scrTbody tr[data-symbol=\"SINA_AP2704\"]').click(); true")
    st4 = await until_state(s, lambda x: x["link"]["status"] == "overlay_ok" and not x["overlayPending"] and x["link"].get("overlayId"), 30, "overlay after panel switch")
    p4 = await page(s)
    ids4 = [x["id"] for x in p4["frame"]["onChart"] if not x.get("native")]
    ov2 = st4["link"].get("overlayId")
    check("G5-1 after switching back: script run + row click overlays normally; previous overlay gone; user indicators kept; exactly one screening overlay",
          st4["link"]["status"] == "overlay_ok" and ov2 and ov1 and ov1 != ov2 and ov1 not in ids4
          and ids4 == base_nonn + [ov2] and len(reqs("/vela.bundle.js")) == pbundle,
          (st4["link"], ids4, base_nonn, ov1, ov2, len(reqs("/vela.bundle.js")), pbundle))
    return st2["runId"]


async def section_failures(s, hub_url):
    print("\n[9] all failed / partial failure / insufficient (all+partial) / no match / log failure", flush=True)
    # A is script event within 5, tf M15, lookback 30, 4 exchanges, months pool
    # ---- all failed -> run.error all_failed ----
    STATE.bars_mode = "fail_all"
    STATE.clear()
    st = await start_new_run(s, lambda x: x["terminalKind"] == "error" and not x["running"] and x["log"] is not None, 30, "all failed")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("all failed: status all_failed (5/5), counts failed 5, no forwards log POST (skipped run_error)",
          st["statusKind"] == "all_failed" and "全部失败" in st["statusText"] and "5/5" in st["statusText"]
          and st["counts"] == {"total": 5, "processed": 5, "succeeded": 0, "skipped": 0, "failed": 5}
          and st["log"]["status"] == "skipped" and len(log_posts()) == 0 and p["log"]["ds"].get("status") == "skipped"
          and "未提交（run_error）" in p["log"]["text"], (st["statusKind"], st["statusText"], st["counts"], st["log"], len(log_posts())))
    check("all failed: 5 rows state=failed, issue detail shows fetch_error per symbol; no fake values",
          len(p["rows"]) == 5 and all(r["state"] == "failed" and r["status"] == "issue" and "fetch_error" in r["stateText"] for r in p["rows"])
          and len(p["issues"]) == 5 and all(x["kind"] == "failed" for x in p["issues"]),
          ([(r["state"], r["stateText"]) for r in p["rows"]][:2], p["issues"][:1]))
    check("all failed: progress shows 运行错误, status text 全部失败; rerun/start enabled, cancel disabled",
          "运行错误" in p["progress"]["text"] and st["statusKind"] == "all_failed" and p["startDisabled"] is False
          and p["rerunDisabled"] is False and p["cancelDisabled"] is True, p["progress"])
    await snap(s, "05_all_failed.png")
    STATE.bars_mode = "ok"

    # ---- partial failure ----
    STATE.bars_fail_symbols = {"SINA_SC2704"}
    STATE.clear()
    st = await start_new_run(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["log"] is not None
                             and x["log"].get("status") == "ok" and x["counts"]["failed"] == 1, 90, "partial failure done")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("partial failure: succeeded 4, failed 1, status partial_failure",
          st["counts"] == {"total": 5, "processed": 5, "succeeded": 4, "skipped": 0, "failed": 1}
          and st["statusKind"] == "partial_failure" and "部分失败" in st["statusText"] and "失败 1" in st["statusText"],
          (st["counts"], st["statusKind"], st["statusText"]))
    scrow = next(r for r in p["rows"] if r["symbol"] == "SINA_SC2704")
    others = [r for r in p["rows"] if r["symbol"] != "SINA_SC2704"]
    check("partial failure: failed symbol isolated (SC failed/fetch_error), other 4 evaluated normally",
          scrow["state"] == "failed" and "fetch_error" in scrow["stateText"] and all(r["status"] == "ok" for r in others)
          and len(p["issues"]) == 1 and p["issues"][0]["symbol"] == "SINA_SC2704" and p["issues"][0]["kind"] == "failed",
          (scrow, p["issues"]))
    check("partial failure: forward log still posted (run done)", len(log_posts()) == 1, len(log_posts()))
    STATE.bars_fail_symbols = set()

    # ---- insufficient all ----
    STATE.bars_mode = "few_all"
    STATE.clear()
    st = await start_new_run(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["log"] is not None
                             and x["log"].get("status") == "ok" and x["counts"]["skipped"] == 5, 45, "insufficient all")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("insufficient all: skipped 5, status insufficient_all, rows state=insufficient",
          st["counts"] == {"total": 5, "processed": 5, "succeeded": 0, "skipped": 5, "failed": 0}
          and st["statusKind"] == "insufficient_all" and "数据不足：全部 5 个标的" in st["statusText"]
          and len(p["rows"]) == 5 and all(r["state"] == "insufficient" and r["status"] == "issue"
                                         and "数据不足（insufficient_bars）" in r["stateText"] for r in p["rows"])
          and len(p["issues"]) == 5 and all(x["kind"] == "skipped" for x in p["issues"]),
          (st["counts"], st["statusKind"], st["statusText"], [(r["state"], r["stateText"]) for r in p["rows"]][:2], p["issues"][:1]))
    check("insufficient all: log still done/ok (a complete scan with no data to evaluate is not a failure)", len(log_posts()) == 1,
          len(log_posts()))
    STATE.bars_mode = "ok"

    # ---- insufficient partial ----
    STATE.bars_few_symbols = {"SINA_M2705", "SINA_SC2704"}
    STATE.clear()
    st = await start_new_run(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["log"] is not None
                             and x["log"].get("status") == "ok" and x["counts"]["skipped"] == 2, 90, "insufficient partial")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("insufficient partial: succeeded 3, skipped 2, status insufficient_partial, skipped detail only",
          st["counts"] == {"total": 5, "processed": 5, "succeeded": 3, "skipped": 2, "failed": 0}
          and st["statusKind"] == "insufficient_partial" and "数据不足（部分）" in st["statusText"]
          and sorted(x["symbol"] for x in p["issues"]) == ["SINA_M2705", "SINA_SC2704"] and all(x["kind"] == "skipped" for x in p["issues"])
          and all(r["state"] == "insufficient" for r in p["rows"] if r["symbol"] in ("SINA_M2705", "SINA_SC2704"))
          and all(r["state"] in ("matched", "not_matched") for r in p["rows"] if r["symbol"] not in ("SINA_M2705", "SINA_SC2704")),
          (st["counts"], st["statusKind"], st["statusText"], p["issues"]))
    STATE.bars_few_symbols = set()

    # ---- no match with base fields ----
    await s.eval("__s5.cond('A', 'bar.close'); true")
    await asyncio.sleep(0.25)
    await s.eval("__s5.op('A', 'gt'); __s5.val('A', 'value', '9999'); true")
    await asyncio.sleep(0.2)
    STATE.clear()
    st = await start_new_run(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["log"] is not None
                             and x["log"].get("status") == "ok" and x["terminalKind"] == "done" and x["counts"]["succeeded"] == 5
                             and x["statusKind"] in ("no_match", "done_matched"), 35, "no match")
    await asyncio.sleep(0.2)
    p = await page(s)
    check("no match: succeeded 5, matched 0, status no_match, all rows not_matched, no issue list",
          st["counts"] == {"total": 5, "processed": 5, "succeeded": 5, "skipped": 0, "failed": 0}
          and st["statusKind"] == "no_match" and "空结果（无命中）" in st["statusText"]
          and all(r["state"] == "not_matched" for r in p["rows"]) and len(p["issues"]) == 0, (st["counts"], st["statusKind"], st["statusText"]))

    # ---- forward log failure does not block the result ----
    STATE.log_mode = "fail"
    await s.eval("__s5.val('A', 'value', '100'); true")
    await asyncio.sleep(0.2)
    STATE.clear()
    st = await start_new_run(s, lambda x: x["terminalKind"] == "done" and not x["running"] and x["log"] is not None
                             and x["log"].get("status") == "failed", 35, "log fail")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("log failure: run still done (3/5 matched), log status failed with HTTP 500, message says non-blocking",
          st["statusKind"] == "done_matched" and st["rows"] == 5 and st["log"]["status"] == "failed"
          and p["log"]["ds"].get("status") == "failed" and "前向记录提交失败" in p["log"]["text"]
          and "500" in p["log"]["text"] and "不阻塞筛选结果" in p["log"]["text"] and len(log_posts()) == 1,
          (st["statusKind"], st["log"], p["log"], len(log_posts())))
    STATE.log_mode = "ok"
    return st["runId"]


async def section_memory_and_final_close(s, hub_url):
    print("\n[10] timeframe memory across drawer reopen/reload; final close disposes everything", flush=True)
    await s.eval("__s5.setTf('H1'); true")
    await asyncio.sleep(0.2)
    await s.eval("document.getElementById('railScreen').click(); true")
    await until_state(s, lambda x: (not x["open"]) and x["engineState"] == "idle", 10, "closed for tf memory")
    await s.eval("document.getElementById('railScreen').click(); true")
    st = await until_state(s, lambda x: x["open"] and x["engineState"] == "ready" and x["pool"] is not None, 30, "reopen tf memory")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("reopen: panel tf remembers H1 (localStorage chartHubScreenTf), clean state",
          p["tf"] == "H1" and p["tfStore"] == "H1" and st["terminalKind"] is None and st["rows"] == 0, (p["tf"], p["tfStore"]))
    # reload the page: flag stays on, drawer starts closed, tf still H1 on open
    STATE.clear()
    await goto(s, hub_url + "/hub/hub.html?screen=1")
    await until(s, "typeof ScreenUI === 'object' && !!document.getElementById('railScreen')")
    await asyncio.sleep(0.3)
    pre = await state(s)
    check("reload: flag remembered (rail present, drawer closed, idle, no pool request yet)",
          pre is not None and pre["open"] is False and pre["engineState"] == "idle" and len(reqs("/api/screening/pool")) == 0, pre)
    await s.eval("document.getElementById('railScreen').click(); true")
    await until_state(s, lambda x: x["open"] and x["engineState"] == "ready" and x["pool"] is not None, 35, "reload open ready")
    await asyncio.sleep(0.25)
    p = await page(s)
    check("reload + open: panel tf still H1, drawer usable", p["tf"] == "H1" and p["tfStore"] == "H1" and p["startDisabled"] is False, p["tf"])
    await s.eval("__s5.setTf('M15'); true")
    await asyncio.sleep(0.15)
    # final close: runtime disposed, no panel, no overlay, no live worker
    await s.eval("document.getElementById('railScreen').click(); true")
    st = await until_state(s, lambda x: (not x["open"]) and x["engineState"] == "idle", 12, "final close")
    await asyncio.sleep(0.5)
    p = await page(s)
    check("final close: drawer closed, dock hidden, #scrPanel removed, engine idle, no live workers, no panel",
          (not p["hasPanel"]) and p["dockHidden"] and "screen" not in p["dockClass"].split()
          and st["pool"] is None and st["engineState"] == "idle" and p["probe"]["live"] == 0,
          (st["engineState"], p["hasPanel"], p["dockHidden"], p["probe"]))
    check("final close: INDS still untouched (0 user indicators changed by screening)",
          p["inds"] == 0 and p["indsRaw"] in (None, "[]"), (p["inds"], p["indsRaw"]))
    return True


SECTION_FUNCS = [section_off, section_open_and_layout, section_validation, section_base_run, section_stale,
                 section_cancel_and_close, section_script_and_overlay, section_fallback_and_exchanges,
                 section_panel_switch, section_failures, section_memory_and_final_close]


async def run_all(s, hub_url):
    for fn in SECTION_FUNCS:
        try:
            await fn(s, hub_url)
        except Exception as e:
            check("section %s raised" % fn.__name__, False, repr(e))
            info("continuing after section error")


def main():
    os.makedirs(OUTDIR, exist_ok=True)
    if not os.path.isfile(SCRIPT_PATH):
        print("missing my-pine script copy:", SCRIPT_PATH)
        return 2
    if not os.path.isfile(CHROME):
        print("missing Chrome:", CHROME)
        return 2
    assert SCRIPT_SHA == EXPECTED_SHASH, (SCRIPT_SHA, EXPECTED_SHASH)

    http_port = free_port()
    cdp_port = free_port()
    assert cdp_port != http_port
    httpd = QuietServer(("127.0.0.1", http_port), Handler)
    th = threading.Thread(target=httpd.serve_forever, daemon=True)
    th.start()
    hub_url = "http://127.0.0.1:%d" % http_port

    profile = os.path.join(tempfile.gettempdir(), "tradex-s5-chrome-%d" % os.getpid())
    shutil.rmtree(profile, ignore_errors=True)
    os.makedirs(profile, exist_ok=True)
    chrome_log = open(os.path.join(OUTDIR, "chrome_s5.log"), "w", encoding="utf-8")
    chrome = subprocess.Popen([CHROME, "--headless=new", "--remote-debugging-port=%d" % cdp_port, "--user-data-dir=" + profile,
                               "--window-size=1600,1000", "--no-first-run", "--no-default-browser-check", "--disable-gpu",
                               "--disable-extensions", "--disable-sync", "--disable-background-networking", "--mute-audio",
                               "about:blank"], stdout=chrome_log, stderr=chrome_log)
    code = 0
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    try:
        # wait for CDP
        t0 = time.time()
        ver = None
        while time.time() - t0 < 25:
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d/json/version" % cdp_port, timeout=1) as r:
                    ver = json.loads(r.read())
                    break
            except Exception:
                time.sleep(0.2)
        if not ver:
            raise RuntimeError("CDP not reachable on %d" % cdp_port)
        tgt = None
        t0 = time.time()
        while time.time() - t0 < 10 and not tgt:
            with urllib.request.urlopen("http://127.0.0.1:%d/json/list" % cdp_port, timeout=2) as r:
                lst = json.loads(r.read())
            tgt = next((t for t in lst if t.get("type") == "page"), None)
            if not tgt:
                time.sleep(0.2)
        if not tgt:
            raise RuntimeError("no page target")

        async def runner():
            async with websockets.connect(tgt["webSocketDebuggerUrl"], max_size=None) as ws:
                s = Session(ws)
                await s.call("Page.enable")
                await s.call("Runtime.enable")
                await s.call("Page.addScriptToEvaluateOnNewDocument", {"source": PROBE_JS})
                await run_all(s, hub_url)
                excs = s.exceptions()
                check("no uncaught JS exceptions during the whole run", len(excs) == 0, excs[:3])
                try:
                    await s.call("Page.close")
                except Exception:
                    pass
                return excs
        excs = loop.run_until_complete(runner())
    except Exception as e:
        check("harness", False, repr(e))
        excs = []
        code = 1
    finally:
        try:
            loop.close()
        except Exception:
            pass
        for p in (chrome,):
            if p and p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=6)
                except Exception:
                    p.kill()
        chrome_log.close()
        httpd.shutdown()
        httpd.server_close()
        shutil.rmtree(profile, ignore_errors=True)

    fails = [r for r in RESULTS if not r["ok"]]
    report = {"ok": len(fails) == 0, "total": len(RESULTS), "failed": len(fails),
              "results": RESULTS, "exceptions": excs,
              "scriptSha256": SCRIPT_SHA, "expectedSha256": EXPECTED_SHASH,
              "requestsSeen": len(STATE.all_reqs())}
    with open(os.path.join(OUTDIR, "screening_ui_report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=1)
    print("\n%d checks, %d failed -> %s" % (len(RESULTS), len(fails), os.path.join(OUTDIR, "screening_ui_report.json")), flush=True)
    if fails:
        print("failed: " + "; ".join(r["name"] for r in fails), flush=True)
    return 0 if not fails and code == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
