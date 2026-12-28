// Screen v1 executor: bars validation, condition evaluation (event/state/metric, within, matchedBar,
// evaluatedBar, no short-circuit), base-field math, script column extraction via an injected engine
// adapter, worker pool with bounded concurrency (cap 8) and cancellation/runId invalidation (S3).
//
// Pure module: no rendering/network globals, no engine import. The browser adapter lives in
// browser.js (PineWorkerEngine); tests inject mock adapters or a Node engine wrapper.
//
// Engine adapter contract (one per worker slot):
//   prepare(source, key) -> Promise<preparedHandle>
//   execute(preparedHandle, {symbol, timeframe, bars, inputs, fetchSeries?}) -> Promise<{plots: {key: [{time,value}]}}>
//   terminate() -> void   (kills the worker; the next prepare/execute must rebuild it)
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./contract.js"), require("./snapshot.js"));
  else root.ScreenExecutor = factory(root.ScreenContract, root.ScreenSnapshot);
})(typeof globalThis !== "undefined" ? globalThis : this, function (contract, snapshot) {
  "use strict";

  const DEFAULT_TIMEOUT_MS = 30000;
  const MAX_WORKERS = 8;
  const RETRYABLE = {
    fetch_error: true,
    insufficient_bars: true,
    eval_error: true,
    missing_column: false,
    data_error: false,
    invalid_bars: false,
    timeout: true,
    cancelled: true,
  };

  class CancelledError extends Error {
    constructor(message) {
      super(message || "cancelled");
      this.name = "CancelledError";
      this.code = "cancelled";
    }
  }
  function codeError(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
  }
  function makeIssue(code, message, details) {
    const iss = { code: code, message: String(message), retryable: RETRYABLE[code] === true };
    if (details !== undefined) iss.details = details;
    return iss;
  }
  function has(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }
  function isFiniteNumber(v) { return typeof v === "number" && Number.isFinite(v); }

  // ---- bars validation ------------------------------------------------------------------------
  // Contract: time = Unix milliseconds (integer), strictly ascending and unique; OHLCV finite;
  // volume >= 0; low <= min(open, close) <= max(open, close) <= high.
  function validateBars(bars) {
    if (!Array.isArray(bars)) return { ok: false, message: "bars must be an array" };
    let prevTime = -Infinity;
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      const fail = (msg) => ({ ok: false, index: i, message: "bar[" + i + "]: " + msg });
      if (b === null || typeof b !== "object" || Array.isArray(b)) return fail("bar must be an object");
      for (const k of snapshot.BAR_FIELDS) if (!has(b, k)) return fail("missing " + k);
      if (!Number.isInteger(b.time) || b.time < 0) return fail("time must be a non-negative integer (Unix ms)");
      if (b.time < contract.BAR_TIME_MIN_MS) return fail("time " + b.time + " is not Unix milliseconds (>= " + contract.BAR_TIME_MIN_MS + "); convert seconds with x1000");
      if (b.time <= prevTime) return fail((b.time === prevTime ? "duplicate timestamp " : "out-of-order timestamp ") + b.time);
      for (const k of ["open", "high", "low", "close", "volume"]) {
        if (!isFiniteNumber(b[k])) return fail(k + " must be a finite number");
      }
      if (b.volume < 0) return fail("volume must be >= 0");
      const lo = Math.min(b.open, b.close), hi = Math.max(b.open, b.close);
      if (!(b.low <= lo && hi <= b.high && b.low <= b.high)) return fail("OHLC inconsistent (need low <= min(open,close) <= max(open,close) <= high)");
      prevTime = b.time;
    }
    return { ok: true };
  }

  function requiredMinBars(conditions, catalog) {
    let need = 1;
    for (let i = 0; i < conditions.length; i++) {
      for (const fid of contract.conditionFields(conditions[i])) {
        const def = contract.fieldOf(catalog, fid);
        if (def && Number.isInteger(def.minBars) && def.minBars > need) need = def.minBars;
      }
    }
    return need;
  }

  function seriesValues(raw) {
    const out = new Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const e = raw[i];
      out[i] = e !== null && typeof e === "object" && !Array.isArray(e) ? e.value : e;
    }
    return out;
  }

  // ---- condition evaluation (pure) ------------------------------------------------------------
  // bars must already be validated, closed-filtered and have length >= minBars.
  // plots: map outputKey -> array of {time,value} or raw values (required when a script field is used).
  function evaluateConditions(input) {
    const bars = input.bars;
    const conditions = input.conditions;
    const catalog = input.catalog;
    const plots = input.plots || null;
    const usesPlotsByScript = input.plotsByScript && typeof input.plotsByScript === "object" ? input.plotsByScript : null;
    const logic = input.logic === "or" ? "or" : "and";
    const n = bars.length;
    const lastBar = bars[n - 1];
    const evaluatedBar = { time: lastBar.time, close: lastBar.close };
    const baseCache = new Map();
    const plotCache = new Map();
    const resultCache = new Map();
    const results = [];
    const issues = [];

    function issueResult(field, code, message, details) {
      const iss = makeIssue(code, message, details);
      return { field: field, status: "issue", value: null, evaluatedBar: { time: evaluatedBar.time, close: evaluatedBar.close }, issue: iss };
    }
    function evalOne(cond) {
      if (Array.isArray(cond.fields)) {
        const memberResults = cond.fields.map((f) => evalOne(Object.assign({}, cond, { field: f, fields: undefined })));
        const evaluatedBarCopy = { time: evaluatedBar.time, close: evaluatedBar.close };
        const bad = memberResults.find((r) => r.status === "issue");
        if (bad) {
          return { field: cond.fields[0], fields: cond.fields.slice(), status: "issue", value: null,
            evaluatedBar: evaluatedBarCopy, issue: bad.issue };
        }
        const matches = memberResults.filter((r) => r.status === "matched").map((r) => ({
          field: r.field, value: r.value, matchedBar: r.matchedBar ? { time: r.matchedBar.time, close: r.matchedBar.close } : undefined,
        }));
        let latest = null;
        for (const m of matches) if (m.matchedBar && (!latest || m.matchedBar.time > latest.matchedBar.time)) latest = m;
        const out = { field: cond.fields[0], fields: cond.fields.slice(), status: matches.length ? "matched" : "not_matched",
          value: matches.length ? matches[0].value : memberResults[0].value, evaluatedBar: evaluatedBarCopy, matches: matches };
        if (latest) out.matchedBar = { time: latest.matchedBar.time, close: latest.matchedBar.close };
        return out;
      }
      const field = cond.field;
      const def = contract.fieldOf(catalog, field);
      const kind = def.kind;
      let series;
      if (contract.isScriptFieldId(field)) {
        const parts = contract.scriptFieldParts(field);
        const outputKey = parts.outputKey;
        const scriptPlots = usesPlotsByScript ? (input.plotsByScript[parts.scriptId] || null) : plots;
        const raw = scriptPlots ? scriptPlots[outputKey] : undefined;
        if (!Array.isArray(raw)) {
          return issueResult(field, "missing_column", "plot column " + outputKey + " was not returned by the script", { missing: [outputKey] });
        }
        const cacheKey = parts.scriptId + "\u0000" + outputKey;
        let cached = plotCache.get(cacheKey);
        if (!cached) {
          const vals = seriesValues(raw);
          let err = null;
          if (vals.length !== n) {
            err = { code: "data_error", message: "plot column " + outputKey + " length " + vals.length + " does not match bars " + n,
              details: { columns: [{ key: outputKey, got: vals.length, expected: n }] } };
          } else {
            // Defensive alignment check: {time,value} plot entries must carry the matching bar time.
            for (let i = 0; i < n; i++) {
              const entry = raw[i];
              if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
              if (!isFiniteNumber(entry.time) || entry.time !== bars[i].time) {
                err = { code: "data_error", message: "plot column " + outputKey + " is not aligned with bars at index " + i + " (plot time " + String(entry.time) + ", bar time " + bars[i].time + ")",
                  details: { column: outputKey, index: i, plotTime: entry.time === undefined ? null : entry.time, barTime: bars[i].time } };
                break;
              }
            }
          }
          cached = { vals: vals, error: err };
          plotCache.set(cacheKey, cached);
        }
        if (cached.error) return issueResult(field, cached.error.code, cached.error.message, cached.error.details);
        series = cached.vals;
      } else {
        series = baseCache.get(field);
        if (!series) { series = contract.baseFieldSeries(bars, field); baseCache.set(field, series); }
      }
      const value = series[n - 1];
      if (kind === "event") {
        // Every value the within window inspects must be a boolean or finite number. A bad value
        // (NaN/null/undefined/Infinity/other types) anywhere in [n-within, n-1] is a data_error issue,
        // never silently treated as false.
        const within = cond.within;
        const start = Math.max(0, n - within);
        for (let i = start; i < n; i++) {
          const v = series[i];
          if (!(typeof v === "boolean" || isFiniteNumber(v))) {
            return issueResult(field, "data_error",
              "field " + field + " has a non-finite event value inside the within=" + within + " lookback range at bar index " + i + " (value " + String(v) + ")",
              { index: i, time: bars[i].time });
          }
        }
        let matchedIdx = -1;
        for (let i = n - 1; i >= start; i--) {
          if (contract.isEventTrue(series[i])) { matchedIdx = i; break; }
        }
        const res = { field: field, status: matchedIdx >= 0 ? "matched" : "not_matched", value: value, evaluatedBar: { time: evaluatedBar.time, close: evaluatedBar.close } };
        if (matchedIdx >= 0) res.matchedBar = { time: bars[matchedIdx].time, close: bars[matchedIdx].close };
        return res;
      }
      // state / metric
      if (kind === "state") {
        const numericOp = cond.op !== "eq" && cond.op !== "neq";
        const validActual = typeof value === "boolean" || isFiniteNumber(value);
        if (!validActual || (numericOp && typeof value !== "number")) {
          return issueResult(field, "data_error", "field " + field + " is not a valid state value at the evaluated bar");
        }
      } else if (!isFiniteNumber(value)) {
        return issueResult(field, "data_error", "field " + field + " is not a finite number at the evaluated bar");
      }
      let matched;
      try { matched = contract.compareOp(cond.op, value, cond.value); }
      catch (e) { return issueResult(field, "data_error", String(e.message || e)); }
      return { field: field, status: matched ? "matched" : "not_matched", value: value, evaluatedBar: { time: evaluatedBar.time, close: evaluatedBar.close } };
    }

    for (let i = 0; i < conditions.length; i++) {
      const cond = conditions[i];
      const key = contract.conditionKey(cond);
      let base = resultCache.get(key);
      if (!base) { base = evalOne(cond); resultCache.set(key, base); }
      const entry = {
        field: cond.field || (Array.isArray(cond.fields) ? cond.fields[0] : undefined),
        status: base.status,
        value: base.value,
        evaluatedBar: { time: base.evaluatedBar.time, close: base.evaluatedBar.close },
      };
      if (Array.isArray(cond.fields)) {
        entry.fields = cond.fields.slice();
        entry.matches = Array.isArray(base.matches) ? base.matches.map((m) => Object.assign({}, m, m.matchedBar ? { matchedBar: { time: m.matchedBar.time, close: m.matchedBar.close } } : {})) : [];
      }
      if (base.matchedBar) entry.matchedBar = { time: base.matchedBar.time, close: base.matchedBar.close };
      if (base.issue) entry.issue = base.issue;
      results.push(entry);
      if (entry.status === "issue") issues.push(entry.issue);
    }
    const ok = issues.length === 0;
    const evaluated = { status: ok ? "ok" : "issue", conditions: results, issues: issues };
    evaluated.logic = logic;
    if (ok) evaluated.matched = logic === "or" ? results.some((r) => r.status === "matched") : results.every((r) => r.status === "matched");
    return evaluated;
  }

  // ---- executor -------------------------------------------------------------------------------
  class ScreenExecutor {
    constructor(options) {
      options = options || {};
      if (!options.catalog) throw codeError("invalid_request", "ScreenExecutor requires a catalog");
      this.catalog = options.catalog;
      this.engineVersion = options.engineVersion || snapshot.CURRENT_ENGINE_VERSION;
      this.maxConcurrency = Math.max(1, Math.min(MAX_WORKERS, options.maxConcurrency || MAX_WORKERS));
      this.timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
      this._sources = options.sources || {};
      let engines = Array.isArray(options.engines) ? options.engines.slice() : [];
      if (!engines.length && typeof options.engineFactory === "function") {
        const count = Math.max(1, Math.min(this.maxConcurrency, options.concurrency || 1));
        for (let i = 0; i < count; i++) engines.push(options.engineFactory(i));
      }
      const limit = Math.max(1, Math.min(engines.length || 1, this.maxConcurrency, options.concurrency || this.maxConcurrency));
      this._engines = engines.length ? engines.slice(0, limit) : [];
      this.concurrency = this._engines.length;
      this._slots = this._engines.map(() => ({ busy: false, dirty: false, prepared: null, preparedKey: null, preparedByScript: new Map(), gen: 0 }));
      this._queue = [];
      this._cancelFns = new Set();
      this._epoch = 0;
      this._runId = null;
      this._active = null;
      this._actives = new Map();
      this._prepareCalls = 0;
      this._terminations = 0;
      this._disposed = false;
    }

    // Compile the run's script on every worker once (idempotent for the same scriptHash+parametersHash).
    // scriptConfigs: [] for base-fields-only runs (no engine work).
    async prepare(input) {
      input = input || {};
      if (this._disposed) throw codeError("disposed", "executor has been disposed");
      const scriptConfigs = input.scriptConfigs || [];
      if (!Array.isArray(scriptConfigs) || scriptConfigs.length > contract.MAX_CONDITIONS) {
        throw codeError("invalid_request", "scriptConfigs must be an array with at most " + contract.MAX_CONDITIONS + " entries");
      }
      if (scriptConfigs.length === 0) {
        this._active = null;
        this._actives = new Map();
        return { scripts: 0, workers: 0, prepareCalls: 0 };
      }
      const sources = input.sources || this._sources;
      if (!this._engines.length) throw codeError("no_engine", "script conditions require at least one engine worker");
      const nextActives = new Map();
      for (const sc of scriptConfigs) {
        if (!contract.isPlainObject(sc)) throw codeError("invalid_request", "scriptConfig must be an object");
        if (contract.V1_ALLOWED_SCRIPT_IDS.indexOf(sc.scriptId) < 0) throw codeError("script_not_allowed", "scriptId " + String(sc.scriptId) + " is not allowed");
        if (typeof sc.scriptHash !== "string" || !/^[0-9a-f]{64}$/.test(sc.scriptHash)) throw codeError("invalid_request", "scriptHash must be 64 lowercase hex");
        if (!contract.isPlainObject(sc.parameters)) throw codeError("invalid_request", "parameters must be an object");
        if (nextActives.has(sc.scriptId)) throw codeError("invalid_request", "duplicate scriptConfig for " + sc.scriptId);
        const ph = contract.parametersHash(sc.parameters);
        if (sc.parametersHash !== ph) throw codeError("parameters_hash_mismatch", "parametersHash " + String(sc.parametersHash) + " does not match parameters (" + ph + ")");
        const source = sources ? sources[sc.scriptId] : undefined;
        if (typeof source !== "string" || !source) throw codeError("source_missing", "no script source provided for " + sc.scriptId);
        const actualHash = contract.sha256Hex(source);
        if (actualHash !== sc.scriptHash) throw codeError("script_hash_mismatch", "script source sha256 " + actualHash + " does not match scriptHash " + sc.scriptHash);
        const key = sc.scriptId + ":" + sc.scriptHash + ":" + sc.parametersHash;
        nextActives.set(sc.scriptId, {
          scriptId: sc.scriptId,
          scriptHash: sc.scriptHash,
          parameters: JSON.parse(JSON.stringify(sc.parameters)),
          parametersHash: sc.parametersHash,
          key: key,
          source: source,
        });
      }
      const primary = nextActives.get(scriptConfigs[0].scriptId);
      const prevActive = this._active;
      const prevActives = this._actives;
      this._active = primary;
      this._actives = nextActives;
      const before = this._prepareCalls;
      try {
        for (const active of nextActives.values()) {
          for (let i = 0; i < this._slots.length; i++) await this._ensurePrepared(i, active.scriptId);
        }
      } catch (e) {
        for (let i = 0; i < this._slots.length; i++) {
          const st = this._slots[i];
          st.dirty = true; st.prepared = null; st.preparedKey = null; st.preparedByScript = new Map();
        }
        if (this._active === primary) { this._active = prevActive; this._actives = prevActives; }
        throw codeError(e && e.code ? e.code : "script_prepare_failed", "prepare failed: " + String((e && e.message) || e));
      }
      return {
        scripts: nextActives.size,
        workers: this._slots.length,
        prepareCalls: this._prepareCalls - before,
        preparedKey: primary.key,
        preparedKeys: Array.from(nextActives.values()).map((a) => a.key),
      };
    }

    // Generation-guarded prepare: a slot kill/terminate or moved _active while engine.prepare() is
    // pending invalidates the late handle (never store a stale prepared handle).
    async _ensurePrepared(slot, scriptId) {
      const st = this._slots[slot];
      const active = scriptId ? this._actives.get(scriptId) : this._active;
      if (!active) throw codeError("script_not_prepared", "no script has been prepared");
      if (!(st.preparedByScript instanceof Map)) st.preparedByScript = new Map();
      const held = st.preparedByScript.get(active.scriptId);
      if (!st.dirty && held && held.key === active.key) return held.handle;
      const engine = this._engines[slot];
      const gen = (st.gen = (st.gen || 0) + 1);
      const handle = await engine.prepare(active.source, "screen-" + active.scriptId + "-" + active.scriptHash.slice(0, 8) + "-" + slot + "-g" + gen);
      if (this._disposed || st.gen !== gen || this._actives.get(active.scriptId) !== active) {
        throw new CancelledError("prepare superseded before it resolved");
      }
      st.preparedByScript.set(active.scriptId, { key: active.key, handle: handle });
      if (this._active === active) {
        st.prepared = handle;
        st.preparedKey = active.key;
      }
      st.dirty = false;
      this._prepareCalls++;
      return handle;
    }

    _killSlot(slot) {
      const st = this._slots[slot];
      st.gen = (st.gen || 0) + 1; // invalidate any prepare that is pending on this slot
      st.dirty = true;
      st.prepared = null;
      st.preparedKey = null;
      st.preparedByScript = new Map();
      this._terminations++;
      const engine = this._engines[slot];
      try { if (engine && typeof engine.terminate === "function") engine.terminate(); } catch (_) { /* ignore */ }
    }

    _acquire(epoch, signal) {
      return new Promise((resolve, reject) => {
        if (this._disposed) return reject(codeError("disposed", "executor has been disposed"));
        if (signal && signal.aborted) return reject(new CancelledError("cancelled"));
        if (epoch !== this._epoch) return reject(new CancelledError("superseded"));
        if (!this._slots.length) return reject(codeError("no_engine", "no engine worker available"));
        const waiter = { epoch: epoch, signal: signal, resolve: resolve, reject: reject };
        const onAbort = () => {
          const idx = this._queue.indexOf(waiter);
          if (idx >= 0) this._queue.splice(idx, 1);
          reject(new CancelledError("cancelled"));
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        const origResolve = waiter.resolve;
        waiter.resolve = (i) => { if (signal) signal.removeEventListener("abort", onAbort); origResolve(i); };
        const origReject = waiter.reject;
        waiter.reject = (e) => { if (signal) signal.removeEventListener("abort", onAbort); origReject(e); };
        this._queue.push(waiter);
        this._drainQueue();
      });
    }

    _drainQueue() {
      while (this._queue.length) {
        const w = this._queue[0];
        if (w.signal && w.signal.aborted) { this._queue.shift(); w.reject(new CancelledError("cancelled")); continue; }
        if (w.epoch !== this._epoch) { this._queue.shift(); w.reject(new CancelledError("superseded")); continue; }
        let free = -1;
        for (let i = 0; i < this._slots.length; i++) if (!this._slots[i].busy) { free = i; break; }
        if (free < 0) break;
        this._queue.shift();
        this._slots[free].busy = true;
        w.resolve(free);
      }
    }

    _release(slot) {
      if (slot === null || slot === undefined) return;
      if (!this._slots[slot]) return;
      this._slots[slot].busy = false;
      this._drainQueue();
    }

    _bumpEpoch(reason) {
      this._epoch++;
      const err = reason instanceof CancelledError ? reason : new CancelledError(String(reason || "cancelled"));
      const fns = Array.from(this._cancelFns);
      this._cancelFns.clear();
      for (const fn of fns) { try { fn(err); } catch (_) { /* ignore */ } }
      const queued = this._queue.splice(0, this._queue.length);
      for (const w of queued) { try { w.reject(err); } catch (_) { /* ignore */ } }
    }

    // Cancel every in-flight and queued execution; busy workers are terminated (and rebuilt on next use).
    cancel(reason) {
      this._bumpEpoch(reason || new CancelledError("cancelled"));
    }

    // Start a new run id: aborts previous in-flight/queued work so late results are dropped.
    beginRun(runId) {
      if (typeof runId !== "string" || !runId) throw codeError("invalid_request", "runId must be a non-empty string");
      if (this._runId !== runId) {
        this._bumpEpoch(new CancelledError("superseded by run " + runId));
        this._runId = runId;
      }
      return runId;
    }

    _runOnSlot(slot, task) {
      return new Promise((resolve, reject) => {
        let timer = null;
        let settled = false;
        const self = this;
        function cleanup() {
          if (timer) { clearTimeout(timer); timer = null; }
          self._cancelFns.delete(onCancel);
          if (task.signal) task.signal.removeEventListener("abort", onAbort);
        }
        function finish(ok, value) {
          if (settled) return;
          settled = true;
          cleanup();
          if (ok) resolve(value); else reject(value);
        }
        function onCancel(err) {
          if (settled) return;
          self._killSlot(slot);
          finish(false, err instanceof CancelledError ? err : new CancelledError(String(err || "cancelled")));
        }
        function onAbort() {
          if (settled) return;
          self._killSlot(slot);
          finish(false, new CancelledError("cancelled"));
        }
        this._cancelFns.add(onCancel);
        if (task.signal) task.signal.addEventListener("abort", onAbort, { once: true });
        if (task.timeoutMs > 0) {
          timer = setTimeout(() => {
            if (settled) return;
            self._killSlot(slot);
            finish(false, codeError("timeout", "symbol execution timed out after " + task.timeoutMs + " ms"));
          }, task.timeoutMs);
        }
        if (task.epoch !== this._epoch) return onCancel(new CancelledError("superseded"));
        if (task.signal && task.signal.aborted) return onAbort();
        (async () => {
          try {
            const prepared = await this._ensurePrepared(slot, task.scriptId);
            if (settled) return;
            const active = task.scriptId ? this._actives.get(task.scriptId) : this._active;
            if (!active) throw codeError("script_not_prepared", "script is no longer prepared");
            const out = await this._engines[slot].execute(prepared, {
              symbol: task.symbol,
              timeframe: task.timeframe,
              bars: task.bars,
              inputs: active.parameters,
              fetchSeries: task.fetchSeries || undefined,
            });
            if (settled) return; // late result after cancel/timeout is dropped
            if (task.epoch !== this._epoch || (task.signal && task.signal.aborted)) return onCancel(new CancelledError("superseded"));
            finish(true, { plots: (out && out.plots) || {}, warnings: (out && out.warnings) || [] });
          } catch (e) {
            if (settled) return;
            if (e instanceof CancelledError) return onCancel(e);
            finish(false, e);
          }
        })();
      });
    }

    _symbolIssue(symbol, code, message, meta, details) {
      return {
        symbol: symbol,
        status: "issue",
        conditions: [],
        issues: [makeIssue(code, message, details)],
        barsCount: meta && typeof meta.barsCount === "number" ? meta.barsCount : 0,
        firstBarTime: meta && meta.firstBarTime !== undefined ? meta.firstBarTime : null,
        lastBarTime: meta && meta.lastBarTime !== undefined ? meta.lastBarTime : null,
        barsHash: meta && meta.barsHash !== undefined ? meta.barsHash : null,
      };
    }

    // Evaluate one symbol. Returns a contract-shaped symbol result; throws CancelledError when the run is
    // cancelled/superseded (the caller must not record a result), or a coded Error for invalid requests.
    async execute(params) {
      params = params || {};
      if (this._disposed) throw codeError("disposed", "executor has been disposed");
      const symbol = params.symbol;
      const timeframe = params.timeframe;
      const conditions = params.conditions;
      const logic = params.logic === undefined ? "and" : params.logic;
      const signal = params.signal || null;
      const runId = params.runId;
      if (typeof symbol !== "string" || !symbol) throw codeError("invalid_request", "symbol must be a non-empty string");
      if (contract.PERIODS.indexOf(timeframe) < 0) throw codeError("invalid_request", "timeframe must be one of " + contract.PERIODS.join(","));
      if (runId !== undefined && runId !== null) {
        if (this._runId === null) this._runId = runId;
        else if (this._runId !== runId) throw new CancelledError("stale runId " + runId);
      }
      const requestedScriptIds = new Set();
      if (Array.isArray(conditions)) {
        for (const c of conditions) {
          for (const fieldId of contract.conditionFields(c)) {
            if (contract.isScriptFieldId(fieldId)) {
              const parts = contract.scriptFieldParts(fieldId);
              if (parts) requestedScriptIds.add(parts.scriptId);
            }
          }
        }
      }
      let scriptConfigs;
      if (params.scriptConfigs !== undefined) scriptConfigs = params.scriptConfigs;
      else {
        scriptConfigs = [];
        for (const sid of requestedScriptIds) {
          const a = this._actives.get(sid);
          if (a) scriptConfigs.push({ scriptId: a.scriptId, scriptHash: a.scriptHash, parameters: JSON.parse(JSON.stringify(a.parameters)), parametersHash: a.parametersHash });
        }
      }
      const vr = contract.validateRunConditions({ conditions: conditions, scriptConfigs: scriptConfigs, timeframe: timeframe, logic: logic }, this.catalog, { timeframe: timeframe });
      if (!vr.ok) throw codeError("invalid_request", vr.errors.map((e) => e.code + " " + (e.path || "") + ": " + e.message).join("; "));
      const normalized = vr.conditions;
      const normalizedLogic = vr.logic;
      const neededScriptIds = Array.from(new Set(normalized.flatMap((c) => contract.conditionFields(c)).filter((f) => contract.isScriptFieldId(f)).map((f) => contract.scriptFieldParts(f).scriptId)));
      const needsScript = neededScriptIds.length > 0;
      if (needsScript) {
        for (const sid of neededScriptIds) {
          const active = this._actives.get(sid);
          const sc = scriptConfigs.find((x) => x && x.scriptId === sid);
          if (!active || !sc || sc.scriptHash !== active.scriptHash || sc.parametersHash !== active.parametersHash) {
            throw codeError("script_not_prepared", "call prepare({scriptConfigs, sources}) before using script fields; missing/mismatched prepared script " + sid);
          }
        }
      }
      const lookback = params.lookback;
      if (lookback !== undefined && (!Number.isInteger(lookback) || lookback < 1)) throw codeError("invalid_request", "lookback must be a positive integer");
      const timeoutMs = params.timeoutMs === undefined ? this.timeoutMs : params.timeoutMs;
      const epoch = this._epoch;
      if (signal && signal.aborted) throw new CancelledError("cancelled");
      if (runId !== undefined && runId !== null && runId !== this._runId) throw new CancelledError("stale runId " + runId);

      let windowBars = params.bars;
      if (lookback !== undefined && Array.isArray(windowBars) && windowBars.length > lookback) windowBars = windowBars.slice(-lookback);
      const bv = validateBars(windowBars);
      if (!bv.ok) return this._symbolIssue(symbol, "invalid_bars", bv.message, { barsCount: 0, firstBarTime: null, lastBarTime: null, barsHash: null }, { index: bv.index });
      const n = windowBars.length;
      const minBars = requiredMinBars(normalized, this.catalog);
      if (n === 0) {
        return this._symbolIssue(symbol, "insufficient_bars", "no closed bars at dataCutoff", { barsCount: 0, firstBarTime: null, lastBarTime: null, barsHash: null }, { required: minBars, available: 0 });
      }
      const firstBarTime = windowBars[0].time, lastBarTime = windowBars[n - 1].time;
      if (n < minBars) {
        return this._symbolIssue(symbol, "insufficient_bars", "available closed bars " + n + " < required minBars " + minBars,
          { barsCount: n, firstBarTime: firstBarTime, lastBarTime: lastBarTime, barsHash: null }, { required: minBars, available: n });
      }
      let bhash;
      try { bhash = snapshot.barsHash(windowBars); }
      catch (e) { return this._symbolIssue(symbol, "invalid_bars", String((e && e.message) || e), { barsCount: 0, firstBarTime: null, lastBarTime: null, barsHash: null }); }

      let plots = null;
      let plotsByScript = null;
      if (needsScript) {
        let slot;
        try { slot = await this._acquire(epoch, signal); }
        catch (e) {
          if (e instanceof CancelledError) throw e;
          throw e;
        }
        try {
          plotsByScript = {};
          for (const sid of neededScriptIds) {
            const out = await this._runOnSlot(slot, { epoch: epoch, signal: signal, symbol: symbol, timeframe: timeframe, bars: windowBars, timeoutMs: timeoutMs, fetchSeries: params.fetchSeries, scriptId: sid });
            plotsByScript[sid] = out.plots || {};
          }
          if (neededScriptIds.length === 1) plots = plotsByScript[neededScriptIds[0]];
          // Missing columns / bad lengths / misaligned plot times are classified per condition in
          // evaluateConditions (no symbol-level short-circuit; the other condition still evaluates).
        } catch (e) {
          if (e instanceof CancelledError) throw e;
          const code = e && e.code === "timeout" ? "timeout" : "eval_error";
          return this._symbolIssue(symbol, code, String((e && e.message) || e),
            { barsCount: n, firstBarTime: firstBarTime, lastBarTime: lastBarTime, barsHash: bhash });
        } finally {
          this._release(slot);
        }
      }
      // Cancellation observed after the async engine call and before evaluation.
      if (epoch !== this._epoch || (signal && signal.aborted) || (runId !== undefined && runId !== null && runId !== this._runId)) {
        throw new CancelledError("superseded");
      }
      const evaluated = evaluateConditions({ bars: windowBars, conditions: normalized, catalog: this.catalog, plots: plots, plotsByScript: plotsByScript, logic: normalizedLogic });
      const result = {
        symbol: symbol,
        status: evaluated.status,
        conditions: evaluated.conditions,
        issues: evaluated.issues,
        barsCount: n,
        firstBarTime: firstBarTime,
        lastBarTime: lastBarTime,
        barsHash: bhash,
      };
      if (evaluated.status === "ok") result.matched = evaluated.matched === true;
      return result;
    }

    // Run all targets with bounded concurrency. Shared options: runId, conditions, scriptConfigs,
    // timeframe, lookback, timeoutMs, signal, onResult. Per-target failure becomes an eval_error issue
    // result and does not stop the batch; cancellation stops scheduling and drops in-flight results.
    async executeBatch(targets, shared) {
      shared = shared || {};
      if (!Array.isArray(targets)) throw codeError("invalid_request", "targets must be an array");
      const signal = shared.signal || null;
      const runId = shared.runId;
      if (runId !== undefined && runId !== null) {
        if (this._runId === null) this._runId = runId;
        else if (this._runId !== runId) throw new CancelledError("stale runId " + runId);
      }
      if (shared.conditions !== undefined) {
        const vr = contract.validateRunConditions({ conditions: shared.conditions, scriptConfigs: shared.scriptConfigs || [], timeframe: shared.timeframe, logic: shared.logic === undefined ? "and" : shared.logic }, this.catalog, { timeframe: shared.timeframe });
        if (!vr.ok) throw codeError("invalid_request", vr.errors.map((e) => e.code + " " + (e.path || "") + ": " + e.message).join("; "));
        if (vr.conditions.some((c) => contract.isScriptFieldId(c.field)) && !this._active) {
          throw codeError("script_not_prepared", "call prepare({scriptConfigs, sources}) before using script fields");
        }
      }
      if (signal && signal.aborted) return { results: [], cancelled: true };
      const results = new Array(targets.length);
      if (!targets.length) return { results: [], cancelled: false };
      const concurrency = Math.max(1, this._slots.length || 1);
      let next = 0, active = 0, cancelled = false, resolved = false;
      const self = this;
      await new Promise((resolveAll) => {
        const done = () => { if (!resolved) { resolved = true; resolveAll(); } };
        const onAbort = () => { cancelled = true; self.cancel(new CancelledError("cancelled")); };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        const finishOne = (idx, res) => {
          if (!cancelled && res !== undefined) {
            results[idx] = res;
            if (typeof shared.onResult === "function") { try { shared.onResult(res); } catch (_) { /* ignore */ } }
          }
          active--;
          if (!cancelled) pump();
          if (active === 0 && (cancelled || next >= targets.length)) {
            if (signal) signal.removeEventListener("abort", onAbort);
            done();
          }
        };
        const pump = () => {
          while (!cancelled && active < concurrency && next < targets.length) {
            const idx = next++;
            const t = targets[idx];
            active++;
            self.execute({
              runId: runId,
              symbol: t.symbol,
              bars: t.bars,
              conditions: shared.conditions,
              scriptConfigs: shared.scriptConfigs,
              timeframe: shared.timeframe,
              lookback: shared.lookback,
              fetchSeries: shared.fetchSeries,
              logic: shared.logic === undefined ? "and" : shared.logic,
              timeoutMs: shared.timeoutMs,
              signal: signal,
            }).then((res) => finishOne(idx, res)).catch((err) => {
              if (err instanceof CancelledError) {
                cancelled = true;
                active--;
                if (active === 0) { if (signal) signal.removeEventListener("abort", onAbort); done(); }
                return;
              }
              const code = err && err.code === "timeout" ? "timeout" : "eval_error";
              const res = {
                symbol: t && t.symbol !== undefined ? t.symbol : "",
                status: "issue",
                conditions: [],
                issues: [makeIssue(code, String((err && err.message) || err))],
                barsCount: 0,
                firstBarTime: null,
                lastBarTime: null,
                barsHash: null,
              };
              finishOne(idx, res);
            });
          }
        };
        pump();
        if (!active && (cancelled || next >= targets.length)) {
          if (signal) signal.removeEventListener("abort", onAbort);
          done();
        }
      });
      return { results: results.filter((r) => r !== undefined), cancelled: cancelled };
    }

    stats() {
      return {
        workers: this._slots.length,
        concurrency: this.concurrency,
        prepareCalls: this._prepareCalls,
        terminations: this._terminations,
        epoch: this._epoch,
        runId: this._runId,
      };
    }

    dispose() {
      if (this._disposed) return;
      this._disposed = true;
      this._bumpEpoch(new CancelledError("disposed"));
      for (let i = 0; i < this._slots.length; i++) {
        const st = this._slots[i];
        st.gen = (st.gen || 0) + 1;
        st.dirty = true; st.prepared = null; st.preparedKey = null; st.busy = false;
        const engine = this._engines[i];
        try {
          if (engine && typeof engine.dispose === "function") engine.dispose();
          else if (engine && typeof engine.terminate === "function") engine.terminate();
        } catch (_) { /* ignore */ }
      }
      this._active = null;
      this._actives = new Map();
    }
  }

  return {
    ScreenExecutor: ScreenExecutor,
    CancelledError: CancelledError,
    validateBars: validateBars,
    requiredMinBars: requiredMinBars,
    evaluateConditions: evaluateConditions,
    makeIssue: makeIssue,
    RETRYABLE: RETRYABLE,
    DEFAULT_TIMEOUT_MS: DEFAULT_TIMEOUT_MS,
    MAX_WORKERS: MAX_WORKERS,
  };
});
