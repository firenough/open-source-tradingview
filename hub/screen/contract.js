// Screen v1 field/condition contract, base-field math and RFC 8785 hashing (S3).
//
// Pure module: no DOM, no network, no engine import; loads in the browser (classic script, global
// ScreenContract) and in Node (CommonJS). Frozen rules: docs/screening/contract.md and hash-vectors.json.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ScreenContract = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CONTRACT_VERSION = "screen-v1";
  const MIN_CONDITIONS = 1;
  const MAX_CONDITIONS = 2;
  const WITHIN_MIN = 1;
  const WITHIN_MAX = 1000;
  const EQ_REL_TOL = 1e-9;
  const PERIODS = ["M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1", "MO1"];
  const PINE_TIMEFRAME = { M1: "1", M5: "5", M15: "15", M30: "30", H1: "60", H4: "240", D1: "D", W1: "W", MO1: "M" };
  // Unix ms lower bound for bar timestamps (2000-01-01T00:00:00Z): guards against seconds-vs-ms mixups
  // (/api/bars returns seconds; S4 must convert x1000 before calling the executor).
  const BAR_TIME_MIN_MS = 946684800000;
  const V1_ALLOWED_SCRIPT_IDS = ["breaker-fvg", "fxraptor-unicorn", "lux-breaker-signals"];
  const BASE_FIELD_PREFIX = "bar.";
  const CONDITION_KEYS = ["field", "fields", "op", "value", "within"];
  const MAX_GROUP_FIELDS = 8;
  const KIND_OPS = {
    event: ["is_true"],
    state: ["eq", "neq", "gt", "gte", "lt", "lte"],
    metric: ["eq", "neq", "gt", "gte", "lt", "lte", "between"],
  };
  const LOGIC_VALUES = ["and", "or"];
  const SCRIPT_CONFIG_KEYS = ["scriptId", "scriptHash", "parameters", "parametersHash"];

  // Base field catalog (mirrors docs/screening/fields.json fields with a non-"script:" fieldId).
  const BASE_FIELDS = [
    { fieldId: "bar.open", kind: "metric", unit: "price", nullable: false, nullSemantics: "invalid_bars issue", minBars: 1, cost: "O(1)", supportedPeriods: "all", scriptHash: null, parameters: {}, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte", "between"], defaultCondition: { op: "gt", value: 0 }, status: "draft" },
    { fieldId: "bar.high", kind: "metric", unit: "price", nullable: false, nullSemantics: "invalid_bars issue", minBars: 1, cost: "O(1)", supportedPeriods: "all", scriptHash: null, parameters: {}, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte", "between"], defaultCondition: { op: "gt", value: 0 }, status: "draft" },
    { fieldId: "bar.low", kind: "metric", unit: "price", nullable: false, nullSemantics: "invalid_bars issue", minBars: 1, cost: "O(1)", supportedPeriods: "all", scriptHash: null, parameters: {}, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte", "between"], defaultCondition: { op: "gt", value: 0 }, status: "draft" },
    { fieldId: "bar.close", kind: "metric", unit: "price", nullable: false, nullSemantics: "invalid_bars issue", minBars: 1, cost: "O(1)", supportedPeriods: "all", scriptHash: null, parameters: {}, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte", "between"], defaultCondition: { op: "gt", value: 0 }, status: "draft" },
    { fieldId: "bar.volume", kind: "metric", unit: "contracts", nullable: false, nullSemantics: "invalid_bars issue", minBars: 1, cost: "O(1)", supportedPeriods: "all", scriptHash: null, parameters: {}, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte", "between"], defaultCondition: { op: "gte", value: 0 }, status: "draft" },
    { fieldId: "bar.changePct", kind: "metric", unit: "percent", formula: "(close / previousClose - 1) * 100", nullable: true, nullSemantics: "previousClose zero/non-finite => data_error issue", minBars: 2, cost: "O(1)", supportedPeriods: "all", scriptHash: null, parameters: {}, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte", "between"], defaultCondition: { op: "between", value: [-100, 100] }, status: "draft" },
    { fieldId: "bar.amplitudePct", kind: "metric", unit: "percent", formula: "(high - low) / previousClose * 100", nullable: true, nullSemantics: "previousClose zero/non-finite => data_error issue", minBars: 2, cost: "O(1)", supportedPeriods: "all", scriptHash: null, parameters: {}, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte", "between"], defaultCondition: { op: "gte", value: 0 }, status: "draft" },
    { fieldId: "bar.volRatio20", kind: "metric", unit: "ratio", formula: "volume / SMA(volume,20)", nullable: true, nullSemantics: "zero or unavailable mean => insufficient_bars/data_error issue", minBars: 20, cost: "O(1) incremental", supportedPeriods: "all", scriptHash: null, parameters: { length: 20 }, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte", "between"], defaultCondition: { op: "gte", value: 1 }, status: "draft" },
    { fieldId: "bar.atrPct14", kind: "metric", unit: "percent", formula: "ATR(14) / close * 100", nullable: true, nullSemantics: "invalid input/close zero => data_error issue", minBars: 15, cost: "O(1) incremental", supportedPeriods: "all", scriptHash: null, parameters: { length: 14 }, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte", "between"], defaultCondition: { op: "gte", value: 0 }, status: "draft" },
    { fieldId: "bar.rangePos20", kind: "metric", unit: "ratio", formula: "(close - lowest(low,20)) / (highest(high,20)-lowest(low,20))", nullable: true, nullSemantics: "zero range => data_error issue", minBars: 20, cost: "O(20)", supportedPeriods: "all", scriptHash: null, parameters: { length: 20 }, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte", "between"], defaultCondition: { op: "between", value: [0, 1] }, status: "draft" },
    { fieldId: "bar.ma20DistPct", kind: "metric", unit: "percent", formula: "(close / SMA(close,20) - 1) * 100", nullable: true, nullSemantics: "zero/non-finite mean => data_error issue", minBars: 20, cost: "O(1) incremental", supportedPeriods: "all", scriptHash: null, parameters: { length: 20 }, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte", "between"], defaultCondition: { op: "gte", value: 0 }, status: "draft" },
  ];
  const BASE_FIELD_IDS = BASE_FIELDS.map((f) => f.fieldId);

  // ---- small helpers -------------------------------------------------------------------------
  function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }
  function isFiniteNumber(v) {
    return typeof v === "number" && Number.isFinite(v);
  }
  function isInt(v) {
    return typeof v === "number" && Number.isInteger(v);
  }
  function has(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }
  function makeError(code, path, message) {
    return { code: code, path: path, message: message };
  }
  function pineTimeframe(tf) {
    if (!has(PINE_TIMEFRAME, tf)) throw new Error("unsupported timeframe: " + tf);
    return PINE_TIMEFRAME[tf];
  }

  // ---- RFC 8785 (JCS) subset canonical JSON ---------------------------------------------------
  // UTF-8, no whitespace, object keys sorted recursively by UTF-16 code units (Array#sort default),
  // ECMAScript Number::toString formatting (JSON.stringify on finite numbers), -0 -> 0, NaN/Infinity rejected.
  function canonicalJson(value) {
    if (value === null) return "null";
    const t = typeof value;
    if (t === "boolean") return value ? "true" : "false";
    if (t === "number") {
      if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number is not allowed");
      return JSON.stringify(value === 0 ? 0 : value);
    }
    if (t === "string") return JSON.stringify(value);
    if (Array.isArray(value)) {
      let s = "[";
      for (let i = 0; i < value.length; i++) {
        if (value[i] === undefined) throw new Error("canonicalJson: undefined array element");
        if (i) s += ",";
        s += canonicalJson(value[i]);
      }
      return s + "]";
    }
    if (t === "object") {
      const keys = Object.keys(value).sort();
      let s = "{";
      let first = true;
      for (let i = 0; i < keys.length; i++) {
        const v = value[keys[i]];
        if (v === undefined) throw new Error("canonicalJson: undefined object member " + keys[i]);
        if (!first) s += ",";
        first = false;
        s += JSON.stringify(keys[i]) + ":" + canonicalJson(v);
      }
      return s + "}";
    }
    throw new Error("canonicalJson: unsupported value type " + t);
  }

  // ---- SHA-256 (pure JS; works in browsers and Node) ------------------------------------------
  const SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }
  function utf8Encode(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let cp = str.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
        const lo = str.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) { cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00); i++; }
      }
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
    return Uint8Array.from(out);
  }
  function sha256Hex(input) {
    let bytes;
    if (typeof input === "string") bytes = utf8Encode(input);
    else if (input instanceof Uint8Array) bytes = input;
    else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
    else throw new Error("sha256Hex: input must be a string or bytes");
    const bitLen = bytes.length * 8;
    const paddedLen = ((bytes.length + 1 + 8 + 63) >> 6) << 6;
    const buf = new Uint8Array(paddedLen);
    buf.set(bytes);
    buf[bytes.length] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000));
    dv.setUint32(paddedLen - 4, bitLen >>> 0);
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);
    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    const out = [h0, h1, h2, h3, h4, h5, h6, h7];
    let hex = "";
    for (let i = 0; i < 8; i++) hex += (out[i] >>> 0).toString(16).padStart(8, "0");
    return hex;
  }
  function parametersHash(parameters) {
    if (!isPlainObject(parameters)) throw new Error("parametersHash: parameters must be a plain object");
    return sha256Hex(canonicalJson(parameters));
  }

  // ---- catalog access -------------------------------------------------------------------------
  function fieldOf(catalog, fieldId) {
    if (!catalog) return null;
    if (typeof catalog.getField === "function") return catalog.getField(fieldId) || null;
    if (Array.isArray(catalog.fields)) {
      for (let i = 0; i < catalog.fields.length; i++) if (catalog.fields[i].fieldId === fieldId) return catalog.fields[i];
      return null;
    }
    return has(catalog, fieldId) ? catalog[fieldId] : null;
  }
  function isScriptFieldId(fieldId) {
    return typeof fieldId === "string" && fieldId.indexOf("script:") === 0 && fieldId.indexOf("#") > 7;
  }
  function conditionFields(condition) {
    if (!isPlainObject(condition)) return [];
    if (Array.isArray(condition.fields)) return condition.fields.slice();
    return typeof condition.field === "string" && condition.field ? [condition.field] : [];
  }
  function scriptFieldParts(fieldId) {
    // "script:<scriptId>#<outputKey>" -> {scriptId, outputKey} or null
    if (!isScriptFieldId(fieldId)) return null;
    const rest = fieldId.slice(7);
    const hash = rest.indexOf("#");
    if (hash <= 0 || hash === rest.length - 1) return null;
    const scriptId = rest.slice(0, hash);
    const outputKey = rest.slice(hash + 1);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(scriptId)) return null;
    if (!/^[A-Za-z0-9_]+$/.test(outputKey)) return null;
    return { scriptId: scriptId, outputKey: outputKey };
  }

  // ---- field catalog validation ---------------------------------------------------------------
  function validateFieldCatalog(catalog) {
    const errors = [];
    const add = (code, path, message) => errors.push(makeError(code, path, message));
    if (!isPlainObject(catalog)) { add("invalid_catalog", "", "catalog must be an object"); return { ok: false, errors: errors }; }
    if (typeof catalog.version !== "string" || !catalog.version) add("catalog_version_missing", "version", "catalog version must be a non-empty string");
    if (!Array.isArray(catalog.fields) || catalog.fields.length === 0) { add("catalog_fields_missing", "fields", "catalog fields must be a non-empty array"); return { ok: false, errors: errors }; }
    const seen = new Set();
    const required = ["fieldId", "kind", "unit", "nullable", "nullSemantics", "minBars", "cost", "supportedPeriods", "scriptHash", "parameters", "parametersHash", "allowedOps", "defaultCondition", "status"];
    for (let i = 0; i < catalog.fields.length; i++) {
      const f = catalog.fields[i];
      const p = "fields[" + i + "]";
      if (!isPlainObject(f)) { add("invalid_field", p, "field must be an object"); continue; }
      for (const k of required) if (!has(f, k)) add("field_attribute_missing", p + "." + k, "missing required field attribute " + k);
      if (typeof f.fieldId !== "string" || !f.fieldId) { add("invalid_field_id", p + ".fieldId", "fieldId must be a non-empty string"); continue; }
      if (seen.has(f.fieldId)) add("duplicate_field_id", p + ".fieldId", "duplicate fieldId " + f.fieldId);
      seen.add(f.fieldId);
      if (!has(KIND_OPS, f.kind)) add("invalid_kind", p + ".kind", "kind must be event|state|metric");
      if (!Array.isArray(f.allowedOps) || f.allowedOps.length === 0) add("invalid_allowed_ops", p + ".allowedOps", "allowedOps must be a non-empty array");
      else if (has(KIND_OPS, f.kind)) {
        for (const op of f.allowedOps) {
          if (KIND_OPS[f.kind].indexOf(op) < 0) add("invalid_allowed_op", p + ".allowedOps", "op " + op + " is not valid for kind " + f.kind);
        }
      }
      if (!isInt(f.minBars) || f.minBars < 1) add("invalid_min_bars", p + ".minBars", "minBars must be an integer >= 1");
      const sp = f.supportedPeriods;
      if (sp !== "all") {
        if (!Array.isArray(sp) || sp.length === 0) add("invalid_supported_periods", p + ".supportedPeriods", "supportedPeriods must be \"all\" or a non-empty array");
        else for (const tf of sp) if (PERIODS.indexOf(tf) < 0) add("invalid_supported_periods", p + ".supportedPeriods", "unsupported period " + tf);
      }
      if (!isPlainObject(f.parameters)) add("invalid_parameters", p + ".parameters", "parameters must be an object");
      if (!isPlainObject(f.defaultCondition)) add("invalid_default_condition", p + ".defaultCondition", "defaultCondition must be an object");
      if (has(f, "direction") && ["long", "short", "neutral"].indexOf(f.direction) < 0) add("invalid_direction", p + ".direction", "direction must be long|short|neutral");
      if (has(f, "parameterPolicy") && f.parameterPolicy !== "chart_instance") add("invalid_parameter_policy", p + ".parameterPolicy", "parameterPolicy must be chart_instance when present");
      const isScript = typeof f.fieldId === "string" && f.fieldId.indexOf("script:") === 0;
      if (isScript) {
        if (!scriptFieldParts(f.fieldId)) add("invalid_script_field_id", p + ".fieldId", "script fieldId must be script:<scriptId>#<outputKey>");
        if (f.status === "confirmed") {
          if (typeof f.scriptHash !== "string" || !/^[0-9a-f]{64}$/.test(f.scriptHash)) add("invalid_script_hash", p + ".scriptHash", "confirmed script field needs a 64-hex scriptHash");
          if (typeof f.parametersHash !== "string" || !/^[0-9a-f]{64}$/.test(f.parametersHash)) add("invalid_parameters_hash", p + ".parametersHash", "confirmed script field needs a 64-hex parametersHash");
        } else if (f.scriptHash !== null && !/^[0-9a-f]{64}$/.test(String(f.scriptHash))) {
          add("invalid_script_hash", p + ".scriptHash", "scriptHash must be null or 64-hex");
        }
      } else {
        if (f.scriptHash !== null) add("base_field_script_hash", p + ".scriptHash", "base field scriptHash must be null");
      }
      if (f.parametersHash !== null && !/^[0-9a-f]{64}$/.test(String(f.parametersHash))) add("invalid_parameters_hash", p + ".parametersHash", "parametersHash must be null or 64-hex");
    }
    // defaultCondition validation runs only when every other structural check passed.
    if (errors.length === 0) {
      for (let i = 0; i < catalog.fields.length; i++) {
        const f = catalog.fields[i];
        const cond = Object.assign({ field: f.fieldId }, f.defaultCondition);
        const res = validateCondition(cond, catalog, { skipPeriod: true });
        if (!res.ok) add("invalid_default_condition", "fields[" + i + "].defaultCondition", res.errors[0].code + ": " + res.errors[0].message);
      }
    }
    return { ok: errors.length === 0, errors: errors };
  }

  // ---- condition validation -------------------------------------------------------------------
  function validateCondition(condition, catalog, opts) {
    const errors = [];
    const add = (code, path, message) => errors.push(makeError(code, path, message));
    opts = opts || {};
    if (!isPlainObject(condition)) { add("invalid_condition", "", "condition must be an object"); return { ok: false, errors: errors }; }
    for (const k of Object.keys(condition)) {
      if (CONDITION_KEYS.indexOf(k) < 0) add("unknown_condition_key", k, "unknown condition key " + k);
    }
    // v1.2 same-script signal group: {fields:[...], op:"is_true", within:N}; OR across selected signals.
    if (has(condition, "fields")) {
      if (has(condition, "field")) add("field_and_fields_exclusive", "fields", "condition must use either field or fields, not both");
      const fs = condition.fields;
      if (!Array.isArray(fs) || fs.length < 2 || fs.length > MAX_GROUP_FIELDS) {
        add("invalid_fields", "fields", "condition.fields must be an array of 2-" + MAX_GROUP_FIELDS + " signal field ids");
        return { ok: false, errors: errors };
      }
      if (new Set(fs).size !== fs.length) add("duplicate_group_field", "fields", "condition.fields must not contain duplicates");
      const groupDefs = [];
      const groupScripts = new Set();
      for (let i = 0; i < fs.length; i++) {
        const f = fs[i];
        if (typeof f !== "string" || !f) { add("invalid_field", "fields[" + i + "]", "condition field must be a non-empty string"); continue; }
        const def = fieldOf(catalog, f);
        if (!def) { add("unknown_field", "fields[" + i + "]", "unknown field " + f); continue; }
        if (def.status === "deferred_v1_5" || def.status === "planned") add("field_not_selectable", "fields[" + i + "]", "field " + f + " is not part of the catalog (status " + def.status + ")");
        if (!isScriptFieldId(f)) { add("group_field_not_script", "fields[" + i + "]", "multi-signal groups may only contain script signal fields"); continue; }
        const parts = scriptFieldParts(f);
        if (parts) groupScripts.add(parts.scriptId);
        if (def.kind !== "event") add("group_field_not_event", "fields[" + i + "]", "multi-signal groups currently require event fields");
        const allowedOps = Array.isArray(def.allowedOps) ? def.allowedOps : KIND_OPS.event;
        if (condition.op !== "is_true" || allowedOps.indexOf("is_true") < 0) add("op_not_allowed", "op", "multi-signal groups only support is_true");
        if (!opts.skipPeriod && opts.timeframe !== undefined) {
          const sp = def.supportedPeriods;
          if (sp !== "all" && (!Array.isArray(sp) || sp.indexOf(opts.timeframe) < 0)) add("field_period_unsupported", "fields[" + i + "]", "field " + f + " does not support timeframe " + opts.timeframe);
        }
        groupDefs.push(def);
      }
      if (groupScripts.size !== 1) add("group_scripts_mixed", "fields", "multi-signal group fields must all come from the same script source");
      if (has(condition, "value")) add("value_forbidden", "value", "event group must not carry value");
      if (!has(condition, "within")) add("within_required", "within", "event group requires within (integer " + WITHIN_MIN + "-" + WITHIN_MAX + ")");
      else if (!isInt(condition.within) || condition.within < WITHIN_MIN || condition.within > WITHIN_MAX) add("invalid_within", "within", "within must be an integer " + WITHIN_MIN + "-" + WITHIN_MAX);
      if (typeof condition.op !== "string" || !condition.op) add("invalid_op", "op", "condition.op must be a string");
      if (errors.length) return { ok: false, errors: errors };
      return { ok: true, errors: [], condition: { fields: fs.slice().sort(), op: "is_true", within: condition.within } };
    }
    if (typeof condition.field !== "string" || !condition.field) { add("invalid_field", "field", "condition.field must be a non-empty string"); return { ok: false, errors: errors }; }
    const def = fieldOf(catalog, condition.field);
    if (!def) { add("unknown_field", "field", "unknown field " + condition.field); return { ok: false, errors: errors }; }
    if (def.status === "deferred_v1_5" || def.status === "planned") {
      add("field_not_selectable", "field", "field " + condition.field + " is not part of the v1 catalog (status " + def.status + ")");
    }
    const kind = def.kind;
    if (!has(KIND_OPS, kind)) { add("invalid_field_kind", "field", "field " + condition.field + " has invalid kind " + kind); return { ok: false, errors: errors }; }
    if (typeof condition.op !== "string" || !condition.op) { add("invalid_op", "op", "condition.op must be a string"); return { ok: false, errors: errors }; }
    const kindOps = KIND_OPS[kind];
    const allowedOps = Array.isArray(def.allowedOps) ? def.allowedOps.filter((o) => kindOps.indexOf(o) >= 0) : kindOps;
    if (allowedOps.indexOf(condition.op) < 0) {
      add("op_not_allowed", "op", "op " + condition.op + " is not allowed for field " + condition.field + " (kind " + kind + ")");
    }
    const hasValue = has(condition, "value");
    const hasWithin = has(condition, "within");
    if (kind === "event") {
      if (hasValue) add("value_forbidden", "value", "event condition must not carry value");
      if (!hasWithin) add("within_required", "within", "event condition requires within (integer " + WITHIN_MIN + "-" + WITHIN_MAX + ")");
      else if (!isInt(condition.within) || condition.within < WITHIN_MIN || condition.within > WITHIN_MAX) {
        add("invalid_within", "within", "within must be an integer " + WITHIN_MIN + "-" + WITHIN_MAX);
      }
    } else {
      if (hasWithin) add("within_forbidden", "within", "within is only allowed on event fields");
      if (!hasValue) add("value_required", "value", "condition requires a value");
      else if (condition.op === "between") {
        const v = condition.value;
        if (!Array.isArray(v) || v.length !== 2 || !isFiniteNumber(v[0]) || !isFiniteNumber(v[1])) add("invalid_between", "value", "between value must be [min, max] with two finite numbers");
        else if (v[0] > v[1]) add("invalid_between", "value", "between requires min <= max");
      } else if (condition.op === "eq" || condition.op === "neq") {
        const okBool = kind === "state" && typeof condition.value === "boolean";
        if (!okBool && !isFiniteNumber(condition.value)) add("invalid_value", "value", condition.op + " requires a finite number" + (kind === "state" ? " or boolean (state)" : ""));
      } else if (condition.op === "gt" || condition.op === "gte" || condition.op === "lt" || condition.op === "lte") {
        if (!isFiniteNumber(condition.value)) add("invalid_value", "value", condition.op + " requires a finite number");
      }
    }
    // Supported period check against the run timeframe (skipped for defaultCondition checks).
    if (!opts.skipPeriod && opts.timeframe !== undefined) {
      const sp = def.supportedPeriods;
      if (sp !== "all" && (!Array.isArray(sp) || sp.indexOf(opts.timeframe) < 0)) {
        add("field_period_unsupported", "field", "field " + condition.field + " does not support timeframe " + opts.timeframe + " (supported: " + JSON.stringify(sp) + ")");
      }
    }
    if (errors.length) return { ok: false, errors: errors };
    const normalized = { field: condition.field, op: condition.op };
    if (kind === "event") normalized.within = condition.within;
    else if (condition.op === "between") normalized.value = [condition.value[0], condition.value[1]];
    else normalized.value = condition.value;
    return { ok: true, errors: [], condition: normalized };
  }

  function normalizeCondition(condition) {
    const out = Array.isArray(condition.fields)
      ? { fields: condition.fields.slice().sort(), op: condition.op }
      : { field: condition.field, op: condition.op };
    if (has(condition, "within") && condition.within !== undefined) out.within = condition.within;
    if (has(condition, "value") && condition.value !== undefined) out.value = Array.isArray(condition.value) ? condition.value.slice() : condition.value;
    return out;
  }
  function conditionKey(condition) {
    return canonicalJson(normalizeCondition(condition));
  }
  function dedupeConditions(conditions) {
    const seen = new Set();
    const unique = [];
    for (let i = 0; i < conditions.length; i++) {
      const k = conditionKey(conditions[i]);
      if (!seen.has(k)) { seen.add(k); unique.push({ key: k, index: i, condition: conditions[i] }); }
    }
    return unique;
  }

  // Shared condition/scriptConfigs cross-validation used by validateRunRequest and the executor.
  function validateRunConditions(input, catalog, opts) {
    const errors = [];
    const add = (code, path, message) => errors.push(makeError(code, path, message));
    opts = opts || {};
    const conditions = input && input.conditions;
    const scriptConfigs = input && has(input, "scriptConfigs") ? input.scriptConfigs : [];
    const timeframe = input && input.timeframe;
    if (!Array.isArray(conditions)) { add("invalid_conditions", "conditions", "conditions must be an array"); }
    else {
      if (conditions.length < MIN_CONDITIONS) add("too_few_conditions", "conditions", "at least " + MIN_CONDITIONS + " condition is required");
      if (conditions.length > MAX_CONDITIONS) add("too_many_conditions", "conditions", "at most " + MAX_CONDITIONS + " conditions are allowed");
      for (let i = 0; i < conditions.length; i++) {
        const res = validateCondition(conditions[i], catalog, { timeframe: timeframe });
        if (!res.ok) for (const e of res.errors) errors.push(makeError(e.code, "conditions[" + i + "]" + (e.path ? "." + e.path : ""), e.message));
      }
    }
    const logic = input && has(input, "logic") ? input.logic : "and";
    if (LOGIC_VALUES.indexOf(logic) < 0) add("invalid_logic", "logic", "logic must be one of " + LOGIC_VALUES.join(","));
    if (!Array.isArray(scriptConfigs)) { add("invalid_script_configs", "scriptConfigs", "scriptConfigs must be an array"); }
    else {
      if (scriptConfigs.length > MAX_CONDITIONS) add("too_many_script_configs", "scriptConfigs", "at most " + MAX_CONDITIONS + " script configurations are allowed");
      const seenConfigIds = new Set();
      for (let i = 0; i < scriptConfigs.length; i++) {
        const sc = scriptConfigs[i];
        const p = "scriptConfigs[" + i + "]";
        if (!isPlainObject(sc)) { add("invalid_script_config", p, "scriptConfig must be an object"); continue; }
        for (const k of Object.keys(sc)) if (SCRIPT_CONFIG_KEYS.indexOf(k) < 0) add("unknown_script_config_key", p + "." + k, "unknown scriptConfig key " + k);
        if (typeof sc.scriptId !== "string" || V1_ALLOWED_SCRIPT_IDS.indexOf(sc.scriptId) < 0) {
          add("script_not_allowed", p + ".scriptId", "scriptId " + String(sc.scriptId) + " is not allowed (allowed: " + V1_ALLOWED_SCRIPT_IDS.join(",") + ")");
        }
        if (typeof sc.scriptId === "string") {
          if (seenConfigIds.has(sc.scriptId)) add("duplicate_script_config", p + ".scriptId", "duplicate scriptConfig for " + sc.scriptId);
          seenConfigIds.add(sc.scriptId);
        }
        if (typeof sc.scriptHash !== "string" || !/^[0-9a-f]{64}$/.test(sc.scriptHash)) add("invalid_script_hash", p + ".scriptHash", "scriptHash must be 64 lowercase hex");
        if (!isPlainObject(sc.parameters)) add("invalid_parameters", p + ".parameters", "parameters must be an object");
        if (typeof sc.parametersHash !== "string" || !/^[0-9a-f]{64}$/.test(sc.parametersHash)) add("invalid_parameters_hash", p + ".parametersHash", "parametersHash must be 64 lowercase hex");
        else if (isPlainObject(sc.parameters)) {
          let ph = null;
          try { ph = parametersHash(sc.parameters); } catch (e) { add("invalid_parameters", p + ".parameters", String(e.message || e)); }
          if (ph && ph !== sc.parametersHash) add("parameters_hash_mismatch", p + ".parametersHash", "parametersHash does not match parameters");
        }
      }
    }
    // Cross-check: every script:<id> condition needs exactly one matching scriptConfig.
    // Conditions may reference up to two distinct registered script sources (A and B).
    const scriptIds = new Set();
    const scriptFields = [];
    if (Array.isArray(conditions)) {
      for (let i = 0; i < conditions.length; i++) {
        const c = conditions[i];
        if (!isPlainObject(c)) continue;
        for (const fieldId of conditionFields(c)) {
          if (fieldId.indexOf("script:") !== 0) continue;
          const parts = scriptFieldParts(fieldId);
          if (!parts) continue;
          scriptIds.add(parts.scriptId);
          scriptFields.push({ index: i, fieldId: fieldId, parts: parts });
        }
      }
    }
    if (scriptIds.size > MAX_CONDITIONS) {
      add("too_many_script_sources", "conditions", "conditions reference more than " + MAX_CONDITIONS + " script sources");
    }
    if (Array.isArray(scriptConfigs)) {
      if (scriptIds.size === 0) {
        if (scriptConfigs.length > 0) add("script_config_without_script_field", "scriptConfigs", "base-fields-only runs must pass scriptConfigs: []");
      } else {
        const configById = new Map();
        for (const sc of scriptConfigs) if (isPlainObject(sc) && typeof sc.scriptId === "string") configById.set(sc.scriptId, sc);
        for (const sid of scriptIds) {
          if (!configById.has(sid)) add("script_config_mismatch", "scriptConfigs", "script field conditions require a scriptConfig for " + sid);
        }
        for (const sc of scriptConfigs) {
          if (isPlainObject(sc) && typeof sc.scriptId === "string" && !scriptIds.has(sc.scriptId)) {
            add("script_config_mismatch", "scriptConfigs", "scriptConfig " + sc.scriptId + " has no matching condition scriptField");
          }
        }
        if (scriptConfigs.length !== scriptIds.size) add("script_config_mismatch", "scriptConfigs", "scriptConfigs must contain exactly one entry per script source");
        for (const sf of scriptFields) {
          const def = fieldOf(catalog, sf.fieldId);
          const sc = configById.get(sf.parts.scriptId);
          if (!def || !sc) continue;
          if (def.scriptHash && sc.scriptHash !== def.scriptHash) add("script_hash_mismatch", "conditions[" + sf.index + "]", "field " + sf.fieldId + " scriptHash differs from its scriptConfig.scriptHash");
          // parameterPolicy "chart_instance": parameters may be read from the user's chart indicator
          // instance (any subset of the script inputs), so only the parametersHash self-check above applies.
          if (def.parametersHash && sc.parametersHash !== def.parametersHash && def.parameterPolicy !== "chart_instance") add("parameters_hash_mismatch", "conditions[" + sf.index + "]", "field " + sf.fieldId + " parametersHash differs from its scriptConfig.parametersHash");
        }
      }
    }
    if (errors.length) return { ok: false, errors: errors };
    return { ok: true, errors: [], logic: logic, scriptIds: Array.from(scriptIds), conditions: conditions.map(normalizeCondition) };
  }

  // Full run request validation (structure + semantic rules S3 owns; see contract.md sections 3/5).
  function validateRunRequest(request, catalog, opts) {
    const errors = [];
    const add = (code, path, message) => errors.push(makeError(code, path, message));
    opts = opts || {};
    if (!isPlainObject(request)) { add("invalid_request", "", "request must be an object"); return { ok: false, errors: errors }; }
    const req = ["runId", "source", "contractType", "fallbackReason", "poolVersion", "timeframe", "lookback", "conditions", "scriptConfigs", "dataCutoff", "engineVersion"];
    for (const k of req) if (!has(request, k)) add("missing_field", k, "missing request field " + k);
    if (has(request, "runId") && (typeof request.runId !== "string" || !request.runId)) add("invalid_run_id", "runId", "runId must be a non-empty string");
    if (has(request, "source") && request.source !== "sina") add("invalid_source", "source", "source must be \"sina\"");
    if (has(request, "contractType")) {
      if (request.contractType !== "listed_month" && request.contractType !== "main_continuous") add("invalid_contract_type", "contractType", "contractType must be listed_month|main_continuous");
      if (request.contractType === "listed_month" && request.fallbackReason !== null) add("invalid_fallback_reason", "fallbackReason", "listed_month requires fallbackReason null");
      if (request.contractType === "main_continuous" && request.fallbackReason !== "month_list_unavailable") add("invalid_fallback_reason", "fallbackReason", "main_continuous requires fallbackReason month_list_unavailable");
    }
    if (has(request, "poolVersion") && (typeof request.poolVersion !== "string" || !request.poolVersion)) add("invalid_pool_version", "poolVersion", "poolVersion must be a non-empty string");
    if (has(request, "timeframe") && PERIODS.indexOf(request.timeframe) < 0) add("invalid_timeframe", "timeframe", "timeframe must be one of " + PERIODS.join(","));
    if (has(request, "lookback") && (!isInt(request.lookback) || request.lookback < 1)) add("invalid_lookback", "lookback", "lookback must be an integer >= 1");
    if (has(request, "dataCutoff") && (!isInt(request.dataCutoff) || request.dataCutoff < 0)) add("invalid_data_cutoff", "dataCutoff", "dataCutoff must be a non-negative integer (Unix ms)");
    if (has(request, "engineVersion") && (typeof request.engineVersion !== "string" || !request.engineVersion)) add("invalid_engine_version", "engineVersion", "engineVersion must be a non-empty string");
    if (has(request, "logic") && LOGIC_VALUES.indexOf(request.logic) < 0) add("invalid_logic", "logic", "logic must be one of " + LOGIC_VALUES.join(","));
    if (typeof request.dataCutoff === "number" && typeof opts.startedAt === "number" && request.dataCutoff > opts.startedAt) add("data_cutoff_after_started_at", "dataCutoff", "dataCutoff must be <= startedAt");
    if (has(request, "conditions") && has(request, "scriptConfigs")) {
      const res = validateRunConditions(request, catalog, opts);
      if (!res.ok) for (const e of res.errors) errors.push(e);
    }
    return { ok: errors.length === 0, errors: errors };
  }

  // ---- base field math ------------------------------------------------------------------------
  // Returns an array aligned with bars; null means "unavailable / invalid at that bar".
  // Frozen S3 definitions (see docs/screening/S3_executor_api.md):
  //   changePct      i>=1: (close[i]/close[i-1]-1)*100; close[i-1] == 0 => null
  //   amplitudePct   i>=1: (high[i]-low[i])/close[i-1]*100; close[i-1] == 0 => null
  //   volRatio20     i>=19: volume[i] / mean(volume[i-19..i]); mean == 0 => null
  //   atrPct14       Wilder ATR(14): TR[i]=max(H-L,|H-Cprev|,|L-Cprev|) for i>=1 (TR[0] unavailable);
  //                  seed ATR[14]=mean(TR[1..14]), ATR[i]=(ATR[i-1]*13+TR[i])/14; value=ATR/close*100 (close==0 => null)
  //   rangePos20     i>=19: (close[i]-min(low[i-19..i]))/(max(high[i-19..i])-min(low[i-19..i])); range==0 => null
  //   ma20DistPct    i>=19: (close[i]/mean(close[i-19..i])-1)*100; mean==0 => null
  function baseFieldSeries(bars, fieldId) {
    const n = Array.isArray(bars) ? bars.length : 0;
    const out = new Array(n).fill(null);
    if (n === 0) return out;
    const i0 = n - 1;
    switch (fieldId) {
      case "bar.open": for (let i = 0; i < n; i++) out[i] = bars[i].open; return out;
      case "bar.high": for (let i = 0; i < n; i++) out[i] = bars[i].high; return out;
      case "bar.low": for (let i = 0; i < n; i++) out[i] = bars[i].low; return out;
      case "bar.close": for (let i = 0; i < n; i++) out[i] = bars[i].close; return out;
      case "bar.volume": for (let i = 0; i < n; i++) out[i] = bars[i].volume; return out;
      case "bar.changePct":
        for (let i = 1; i < n; i++) {
          const prev = bars[i - 1].close;
          if (!isFiniteNumber(prev) || prev === 0) continue;
          out[i] = (bars[i].close / prev - 1) * 100;
        }
        return out;
      case "bar.amplitudePct":
        for (let i = 1; i < n; i++) {
          const prev = bars[i - 1].close;
          if (!isFiniteNumber(prev) || prev === 0) continue;
          out[i] = ((bars[i].high - bars[i].low) / prev) * 100;
        }
        return out;
      case "bar.volRatio20": {
        for (let i = 19; i < n; i++) {
          let sum = 0;
          for (let j = i - 19; j <= i; j++) sum += bars[j].volume;
          const mean = sum / 20;
          if (!isFiniteNumber(mean) || mean === 0) continue;
          out[i] = bars[i].volume / mean;
        }
        return out;
      }
      case "bar.atrPct14": {
        const tr = new Array(n).fill(null);
        for (let i = 1; i < n; i++) {
          const pc = bars[i - 1].close;
          tr[i] = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - pc), Math.abs(bars[i].low - pc));
        }
        if (n >= 15) {
          let atr = 0;
          for (let i = 1; i <= 14; i++) atr += tr[i];
          atr /= 14;
          if (bars[14].close !== 0) out[14] = (atr / bars[14].close) * 100;
          for (let i = 15; i < n; i++) {
            atr = (atr * 13 + tr[i]) / 14;
            if (bars[i].close !== 0) out[i] = (atr / bars[i].close) * 100;
          }
        }
        return out;
      }
      case "bar.rangePos20": {
        for (let i = 19; i < n; i++) {
          let hi = -Infinity, lo = Infinity;
          for (let j = i - 19; j <= i; j++) {
            if (bars[j].high > hi) hi = bars[j].high;
            if (bars[j].low < lo) lo = bars[j].low;
          }
          const range = hi - lo;
          if (!isFiniteNumber(range) || range === 0) continue;
          out[i] = (bars[i].close - lo) / range;
        }
        return out;
      }
      case "bar.ma20DistPct": {
        for (let i = 19; i < n; i++) {
          let sum = 0;
          for (let j = i - 19; j <= i; j++) sum += bars[j].close;
          const mean = sum / 20;
          if (!isFiniteNumber(mean) || mean === 0) continue;
          out[i] = (bars[i].close / mean - 1) * 100;
        }
        return out;
      }
      default:
        throw new Error("baseFieldSeries: unknown base field " + fieldId);
    }
    void i0;
  }

  // ---- comparator -----------------------------------------------------------------------------
  function eqNumeric(a, b) {
    if (a === b) return true;
    const tol = EQ_REL_TOL * Math.max(Math.abs(a), Math.abs(b));
    return Math.abs(a - b) <= tol;
  }
  // Strict comparator: returns boolean. Callers validate value shapes before calling.
  function compareOp(op, actual, expected) {
    if (op === "between") return actual >= expected[0] && actual <= expected[1];
    if (op === "eq") {
      if (typeof actual === "boolean" || typeof expected === "boolean") return actual === expected;
      return eqNumeric(actual, expected);
    }
    if (op === "neq") {
      if (typeof actual === "boolean" || typeof expected === "boolean") return actual !== expected;
      return !eqNumeric(actual, expected);
    }
    if (op === "gt") return actual > expected;
    if (op === "gte") return actual >= expected;
    if (op === "lt") return actual < expected;
    if (op === "lte") return actual <= expected;
    throw new Error("compareOp: unknown op " + op);
  }
  // Event signal truthiness: true boolean or a finite number > 0 (0/1 plots).
  function isEventTrue(value) {
    if (value === true) return true;
    return typeof value === "number" && Number.isFinite(value) && value > 0;
  }

  return {
    CONTRACT_VERSION: CONTRACT_VERSION,
    MIN_CONDITIONS: MIN_CONDITIONS,
    MAX_CONDITIONS: MAX_CONDITIONS,
    LOGIC_VALUES: LOGIC_VALUES,
    WITHIN_MIN: WITHIN_MIN,
    WITHIN_MAX: WITHIN_MAX,
    EQ_REL_TOL: EQ_REL_TOL,
    PERIODS: PERIODS,
    PINE_TIMEFRAME: PINE_TIMEFRAME,
    BAR_TIME_MIN_MS: BAR_TIME_MIN_MS,
    V1_ALLOWED_SCRIPT_IDS: V1_ALLOWED_SCRIPT_IDS,
    BASE_FIELD_PREFIX: BASE_FIELD_PREFIX,
    KIND_OPS: KIND_OPS,
    BASE_FIELDS: BASE_FIELDS,
    BASE_FIELD_IDS: BASE_FIELD_IDS,
    isPlainObject: isPlainObject,
    isFiniteNumber: isFiniteNumber,
    pineTimeframe: pineTimeframe,
    canonicalJson: canonicalJson,
    sha256Hex: sha256Hex,
    utf8Encode: utf8Encode,
    parametersHash: parametersHash,
    fieldOf: fieldOf,
    isScriptFieldId: isScriptFieldId,
    scriptFieldParts: scriptFieldParts,
    validateFieldCatalog: validateFieldCatalog,
    validateCondition: validateCondition,
    normalizeCondition: normalizeCondition,
    conditionFields: conditionFields,
    conditionKey: conditionKey,
    dedupeConditions: dedupeConditions,
    validateRunConditions: validateRunConditions,
    validateRunRequest: validateRunRequest,
    baseFieldSeries: baseFieldSeries,
    compareOp: compareOp,
    isEventTrue: isEventTrue,
  };
});
