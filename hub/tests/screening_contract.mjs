// S3 contract unit tests: field catalog, condition/run validation, RFC 8785 hashing vectors,
// base-field math, plot-column discovery and snapshot/stale helpers.
// Offline, Node only, no browser, no network, no engine import.
//   node hub/tests/screening_contract.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const FIX = path.join(HERE, "fixtures", "screening", "s3");
const require = createRequire(import.meta.url);
const contract = require(path.join(ROOT, "hub", "screen", "contract.js"));
const fields = require(path.join(ROOT, "hub", "screen", "fields.js"));
const snapshot = require(path.join(ROOT, "hub", "screen", "snapshot.js"));

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };
const codes = (res) => (res && res.errors ? res.errors.map((e) => e.code) : []);
const reject = (name, res, code) => {
  ok(name + ": rejected", res && res.ok === false, JSON.stringify(res && res.errors));
  ok(name + ": code " + code, codes(res).includes(code), "got " + JSON.stringify(codes(res)));
};
const closeTo = (a, b, tol = 1e-9) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));

const BREAKER_SOURCE = fs.readFileSync(path.join(FIX, "columns.pine.txt"), "utf8");
const BARS = JSON.parse(fs.readFileSync(path.join(FIX, "bars.json"), "utf8")).bars;
const VECTORS = JSON.parse(fs.readFileSync(path.join(ROOT, "docs", "screening", "hash-vectors.json"), "utf8")).vectors;
const SHA256_HEX64 = /^[0-9a-f]{64}$/;

