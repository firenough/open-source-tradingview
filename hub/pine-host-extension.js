// TradeX host extension for the Pine engine (P1-a / P1-b, 2026-12-03).
//
// Everything in here used to live inline in vela.html. Keeping it in its own file means an engine rebuild
// touches only vela.bundle.js; our symbolInfo / library / drawing patches survive untouched and can be
// compared against the vanilla engine with ?pineHost=0.
//
// Load order (vela.html): vela.bundle.js -> THIS FILE -> theme.js / lab.js -> the inline page script.
// The class is exposed both as a global lexical binding and on window so the page can use either.
(function () {
  "use strict";

  const VelaLab = window.VelaLab;
  const params = new URLSearchParams(location.search);
  const debug = params.get("pineDebug") === "1";
  const enabled = params.get("pineHost") !== "0";

  // window.__pineTrace is the host-side diagnostic record. It never changes engine behaviour: we only
  // observe data the host already receives (execute requests / onModel / script:run). ?pineDebug=1 also
  // mirrors each record to console.debug. Capped so a long session cannot grow it without bound.
  const trace = [];
  const MAX_TRACE = 600;
  const t0 = Date.now();
  function record(ev, data) {
    const row = Object.assign({ ev, t: Date.now() - t0, wall: Date.now() }, data || {});
    if (trace.length < MAX_TRACE) trace.push(row);
    else { trace.shift(); trace.push(row); }
    if (debug) console.debug("[pine:diag]", row);
    return row;
  }
  window.__pineTrace = trace;
  window.TradeXPineHost = { debug, enabled, trace, record, version: "p1-2026-12-03" };
  record("host:init", { debug, enabled });

  function hashSig(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return (h >>> 0).toString(16);
  }

  // Pine v6 libraries: resolve `import user/library/version as alias` from local files only,
  // hub/pine-libraries/<user>/<library>/<version>.pine (served by /api/pine-library). Nothing is downloaded.
  const pineLibraryResolver = async (_path, ids) => {
    try {
      const { user, name, version } = ids || {};
      const r = await fetch(`/api/pine-library?user=${encodeURIComponent(user || "")}&name=${encodeURIComponent(name || "")}&version=${encodeURIComponent(version || "")}`);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error("library request failed: " + r.status);
      return await r.text();
    } catch (e) { console.warn("pine library resolver", e); return null; }
  };

  // Pine symbol facts for the chart's own symbol (2026-11-30). Vela hands the engine a market with no
  // symbolInfo, so request.security() had no timezone/session to close its candles with: every
  // higher-timeframe value came out na and a pasted indicator that reads a daily series drew nothing.
  // A bare ticker (no "lab:") also lets the engine ask the hub's provider for that series.
  function pineSymbolFacts(market) {
    const bare = String((market && market.symbol) || "").replace(/^lab:/, "").replace(/;.*$/, "");
    const s = (window.LabSymbols || []).find((x) => x.ticker === bare) || {};
    const src = s.source || "", grp = s.group || "";
    const ny = /_us$/.test(src), tz = ny ? "America/New_York" : /deriv|okx|coinbase|kraken|bybit/.test(src) ? "Etc/UTC" : "Asia/Shanghai";
    const spec = instrumentSpec(s);
    return {
      ticker: bare, tickerid: bare, main_tickerid: bare, prefix: "", root: bare.replace(/[0-9_]+$/, ""),
      description: s.name || bare, type: /crypto/.test(grp) ? "crypto" : /forex/.test(grp) ? "forex" : /index/.test(grp) ? "index" : "commodity",
      basecurrency: (s.name || bare).split(" ")[0], currency: ny ? "USD" : "CNY",
      timezone: tz, session: ny ? "0930-1600" : "0000-2400",
      mintick: spec.mintick, minmove: spec.minmove, pricescale: spec.pricescale, pointvalue: spec.pointvalue,
      has_intraday: true, has_daily: true, has_weekly_and_monthly: true,
    };
  }

  const lastPineModel = new Map();     // instanceId -> { n: drawing count, sig: inputs }
  const runSeq = new Map();            // instanceId -> run counter (diagnostics only)
  const Base = (VelaLab && VelaLab.PineWorkerEngine) || null;

  class HubPineEngine extends (Base || class {}) {
    constructor() {
      if (!Base) throw new Error("pine-host-extension: VelaLab.PineWorkerEngine is unavailable");
      // ?pineHost=0 keeps the vanilla engine (no local library resolver).
      super(enabled ? { importResolver: pineLibraryResolver } : {});
    }
    execute(req, handlers) {
      const id = (req && req.prepared && req.prepared.token && req.prepared.token.instanceId) || "pine";
      const sig = JSON.stringify((req && req.inputs) || {});
      const seq = (runSeq.get(id) || 0) + 1;
      runSeq.set(id, seq);
      const injected = !!(enabled && req && req.market && !req.market.symbolInfo);
      record("execute", { id, run: seq, sig: hashSig(sig), injected });

      if (injected) {
        const facts = pineSymbolFacts(req.market);
        req = { ...req, market: { ...req.market, symbol: facts.ticker, symbolInfo: facts } };
      }
      const h = Object.create(handlers);
      // P0 (2026-12-04): warnings and errors the engine raises only reach its own handlers, so the page could
      // never show them. Mirror them into the trace (and a DOM event the shell forwards to Diagnostics), then
      // pass them through untouched.
      h.onWarning = (w) => {
        const row = record("warning", { id, run: seq, message: String((w && w.message) || w).slice(0, 300), method: (w && w.method) || null, bar: (w && w.bar) });
        try { window.dispatchEvent(new CustomEvent("pine:diag", { detail: { ev: "warning", id, run: seq, message: row.message, method: row.method, bar: row.bar } })); } catch (_) {}
        if (typeof handlers.onWarning === "function") handlers.onWarning(w);
      };
      h.onError = (e) => {
        const msg = String((e && e.message) || e).slice(0, 300);
        record("error", { id, run: seq, error: msg });
        try { window.dispatchEvent(new CustomEvent("pine:diag", { detail: { ev: "error", id, run: seq, error: msg } })); } catch (_) {}
        if (typeof handlers.onError === "function") handlers.onError(e);
      };
      h.onModel = (model) => {
        if (!model) return;
        const labels = (model.labels || []).length;
        const lines = (model.lines || []).length;
        const boxes = (model.boxes || []).length;
        const polylines = (model.polylines || []).length;
        // 2026-12-03: FM script C1-C6 tags vanish after hide/show while LTF labels survive.
        // Count role-tag-shaped labels (C1..C6 / XC2..XC6) separately so a model-level loss
        // is visible in the trace instead of hiding inside the label total.
        const roleAll = (model.labels || []).filter((l) => /^X?C\d/.test(String((l && l.text) || "").trim()));
        const roleTags = roleAll.length;
        // 2026-12-03: dump EVERY label (text + x + textColor + style) so HTF role tags can be
        // told apart from LTF setup-stage tags that share the same C1..C6 text.
        const labelDetail = (model.labels || []).map((l) => ({
          t: String((l && l.text) || "").trim(),
          x: l && (l.x ?? l.barIndex ?? l.time ?? l.price),
          y: l && (l.y ?? l.price ?? l.value),
          c: l && l.textColor,
          s: l && l.style,
        }));
        const n = labels + lines + boxes + polylines;
        const prev = lastPineModel.get(id);
        let kept = false;
        // Feeding a forming bar back into the engine re-runs the script. For scripts that build their picture
        // from request.security() the re-run can come back with only the leftover objects (2026-11-30: a
        // 3705-line v6 indicator went from 48 labels / 96 lines / 26 boxes to 10 / 16 / 8, all of them the
        // future HTF candles). Vela replaces the drawing set with whatever the model says, so the chart went
        // blank mid-session. Keep the complete picture when a re-run collapses like that; a real input
        // change (different sig) is never blocked.
        if (enabled && prev && prev.sig === sig && prev.n >= 20 && n > 0 && n < prev.n * 0.4) {
          kept = true;
          console.debug(`[pine] kept the previous drawing set for ${id}: re-run returned ${n} objects, last full run had ${prev.n}`);
        }
        record("model", { id, run: seq, n, labels, lines, boxes, polylines, roleTags, kept, sameSig: !!prev && prev.sig === sig, prevN: prev ? prev.n : 0, labelDetail, labelKeys: roleAll.length ? Object.keys(roleAll[0]).join(",") : "" });
        if (kept) return;
        if (n > 0) lastPineModel.set(id, { n, sig });
        if (!window.HubSettingsLoad().indicatorBars && model.barColors) model = { ...model, barColors: undefined };
        handlers.onModel(model);
      };
      const out = super.execute(req, h);
      if (out && typeof out.then === "function") {
        out.then(
          () => record("done", { id, run: seq }),
          (e) => record("error", { id, run: seq, error: String((e && e.message) || e).slice(0, 200) })
        );
      }
      return out;
    }
  }

  // ---------------------------------------------------------------------------------------------------------
  // Contract facts the Pine engine needs. The free feeds send raw prices and no contract size, so this only states
  // what can be defended: price precision — `digits` from the symbol table when the feed sends it (Deriv does),
  // otherwise 2 — and the contract size for the metals, where "1 lot = 100 oz gold / 5 000 oz silver" is the
  // standard CFD contract. Everything else keeps pointvalue 1, i.e. "one unit": inventing a lot size would scale
  // every backtest P&L by a factor nobody can verify. Before this, everything was mintick 0.01 / pointvalue 1, so
  // gold P&L was 100x small and an FX tick of slippage cost 1 000x too much.
  const METAL_CONTRACT = { XAUUSD: 100, XAGUSD: 5000 };
  function instrumentSpec(sym) {
    const s = sym || {};
    const d = Number.isFinite(+s.digits) ? Math.max(0, Math.min(8, Math.round(+s.digits))) : 2;
    const ticker = String(s.ticker || "").toUpperCase()
      .replace(/^(SINAUS|SINAC|SINA|BINF|BYBIT_S_|BYBIT_I_|BYBIT_|OKX|KRK|CB|RMT|FRX|CRY)_?/, "");
    const base = ticker.replace(/[0-9_]+$/, "");
    return { digits: d, pricescale: 10 ** d, mintick: +(10 ** -d).toFixed(12), minmove: 1,
             pointvalue: METAL_CONTRACT[base] || 1 };
  }
  // The page's own datafeed (vela.html getSymbolInfo) uses the same numbers instead of its own hardcoded 0.01/1.
  window.HubInstrumentSpec = instrumentSpec;

  window.HubPineEngine = HubPineEngine;
})();
