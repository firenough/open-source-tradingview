// Screen v1 snapshot helpers: barsHash, parametersHash (via contract.js), engineVersion and
// stale-field comparison (S3). Pure module: no DOM, no network, no engine import.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./contract.js"));
  else root.ScreenSnapshot = factory(root.ScreenContract);
})(typeof globalThis !== "undefined" ? globalThis : this, function (contract) {
  "use strict";

  // Engine bundle identity (docs/screening/contract.md section 10, G0 correction 2026-12-21).
  const ENGINE_COMPONENTS = { vela: "0.10.19", velaPinets: "0.3.5", pinets: "0.13.1" };
  const VELA_BUNDLE_SHA256 = "b46138552d8ce6f657ecc9e24ea82f3a5e354b78bda61ee077fed6356a7cfb60";
  function engineVersionFor(bundleSha256, components) {
    if (typeof bundleSha256 !== "string" || !/^[0-9a-f]{64}$/.test(bundleSha256)) {
      throw new Error("engineVersionFor: bundle sha256 must be 64 lowercase hex");
    }
    const c = components || ENGINE_COMPONENTS;
    return "vela-" + c.vela + "/vela-pinets-" + c.velaPinets + "/pinets-" + c.pinets + "/bundle-" + bundleSha256.slice(0, 12);
  }
  const CURRENT_ENGINE_VERSION = engineVersionFor(VELA_BUNDLE_SHA256, ENGINE_COMPONENTS);

  const BAR_FIELDS = ["time", "open", "high", "low", "close", "volume"];

  // barsHash input: every bar of the evaluated closed-bar window as [time, open, high, low, close, volume]
  // (time Unix ms integer), canonical JSON (RFC 8785 subset), SHA-256 lowercase hex.
  // Accepts bar objects or 6-element arrays.
  function barTuple(bar, index) {
    let t;
    if (Array.isArray(bar)) {
      if (bar.length !== 6) throw new Error("barsHash: bar " + index + " must have 6 elements");
      t = bar;
    } else if (bar && typeof bar === "object") {
      t = BAR_FIELDS.map((k) => bar[k]);
    } else {
      throw new Error("barsHash: bar " + index + " must be an object or 6-element array");
    }
    if (!Number.isInteger(t[0]) || t[0] < 0) throw new Error("barsHash: bar " + index + " time must be a non-negative integer (Unix ms)");
    for (let i = 1; i < 6; i++) {
      if (typeof t[i] !== "number" || !Number.isFinite(t[i])) {
        throw new Error("barsHash: bar " + index + " " + BAR_FIELDS[i] + " must be a finite number");
      }
      if (t[i] === 0) t[i] = 0; // normalize -0
    }
    return [t[0], t[1], t[2], t[3], t[4], t[5]];
  }
  function barsHash(bars) {
    if (!Array.isArray(bars)) throw new Error("barsHash: bars must be an array");
    const tuples = new Array(bars.length);
    for (let i = 0; i < bars.length; i++) tuples[i] = barTuple(bars[i], i);
    return contract.sha256Hex(contract.canonicalJson(tuples));
  }
  function parametersHash(parameters) {
    return contract.parametersHash(parameters);
  }

  // ---- run snapshot ---------------------------------------------------------------------------
  const SNAPSHOT_REQUIRED_FIELDS = ["source", "contractType", "fallbackReason", "poolVersion", "timeframe", "lookback", "conditions", "scriptConfigs", "dataCutoff", "engineVersion"];
  const STALE_FIELDS = ["timeframe", "exchanges", "conditions", "logic", "poolVersion", "scriptConfigs", "dataCutoff", "lookback", "engineVersion"];

  function isInt(v) { return typeof v === "number" && Number.isInteger(v); }
  function isPlainObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }

  function validateSnapshot(snapshot) {
    const errors = [];
    const add = (code, path, message) => errors.push({ code: code, path: path, message: message });
    if (!isPlainObject(snapshot)) { add("invalid_snapshot", "", "snapshot must be an object"); return { ok: false, errors: errors }; }
    const required = SNAPSHOT_REQUIRED_FIELDS.concat(["startedAt", "endedAt"]);
    for (const k of required) if (!Object.prototype.hasOwnProperty.call(snapshot, k)) add("missing_field", k, "missing snapshot field " + k);
    if (snapshot.source !== "sina") add("invalid_source", "source", "source must be sina");
    if (snapshot.contractType !== "listed_month" && snapshot.contractType !== "main_continuous") add("invalid_contract_type", "contractType", "contractType must be listed_month|main_continuous");
    if (snapshot.contractType === "listed_month" && snapshot.fallbackReason !== null) add("invalid_fallback_reason", "fallbackReason", "listed_month requires fallbackReason null");
    if (snapshot.contractType === "main_continuous" && snapshot.fallbackReason !== "month_list_unavailable") add("invalid_fallback_reason", "fallbackReason", "main_continuous requires fallbackReason month_list_unavailable");
    if (typeof snapshot.poolVersion !== "string" || !snapshot.poolVersion) add("invalid_pool_version", "poolVersion", "poolVersion must be a non-empty string");
    if (contract.PERIODS.indexOf(snapshot.timeframe) < 0) add("invalid_timeframe", "timeframe", "timeframe must be one of " + contract.PERIODS.join(","));
    if (!isInt(snapshot.lookback) || snapshot.lookback < 1) add("invalid_lookback", "lookback", "lookback must be an integer >= 1");
    if (!isInt(snapshot.dataCutoff) || snapshot.dataCutoff < 0) add("invalid_data_cutoff", "dataCutoff", "dataCutoff must be a non-negative integer (Unix ms)");
    if (typeof snapshot.engineVersion !== "string" || !snapshot.engineVersion) add("invalid_engine_version", "engineVersion", "engineVersion must be a non-empty string");
    if (hasOwn(snapshot, "logic") && snapshot.logic !== "and" && snapshot.logic !== "or") add("invalid_logic", "logic", "logic must be and|or");
    if (!Array.isArray(snapshot.conditions) || snapshot.conditions.length < 1 || snapshot.conditions.length > 2) add("invalid_conditions", "conditions", "snapshot conditions must have 1-2 entries");
    if (!Array.isArray(snapshot.scriptConfigs) || snapshot.scriptConfigs.length > 2) add("invalid_script_configs", "scriptConfigs", "snapshot scriptConfigs must be an array with at most 2 entries");
    if (!isInt(snapshot.startedAt) || snapshot.startedAt < 0) add("invalid_started_at", "startedAt", "startedAt must be a non-negative integer (Unix ms)");
    if (!isInt(snapshot.endedAt) || snapshot.endedAt < 0) add("invalid_ended_at", "endedAt", "endedAt must be a non-negative integer (Unix ms)");
    if (isInt(snapshot.startedAt) && isInt(snapshot.dataCutoff) && snapshot.dataCutoff > snapshot.startedAt) add("data_cutoff_after_started_at", "dataCutoff", "dataCutoff must be <= startedAt");
    if (isInt(snapshot.startedAt) && isInt(snapshot.endedAt) && snapshot.endedAt < snapshot.startedAt) add("ended_at_before_started_at", "endedAt", "endedAt must be >= startedAt");
    if (hasOwn(snapshot, "exchanges") && (!Array.isArray(snapshot.exchanges) || snapshot.exchanges.some((x) => typeof x !== "string"))) add("invalid_exchanges", "exchanges", "exchanges must be an array of strings");
    if (hasOwn(snapshot, "products") && (!Array.isArray(snapshot.products) || snapshot.products.some((x) => typeof x !== "string"))) add("invalid_products", "products", "products must be an array of product code strings");
    return { ok: errors.length === 0, errors: errors };
  }
  function hasOwn(obj, k) { return Object.prototype.hasOwnProperty.call(obj, k); }

  // Build the immutable run snapshot from the validated run request + timestamps (+ optional exchange
  // selection, which is a stale trigger and therefore part of the snapshot). Throws on invalid input.
  function buildSnapshot(request, opts) {
    opts = opts || {};
    if (!isPlainObject(request)) throw snapshotError("invalid_snapshot", "request must be an object");
    const snapshot = {
      source: request.source,
      contractType: request.contractType,
      fallbackReason: request.fallbackReason === undefined ? null : request.fallbackReason,
      poolVersion: request.poolVersion,
      timeframe: request.timeframe,
      lookback: request.lookback,
      conditions: request.conditions,
      scriptConfigs: request.scriptConfigs,
      dataCutoff: request.dataCutoff,
      engineVersion: request.engineVersion,
      startedAt: opts.startedAt,
      endedAt: opts.endedAt === undefined ? opts.startedAt : opts.endedAt,
    };
    if (request.logic !== undefined && request.logic !== "and") snapshot.logic = request.logic;
    if (opts.exchanges !== undefined) snapshot.exchanges = Array.isArray(opts.exchanges) ? opts.exchanges.slice().sort() : opts.exchanges;
    // v2: optional product narrowing (e.g. ["MA","RB"]). Recorded when present so a changed scope is detectable.
    if (opts.products !== undefined && opts.products !== null) snapshot.products = Array.isArray(opts.products) ? opts.products.map((p) => String(p).toUpperCase()).sort() : opts.products;
    if (opts.poolAsOf !== undefined) snapshot.poolAsOf = opts.poolAsOf;
    const check = validateSnapshot(snapshot);
    if (!check.ok) {
      const first = check.errors[0];
      throw snapshotError("invalid_snapshot", first.path + ": " + first.message + " (" + first.code + ")");
    }
    return JSON.parse(JSON.stringify(snapshot));
  }
  function snapshotError(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
  }

  // Stale check: returns the snapshot fields whose value differs between two snapshots. Chart symbol /
  // chart timeframe are not snapshot fields, so changing the chart never marks results stale.
  function changedStaleFields(prev, next) {
    const changed = [];
    if (!prev || !next) return STALE_FIELDS.slice();
    for (const k of STALE_FIELDS) {
      const a = prev[k], b = next[k];
      // Missing logic means the default "and"; normalize it so an explicit "and" does not
      // look stale against a snapshot that omitted the default.
      const av = k === "logic" && a === undefined ? "and" : a;
      const bv = k === "logic" && b === undefined ? "and" : b;
      if (av === undefined && bv === undefined) continue;
      if (av === undefined || bv === undefined) { changed.push(k); continue; }
      let ca, cb;
      try { ca = contract.canonicalJson(av); cb = contract.canonicalJson(bv); } catch (e) { changed.push(k); continue; }
      if (ca !== cb) changed.push(k);
    }
    return changed;
  }
  function isStale(prev, next) { return changedStaleFields(prev, next).length > 0; }

  return {
    ENGINE_COMPONENTS: ENGINE_COMPONENTS,
    VELA_BUNDLE_SHA256: VELA_BUNDLE_SHA256,
    CURRENT_ENGINE_VERSION: CURRENT_ENGINE_VERSION,
    engineVersionFor: engineVersionFor,
    BAR_FIELDS: BAR_FIELDS,
    barsHash: barsHash,
    parametersHash: parametersHash,
    SNAPSHOT_REQUIRED_FIELDS: SNAPSHOT_REQUIRED_FIELDS,
    STALE_FIELDS: STALE_FIELDS,
    validateSnapshot: validateSnapshot,
    buildSnapshot: buildSnapshot,
    changedStaleFields: changedStaleFields,
    isStale: isStale,
  };
});