// ---- 1. static isolation checks ---------------------------------------------------------------
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const pureFiles = ["contract.js", "fields.js", "snapshot.js", "executor.js"];
const forbiddenInPure = [/\bdocument\b/, /\bwindow\b/, /\bfetch\s*\(/, /\bXMLHttpRequest\b/, /\bWebSocket\b/, /\bVelaLab\b/, /\bPineWorkerEngine\b/, /\bnew\s+Worker\b/];
for (const f of pureFiles) {
  const src = stripComments(fs.readFileSync(path.join(ROOT, "hub", "screen", f), "utf8"));
  for (const re of forbiddenInPure) ok(`${f}: no browser/network/engine token ${re}`, !re.test(src), String(re));
}
const contractSrc = stripComments(fs.readFileSync(path.join(ROOT, "hub", "screen", "contract.js"), "utf8"));
ok("contract.js has no require/import dependency", !/\brequire\s*\(/.test(contractSrc) && !/\bimport\s/.test(contractSrc));
const browserSrc = fs.readFileSync(path.join(ROOT, "hub", "screen", "browser.js"), "utf8");
ok("browser.js owns fetch/bundle loading", /fetch\s*\(/.test(browserSrc) && /vela\.bundle\.js/.test(browserSrc));
ok("browser.js uses VelaLab.PineWorkerEngine", /PineWorkerEngine/.test(browserSrc));
ok("browser.js has no static import/require of engine bundle", !/\bimport\s+.*vela/.test(browserSrc));
ok("screen modules are classic UMD (no ESM export)", ["contract.js", "fields.js", "snapshot.js", "executor.js", "browser.js"]
  .every((f) => !/^\s*(export|import)\s/m.test(fs.readFileSync(path.join(ROOT, "hub", "screen", f), "utf8"))));

// ---- 2. RFC 8785 hash vectors + SHA-256 sanity ------------------------------------------------
ok("four hash vectors present", VECTORS.length === 4, String(VECTORS.length));
for (const v of VECTORS) {
  let canon = null;
  try { canon = contract.canonicalJson(v.json); } catch (e) { ok(`${v.id}: canonicalJson threw`, false, String(e)); }
  ok(`${v.id}: canonical UTF-8 matches vector`, canon === v.canonicalUtf8, JSON.stringify(canon));
  ok(`${v.id}: pure-JS sha256 matches vector`, contract.sha256Hex(v.canonicalUtf8) === v.sha256, contract.sha256Hex(v.canonicalUtf8));
  const nodeHash = crypto.createHash("sha256").update(v.canonicalUtf8, "utf8").digest("hex");
  ok(`${v.id}: vector digest matches node crypto`, nodeHash === v.sha256, nodeHash);
  if (v.kind === "bars") {
    ok(`${v.id}: snapshot.barsHash(tuples) matches vector`, snapshot.barsHash(v.json) === v.sha256);
    const objs = v.json.map((t) => ({ time: t[0], open: t[1], high: t[2], low: t[3], close: t[4], volume: t[5] }));
    ok(`${v.id}: snapshot.barsHash(bar objects) matches vector`, snapshot.barsHash(objs) === v.sha256);
  } else if (v.kind === "parameters") {
    ok(`${v.id}: parametersHash matches vector`, contract.parametersHash(v.json) === v.sha256);
  }
}
ok("sha256Hex('') known digest", contract.sha256Hex("") === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
ok("sha256Hex('abc') known digest", contract.sha256Hex("abc") === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
ok("sha256Hex(utf8 bytes) matches string form", contract.sha256Hex(contract.utf8Encode("甲醇 MA2703")) === contract.sha256Hex("甲醇 MA2703"));
ok("sha256Hex(Uint8Array) on file bytes equals node crypto",
  contract.sha256Hex(new Uint8Array(fs.readFileSync(path.join(ROOT, "hub", "vela.bundle.js")))) === snapshot.VELA_BUNDLE_SHA256);
ok("parametersHash({}) is RFC empty-object digest", contract.parametersHash({}) === "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
ok("canonicalJson normalizes -0 to 0", contract.canonicalJson({ x: -0 }) === '{"x":0}');
ok("canonicalJson rejects NaN/Infinity", (() => { try { contract.canonicalJson(NaN); return false; } catch (e) { return true; } })()
  && (() => { try { contract.canonicalJson({ a: Infinity }); return false; } catch (e) { return true; } })());
ok("canonicalJson sorts keys by UTF-16 code units", contract.canonicalJson({ b: 1, a: 2, "\uffff": 3, "\u{10000}": 4 }) === '{"a":2,"b":1,"\u{10000}":4,"\uffff":3}',
  contract.canonicalJson({ b: 1, a: 2, "\uffff": 3, "\u{10000}": 4 }));
ok("canonicalJson string escaping", contract.canonicalJson({ s: "a\"b\\c\n\u0001" }) === '{"s":"a\\"b\\\\c\\n\\u0001"}', contract.canonicalJson({ s: "a\"b\\c\n\u0001" }));
ok("pineTimeframe mapping for 9 open periods", contract.PERIODS.length === 9 && contract.PERIODS.every((p) => typeof contract.pineTimeframe(p) === "string")
  && contract.pineTimeframe("M15") === "15" && contract.pineTimeframe("D1") === "D" && contract.pineTimeframe("MO1") === "M");
ok("pineTimeframe rejects unsupported timeframe", (() => { try { contract.pineTimeframe("M3"); return false; } catch (e) { return true; } })());

// ---- 3. catalog validation -------------------------------------------------------------------
const CAT = fields.CATALOG;
ok("fields.CATALOG validates", contract.validateFieldCatalog(CAT).ok, JSON.stringify(contract.validateFieldCatalog(CAT).errors));
ok("catalog has 11 base + 4 confirmed script fields", CAT.fields.length === 15
  && CAT.fields.filter((f) => f.fieldId.startsWith("bar.")).length === 11
  && CAT.scriptFields("breaker-fvg").length === 4);
ok("confirmed script fields: kind event, is_true, within 5, minBars 21, M15 only",
  CAT.scriptFields("breaker-fvg").every((f) => f.kind === "event" && f.status === "confirmed"
    && JSON.stringify(f.allowedOps) === '["is_true"]' && f.defaultCondition.op === "is_true" && f.defaultCondition.within === 5
    && f.minBars === 21 && JSON.stringify(f.supportedPeriods) === '["M15"]'
    && f.scriptHash === fields.BREAKER_SCRIPT_HASH && f.parametersHash === fields.BREAKER_PARAMETERS_HASH));
ok("breaker parameter hash matches fields.js constant", contract.parametersHash(fields.BREAKER_PARAMETERS) === fields.BREAKER_PARAMETERS_HASH
  && fields.BREAKER_PARAMETERS_HASH === "553a9354679f964ea42a0546b91d5085becaa75d01f7caa38f363f4b491f0822");
ok("deferred script ids are not in v1 catalog", !CAT.fields.some((f) => /update-m1d|flux-charts/.test(f.fieldId)));
ok("fieldCatalogVersion is exported string", fields.fieldCatalogVersion() === fields.CATALOG_VERSION && typeof fields.CATALOG_VERSION === "string");
ok("listFields default = 15 selectable", CAT.listFields().length === 15);

const dup = { version: "x", fields: [CAT.fields[0], Object.assign({}, CAT.fields[0])] };
ok("duplicate fieldId rejected", contract.validateFieldCatalog(dup).errors.some((e) => e.code === "duplicate_field_id"));
const badKind = JSON.parse(JSON.stringify({ version: "x", fields: [CAT.fields[0]] }));
badKind.fields[0].kind = "weird";
ok("invalid kind rejected", contract.validateFieldCatalog(badKind).errors.some((e) => e.code === "invalid_kind"));
const badOps = JSON.parse(JSON.stringify({ version: "x", fields: [CAT.fields[0]] }));
badOps.fields[0].allowedOps = ["is_true"];
ok("op not valid for kind rejected in catalog", contract.validateFieldCatalog(badOps).errors.some((e) => e.code === "invalid_allowed_op"));
const badBaseHash = JSON.parse(JSON.stringify({ version: "x", fields: [CAT.fields[0]] }));
badBaseHash.fields[0].scriptHash = "a".repeat(64);
ok("base field with scriptHash rejected", contract.validateFieldCatalog(badBaseHash).errors.some((e) => e.code === "base_field_script_hash"));
const badPeriod = JSON.parse(JSON.stringify({ version: "x", fields: [CAT.fields[0]] }));
badPeriod.fields[0].supportedPeriods = ["M15", "M3"];
ok("unsupported catalog period rejected", contract.validateFieldCatalog(badPeriod).errors.some((e) => e.code === "invalid_supported_periods"));
const badConfirmed = JSON.parse(JSON.stringify({ version: "x", fields: [CAT.scriptFields("breaker-fvg")[0]] }));
badConfirmed.fields[0].scriptHash = null;
badConfirmed.fields[0].parametersHash = null;
ok("confirmed script field without hashes rejected", (() => { const c = contract.validateFieldCatalog(badConfirmed).errors.map((e) => e.code); return c.includes("invalid_script_hash") && c.includes("invalid_parameters_hash"); })());
const badDefault = JSON.parse(JSON.stringify({ version: "x", fields: [CAT.fields[0]] }));
badDefault.fields[0].defaultCondition = { op: "gt", value: "x" };
ok("invalid defaultCondition rejected", contract.validateFieldCatalog(badDefault).errors.some((e) => e.code === "invalid_default_condition"));
const deferred = {
  fieldId: "script:flux-charts#FLUX_X", kind: "metric", unit: "ratio", nullable: false, nullSemantics: "test", minBars: 1, cost: "test",
  supportedPeriods: "all", scriptHash: null, parameters: {}, parametersHash: null, allowedOps: ["gt"], defaultCondition: { op: "gt", value: 0 }, status: "deferred_v1_5",
};
const stateFlag = {
  fieldId: "test:flag", kind: "state", unit: "bool", nullable: false, nullSemantics: "test", minBars: 1, cost: "test",
  supportedPeriods: "all", scriptHash: null, parameters: {}, parametersHash: null, allowedOps: ["eq", "neq"], defaultCondition: { op: "eq", value: true }, status: "confirmed",
};
const stateLevel = {
  fieldId: "test:level", kind: "state", unit: "ratio", nullable: false, nullSemantics: "test", minBars: 1, cost: "test",
  supportedPeriods: "all", scriptHash: null, parameters: {}, parametersHash: null, allowedOps: ["eq", "neq", "gt", "gte", "lt", "lte"], defaultCondition: { op: "gte", value: 0 }, status: "confirmed",
};
const otherScriptField = Object.assign({}, CAT.scriptFields("breaker-fvg")[0], { fieldId: "script:other-script#SIG_OTHER", scriptHash: "b".repeat(64), parametersHash: "c".repeat(64) });
const XCAT = {
  version: "test-1",
  fields: CAT.fields.concat([stateFlag, stateLevel, otherScriptField]),
  getField(id) { return this.fields.find((f) => f.fieldId === id) || null; },
};
const DEFERRED_CAT = { version: "test-deferred", fields: CAT.fields.concat([deferred]), getField(id) { return this.fields.find((f) => f.fieldId === id) || null; } };
ok("extended test catalog validates", contract.validateFieldCatalog(XCAT).ok, JSON.stringify(contract.validateFieldCatalog(XCAT).errors).slice(0, 300));
ok("array-form catalog lookup works", contract.fieldOf(CAT, "bar.close").fieldId === "bar.close" && contract.fieldOf(CAT, "nope") === null);

// ---- 4. condition validation (accept + reject paths) -----------------------------------------
const BREAKER = CAT.scriptFields("breaker-fvg")[0].fieldId; // script:breaker-fvg#SIG_UNI_FORM
const check = (cond, opts, code, cat = XCAT) => reject(`condition ${JSON.stringify(cond)}${opts ? " " + JSON.stringify(opts) : ""}`, contract.validateCondition(cond, cat, opts), code);

reject("condition non-object", contract.validateCondition("x", XCAT), "invalid_condition");
check({ field: "bar.close", op: "gt", value: 1, extra: 1 }, null, "unknown_condition_key");
check({ field: "nope.field", op: "gt", value: 1 }, null, "unknown_field");
check({ field: "script:flux-charts#FLUX_X", op: "gt", value: 1 }, null, "field_not_selectable", DEFERRED_CAT);
check({ field: BREAKER, op: "eq", value: 1, within: 5 }, null, "op_not_allowed");
check({ field: BREAKER, op: "is_true" }, null, "within_required");
check({ field: BREAKER, op: "is_true", within: 5, value: true }, null, "value_forbidden");
for (const bad of [0, 1001, 1.5, "5", null, -1]) check({ field: BREAKER, op: "is_true", within: bad }, null, "invalid_within");
ok("event condition valid within=1 and within=1000",
  contract.validateCondition({ field: BREAKER, op: "is_true", within: 1 }, XCAT).ok
  && contract.validateCondition({ field: BREAKER, op: "is_true", within: 1000 }, XCAT).ok);
const evNorm = contract.validateCondition({ field: BREAKER, op: "is_true", within: 5 }, XCAT);
ok("event condition normalizes to {field, op, within}", evNorm.ok && JSON.stringify(evNorm.condition) === JSON.stringify({ field: BREAKER, op: "is_true", within: 5 }));
ok("event field accepts no value", !("value" in evNorm.condition));

check({ field: "bar.close", op: "gt", value: 1, within: 5 }, null, "within_forbidden");
check({ field: "bar.close", op: "gt" }, null, "value_required");
check({ field: "bar.close", op: "between", value: [1] }, null, "invalid_between");
check({ field: "bar.close", op: "between", value: [1, 2, 3] }, null, "invalid_between");
check({ field: "bar.close", op: "between", value: ["1", 2] }, null, "invalid_between");
check({ field: "bar.close", op: "between", value: [2, 1] }, null, "invalid_between");
check({ field: "bar.close", op: "between", value: [1, null] }, null, "invalid_between");
const bet = contract.validateCondition({ field: "bar.close", op: "between", value: [1, 2] }, XCAT);
ok("between valid normalizes to [min,max]", bet.ok && JSON.stringify(bet.condition.value) === "[1,2]");
for (const badVal of ["5", null, true, [], {}]) check({ field: "bar.close", op: "gt", value: badVal }, null, "invalid_value");
check({ field: "bar.close", op: "gte", value: NaN }, null, "invalid_value");
ok("metric eq/neq/lt/lte accept finite numbers and booleans rejected",
  contract.validateCondition({ field: "bar.close", op: "eq", value: 0 }, XCAT).ok
  && contract.validateCondition({ field: "bar.close", op: "neq", value: -1 }, XCAT).ok
  && !contract.validateCondition({ field: "bar.close", op: "eq", value: true }, XCAT).ok);
ok("state eq accepts boolean and number",
  contract.validateCondition({ field: "test:flag", op: "eq", value: true }, XCAT).ok
  && contract.validateCondition({ field: "test:flag", op: "eq", value: false }, XCAT).ok
  && contract.validateCondition({ field: "test:flag", op: "neq", value: 1 }, XCAT).ok);
check({ field: "test:flag", op: "eq", value: "x" }, null, "invalid_value");
check({ field: "test:flag", op: "eq", value: null }, null, "invalid_value");
check({ field: "test:flag", op: "gt", value: true }, null, "invalid_value");
check({ field: BREAKER, op: "is_true", within: 5 }, { timeframe: "D1" }, "field_period_unsupported");
ok("script field accepted on M15 only", contract.validateCondition({ field: BREAKER, op: "is_true", within: 5 }, XCAT, { timeframe: "M15" }).ok
  && !contract.validateCondition({ field: BREAKER, op: "is_true", within: 5 }, XCAT, { timeframe: "H1" }).ok);
ok("base field accepted on any open period", contract.validateCondition({ field: "bar.close", op: "gt", value: 0 }, XCAT, { timeframe: "D1" }).ok);

// condition keys / dedupe
ok("conditionKey is order-independent", contract.conditionKey({ op: "is_true", within: 5, field: BREAKER }) === contract.conditionKey({ field: BREAKER, op: "is_true", within: 5 }));
ok("conditionKey distinguishes within and value", contract.conditionKey({ field: BREAKER, op: "is_true", within: 5 }) !== contract.conditionKey({ field: BREAKER, op: "is_true", within: 6 })
  && contract.conditionKey({ field: "bar.close", op: "gt", value: 1 }) !== contract.conditionKey({ field: "bar.close", op: "gt", value: 1.0000001 }));
const d = contract.dedupeConditions([
  { field: "bar.close", op: "gt", value: 1 }, { op: "gt", field: "bar.close", value: 1 }, { field: "bar.close", op: "gt", value: 2 },
]);
ok("dedupeConditions keeps first occurrence + index", d.length === 2 && d[0].index === 0 && d[1].index === 2
  && d[0].key === contract.conditionKey(d[0].condition));

// ---- 5. run-level condition validation (A/B count, scriptConfigs cross-checks) -----------------
const breakerParams = { pivLen: 5, minSweep: 0.1, fvgWait: 5, minZone: 0.15, maxWait: 60, maxRun: 120 };
const breakerConfig = { scriptId: "breaker-fvg", scriptHash: fields.BREAKER_SCRIPT_HASH, parameters: breakerParams, parametersHash: fields.BREAKER_PARAMETERS_HASH };
const baseCloseGt = { field: "bar.close", op: "gt", value: 0 };
const validCond = { field: BREAKER, op: "is_true", within: 5 };
const runVal = (cond, sc, tf = "M15", cat = XCAT) => contract.validateRunConditions({ conditions: cond, scriptConfigs: sc, timeframe: tf }, cat);

ok("valid base-only run (A/B, scriptConfigs [])", runVal([baseCloseGt, { field: "bar.volume", op: "gte", value: 100 }], [], "M15").ok);
ok("valid script run", runVal([validCond], [breakerConfig], "M15").ok);
reject("zero conditions", runVal([], [], "M15"), "too_few_conditions");
reject("three conditions", runVal([baseCloseGt, baseCloseGt, baseCloseGt], [], "M15"), "too_many_conditions");
reject("script field without scriptConfigs", runVal([validCond], [], "M15"), "script_config_mismatch");
reject("base-only with scriptConfigs", runVal([baseCloseGt], [breakerConfig], "M15"), "script_config_without_script_field");
reject("disallowed scriptId agpro-series",
  contract.validateRunConditions({ conditions: [{ field: "script:agpro-series#X", op: "is_true", within: 5 }], scriptConfigs: [{ scriptId: "agpro-series", scriptHash: "a".repeat(64), parameters: {}, parametersHash: contract.parametersHash({}) }], timeframe: "M15" }, XCAT),
  "script_not_allowed");
reject("duplicate scriptConfigs for the same source", runVal([validCond], [breakerConfig, breakerConfig], "M15"), "duplicate_script_config");
reject("scriptHash mismatch condition vs scriptConfig",
  runVal([validCond], [Object.assign({}, breakerConfig, { scriptHash: "a".repeat(64) })], "M15"), "script_hash_mismatch");
const altParams = Object.assign({}, breakerParams, { pivLen: 6 });
reject("parametersHash mismatch condition vs scriptConfig (self-consistent config)",
  runVal([validCond], [Object.assign({}, breakerConfig, { parameters: altParams, parametersHash: contract.parametersHash(altParams) })], "M15"), "parameters_hash_mismatch");
reject("scriptConfig parametersHash not matching its parameters",
  runVal([validCond], [Object.assign({}, breakerConfig, { parametersHash: contract.parametersHash(altParams) })], "M15"), "parameters_hash_mismatch");
reject("scriptId mismatch condition vs scriptConfig",
  runVal([{ field: "script:other-script#SIG_OTHER", op: "is_true", within: 5 }], [breakerConfig], "M15"), "script_config_mismatch");
reject("conditions referencing two script sources but only one scriptConfig",
  runVal([validCond, { field: "script:other-script#SIG_OTHER", op: "is_true", within: 5 }], [breakerConfig], "M15"), "script_config_mismatch");
reject("unknown scriptConfig key", runVal([validCond], [Object.assign({}, breakerConfig, { extra: 1 })], "M15"), "unknown_script_config_key");
reject("script condition on D1", runVal([validCond], [breakerConfig], "D1"), "field_period_unsupported");
reject("non-finite condition value in run", runVal([{ field: "bar.close", op: "gt", value: Infinity }], [], "M15"), "invalid_value");
ok("A/B dedupe still validates duplicate pair", runVal([baseCloseGt, { value: 0, op: "gt", field: "bar.close" }], [], "M15").ok
  && contract.dedupeConditions(runVal([baseCloseGt, baseCloseGt], [], "M15").conditions).length === 1);

// ---- 6. full run request validation ------------------------------------------------------------
const CUTOFF = 1767251700000 + 900000;
const goodRequest = {
  runId: "run-s3-test", source: "sina", contractType: "listed_month", fallbackReason: null, poolVersion: "pv-test-1",
  timeframe: "M15", lookback: 200, conditions: [validCond], scriptConfigs: [breakerConfig], dataCutoff: CUTOFF, engineVersion: snapshot.CURRENT_ENGINE_VERSION,
};
const reqVal = (patch, startedAt = CUTOFF + 5000) => contract.validateRunRequest(Object.assign({}, goodRequest, patch), CAT, { startedAt });
ok("valid run request", reqVal({}).ok, JSON.stringify(reqVal({}).errors));
ok("valid base-only run request", reqVal({ conditions: [baseCloseGt], scriptConfigs: [] }).ok);
reject("missing run request field", (() => { const r = Object.assign({}, goodRequest); delete r.poolVersion; return contract.validateRunRequest(r, CAT, { startedAt: CUTOFF + 1 }); })(), "missing_field");
reject("run request bad source", reqVal({ source: "tqsdk" }), "invalid_source");
reject("run request bad contractType", reqVal({ contractType: "option" }), "invalid_contract_type");
reject("listed_month needs fallbackReason null", reqVal({ fallbackReason: "month_list_unavailable" }), "invalid_fallback_reason");
reject("main_continuous needs month_list_unavailable", reqVal({ contractType: "main_continuous", fallbackReason: null }), "invalid_fallback_reason");
ok("main_continuous with fallbackReason accepted", reqVal({ contractType: "main_continuous", fallbackReason: "month_list_unavailable" }).ok);
reject("run request bad timeframe", reqVal({ timeframe: "M3" }), "invalid_timeframe");
reject("run request lookback 0", reqVal({ lookback: 0 }), "invalid_lookback");
reject("run request fractional lookback", reqVal({ lookback: 1.5 }), "invalid_lookback");
reject("run request negative dataCutoff", reqVal({ dataCutoff: -1 }), "invalid_data_cutoff");
reject("run request dataCutoff after startedAt", reqVal({}, CUTOFF - 1), "data_cutoff_after_started_at");
reject("run request empty runId", reqVal({ runId: "" }), "invalid_run_id");
reject("run request condition error propagates", reqVal({ conditions: [{ field: BREAKER, op: "is_true", within: 0 }] }), "invalid_within");

// ---- 7. base-field math (frozen formulas, boundaries, last 3 bars vs independent reference) ----
const seriesOf = (bars, id) => contract.baseFieldSeries(bars, id);
const raw = (id) => seriesOf(BARS, id);
ok("base fields: series length aligns with bars", contract.BASE_FIELD_IDS.every((id) => raw(id).length === BARS.length));
ok("base fields: open/high/low/close/volume are pass-through", contract.BASE_FIELD_IDS.slice(0, 5).every((id, k) => {
  const key = ["open", "high", "low", "close", "volume"][k];
  return raw(id).every((v, i) => v === BARS[i][key]);
}));
// independent reference implementation (no calls into contract.baseFieldSeries)
function refField(bars, id) {
  const n = bars.length, out = new Array(n).fill(null);
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  if (id === "bar.changePct") for (let i = 1; i < n; i++) if (bars[i - 1].close !== 0) out[i] = (bars[i].close / bars[i - 1].close - 1) * 100;
  if (id === "bar.amplitudePct") for (let i = 1; i < n; i++) if (bars[i - 1].close !== 0) out[i] = ((bars[i].high - bars[i].low) / bars[i - 1].close) * 100;
  if (id === "bar.volRatio20") for (let i = 19; i < n; i++) { const m = mean(bars.slice(i - 19, i + 1).map((b) => b.volume)); if (m !== 0) out[i] = bars[i].volume / m; }
  if (id === "bar.atrPct14") {
    const tr = new Array(n).fill(null);
    for (let i = 1; i < n; i++) tr[i] = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close));
    if (n >= 15) {
      let atr = mean(tr.slice(1, 15));
      if (bars[14].close !== 0) out[14] = atr / bars[14].close * 100;
      for (let i = 15; i < n; i++) { atr = (atr * 13 + tr[i]) / 14; if (bars[i].close !== 0) out[i] = atr / bars[i].close * 100; }
    }
  }
  if (id === "bar.rangePos20") for (let i = 19; i < n; i++) {
    const w = bars.slice(i - 19, i + 1); const hi = Math.max(...w.map((b) => b.high)), lo = Math.min(...w.map((b) => b.low));
    if (hi - lo !== 0) out[i] = (bars[i].close - lo) / (hi - lo);
  }
  if (id === "bar.ma20DistPct") for (let i = 19; i < n; i++) { const m = mean(bars.slice(i - 19, i + 1).map((b) => b.close)); if (m !== 0) out[i] = (bars[i].close / m - 1) * 100; }
  return out;
}
for (const id of ["bar.changePct", "bar.amplitudePct", "bar.volRatio20", "bar.atrPct14", "bar.rangePos20", "bar.ma20DistPct"]) {
  const got = raw(id), exp = refField(BARS, id);
  const def = contract.fieldOf(CAT, id);
  ok(`${id}: unavailable before minBars=${def.minBars}`, got.slice(0, def.minBars - 1).every((v) => v === null));
  ok(`${id}: last 3 bars match independent reference (<=1e-9)`, [BARS.length - 3, BARS.length - 2, BARS.length - 1].every((i) => closeTo(got[i], exp[i])));
  ok(`${id}: all available bars match reference`, got.every((v, i) => (v === null && exp[i] === null) || closeTo(v, exp[i])));
}
// boundary / null semantics
const zeroPrev = [{ time: 1, open: 0, high: 1, low: 0, close: 0, volume: 1 }, { time: 2, open: 0, high: 2, low: 0, close: 1, volume: 1 }];
ok("changePct/amplitudePct: previousClose 0 => null", seriesOf(zeroPrev, "bar.changePct")[1] === null && seriesOf(zeroPrev, "bar.amplitudePct")[1] === null);
const flat20 = Array.from({ length: 20 }, (_, i) => ({ time: i, open: 5, high: 5, low: 5, close: 5, volume: 0 }));
ok("volRatio20: zero mean volume => null", seriesOf(flat20, "bar.volRatio20")[19] === null);
ok("rangePos20: zero range => null", seriesOf(flat20, "bar.rangePos20")[19] === null);
const zeroClose20 = Array.from({ length: 20 }, (_, i) => ({ time: i, open: 0, high: 1, low: 0, close: 0, volume: 1 }));
ok("ma20DistPct: zero mean close => null", seriesOf(zeroClose20, "bar.ma20DistPct")[19] === null);
const zeroCloseAt14 = BARS.slice(0, 15).map((b, i) => (i === 14 ? Object.assign({}, b, { close: 0 }) : b));
ok("atrPct14: close 0 at evaluated bar => null", seriesOf(zeroCloseAt14, "bar.atrPct14")[14] === null);
const short14 = BARS.slice(0, 14);
ok("atrPct14: needs 15 bars", seriesOf(short14, "bar.atrPct14").every((v) => v === null));
ok("changePct: needs 2 bars", seriesOf(BARS.slice(0, 1), "bar.changePct")[0] === null && seriesOf(BARS, "bar.changePct")[0] === null);

// comparator semantics
ok("compareOp eq numeric tolerance 1e-9 relative", contract.compareOp("eq", 100, 100 + 5e-8) === true && contract.compareOp("eq", 100, 100 + 2e-7) === false);
ok("compareOp eq/neq booleans", contract.compareOp("eq", true, true) === true && contract.compareOp("neq", true, false) === true && contract.compareOp("eq", true, 1) === false);
ok("compareOp between inclusive", contract.compareOp("between", 1, [1, 2]) && contract.compareOp("between", 2, [1, 2]) && !contract.compareOp("between", 2.1, [1, 2]));
ok("compareOp gt/gte/lt/lte", contract.compareOp("gt", 2, 1) && !contract.compareOp("gt", 1, 1) && contract.compareOp("gte", 1, 1) && contract.compareOp("lt", 0, 1) && contract.compareOp("lte", 1, 1));
ok("isEventTrue: true / finite positive number only", contract.isEventTrue(true) && contract.isEventTrue(1) && contract.isEventTrue(0.25)
  && !contract.isEventTrue(false) && !contract.isEventTrue(0) && !contract.isEventTrue(-1) && !contract.isEventTrue(NaN) && !contract.isEventTrue(Infinity) && !contract.isEventTrue("x"));

// ---- 8. plot-column discovery (getContext(['plots']) only) ------------------------------------
const ctxSample = {
  plots: {
    SIG_UNI_FORM: [{ time: 1, value: 0 }, { time: 2, value: 1 }, { time: 3, value: 0 }],
    SIG_UNI_HIT: [{ time: 1, value: false }, { time: 2, value: false }, { time: 3, value: true }],
    CUSTOM: [{ time: 1, value: 1 }, { time: 2, value: 2.5 }, { time: 3, value: 0 }],
    MIXED: [1, true, null],
    EMPTY: [],
    __internal: [{ time: 1, value: 1 }],
  },
  // a rendering model that must never be touched by discovery
  model: new Proxy({}, { get() { throw new Error("render model must not be read"); } }),
};
const cols = fields.discoverColumns(ctxSample);
const byKey = Object.fromEntries(cols.map((c) => [c.key, c]));
ok("discovery skips __-prefixed plot keys", !("__internal" in byKey));
ok("discovery keeps key/title/type/sample/last/bars", byKey.SIG_UNI_FORM.title === "SIG_UNI_FORM" && byKey.SIG_UNI_FORM.type === "number"
  && byKey.SIG_UNI_FORM.sample === 0 && byKey.SIG_UNI_FORM.last === 0 && byKey.SIG_UNI_FORM.bars === 3 && byKey.SIG_UNI_FORM.nonNull === 3 && byKey.SIG_UNI_FORM.nonZero === 1);
ok("discovery types: boolean / number / mixed / unknown", byKey.SIG_UNI_HIT.type === "boolean" && byKey.CUSTOM.type === "number"
  && byKey.MIXED.type === "mixed" && byKey.EMPTY.type === "unknown");
ok("discovery matches confirmed breaker field by output key", byKey.SIG_UNI_FORM.registered === true && byKey.SIG_UNI_FORM.fieldId === "script:breaker-fvg#SIG_UNI_FORM"
  && byKey.SIG_UNI_FORM.kind === "event" && byKey.SIG_UNI_FORM.minBars === 21 && byKey.SIG_UNI_FORM.fieldId && byKey.SIG_UNI_FORM.fieldId.length > 0);
ok("discovery reports unregistered columns without inventing definitions", byKey.CUSTOM.registered === false && byKey.CUSTOM.fieldId === null && byKey.CUSTOM.minBars === null);
ok("discovery accepts a plain plots map too", fields.discoverColumns(ctxSample.plots).length === cols.length);

// ---- 9. snapshot + stale helpers ---------------------------------------------------------------
ok("CURRENT_ENGINE_VERSION frozen string", snapshot.CURRENT_ENGINE_VERSION === "vela-0.10.19/vela-pinets-0.3.5/pinets-0.13.1/bundle-b46138552d8c");
ok("engineVersionFor built from bundle sha256", snapshot.engineVersionFor(snapshot.VELA_BUNDLE_SHA256) === snapshot.CURRENT_ENGINE_VERSION);
ok("vela.bundle.js on disk matches frozen sha256", /^b46138552d8c/.test(snapshot.VELA_BUNDLE_SHA256) && SHA256_HEX64.test(snapshot.VELA_BUNDLE_SHA256));
reject("snapshot invalid object", snapshot.validateSnapshot(null), "invalid_snapshot");
const baseSnap = snapshot.buildSnapshot(goodRequest, { startedAt: CUTOFF + 1000, endedAt: CUTOFF + 2000, exchanges: ["SHFE", "CZCE", "SHFE"], poolAsOf: "2026-12-22T00:00:00Z" });
ok("buildSnapshot keeps required fields", snapshot.SNAPSHOT_REQUIRED_FIELDS.every((k) => k in baseSnap) && baseSnap.startedAt === CUTOFF + 1000 && baseSnap.endedAt === CUTOFF + 2000);
ok("buildSnapshot sorts exchanges and keeps poolAsOf", JSON.stringify(baseSnap.exchanges) === '["CZCE","SHFE","SHFE"]' && baseSnap.poolAsOf === "2026-12-22T00:00:00Z");
ok("buildSnapshot output passes validateSnapshot", snapshot.validateSnapshot(baseSnap).ok, JSON.stringify(snapshot.validateSnapshot(baseSnap).errors));
ok("buildSnapshot rejects invalid input with code", (() => { try { snapshot.buildSnapshot(Object.assign({}, goodRequest, { lookback: 0 }), { startedAt: 1 }); return false; } catch (e) { return e.code === "invalid_snapshot"; } })());
const snapErr = (patch) => snapshot.validateSnapshot(Object.assign({}, baseSnap, patch));
reject("snapshot bad fallbackReason", snapErr({ fallbackReason: "month_list_unavailable" }), "invalid_fallback_reason");
reject("snapshot dataCutoff after startedAt", snapErr({ dataCutoff: baseSnap.startedAt + 1 }), "data_cutoff_after_started_at");
reject("snapshot endedAt before startedAt", snapErr({ endedAt: baseSnap.startedAt - 1 }), "ended_at_before_started_at");
reject("snapshot bad exchanges", snapErr({ exchanges: [1] }), "invalid_exchanges");
reject("snapshot 0 conditions", snapErr({ conditions: [] }), "invalid_conditions");
reject("snapshot fractional lookback", snapErr({ lookback: 2.5 }), "invalid_lookback");

ok("changedStaleFields: identical snapshots => []", snapshot.changedStaleFields(baseSnap, JSON.parse(JSON.stringify(baseSnap))).length === 0);
const staleCases = {
  timeframe: { timeframe: "M30" },
  exchanges: { exchanges: ["CZCE", "SHFE", "DCE"] },
  conditions: { conditions: [{ field: BREAKER, op: "is_true", within: 6 }] },
  logic: { logic: "or" },
  poolVersion: { poolVersion: "pv-test-2" },
  scriptConfigs: { scriptConfigs: [] },
  dataCutoff: { dataCutoff: baseSnap.dataCutoff - 900000 },
  lookback: { lookback: 201 },
  engineVersion: { engineVersion: "vela-x" },
};
for (const [field, patch] of Object.entries(staleCases)) {
  const next = Object.assign(JSON.parse(JSON.stringify(baseSnap)), patch);
  const changed = snapshot.changedStaleFields(baseSnap, next);
  ok(`stale trigger: ${field}`, changed.length === 1 && changed[0] === field && snapshot.isStale(baseSnap, next) === true, JSON.stringify(changed));
}
const chartOnly = Object.assign(JSON.parse(JSON.stringify(baseSnap)), { chartSymbol: "MA2703", chartTimeframe: "D1", selectedRow: 3 });
ok("chart symbol / chart timeframe change is not stale", snapshot.changedStaleFields(baseSnap, chartOnly).length === 0 && snapshot.isStale(baseSnap, chartOnly) === false);
ok("STALE_FIELDS is exactly the 9 fields including logic", JSON.stringify(snapshot.STALE_FIELDS) === JSON.stringify(["timeframe", "exchanges", "conditions", "logic", "poolVersion", "scriptConfigs", "dataCutoff", "lookback", "engineVersion"]));
ok("stale treats missing field as changed", snapshot.changedStaleFields(baseSnap, Object.assign({}, baseSnap, { exchanges: undefined })).includes("exchanges"));

// ---- summary ----------------------------------------------------------------------------------
if (fails.length) {
  console.error(`FAILED ${fails.length} check(s) in screening_contract.mjs (node ${process.version}):`);
  for (const f of fails) console.error("  - " + f);
  process.exit(1);
}
console.log(`all screening_contract checks passed (node ${process.version}, ${VECTORS.length} hash vectors, ${CAT.fields.length} catalog fields)`);
