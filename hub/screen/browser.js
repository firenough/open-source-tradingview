// Screen v1 browser adapter (S3): on-demand Vela bundle load, PineWorkerEngine worker wrapper and
// executor factory. This is the only screen module allowed to touch browser globals, the Vela bundle
// and the network (bundle fetch). Nothing here runs until the screening feature calls it.
//
// Host rule (contract.md section 8, S0 conclusion): load /vela.bundle.js only when screening opens,
// create independent PineWorkerEngine instance(s) (never reuse the chart worker), verify the bundle
// SHA-256 before injecting it, and terminate workers on cancel/dispose.
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./contract.js"), require("./fields.js"), require("./snapshot.js"), require("./executor.js"));
  } else {
    root.ScreenBrowser = factory(root.ScreenContract, root.ScreenFields, root.ScreenSnapshot, root.ScreenExecutor);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (contract, fields, snapshot, executor) {
  "use strict";

  const VELA_BUNDLE_URL = "/vela.bundle.js";
  const EXPECTED_BUNDLE_SHA256 = snapshot.VELA_BUNDLE_SHA256;
  const MAX_WORKERS = 8;

  function codedError(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
  }

  // Load and inject /vela.bundle.js on demand after checking its SHA-256. Rejects with
  // code "bundle_load_failed" or "bundle_hash_mismatch"; the caller must degrade (no silent fallback).
  async function loadVelaBundle(options) {
    options = options || {};
    const g = globalThis;
    if (g.VelaLab && g.VelaLab.PineWorkerEngine) return { loaded: false, already: true, sha256: options.expectedSha256 || EXPECTED_BUNDLE_SHA256 };
    if (typeof fetch !== "function" || typeof document === "undefined") {
      throw codedError("bundle_load_failed", "loadVelaBundle requires a browser page");
    }
    const url = options.url || VELA_BUNDLE_URL;
    const expected = options.expectedSha256 === undefined ? EXPECTED_BUNDLE_SHA256 : options.expectedSha256;
    let res;
    try { res = await fetch(url, { cache: "no-store" }); }
    catch (e) { throw codedError("bundle_load_failed", "vela bundle request failed: " + String((e && e.message) || e)); }
    if (!res.ok) throw codedError("bundle_load_failed", "vela bundle HTTP " + res.status);
    const text = await res.text();
    const sha256 = contract.sha256Hex(text);
    if (expected && sha256 !== expected) {
      throw codedError("bundle_hash_mismatch", "vela bundle sha256 " + sha256 + " != expected " + expected);
    }
    // Inline classic scripts execute synchronously during appendChild(), so do not wait for onload
    // (inline scripts do not fire load events in Chromium). Verify VelaLab right after injection.
    const el = document.createElement("script");
    el.setAttribute("data-screen-vela", "1");
    el.setAttribute("data-screen-vela-sha256", sha256);
    el.textContent = text;
    try { (document.head || document.documentElement).appendChild(el); }
    catch (e) { throw codedError("bundle_load_failed", "vela bundle script injection failed: " + String((e && e.message) || e)); }
    if (!(g.VelaLab && g.VelaLab.PineWorkerEngine)) {
      throw codedError("bundle_load_failed", "VelaLab.PineWorkerEngine missing after bundle load");
    }
    return { loaded: true, already: false, sha256: sha256, chars: text.length };
  }

  // One independent worker slot backed by a private VelaLab.PineWorkerEngine. The engine (and its Web
  // Worker) is created lazily on the first prepare(), so base-fields-only runs never spawn a worker.
  class BrowserWorker {
    constructor() {
      this._engine = null;
      this._prepared = null;
      this._preparedKey = null;
      this._pending = null;
      this._seq = 0;
      this._gen = 0;
    }

    _ensureEngine() {
      if (!this._engine) {
        const V = globalThis.VelaLab;
        if (!V || !V.PineWorkerEngine) throw codedError("bundle_load_failed", "VelaLab.PineWorkerEngine is not loaded");
        this._engine = new V.PineWorkerEngine();
      }
      return this._engine;
    }

    async prepare(source, key) {
      if (this._pending) throw codedError("worker_busy", "worker is executing another symbol");
      const engine = this._ensureEngine();
      const gen = ++this._gen;
      const handle = await engine.prepare(source, key);
      // Terminate/dispose while prepare was pending invalidates the late handle (generation guard).
      if (this._gen !== gen || this._engine !== engine) {
        throw new executor.CancelledError("worker was terminated while prepare was pending");
      }
      this._prepared = handle;
      this._preparedKey = key;
      return handle;
    }

    execute(prepared, opts) {
      opts = opts || {};
      const self = this;
      return new Promise((resolve, reject) => {
        let settled = false;
        let session = null;
        const warnings = [];
        const seq = ++this._seq;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          if (self._pending && self._pending.seq === seq) self._pending = null;
          fn(value);
        };
        const stopSession = () => {
          try { if (session && typeof session.stop === "function") session.stop(); } catch (_) { /* ignore */ }
        };
        this._pending = {
          seq: seq,
          cancel: (err) => { stopSession(); finish(reject, err); },
        };
        try {
          const engine = this._ensureEngine();
          const req = {
            prepared: prepared,
            market: { symbol: opts.symbol, timeframe: contract.pineTimeframe(opts.timeframe) },
            bars: opts.bars,
            inputs: opts.inputs || {},
            mode: "static",
            fetchSeries: typeof opts.fetchSeries === "function" ? opts.fetchSeries : undefined,
          };
          session = engine.execute(req, {
            onModel: () => {},
            onWarning: (w) => { warnings.push(String((w && w.message) || w)); },
            onError: (e) => {
              stopSession();
              finish(reject, codedError("eval_error", String((e && e.message) || e)));
            },
            onDone: async () => {
              try {
                const ctx = session && typeof session.getContext === "function" ? await session.getContext(["plots"]) : null;
                const plots = ctx && ctx.plots ? ctx.plots : {};
                stopSession();
                finish(resolve, { plots: plots, warnings: warnings });
              } catch (e) {
                stopSession();
                finish(reject, codedError("eval_error", String((e && e.message) || e)));
              }
            },
          });
        } catch (e) {
          finish(reject, e);
        }
      });
    }

    // Kill the worker and invalidate the prepared handle. Pending execute rejects as cancelled; the next
    // prepare() creates a fresh PineWorkerEngine.
    terminate() {
      this._gen++;
      const pending = this._pending;
      this._pending = null;
      const engine = this._engine;
      this._engine = null;
      this._prepared = null;
      this._preparedKey = null;
      try { if (engine && typeof engine.terminate === "function") engine.terminate(); } catch (_) { /* ignore */ }
      if (pending) pending.cancel(codedError("cancelled", "worker terminated"));
    }

    dispose() { this.terminate(); }
  }

  // Logical cores, capped at 8 (v1 reference: 8 workers on the 8-core reference machine).
  function defaultConcurrency() {
    const nav = typeof navigator !== "undefined" ? navigator : null;
    const cores = nav && nav.hardwareConcurrency ? Number(nav.hardwareConcurrency) : 4;
    return Math.max(1, Math.min(MAX_WORKERS, Number.isFinite(cores) ? Math.trunc(cores) : 4));
  }

  async function createBrowserExecutor(options) {
    options = options || {};
    if (options.loadBundle !== false) await loadVelaBundle(options.bundle);
    const concurrency = Math.max(1, Math.min(MAX_WORKERS, options.concurrency || options.workers || defaultConcurrency()));
    const engines = [];
    for (let i = 0; i < concurrency; i++) engines.push(new BrowserWorker());
    return new executor.ScreenExecutor({
      engines: engines,
      concurrency: concurrency,
      maxConcurrency: MAX_WORKERS,
      catalog: options.catalog || fields.CATALOG,
      engineVersion: options.engineVersion || snapshot.CURRENT_ENGINE_VERSION,
      timeoutMs: options.timeoutMs,
      sources: options.sources,
    });
  }

  return {
    VELA_BUNDLE_URL: VELA_BUNDLE_URL,
    EXPECTED_BUNDLE_SHA256: EXPECTED_BUNDLE_SHA256,
    MAX_WORKERS: MAX_WORKERS,
    loadVelaBundle: loadVelaBundle,
    BrowserWorker: BrowserWorker,
    defaultConcurrency: defaultConcurrency,
    createBrowserExecutor: createBrowserExecutor,
  };
});
