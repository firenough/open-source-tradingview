// Screen v1 runner (S4): orchestrates pool -> /api/bars -> S3 executor -> results/issues, with events,
// progress conservation, cancellation, runId isolation, retry accounting, stale detection and the
// forward-log client. Network I/O goes through an injected fetch (defaults to globalThis.fetch); no
// DOM, no Vela bundle, no engine import. The executor adapter is injected (S3 ScreenExecutor).
//
// Load order in a browser (classic scripts): contract.js, fields.js, snapshot.js, executor.js,
// browser.js, events.js, runner.js -> global ScreenRunner. Node: require("./runner.js").
// Contract and interface notes: docs/screening/S4_runner_api.md.
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./contract.js"), require("./fields.js"), require("./snapshot.js"), require("./events.js"));
  } else {
    root.ScreenRunner = factory(root.ScreenContract, root.ScreenFields, root.ScreenSnapshot, root.ScreenEvents);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (contract, fields, snapshot, eventsMod) {
  "use strict";

  const EXCHANGES = ["SHFE", "INE", "DCE", "CZCE", "CFFEX", "GFEX"];
  const SOURCE = "sina";
  const SINA_LOOKBACK_CAP = 1023;
  const MAX_RETRIES = 3;
  const MAX_FETCH_CONCURRENCY = 8;
  const DEFAULT_RETRIES = 1;
  const DEFAULT_RETRY_DELAY_MS = 100;
  // Last-resort fallback only (when neither executor.concurrency nor navigator.hardwareConcurrency
  // is available): use the ceiling 8, never a fixed sub-ceiling like 6. See resolveFetchConcurrency.
  const DEFAULT_FETCH_CONCURRENCY = MAX_FETCH_CONCURRENCY;
  const DEFAULT_MAX_TARGETS = 2000;
  const DEFAULT_LOG_TIMEOUT_MS = 10000;
  const POOL_URL = "/api/screening/pool";
  const BARS_URL = "/api/bars";
  const LOG_URL = "/api/screening/log";
  const LOG_SCHEMA_VERSION = "screen-forward-log-v1";
  const TRIGGER_DIRECTION = "unknown";
  const TRIGGER_DIRECTION_RULE = "event_direction_not_exported_v1";
  const COUNTER_CATEGORIES = ["succeeded", "skipped", "failed"];

  function codedError(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
  }
  function configError(message, errors) {
    const e = codedError("invalid_request", message);
    if (errors) e.errors = errors;
    return e;
  }
  function isInt(v) { return typeof v === "number" && Number.isInteger(v); }
  function isFiniteNumber(v) { return typeof v === "number" && Number.isFinite(v); }
  function isPlainObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
  function cloneJson(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function isCancelledError(e) {
    return !!e && (e.name === "CancelledError" || e.code === "cancelled");
  }
  function msgOf(e) { return String((e && e.message) || e); }
  function nowOf(clock) {
    const t = Math.round(clock());
    return Number.isFinite(t) && t >= 0 ? Math.max(0, t) : 0;
  }
  function joinUrl(base, path) {
    if (typeof path === "string" && /^https?:\/\//i.test(path)) return path;
    const b = typeof base === "string" ? base.replace(/\/+$/, "") : "";
    return b + path;
  }
  function getGlobalFetch() {
    if (typeof globalThis !== "undefined" && typeof globalThis.fetch === "function") return globalThis.fetch.bind(globalThis);
    return null;
  }
  function clampFetchConcurrency(v) {
    if (!isInt(v) || v < 1) return null;
    return Math.min(MAX_FETCH_CONCURRENCY, v);
  }
  function runtimeHardwareConcurrency() {
    try {
      if (typeof navigator !== "undefined" && navigator && typeof navigator.hardwareConcurrency === "number") return navigator.hardwareConcurrency;
    } catch (_) { /* ignore */ }
    return null;
  }
  // Default fetch/target concurrency follows the actual runtime capacity, NOT a fixed 6:
  //   explicit options.fetchConcurrency (1..8, acts as a throttle/override)
  //   -> executor.concurrency (real S3 worker count, e.g. 8 on the reference 8-core machine)
  //   -> navigator.hardwareConcurrency (available logical cores)
  //   -> MAX_FETCH_CONCURRENCY (8, last resort)
  // Each value is clamped to 1..8. The runner starts min(fetchConcurrency, total) target loops;
  // actual engine executions are additionally bounded by the executor's own worker pool.
  function resolveFetchConcurrency(options, executor, hardwareConcurrency) {
    const explicit = options ? options.fetchConcurrency : undefined;
    if (explicit !== undefined) {
      if (!isInt(explicit) || explicit < 1 || explicit > MAX_FETCH_CONCURRENCY) {
        throw codedError("invalid_request", "fetchConcurrency must be an integer 1.." + MAX_FETCH_CONCURRENCY);
      }
      return explicit;
    }
    const fromExecutor = clampFetchConcurrency(executor ? executor.concurrency : undefined);
    if (fromExecutor !== null) return fromExecutor;
    const hw = hardwareConcurrency === undefined ? runtimeHardwareConcurrency() : hardwareConcurrency;
    const fromHardware = clampFetchConcurrency(hw);
    if (fromHardware !== null) return fromHardware;
    return DEFAULT_FETCH_CONCURRENCY;
  }
  function abortableDelay(ms, signal) {
    return new Promise((resolve) => {
      if (!ms || ms <= 0 || (signal && signal.aborted)) { resolve(); return; }
      let timer = null;
      let done = false;
      function finish() {
        if (done) return;
        done = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (signal) signal.removeEventListener("abort", finish);
        resolve();
      }
      timer = setTimeout(finish, ms);
      if (signal) signal.addEventListener("abort", finish, { once: true });
    });
  }

  // ---- pool / targets -------------------------------------------------------------------------

  function validatePool(pool) {
    if (!isPlainObject(pool)) throw configError("pool must be an object (S1 /api/screening/pool response)");
    if (pool.source !== SOURCE) throw configError("pool.source must be \"" + SOURCE + "\"");
    if (pool.contractType !== "listed_month" && pool.contractType !== "main_continuous") {
      throw configError("pool.contractType must be listed_month|main_continuous");
    }
    if (pool.contractType === "listed_month" && pool.fallbackReason !== null) {
      throw configError("pool.fallbackReason must be null for listed_month");
    }
    if (pool.contractType === "main_continuous" && pool.fallbackReason !== "month_list_unavailable") {
      throw configError("pool.fallbackReason must be month_list_unavailable for main_continuous");
    }
    if (typeof pool.poolVersion !== "string" || !pool.poolVersion) throw configError("pool.poolVersion must be a non-empty string");
    if (pool.asOf !== undefined && (!isInt(pool.asOf) || pool.asOf < 0)) throw configError("pool.asOf must be a non-negative integer (Unix ms)");
    if (!Array.isArray(pool.instruments)) throw configError("pool.instruments must be an array");
    for (let i = 0; i < pool.instruments.length; i++) {
      const inst = pool.instruments[i];
      const p = "pool.instruments[" + i + "]";
      if (!isPlainObject(inst)) throw configError(p + " must be an object");
      if (typeof inst.symbol !== "string" || !inst.symbol) throw configError(p + ".symbol must be a non-empty string");
      if (typeof inst.code !== "string" || !inst.code) throw configError(p + ".code must be a non-empty string");
      if (EXCHANGES.indexOf(inst.exchange) < 0) throw configError(p + ".exchange must be one of " + EXCHANGES.join(","));
      if (inst.status !== undefined && inst.status !== "active") throw configError(p + ".status must be active");
    }
    return pool;
  }

  function normalizeExchanges(exchanges) {
    if (!Array.isArray(exchanges) || exchanges.length === 0) throw configError("exchanges must be a non-empty array of exchange codes");
    const seen = new Set();
    for (const ex of exchanges) {
      if (typeof ex !== "string" || EXCHANGES.indexOf(ex) < 0) throw configError("invalid exchange: " + String(ex) + " (allowed: " + EXCHANGES.join(",") + ")");
      seen.add(ex);
    }
    return Array.from(seen).sort();
  }

  // Product code of a pool instrument: from its contract code (MA2701 -> MA, rb2610 -> RB, AG0 -> AG).
  // Pool symbols carry the feed prefix (SINA_MA2701), so the prefix is stripped first; a bare code works too.
  function symbolProduct(symbol) {
    const raw = String(symbol || "").replace(/^SINA_/i, "");
    const m = /^([A-Za-z]+)/.exec(raw);
    return m ? m[1].toUpperCase() : "";
  }
  function normalizeProducts(products) {
    if (!Array.isArray(products) || products.length === 0) throw configError("products must be a non-empty array of product codes");
    const seen = new Set();
    for (const p of products) {
      if (typeof p !== "string" || !/^[A-Za-z]+$/.test(p)) throw configError("invalid product code: " + String(p) + " (letters only, e.g. MA)");
      seen.add(p.toUpperCase());
    }
    return Array.from(seen).sort();
  }
  function normalizeSymbols(symbols) {
    if (!Array.isArray(symbols) || symbols.length === 0) throw configError("symbols must be a non-empty array of pool symbols");
    const seen = new Set();
    for (const s of symbols) {
      if (typeof s !== "string" || !s) throw configError("invalid symbol: " + String(s));
      seen.add(s);
    }
    return Array.from(seen).sort();
  }

  // Filter pool instruments by selected exchanges (+ optional product narrowing / explicit symbols)
  // and de-duplicate by symbol (sorted by symbol).
  //   filter: array of product codes, or {products?, symbols?}
  function expandTargets(pool, exchanges, filter) {
    const wanted = new Set(exchanges);
    let products = null, symbols = null;
    if (Array.isArray(filter)) products = new Set(filter.map((p) => String(p).toUpperCase()));
    else if (isPlainObject(filter)) {
      if (Array.isArray(filter.products)) products = new Set(filter.products.map((p) => String(p).toUpperCase()));
      if (Array.isArray(filter.symbols)) symbols = new Set(filter.symbols);
    }
    const seen = new Set();
    const targets = [];
    for (const inst of pool.instruments) {
      if (!wanted.has(inst.exchange)) continue;
      if (products && !products.has(symbolProduct(inst.symbol))) continue;
      if (symbols && !symbols.has(inst.symbol)) continue;
      if (seen.has(inst.symbol)) continue;
      seen.add(inst.symbol);
      targets.push({ symbol: inst.symbol, code: inst.code, exchange: inst.exchange, instrument: inst });
    }
    targets.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
    return targets;
  }

  // ---- URLs / response parsing ----------------------------------------------------------------

  function poolUrl(baseUrl, poolPath, contractType) {
    const base = joinUrl(baseUrl, poolPath || POOL_URL);
    return contractType ? base + "?contractType=" + encodeURIComponent(contractType) : base;
  }
  function barsUrl(baseUrl, barsPath, opts) {
    const base = joinUrl(baseUrl, barsPath || BARS_URL);
    return base
      + "?source=" + SOURCE
      + "&symbol=" + encodeURIComponent(opts.symbol)
      + "&tf=" + encodeURIComponent(opts.timeframe)
      + "&limit=" + opts.lookback
      + "&to=" + opts.dataCutoff
      + "&now=" + encodeURIComponent(opts.dataCutoff)   // G5-3: dataCutoff is the closed-judgment clock (contract §5/§6), never the server's processing time
      + "&closed=1";
  }
  // /api/bars returns bar.time in SECONDS; the S3 contract works in Unix MILLISECONDS. Convert
  // explicitly (x1000) and never mix units. Non-numeric time becomes NaN so S3 reports invalid_bars.
  function barsFromApi(rawBars) {
    if (!Array.isArray(rawBars)) throw new Error("barsFromApi: response must be an array");
    const out = new Array(rawBars.length);
    for (let i = 0; i < rawBars.length; i++) {
      const b = rawBars[i];
      const src = isPlainObject(b) ? b : {};
      const sec = src.time;
      const ms = typeof sec === "number" && Number.isFinite(sec) ? sec * 1000 : NaN;
      out[i] = { time: ms, open: src.open, high: src.high, low: src.low, close: src.close, volume: src.volume };
    }
    return out;
  }

  // request.security() calls arrive with Pine timeframe strings ("15", "240", "D", ...).
  // Screen v1 only has the same nine native periods as /api/bars; unsupported HTF
  // periods (e.g. 150m, 720m) return [] so a script can continue with the sources
  // that do exist, matching the chart gateway's "no series" behaviour.
  const HTF_PERIOD_DEPTH = { M1: 1023, M5: 1023, M15: 1023, M30: 1023, H1: 1023, H4: 512, D1: 189, W1: 40, MO1: 10 };
  function htfPeriodForPine(tf) {
    if (typeof tf !== "string" || !tf) return null;
    for (let i = 0; i < contract.PERIODS.length; i++) {
      const p = contract.PERIODS[i];
      if (contract.PINE_TIMEFRAME[p] === tf) return p;
    }
    const aliases = { "1D": "D1", "1W": "W1", "1M": "MO1", "D": "D1", "W": "W1", "M": "MO1",
      "D1": "D1", "W1": "W1", "MO1": "MO1", "H1": "H1", "H4": "H4", "M15": "M15" };
    return aliases[tf] || null;
  }

  async function readResponse(res) {
    let status = 200;
    if (res && typeof res.status === "number") status = res.status;
    let body = null;
    let parseError = null;
    try {
      if (res && typeof res.json === "function") body = await res.json();
      else if (res && typeof res.text === "function") {
        const text = await res.text();
        body = text ? JSON.parse(text) : null;
      } else if (res && typeof res === "object") {
        body = res.body !== undefined ? res.body : null;
      }
    } catch (e) { parseError = e; }
    if (res && typeof res === "object" && typeof res.ok === "boolean" && typeof res.status !== "number") status = res.ok ? 200 : 500;
    return { status: status, ok: status >= 200 && status < 300, body: body, parseError: parseError };
  }

  // ---- result helpers -------------------------------------------------------------------------

  function finalizeRow(target, raw) {
    raw = raw || {};
    const status = raw.status === "ok" ? "ok" : "issue";
    let issues = Array.isArray(raw.issues) ? raw.issues.slice() : [];
    if (status === "issue" && issues.length === 0) {
      issues = [{ code: "data_error", message: "issue without details", retryable: false }];
    }
    const row = {
      symbol: target.symbol,
      status: status,
      conditions: Array.isArray(raw.conditions) ? raw.conditions : [],
      issues: issues,
      barsCount: isInt(raw.barsCount) && raw.barsCount >= 0 ? raw.barsCount : 0,
      firstBarTime: isInt(raw.firstBarTime) ? raw.firstBarTime : null,
      lastBarTime: isInt(raw.lastBarTime) ? raw.lastBarTime : null,
      barsHash: typeof raw.barsHash === "string" && /^[0-9a-f]{64}$/.test(raw.barsHash) ? raw.barsHash : null,
    };
    if (status === "ok") row.matched = raw.matched === true;
    return row;
  }

  function fetchErrorRow(target, failure, attempts) {
    const details = { attempts: attempts, httpStatus: failure && failure.status !== undefined && failure.status !== null ? failure.status : null };
    return {
      symbol: target.symbol,
      status: "issue",
      conditions: [],
      issues: [{
        code: "fetch_error",
        message: (failure && failure.message) || "bars fetch failed",
        retryable: failure ? failure.retryable === true : true,
        details: details,
      }],
      barsCount: 0,
      firstBarTime: null,
      lastBarTime: null,
      barsHash: null,
    };
  }

  function throwRow(target, e) {
    const cause = e && e.code ? String(e.code) : null;
    const issue = {
      code: "eval_error",
      message: msgOf(e),
      retryable: false,
    };
    if (cause) issue.details = { cause: cause };
    return {
      symbol: target.symbol,
      status: "issue",
      conditions: [],
      issues: [issue],
      barsCount: 0,
      firstBarTime: null,
      lastBarTime: null,
      barsHash: null,
    };
  }

  // Counts categories: succeeded = status ok; skipped = every issue is insufficient_bars (no script
  // evaluation, e.g. short history or empty closed-bar window); failed = any other issue.
  function classifyRow(row) {
    if (row && row.status === "ok") return "succeeded";
    const issues = row && Array.isArray(row.issues) ? row.issues : [];
    if (issues.length > 0 && issues.every((i) => i && i.code === "insufficient_bars")) return "skipped";
    return "failed";
  }
  function cloneCounts(c) {
    return { total: c.total, processed: c.processed, succeeded: c.succeeded, skipped: c.skipped, failed: c.failed };
  }

  // ---- forward log payload (S6 contract) ------------------------------------------------------

  // Build the POST /api/screening/log body for a completed run (status "done"):
  //   {schemaVersion:"screen-forward-log-v1", runId, records:[runRecord, ...triggerRecords]}
  // Each record validates against docs/screening/forward-log.schema.json (additionalProperties:false).
  // kind=run carries run-level scope: selected exchanges, poolActiveTotal, counts/denominator,
  // request/snapshot config, plus targetBars (one entry per completed target row, including rows
  // whose barsHash is null such as fetch_error/invalid_bars/insufficient_bars). kind=trigger is
  // emitted for every matched row (deduped by triggerId) and every condition result that matched
  // with a matchedBar. Outcomes (T+N) are appended later by S6.
  function buildForwardLogPayload(result, options) {
    options = options || {};
    if (!isPlainObject(result) || !isPlainObject(result.snapshot)) throw new Error("buildForwardLogPayload: invalid run result");
    const snap = result.snapshot;
    const pool = options.pool || null;
    const loggedAt = isInt(options.loggedAt) ? options.loggedAt : (isInt(snap.endedAt) ? snap.endedAt : 0);
    const instruments = new Map();
    let poolActiveTotal = 0;
    if (pool && Array.isArray(pool.instruments)) {
      const activeSymbols = new Set();
      for (const inst of pool.instruments) {
        if (!isPlainObject(inst)) continue;
        if (!instruments.has(inst.symbol)) instruments.set(inst.symbol, inst);
        if (typeof inst.symbol === "string" && inst.symbol && (inst.status === undefined || inst.status === "active")) activeSymbols.add(inst.symbol);
      }
      poolActiveTotal = activeSymbols.size;
    }
    const rawExchanges = Array.isArray(snap.exchanges) ? snap.exchanges.filter((ex) => EXCHANGES.indexOf(ex) >= 0) : [];
    const exchanges = Array.from(new Set(rawExchanges)).sort();
    if (exchanges.length === 0) throw new Error("buildForwardLogPayload: snapshot.exchanges must be a non-empty array of exchange codes");
    const counts = cloneCounts(result.counts || { total: 0, processed: 0, succeeded: 0, skipped: 0, failed: 0 });
    const rows = Array.isArray(result.results) ? result.results : [];
    const targetBars = rows.map((row) => ({
      symbol: row && typeof row.symbol === "string" ? row.symbol : "",
      barsCount: row && isInt(row.barsCount) && row.barsCount >= 0 ? row.barsCount : 0,
      firstBarTime: row && isInt(row.firstBarTime) && row.firstBarTime >= 0 ? row.firstBarTime : null,
      lastBarTime: row && isInt(row.lastBarTime) && row.lastBarTime >= 0 ? row.lastBarTime : null,
      barsHash: row && typeof row.barsHash === "string" && /^[0-9a-f]{64}$/.test(row.barsHash) ? row.barsHash : null,
    }));
    const conditions = Array.isArray(snap.conditions) ? snap.conditions : [];
    const triggers = [];
    const seenTrigger = new Set();
    let passed = 0;
    for (const row of rows) {
      if (!row || row.status !== "ok" || row.matched !== true) continue;
      passed++;
      const condResults = Array.isArray(row.conditions) ? row.conditions : [];
      for (let i = 0; i < condResults.length; i++) {
        const cr = condResults[i];
        if (!cr || cr.status !== "matched") continue;
        const signalMatches = Array.isArray(cr.matches) && Array.isArray(cr.fields)
          ? cr.matches
          : (isPlainObject(cr.matchedBar) ? [{ field: cr.field, matchedBar: cr.matchedBar }] : []);
        if (!signalMatches.length) continue;
        const condDef = conditions[i] && contract.conditionFields(conditions[i]).indexOf(cr.field) >= 0
          ? conditions[i]
          : conditions.find((c) => c && contract.conditionFields(c).indexOf(cr.field) >= 0);
        if (!condDef) continue;
        const evaluatedBar = cr.evaluatedBar;
        if (!isPlainObject(evaluatedBar) || !isInt(evaluatedBar.time) || !isFiniteNumber(evaluatedBar.close)) continue;
        for (const match of signalMatches) {
          const matchedBar = match.matchedBar;
          const field = match.field || cr.field;
          if (!isInt(matchedBar && matchedBar.time) || !isFiniteNumber(matchedBar.close)) continue;
          const inst = instruments.get(row.symbol);
          if (!inst || EXCHANGES.indexOf(inst.exchange) < 0) continue;
          const triggerId = result.runId + ":" + row.symbol + ":" + field + ":" + matchedBar.time;
          if (seenTrigger.has(triggerId)) continue;
          seenTrigger.add(triggerId);
          triggers.push({
            schemaVersion: LOG_SCHEMA_VERSION,
            kind: "trigger",
            triggerId: triggerId,
            runId: result.runId,
            loggedAt: loggedAt,
            symbol: row.symbol,
            code: inst.code,
            exchange: inst.exchange,
            field: field,
            condition: contract.normalizeCondition(condDef),
            matchedBar: { time: matchedBar.time, close: matchedBar.close },
            evaluatedBar: { time: evaluatedBar.time, close: evaluatedBar.close },
            triggerPrice: matchedBar.close,
            direction: TRIGGER_DIRECTION,
            directionRule: TRIGGER_DIRECTION_RULE,
            barsHash: row.barsHash,
          });
        }
      }
    }
    const runRecord = {
      schemaVersion: LOG_SCHEMA_VERSION,
      kind: "run",
      runId: result.runId,
      loggedAt: loggedAt,
      source: snap.source,
      contractType: snap.contractType,
      fallbackReason: snap.fallbackReason === undefined ? null : snap.fallbackReason,
      poolVersion: snap.poolVersion,
      exchanges: exchanges,
      poolActiveTotal: poolActiveTotal,
      timeframe: snap.timeframe,
      lookback: snap.lookback,
      conditions: conditions.map((c) => contract.normalizeCondition(c)),
      scriptConfigs: Array.isArray(snap.scriptConfigs) ? snap.scriptConfigs.map((sc) => ({
        scriptId: sc.scriptId, scriptHash: sc.scriptHash, parameters: cloneJson(sc.parameters), parametersHash: sc.parametersHash,
      })) : [],
      engineVersion: snap.engineVersion,
      dataCutoff: snap.dataCutoff,
      startedAt: snap.startedAt,
      endedAt: snap.endedAt,
      counts: counts,
      targetBars: targetBars,
      denominator: { scanned: counts.processed, passed: passed, pendingOutcomes: triggers.length },
    };
    if (snap.logic === "or") runRecord.logic = "or";
    return {
      schemaVersion: LOG_SCHEMA_VERSION,
      runId: result.runId,
      records: [runRecord].concat(triggers),
    };
  }

  // ---- runner ---------------------------------------------------------------------------------

  class ScreenRunner {
    constructor(options) {
      options = options || {};
      if (!options.executor) throw codedError("invalid_request", "ScreenRunner requires an executor (S3 ScreenExecutor)");
      this.executor = options.executor;
      this.catalog = options.catalog || fields.CATALOG;
      this.events = options.events || new eventsMod.EventBus();
      this.baseUrl = typeof options.baseUrl === "string" ? options.baseUrl : "";
      this._injectedFetch = typeof options.fetch === "function" ? options.fetch : null;
      this._now = typeof options.now === "function" ? options.now : () => Date.now();
      this.poolPath = options.poolPath || POOL_URL;
      this.barsPath = options.barsPath || BARS_URL;
      this.logUrl = options.logUrl || LOG_URL;
      this.retries = options.retries === undefined ? DEFAULT_RETRIES : options.retries;
      if (!isInt(this.retries) || this.retries < 0 || this.retries > MAX_RETRIES) {
        throw codedError("invalid_request", "retries must be an integer 0.." + MAX_RETRIES);
      }
      this.retryDelayMs = options.retryDelayMs === undefined ? DEFAULT_RETRY_DELAY_MS : options.retryDelayMs;
      if (!isFiniteNumber(this.retryDelayMs) || this.retryDelayMs < 0) throw codedError("invalid_request", "retryDelayMs must be a finite number >= 0");
      this.fetchConcurrency = resolveFetchConcurrency(options, this.executor);
      this.maxTargets = options.maxTargets === undefined ? DEFAULT_MAX_TARGETS : options.maxTargets;
      if (!isInt(this.maxTargets) || this.maxTargets < 1) throw codedError("invalid_request", "maxTargets must be a positive integer");
      this.timeoutMs = options.timeoutMs;
      if (this.timeoutMs !== undefined && (!isFiniteNumber(this.timeoutMs) || this.timeoutMs <= 0)) {
        throw codedError("invalid_request", "timeoutMs must be a positive number");
      }
      this.logging = options.logging === undefined ? true : options.logging !== false;
      this.logTimeoutMs = options.logTimeoutMs === undefined ? DEFAULT_LOG_TIMEOUT_MS : options.logTimeoutMs;
      if (!isFiniteNumber(this.logTimeoutMs) || this.logTimeoutMs < 0) throw codedError("invalid_request", "logTimeoutMs must be >= 0");
      this._sources = options.sources || null;
      this._runSeq = 0;
      this._current = null;
      this._currentState = null;
      this._lastSnapshot = null;
      this._lastResult = null;
      this._lastLog = null;
      this._disposed = false;
    }

    // ---- pool & events API (S5) ---------------------------------------------------------------

    _fetchFn() {
      return this._injectedFetch || getGlobalFetch();
    }
    _requireFetch() {
      const fn = this._fetchFn();
      if (!fn) throw codedError("fetch_unavailable", "no fetch implementation available (inject options.fetch)");
      return fn;
    }

    // Read the pool once (GET /api/screening/pool). Callers invoke this on drawer open / manual
    // refresh only; the runner never polls the pool.
    async loadPool(options) {
      options = options || {};
      const contractType = options.contractType;
      if (contractType !== undefined && contractType !== null && contractType !== "" && contractType !== "listed_month" && contractType !== "main_continuous") {
        throw codedError("invalid_request", "contractType must be listed_month|main_continuous");
      }
      const fetchFn = this._requireFetch();
      const url = poolUrl(this.baseUrl, this.poolPath, contractType || null);
      let res;
      try {
        res = await fetchFn(url, { method: "GET", headers: { Accept: "application/json" }, cache: "no-store" });
      } catch (e) {
        throw codedError("pool_fetch_failed", "pool request failed: " + msgOf(e));
      }
      const info = await readResponse(res);
      if (!info.ok) {
        const msg = info.body && typeof info.body.error === "string" ? info.body.error : ("HTTP " + info.status);
        throw codedError(info.status === 409 ? "pool_unavailable" : "pool_fetch_failed", "pool request failed: " + msg);
      }
      if (info.parseError) throw codedError("pool_fetch_failed", "pool response is not valid JSON");
      try { return validatePool(info.body); }
      catch (e) { throw codedError("pool_fetch_failed", "invalid pool response: " + msgOf(e)); }
    }

    // Subscribe to every run event (any runId; filter by event.runId === runner.currentRunId if needed).
    subscribe(listener) { return this.events.subscribe(listener); }
    // Subscribe to one event type ("run.progress", "symbol.done", ...).
    on(type, listener) { return this.events.on(type, listener); }

    get currentRunId() {
      return this._currentState && !this._currentState.settled ? this._currentState.runId : null;
    }
    isRunning() { return !!this.currentRunId; }

    _generateRunId(startedAt) {
      this._runSeq++;
      const d = new Date(startedAt);
      const p2 = (n) => String(n).padStart(2, "0");
      const stamp = d.getUTCFullYear() + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) + "-" + p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + p2(d.getUTCSeconds());
      return "run-" + stamp + "-" + String(this._runSeq).padStart(3, "0");
    }

    // ---- run config validation ----------------------------------------------------------------

    _validateConfig(config, startedAt) {
      const pool = config.pool;
      validatePool(pool);
      if (pool.contractType === "main_continuous" || pool.fallbackReason === "month_list_unavailable") {
        if (config.confirmFallback !== true) {
          throw codedError("fallback_not_confirmed", "main_continuous fallback pool requires explicit user confirmation (confirmFallback: true)");
        }
      }
      const exchanges = normalizeExchanges(config.exchanges);
      const products = config.products === undefined || config.products === null ? null : normalizeProducts(config.products);
      const symbols = config.symbols === undefined || config.symbols === null ? null : normalizeSymbols(config.symbols);
      const timeframe = config.timeframe;
      if (contract.PERIODS.indexOf(timeframe) < 0) throw configError("timeframe must be one of " + contract.PERIODS.join(","));
      const lookback = config.lookback;
      if (!isInt(lookback) || lookback < 1) throw configError("lookback must be a positive integer");
      if (lookback > SINA_LOOKBACK_CAP) throw configError("lookback " + lookback + " exceeds the sina per-instrument cap " + SINA_LOOKBACK_CAP + " (cost limit)");
      const rawConditions = config.conditions;
      const rawScripts = config.scriptConfigs === undefined ? [] : config.scriptConfigs;
      if (!Array.isArray(rawScripts)) throw configError("scriptConfigs must be an array");
      const logic = config.logic === undefined ? "and" : config.logic;
      if (logic !== "and" && logic !== "or") throw configError("logic must be and|or");
      const vr = contract.validateRunConditions({ conditions: rawConditions, scriptConfigs: rawScripts, timeframe: timeframe, logic: logic }, this.catalog, { timeframe: timeframe });
      if (!vr.ok) throw configError("conditions/scriptConfigs invalid: " + vr.errors.map((e) => e.code + " " + (e.path || "") + ": " + e.message).join("; "), vr.errors);
      const conditions = vr.conditions;
      const scriptConfigs = cloneJson(rawScripts);
      const dataCutoff = config.dataCutoff === undefined ? startedAt : config.dataCutoff;
      if (!isInt(dataCutoff) || dataCutoff < 0) throw configError("dataCutoff must be a non-negative integer (Unix ms)");
      const engineVersion = config.engineVersion === undefined ? snapshot.CURRENT_ENGINE_VERSION : config.engineVersion;
      let runId = config.runId === undefined ? this._generateRunId(startedAt) : config.runId;
      if (typeof runId !== "string" || !runId) throw configError("runId must be a non-empty string");
      const request = {
        runId: runId,
        source: SOURCE,
        contractType: pool.contractType,
        fallbackReason: pool.fallbackReason === undefined ? null : pool.fallbackReason,
        poolVersion: pool.poolVersion,
        timeframe: timeframe,
        lookback: lookback,
        conditions: conditions,
        scriptConfigs: scriptConfigs,
        dataCutoff: dataCutoff,
        engineVersion: engineVersion,
      };
      if (logic !== "and") request.logic = logic;
      const rv = contract.validateRunRequest(request, this.catalog, { startedAt: startedAt });
      if (!rv.ok) throw configError("run request invalid: " + rv.errors.map((e) => e.code + " " + (e.path || "") + ": " + e.message).join("; "), rv.errors);
      let initialSnapshot;
      try {
        initialSnapshot = snapshot.buildSnapshot(request, {
          startedAt: startedAt,
          exchanges: exchanges,
          products: products || undefined,
          poolAsOf: pool.asOf,
        });
      } catch (e) {
        throw configError("snapshot invalid: " + msgOf(e));
      }
      const targets = expandTargets(pool, exchanges, { products: products, symbols: symbols });
      if (symbols && targets.length !== symbols.length) {
        const found = new Set(targets.map((t) => t.symbol));
        const missing = symbols.filter((s) => !found.has(s));
        throw configError("symbols out of the selected scope (unknown, or outside exchanges/products): " + missing.join(","));
      }
      if (targets.length > this.maxTargets) throw configError("too many targets: " + targets.length + " exceeds maxTargets " + this.maxTargets + " (cost limit)");
      const timeoutMs = config.timeoutMs === undefined ? this.timeoutMs : config.timeoutMs;
      if (timeoutMs !== undefined && (!isFiniteNumber(timeoutMs) || timeoutMs <= 0)) throw configError("timeoutMs must be a positive number");
      const sources = config.sources !== undefined ? config.sources : this._sources;
      return {
        request: request,
        conditions: conditions,
        scriptConfigs: scriptConfigs,
        exchanges: exchanges,
        products: products,
        symbols: symbols,
        pool: pool,
        targets: targets,
        initialSnapshot: initialSnapshot,
        startedAt: startedAt,
        timeoutMs: timeoutMs,
        sources: sources || {},
      };
    }

    // ---- run control --------------------------------------------------------------------------

    // Start a run synchronously (validates config, emits run.started) and return its handle:
    //   {runId, done: Promise<RunResult>, log: Promise<LogState>, cancel(reason?)}
    // Starting a new valid run cancels the previous one first (its handle.done resolves cancelled).
    startRun(config) {
      if (this._disposed) throw codedError("disposed", "runner has been disposed");
      config = config || {};
      const startedAt = config.startedAt === undefined ? nowOf(this._now) : config.startedAt;
      if (!isInt(startedAt) || startedAt < 0) throw configError("startedAt must be a non-negative integer (Unix ms)");
      // Validate fully before touching the current run: an invalid start does not cancel a live run.
      const validated = this._validateConfig(config, startedAt);
      if (validated.targets.length > 0) this._requireFetch();
      if (this._currentState && !this._currentState.settled) this._cancelState(this._currentState, "superseded");
      const state = {
        runId: validated.request.runId,
        seq: 0,
        lastAt: 0,
        settled: false,
        terminalType: null,
        cancelReason: null,
        startedAt: startedAt,
        request: validated.request,
        pool: validated.pool,
        exchanges: validated.exchanges,
        products: validated.products,
        symbols: validated.symbols,
        conditions: validated.conditions,
        targets: validated.targets,
        initialSnapshot: validated.initialSnapshot,
        counts: { total: validated.targets.length, processed: 0, succeeded: 0, skipped: 0, failed: 0 },
        resultsByIndex: new Array(validated.targets.length),
        controller: typeof AbortController === "function" ? new AbortController() : null,
        barsCache: new Map(),
        htfCache: new Map(),
        diagnostics: { barsFetches: 0, barsAttempts: 0, cacheHits: 0, htfFetches: 0, htfBars: 0, prepareCalls: null },
        logState: null,
        logResolve: null,
        doneResolve: null,
        signal: config.signal || null,
        detachSignal: null,
      };
      if (state.signal && typeof state.signal.addEventListener === "function") {
        const onAbort = () => { this._cancelState(state, "aborted"); };
        state.signal.addEventListener("abort", onAbort, { once: true });
        state.detachSignal = () => { try { state.signal.removeEventListener("abort", onAbort); } catch (_) { /* ignore */ } };
      }
      let resolveDone;
      const donePromise = new Promise((resolve) => { resolveDone = resolve; });
      let resolveLog;
      const logPromise = new Promise((resolve) => { resolveLog = resolve; });
      state.doneResolve = resolveDone;
      state.logResolve = resolveLog;
      const stateRef = state;
      const handle = {
        runId: state.runId,
        done: donePromise,
        log: logPromise,
        cancel: (reason) => this._cancelState(stateRef, reason),
      };
      this._current = handle;
      this._currentState = state;
      this._emitRaw(state, {
        type: "run.started",
        status: "running",
        total: state.counts.total,
        counts: cloneCounts(state.counts),
        snapshot: cloneJson(state.initialSnapshot),
      });
      if (state.controller && state.controller.signal && state.controller.signal.aborted) {
        this._cancelState(state, "aborted");
      } else if (config.signal && config.signal.aborted) {
        this._cancelState(state, "aborted");
      } else {
        Promise.resolve()
          .then(() => this._run(state, validated, config))
          .catch((e) => {
            if (!state.settled) this._finishError(state, e, "run_failed");
          });
      }
      return handle;
    }

    cancel(reason) {
      if (!this._currentState) return false;
      return this._cancelState(this._currentState, reason);
    }

    dispose() {
      if (this._disposed) return;
      this._disposed = true;
      if (this._currentState && !this._currentState.settled) this._cancelState(this._currentState, "disposed");
      this.events.clear();
    }

    // ---- events -------------------------------------------------------------------------------

    _nowSafe() {
      try { return nowOf(this._now); } catch (_) { return Date.now(); }
    }
    _emitRaw(state, fields) {
      const at = Math.max(state.lastAt || 0, this._nowSafe());
      state.lastAt = at;
      const ev = eventsMod.makeEvent(Object.assign({}, fields, { runId: state.runId, seq: ++state.seq, at: at }));
      this.events.emit(ev);
      return ev;
    }
    _emit(state, fields) {
      if (state.settled) return null;
      return this._emitRaw(state, fields);
    }

    // ---- run lifecycle ------------------------------------------------------------------------

    async _run(state, v, config) {
      if (state.settled) return;
      if (this.executor && typeof this.executor.beginRun === "function") {
        try { this.executor.beginRun(state.runId); }
        catch (e) { this._finishError(state, e, "begin_run_failed"); return; }
      }
      if (state.settled) return;
      try {
        const prep = await this.executor.prepare({ scriptConfigs: v.request.scriptConfigs, sources: v.sources });
        if (state.settled) return;
        state.diagnostics.prepareCalls = prep && typeof prep.prepareCalls === "number" ? prep.prepareCalls : null;
        if (prep && typeof prep.workers === "number") state.diagnostics.workers = prep.workers;
      } catch (e) {
        if (state.settled) return;
        this._finishError(state, e, "prepare_failed");
        return;
      }
      const total = v.targets.length;
      if (total === 0) { this._finishDone(state); return; }
      let next = 0;
      const limit = Math.min(this.fetchConcurrency, total);
      const self = this;
      async function workerLoop() {
        while (!state.settled) {
          const idx = next++;
          if (idx >= total) return;
          const target = v.targets[idx];
          let row;
          try {
            row = await self._processTarget(state, target, v);
          } catch (e) {
            if (state.settled) return;
            if (isCancelledError(e)) { self._cancelState(state, "executor_cancelled"); return; }
            row = throwRow(target, e);
          }
          if (state.settled) return;
          self._commitResult(state, idx, row);
        }
      }
      const workers = [];
      for (let i = 0; i < limit; i++) workers.push(workerLoop());
      await Promise.all(workers);
      if (state.settled) return;
      this._finishDone(state);
    }

    async _processTarget(state, target, v) {
      if (state.settled) throw codedError("cancelled", "run cancelled");
      const fetched = await this._getBars(state, target, v);
      if (state.settled) throw codedError("cancelled", "run cancelled");
      if (!fetched.ok) return fetched.row;
      const execParams = {
        symbol: target.symbol,
        timeframe: v.request.timeframe,
        conditions: v.conditions,
        scriptConfigs: v.request.scriptConfigs,
        bars: fetched.bars,
        lookback: v.request.lookback,
        runId: state.runId,
        logic: v.request.logic === undefined ? "and" : v.request.logic,
        fetchSeries: this._makeFetchSeries(state, target, v, fetched.bars),
        signal: state.controller ? state.controller.signal : undefined,
      };
      if (v.timeoutMs !== undefined) execParams.timeoutMs = v.timeoutMs;
      let raw;
      try {
        raw = await this.executor.execute(execParams);
      } catch (e) {
        if (state.settled) throw codedError("cancelled", "run cancelled");
        if (isCancelledError(e)) throw e;
        return throwRow(target, e);
      }
      if (state.settled) throw codedError("cancelled", "run cancelled");
      return finalizeRow(target, raw);
    }

    _commitResult(state, idx, row) {
      state.resultsByIndex[idx] = row;
      state.counts.processed++;
      state.counts[classifyRow(row)]++;
      const counts = cloneCounts(state.counts);
      const base = { symbol: row.symbol, total: state.counts.total, processed: state.counts.processed, counts: counts, result: row };
      if (row.status === "ok") {
        this._emit(state, Object.assign({ type: "symbol.done", matched: row.matched === true }, base));
      } else {
        this._emit(state, Object.assign({ type: "symbol.issue", issue: row.issues[0] || null, issues: row.issues }, base));
      }
      this._emit(state, Object.assign({ type: "run.progress" }, base));
    }

    _finalSnapshot(state) {
      const endedAt = Math.max(state.startedAt, this._nowSafe());
      try {
        return snapshot.buildSnapshot(state.request, {
          startedAt: state.startedAt,
          endedAt: endedAt,
          exchanges: state.exchanges,
          products: state.products || undefined,
          poolAsOf: state.pool.asOf,
        });
      } catch (_e) {
        const fallback = cloneJson(state.initialSnapshot);
        fallback.endedAt = endedAt;
        return fallback;
      }
    }

    _finalizeResult(state, status) {
      const snap = this._finalSnapshot(state);
      const results = [];
      for (let i = 0; i < state.resultsByIndex.length; i++) if (state.resultsByIndex[i]) results.push(state.resultsByIndex[i]);
      return { runId: state.runId, status: status, counts: cloneCounts(state.counts), results: results, snapshot: snap };
    }

    _finishTerminal(state, type, extra) {
      if (state.settled) return;
      state.settled = true;
      state.terminalType = type;
      if (state.detachSignal) { try { state.detachSignal(); } catch (_) { /* ignore */ } state.detachSignal = null; }
      const status = type === "run.done" ? "done" : "error";
      const result = this._finalizeResult(state, status);
      this._lastResult = result;
      this._lastSnapshot = result.snapshot;
      const fields = { type: type, status: status, counts: result.counts, snapshot: result.snapshot, result: result };
      if (extra) for (const k of Object.keys(extra)) fields[k] = extra[k];
      this._emitRaw(state, fields);
      state.doneResolve(result);
      if (type === "run.done") this._startLog(state, result);
      else this._resolveLogSkipped(state, "run_error");
    }

    _finishError(state, e, stage) {
      const code = e && e.code ? String(e.code) : "error";
      const message = msgOf(e);
      const issue = {
        code: "eval_error",
        message: (stage || "run") + ": " + message,
        retryable: false,
        details: { stage: stage || "run", cause: code },
      };
      const error = { code: code, message: message, stage: stage || "run" };
      this._finishTerminal(state, "run.error", { issue: issue, error: error });
    }

    _finishDone(state) {
      const c = state.counts;
      if (c.total > 0 && c.failed === c.total) {
        const byCode = {};
        for (const row of state.resultsByIndex) {
          if (!row) continue;
          for (const iss of row.issues || []) byCode[iss.code] = (byCode[iss.code] || 0) + 1;
        }
        const issue = { code: "eval_error", message: "all " + c.total + " targets failed", retryable: true, details: { failedByCode: byCode } };
        const error = { code: "all_failed", message: "all targets failed (" + c.total + ")", byCode: byCode };
        this._finishTerminal(state, "run.error", { issue: issue, error: error });
      } else {
        this._finishTerminal(state, "run.done", {});
      }
    }

    _cancelState(state, reason) {
      if (!state || state.settled) return false;
      const why = typeof reason === "string" && reason ? reason : "cancelled";
      state.cancelReason = why;
      state.settled = true;
      state.terminalType = "run.cancelled";
      if (state.detachSignal) { try { state.detachSignal(); } catch (_) { /* ignore */ } state.detachSignal = null; }
      if (state.controller) { try { state.controller.abort(); } catch (_) { /* ignore */ } }
      try { if (this.executor && typeof this.executor.cancel === "function") this.executor.cancel(why); } catch (_) { /* ignore */ }
      const result = this._finalizeResult(state, "cancelled");
      this._lastResult = result;
      this._lastSnapshot = result.snapshot;
      const remaining = Math.max(0, state.counts.total - state.counts.processed);
      this._emitRaw(state, {
        type: "run.cancelled",
        status: "cancelled",
        reason: why,
        remaining: remaining,
        counts: result.counts,
        snapshot: result.snapshot,
        result: result,
      });
      state.doneResolve(result);
      this._resolveLogSkipped(state, "run_cancelled");
      return true;
    }

    // ---- bars fetching (retry/cache) ----------------------------------------------------------

    _getBars(state, target, v) {
      const key = target.symbol;
      let pending = state.barsCache.get(key);
      if (pending) {
        state.diagnostics.cacheHits++;
        return pending;
      }
      state.diagnostics.barsFetches++;
      pending = this._fetchBarsWithRetry(state, target, v);
      state.barsCache.set(key, pending);
      return pending;
    }

    async _fetchBarsWithRetry(state, target, v) {
      const maxAttempts = this.retries + 1;
      let attempts = 0;
      let lastFailure = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (state.settled) throw codedError("cancelled", "run cancelled");
        attempts = attempt;
        state.diagnostics.barsAttempts++;
        let outcome;
        try {
          outcome = await this._fetchBarsOnce(state, target, v);
        } catch (e) {
          if (state.settled || isCancelledError(e)) throw codedError("cancelled", "run cancelled");
          outcome = { ok: false, retryable: true, status: null, message: "bars request failed: " + msgOf(e) };
        }
        if (outcome.ok) return { ok: true, bars: outcome.bars, attempts: attempts };
        lastFailure = outcome;
        if (!outcome.retryable || attempt >= maxAttempts) break;
        if (this.retryDelayMs > 0) await abortableDelay(this.retryDelayMs * attempt, state.controller ? state.controller.signal : null);
        if (state.settled) throw codedError("cancelled", "run cancelled");
      }
      return { ok: false, row: fetchErrorRow(target, lastFailure, attempts) };
    }

    async _fetchBarsOnce(state, target, v) {
      const fetchFn = this._requireFetch();
      const url = barsUrl(this.baseUrl, this.barsPath, {
        symbol: target.symbol,
        timeframe: v.request.timeframe,
        lookback: v.request.lookback,
        dataCutoff: v.request.dataCutoff,
      });
      let res;
      try {
        res = await fetchFn(url, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: state.controller ? state.controller.signal : undefined,
          cache: "no-store",
        });
      } catch (e) {
        if (state.settled || isCancelledError(e) || (state.controller && state.controller.signal.aborted)) {
          throw codedError("cancelled", "run cancelled");
        }
        return { ok: false, retryable: true, status: null, message: "bars request failed: " + msgOf(e) };
      }
      if (state.settled) throw codedError("cancelled", "run cancelled");
      const info = await readResponse(res);
      if (state.settled) throw codedError("cancelled", "run cancelled");
      if (!info.ok) {
        const bodyMsg = info.body && typeof info.body === "object" && typeof info.body.error === "string" ? info.body.error : null;
        const retryable = info.status === 408 || info.status === 429 || info.status >= 500;
        return { ok: false, retryable: retryable, status: info.status, message: "bars request failed: " + (bodyMsg || ("HTTP " + info.status)) };
      }
      if (info.parseError) {
        return { ok: false, retryable: true, status: info.status, message: "bars response is not valid JSON: " + msgOf(info.parseError) };
      }
      if (!Array.isArray(info.body)) {
        const bodyMsg = info.body && typeof info.body === "object" && typeof info.body.error === "string" ? info.body.error : null;
        return { ok: false, retryable: true, status: info.status, message: "bars response is not an array" + (bodyMsg ? ": " + bodyMsg : "") };
      }
      return { ok: true, bars: barsFromApi(info.body) };
    }

    _makeFetchSeries(state, target, v, mainBars) {
      const self = this;
      return async function (symbol, timeframe, range) {
        const requested = symbol === undefined || symbol === null ? target.symbol : String(symbol);
        if (requested !== target.symbol) return [];   // same-symbol HTF only; cross-symbol is out of scope
        const period = htfPeriodForPine(timeframe);
        if (!period) return [];
        if (period === v.request.timeframe) return mainBars.slice();
        let bars = await self._getHtfBars(state, target, v, period);
        if (range && Number.isFinite(range.from)) bars = bars.filter((b) => b.time >= range.from);
        if (range && Number.isFinite(range.to)) bars = bars.filter((b) => b.time <= range.to);
        return bars;
      };
    }

    _getHtfBars(state, target, v, period) {
      const key = target.symbol + "\u0000" + period;
      if (state.htfCache.has(key)) return state.htfCache.get(key);
      const pending = this._fetchHtfBars(state, target, v, period);
      state.htfCache.set(key, pending);
      return pending;
    }

    async _fetchHtfBars(state, target, v, period) {
      const fetchFn = this._requireFetch();
      const cutoff = v.request.dataCutoff;
      const depth = HTF_PERIOD_DEPTH[period] || 1023;
      const base = joinUrl(this.baseUrl, this.barsPath || BARS_URL);
      const url = base
        + "?source=" + SOURCE
        + "&symbol=" + encodeURIComponent(target.symbol)
        + "&tf=" + encodeURIComponent(period)
        + "&limit=" + depth
        + "&to=" + cutoff
        + "&now=" + cutoff
        + "&closed=1";
      let res;
      try {
        res = await fetchFn(url, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: state.controller ? state.controller.signal : undefined,
          cache: "no-store",
        });
      } catch (e) {
        if (state.settled || isCancelledError(e) || (state.controller && state.controller.signal.aborted)) {
          throw codedError("cancelled", "run cancelled");
        }
        throw new Error("HTF bars request failed for " + target.symbol + " " + period + ": " + msgOf(e));
      }
      const info = await readResponse(res);
      if (!info.ok) {
        const bodyMsg = info.body && typeof info.body === "object" && typeof info.body.error === "string" ? info.body.error : null;
        throw new Error("HTF bars request failed for " + target.symbol + " " + period + ": " + (bodyMsg || ("HTTP " + info.status)));
      }
      if (info.parseError || !Array.isArray(info.body)) throw new Error("HTF bars response is invalid for " + target.symbol + " " + period);
      const bars = barsFromApi(info.body);
      state.diagnostics.htfFetches = (state.diagnostics.htfFetches || 0) + 1;
      state.diagnostics.htfBars = (state.diagnostics.htfBars || 0) + bars.length;
      return bars;
    }

    // ---- forward log client -------------------------------------------------------------------

    _setLog(state, logState) {
      state.logState = logState;
      this._lastLog = logState;
      state.logResolve(logState);
    }
    _resolveLogSkipped(state, reason) {
      this._setLog(state, { status: "skipped", reason: reason, runId: state.runId, at: this._nowSafe() });
    }
    _startLog(state, result) {
      if (!this.logging) { this._resolveLogSkipped(state, "disabled"); return; }
      const fetchFn = this._fetchFn();
      if (!fetchFn) { this._resolveLogSkipped(state, "fetch_unavailable"); return; }
      let payload;
      try {
        payload = buildForwardLogPayload(result, { pool: state.pool, loggedAt: this._nowSafe() });
      } catch (e) {
        this._setLog(state, { status: "failed", reason: "payload_error", runId: state.runId, at: this._nowSafe(), error: msgOf(e) });
        return;
      }
      const pending = { status: "pending", runId: state.runId, at: this._nowSafe() };
      state.logState = pending;
      this._lastLog = pending;
      this._postLog(fetchFn, payload).then((logState) => this._setLog(state, logState));
    }
    async _postLog(fetchFn, payload) {
      const url = joinUrl(this.baseUrl, this.logUrl);
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const attempt = (async () => {
        try {
          const res = await fetchFn(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify(payload),
            signal: controller ? controller.signal : undefined,
          });
          const info = await readResponse(res);
          if (info.ok) return { status: "ok", runId: payload.runId, at: this._nowSafe(), httpStatus: info.status };
          const bodyMsg = info.body && typeof info.body === "object" && typeof info.body.error === "string" ? info.body.error : ("HTTP " + info.status);
          return { status: "failed", runId: payload.runId, at: this._nowSafe(), httpStatus: info.status, error: bodyMsg };
        } catch (e) {
          return { status: "failed", runId: payload.runId, at: this._nowSafe(), error: msgOf(e) };
        }
      })();
      if (!(this.logTimeoutMs > 0)) return attempt;
      let timer = null;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
          try { if (controller) controller.abort(); } catch (_) { /* ignore */ }
          resolve({ status: "failed", runId: payload.runId, at: this._nowSafe(), error: "log request timed out after " + this.logTimeoutMs + " ms", timedOut: true });
        }, this.logTimeoutMs);
      });
      try {
        return await Promise.race([attempt, timeout]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    // ---- stale / inspection -------------------------------------------------------------------

    // Compare the last completed run's frozen snapshot with the current configuration. Only
    // STALE_FIELDS are compared (timeframe=panel timeframe, exchanges, conditions, poolVersion,
    // scriptConfigs, dataCutoff, lookback, engineVersion). Chart timeframe / chart symbol and other
    // unknown keys are ignored. Never clears or mutates runner.lastResult / runner.lastSnapshot.
    // `next` may contain any of those fields, plus `pool` (uses pool.poolVersion).
    checkStale(next) {
      if (!this._lastSnapshot) return { stale: false, changed: [], reason: "no_snapshot" };
      const base = this._lastSnapshot;
      const cand = cloneJson(base);
      if (next && typeof next === "object") {
        if (next.pool && typeof next.pool === "object" && typeof next.pool.poolVersion === "string") cand.poolVersion = next.pool.poolVersion;
        for (const k of snapshot.STALE_FIELDS) {
          if (Object.prototype.hasOwnProperty.call(next, k) && next[k] !== undefined) cand[k] = cloneJson(next[k]);
        }
        if (Array.isArray(next.conditions)) {
          try { cand.conditions = next.conditions.map((c) => contract.normalizeCondition(c)); }
          catch (_) { cand.conditions = cloneJson(next.conditions); }
        }
        if (Array.isArray(next.exchanges)) {
          try { cand.exchanges = normalizeExchanges(next.exchanges); }
          catch (_) { cand.exchanges = cloneJson(next.exchanges); }
        }
        if (Array.isArray(next.products)) {
          cand.products = next.products.map((p) => String(p).toUpperCase()).sort();
        }
      }
      const changed = snapshot.changedStaleFields(base, cand);
      // Product narrowing is recorded on the snapshot when present but is not one of the frozen
      // STALE_FIELDS; compare it explicitly (v2 panel scope).
      if (base.products !== undefined || cand.products !== undefined) {
        const pa = (base.products || []).join(","), pb = (cand.products || []).join(",");
        if (pa !== pb && changed.indexOf("products") < 0) changed.push("products");
      }
      return { stale: changed.length > 0, changed: changed, reason: changed.length ? "snapshot_fields_changed" : null };
    }

    lastSnapshot() { return this._lastSnapshot ? cloneJson(this._lastSnapshot) : null; }
    lastResult() { return this._lastResult ? cloneJson(this._lastResult) : null; }
    lastLog() { return this._lastLog ? cloneJson(this._lastLog) : null; }
  }

  return {
    ScreenRunner: ScreenRunner,
    EXCHANGES: EXCHANGES,
    SOURCE: SOURCE,
    SINA_LOOKBACK_CAP: SINA_LOOKBACK_CAP,
    MAX_RETRIES: MAX_RETRIES,
    MAX_FETCH_CONCURRENCY: MAX_FETCH_CONCURRENCY,
    DEFAULT_RETRIES: DEFAULT_RETRIES,
    DEFAULT_RETRY_DELAY_MS: DEFAULT_RETRY_DELAY_MS,
    DEFAULT_FETCH_CONCURRENCY: DEFAULT_FETCH_CONCURRENCY,
    DEFAULT_MAX_TARGETS: DEFAULT_MAX_TARGETS,
    DEFAULT_LOG_TIMEOUT_MS: DEFAULT_LOG_TIMEOUT_MS,
    LOG_SCHEMA_VERSION: LOG_SCHEMA_VERSION,
    TRIGGER_DIRECTION: TRIGGER_DIRECTION,
    TRIGGER_DIRECTION_RULE: TRIGGER_DIRECTION_RULE,
    validatePool: validatePool,
    normalizeExchanges: normalizeExchanges,
    symbolProduct: symbolProduct,
    normalizeProducts: normalizeProducts,
    normalizeSymbols: normalizeSymbols,
    expandTargets: expandTargets,
    resolveFetchConcurrency: resolveFetchConcurrency,
    barsUrl: barsUrl,
    barsFromApi: barsFromApi,
    classifyRow: classifyRow,
    buildForwardLogPayload: buildForwardLogPayload,
  };
});
