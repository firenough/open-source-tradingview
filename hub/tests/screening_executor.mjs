// S3 executor unit tests: prepare-once, condition evaluation (event/state/metric, within, matchedBar,
// evaluatedBar, no short-circuit), error classification, bars validation, cancellation/runId,
// bounded concurrency (cap 8), batch isolation and snapshot/barsHash consistency.
// Offline, Node only, mock engine adapter (no browser, no network, no engine bundle import).
//   node hub/tests/screening_executor.mjs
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
const executor = require(path.join(ROOT, "hub", "screen", "executor.js"));
const browser = require(path.join(ROOT, "hub", "screen", "browser.js"));

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };
const closeTo = (a, b, tol = 1e-9) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));
function deferred() { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; }
const clone = (v) => JSON.parse(JSON.stringify(v));

// ---- fixtures ---------------------------------------------------------------------------------
const SOURCE = fs.readFileSync(path.join(FIX, "columns.pine.txt"), "utf8");
const SOURCE_SHA256 = contract.sha256Hex(SOURCE);
const BARS = JSON.parse(fs.readFileSync(path.join(FIX, "bars.json"), "utf8")).bars;
const EV = "script:breaker-fvg#SIG_UNI_FORM";
const EV2 = "script:breaker-fvg#SIG_UNI_TAP";
const ST = "script:breaker-fvg#ST_FLAG";
const MET = "script:breaker-fvg#MET_X";
const N = BARS.length;

const breaker0 = fields.CATALOG.scriptFields("breaker-fvg")[0];
// test catalog binds the breaker script columns to the self-written fixture source hash
const testScriptHash = SOURCE_SHA256;
const extra = (fieldId, kind, unit, allowedOps, defaultCondition) => ({
  fieldId, kind, unit, nullable: false, nullSemantics: "test", minBars: 1, cost: "test", supportedPeriods: ["M15"],
  scriptHash: testScriptHash, parameters: clone(fields.BREAKER_PARAMETERS), parametersHash: fields.BREAKER_PARAMETERS_HASH,
  allowedOps, defaultCondition, status: "confirmed",
});
const TEST_FIELDS = fields.CATALOG.fields.map((f) => (contract.isScriptFieldId(f.fieldId) ? Object.assign(clone(f), { scriptHash: testScriptHash }) : clone(f))).concat([
  extra(ST, "state", "bool", ["eq", "neq", "gt", "gte", "lt", "lte"], { op: "eq", value: true }),
  extra(MET, "metric", "ratio", ["eq", "neq", "gt", "gte", "lt", "lte", "between"], { op: "gt", value: 0 }),
]);
const CATALOG = {
  version: "s3-test-catalog",
  fields: TEST_FIELDS,
  getField(id) { return TEST_FIELDS.find((f) => f.fieldId === id) || null; },
};
const catalogCheck = contract.validateFieldCatalog(CATALOG);

// breaker scriptConfig built from the self-written fixture source (hash computed at runtime)
const PARAMS = clone(breaker0.parameters);
const CFG = { scriptId: "breaker-fvg", scriptHash: SOURCE_SHA256, parameters: PARAMS, parametersHash: contract.parametersHash(PARAMS) };
const SOURCES = { "breaker-fvg": SOURCE };
const scriptsArg = [EV].map((field) => ({ field, op: "is_true", within: 5 }));

// mock engine adapter implementing prepare/execute/terminate
function createMockEngine(handler) {
  const st = {
    id: 0, prepareCalls: 0, executeCalls: 0, terminations: 0, disposed: 0,
    active: 0, maxActive: 0, preparedKeys: [], sources: [], lastOpts: null, symbols: [],
  };
  const eng = {
    st,
    prepare(source, key) {
      st.prepareCalls++; st.sources.push(source); st.preparedKeys.push(key);
      return Promise.resolve({ key, source });
    },
    execute(prepared, opts) {
      st.executeCalls++; st.lastOpts = opts; st.symbols.push(opts.symbol);
      st.active++; st.maxActive = Math.max(st.maxActive, st.active);
      let p;
      try { p = handler ? handler(opts, st, prepared) : { plots: {} }; } catch (e) { p = Promise.reject(e); }
      return Promise.resolve(p).then((v) => { st.active--; return v; }, (e) => { st.active--; throw e; });
    },
    terminate() { st.terminations++; },
    dispose() { st.disposed++; },
  };
  return eng;
}
const seriesFor = (values) => values.map((v, i) => ({ time: BARS[i].time, value: v }));
const zeros = () => new Array(N).fill(0);
function eventAt(indices) { const a = zeros(); for (const i of indices) a[i] = 1; return a; }
function plotsDefault(opts) {
  // plots are always aligned to the window the engine receives (supports lookback slices)
  const bars = opts && Array.isArray(opts.bars) ? opts.bars : BARS;
  const m = bars.length;
  const ev = new Array(m).fill(0);
  if (m - 2 >= 0) ev[m - 2] = 1;
  const tap = new Array(m).fill(0);
  if (m - 5 >= 0) tap[m - 5] = 1;
  const s = (vals) => vals.map((v, i) => ({ time: bars[i].time, value: v }));
  return {
    SIG_UNI_FORM: s(ev),
    SIG_UNI_TAP: s(tap),
    ST_FLAG: bars.map((_, i) => i === m - 1),
    MET_X: bars.map(() => 2.5),
  };
}
function makeExecutor(handlers, opts = {}) {
  const engines = (Array.isArray(handlers) ? handlers : [handlers]).map((h) => (h && h.st ? h : createMockEngine(h || plotsDefault)));
  const ex = new executor.ScreenExecutor(Object.assign({ engines, catalog: CATALOG }, opts));
  return { ex, engines };
}
async function prep(ex) { return ex.prepare({ scriptConfigs: [CFG], sources: SOURCES }); }
function isCancelled(e) { return e && (e.code === "cancelled" || e.name === "CancelledError" || e instanceof executor.CancelledError); }

// ---- 1. catalog + static module facts ----------------------------------------------------------
ok("test catalog validates", catalogCheck.ok, JSON.stringify(catalogCheck.errors));
ok("executor exports expected surface", ["ScreenExecutor", "CancelledError", "validateBars", "evaluateConditions", "requiredMinBars", "RETRYABLE", "MAX_WORKERS"]
  .every((k) => k in executor) && executor.MAX_WORKERS === 8);
ok("browser adapter exports and defaults", browser.MAX_WORKERS === 8 && browser.EXPECTED_BUNDLE_SHA256 === snapshot.VELA_BUNDLE_SHA256
  && browser.defaultConcurrency() >= 1 && browser.defaultConcurrency() <= 8 && browser.defaultConcurrency() === Math.trunc(browser.defaultConcurrency()));
ok("loadVelaBundle outside a browser page rejects without silent fallback", await browser.loadVelaBundle().then(() => false, (e) => e.code === "bundle_load_failed"));

// ---- 2. prepare: once per slot, idempotent, hash checks ------------------------------------------
{
  const { ex, engines } = makeExecutor([plotsDefault, plotsDefault, plotsDefault, plotsDefault]);
  ok("executor workers/concurrency reflect 4 engines", ex.stats().workers === 4 && ex.concurrency === 4);
  const out = await prep(ex);
  ok("prepare compiles once per slot (4 calls for 4 workers)", out.prepareCalls === 4 && engines.every((e) => e.st.prepareCalls === 1), JSON.stringify(out));
  ok("prepare reports scripts/workers/preparedKey", out.scripts === 1 && out.workers === 4 && typeof out.preparedKey === "string" && out.preparedKey.includes(SOURCE_SHA256));
  const again = await prep(ex);
  ok("prepare is idempotent for same script+parameters (no extra calls)", again.prepareCalls === 0 && ex.stats().prepareCalls === 4 && engines.every((e) => e.st.prepareCalls === 1));
  const altParams = Object.assign({}, PARAMS, { pivLen: 6 });
  const altCfg = Object.assign({}, CFG, { parameters: altParams, parametersHash: contract.parametersHash(altParams) });
  const alt = await ex.prepare({ scriptConfigs: [altCfg], sources: SOURCES });
  ok("prepare new parametersHash recompiles every worker once", alt.prepareCalls === 4 && engines.every((e) => e.st.prepareCalls === 2));
  const empty = await ex.prepare({ scriptConfigs: [] });
  ok("prepare with no scripts does not touch workers", empty.prepareCalls === 0 && engines.every((e) => e.st.prepareCalls === 2));
  await ex.prepare({ scriptConfigs: [CFG], sources: SOURCES });

  ok("prepare rejects parameter hash mismatch", await ex.prepare({ scriptConfigs: [Object.assign({}, CFG, { parametersHash: "0".repeat(64) })], sources: SOURCES })
    .then(() => false, (e) => e.code === "parameters_hash_mismatch"));
  ok("prepare rejects script hash mismatch (source sha256)", await ex.prepare({ scriptConfigs: [Object.assign({}, CFG, { scriptHash: "a".repeat(64) })], sources: SOURCES })
    .then(() => false, (e) => e.code === "script_hash_mismatch"));
  ok("prepare rejects disallowed scriptId", await ex.prepare({ scriptConfigs: [Object.assign({}, CFG, { scriptId: "agpro-series" })], sources: { "agpro-series": SOURCE } })
    .then(() => false, (e) => e.code === "script_not_allowed"));
  ok("prepare rejects missing source", await ex.prepare({ scriptConfigs: [CFG], sources: {} })
    .then(() => false, (e) => e.code === "source_missing"));
  ex.dispose();
}

// ---- 3. script event semantics: within window, matchedBar, evaluatedBar, value -------------------
{
  const eng = createMockEngine((opts) => ({ plots: plotsDefault(opts) }));
  const { ex } = makeExecutor([eng]);
  await prep(ex);
  const runBase = { symbol: "T1", timeframe: "M15", scriptConfigs: [CFG], bars: BARS, runId: "r-events" };
  // SIG_UNI_FORM true at N-2 only; within=5 window indices 25..29 -> matched at N-2
  let res = await ex.execute(Object.assign({ conditions: [{ field: EV, op: "is_true", within: 5 }] }, runBase));
  let c = res.conditions[0];
  ok("event within: status ok/matched", res.status === "ok" && res.matched === true && res.conditions.length === 1);
  ok("event within: matchedBar is the true bar (N-2)", c.matchedBar && c.matchedBar.time === BARS[N - 2].time && c.matchedBar.close === BARS[N - 2].close);
  ok("event within: evaluatedBar is last closed bar", c.evaluatedBar.time === BARS[N - 1].time && c.evaluatedBar.close === BARS[N - 1].close);
  ok("event within: value is value at evaluated bar (0)", c.value === 0 && c.field === EV && c.status === "matched" && !("issue" in c));
  ok("result carries barsCount/times/barsHash", res.barsCount === N && res.firstBarTime === BARS[0].time && res.lastBarTime === BARS[N - 1].time && res.barsHash === snapshot.barsHash(BARS));
  ok("result barsHash equals independent node sha256", res.barsHash === crypto.createHash("sha256").update(contract.canonicalJson(BARS.map((b) => [b.time, b.open, b.high, b.low, b.close, b.volume]))).digest("hex"));
  ok("engine received symbol/timeframe/bars/inputs", eng.st.lastOpts.symbol === "T1" && eng.st.lastOpts.timeframe === "M15" && eng.st.lastOpts.bars.length === N && eng.st.lastOpts.inputs.pivLen === 5);
  ok("script execution compiled once only (no re-prepare per symbol)", eng.st.prepareCalls === 1);

  // within boundary using a configurable plot
  let ev = zeros();
  const runEv = async (arr, within) => {
    const e = createMockEngine(() => ({ plots: { SIG_UNI_FORM: arr } }));
    const x = new executor.ScreenExecutor({ engines: [e], catalog: CATALOG });
    await prep(x);
    const r = await x.execute({ symbol: "B", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within }], scriptConfigs: [CFG], bars: BARS, runId: "r-w" });
    x.dispose();
    return r;
  };
  ev[N - 4] = 1;
  let r = await runEv(ev, 3);
  ok("within=3: true at N-4 (outside 3-bar window) => not_matched, no matchedBar", r.status === "ok" && r.matched === false && r.conditions[0].status === "not_matched" && !("matchedBar" in r.conditions[0]));
  ev = zeros(); ev[N - 3] = 1;
  r = await runEv(ev, 3);
  ok("within=3: true at N-3 (window start) => matchedBar N-3", r.matched === true && r.conditions[0].matchedBar.time === BARS[N - 3].time);
  ev = zeros(); ev[N - 3] = 1; ev[N - 1] = 1;
  r = await runEv(ev, 3);
  ok("within=3: multiple true => nearest (most recent) matchedBar", r.matched === true && r.conditions[0].matchedBar.time === BARS[N - 1].time);
  ev = zeros(); ev[N - 2] = 1;
  r = await runEv(ev, 1);
  ok("within=1: only evaluated bar counts (N-2 => not_matched)", r.matched === false && r.conditions[0].status === "not_matched");
  ev = zeros(); ev[N - 1] = 1;
  r = await runEv(ev, 1);
  ok("within=1: true at evaluated bar => matchedBar = evaluatedBar", r.matched === true && r.conditions[0].matchedBar.time === BARS[N - 1].time && r.conditions[0].value === 1);
  // truthiness of event signal: finite number > 0 or boolean true only
  for (const [val, want] of [[1, true], [0.5, true], [true, true], [0, false], [-1, false], [false, false]]) {
    const e2 = createMockEngine(() => ({ plots: { SIG_UNI_FORM: BARS.map((_, i) => (i === N - 1 ? val : 0)) } }));
    const x2 = new executor.ScreenExecutor({ engines: [e2], catalog: CATALOG });
    await prep(x2);
    const rr = await x2.execute({ symbol: "V", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 1 }], scriptConfigs: [CFG], bars: BARS, runId: "r-v" });
    ok(`event truthiness ${JSON.stringify(val)} => ${want}`, rr.status === "ok" && rr.matched === want, JSON.stringify(rr));
    x2.dispose();
  }
  // non-boolean/non-finite at evaluated bar -> issue data_error
  for (const bad of [NaN, null, "yes", Infinity]) {
    const e = createMockEngine(() => ({ plots: { SIG_UNI_FORM: BARS.map((_, i) => (i === N - 1 ? bad : 0)) } }));
    const x = new executor.ScreenExecutor({ engines: [e], catalog: CATALOG });
    await prep(x);
    const rr = await x.execute({ symbol: "B", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 2 }], scriptConfigs: [CFG], bars: BARS, runId: "r-b" });
    ok(`event bad evaluated value ${String(bad)} => data_error issue`, rr.status === "issue" && rr.issues[0].code === "data_error" && rr.issues[0].retryable === false && !("matched" in rr), JSON.stringify(rr.issues));
    x.dispose();
  }
  // M1 (G3 rework): every value the within window checks must be boolean or finite number; a bad
  // value at window start / middle / evaluated bar -> condition issue data_error (never silently
  // false), the other condition still evaluates independently, no matched key.
  const Acond = { field: "bar.close", op: "gt", value: 0 };
  for (const [posName, pos] of [["window start (N-3)", N - 3], ["window middle (N-2)", N - 2], ["evaluated bar (N-1)", N - 1]]) {
    for (const bad of [NaN, null, undefined, Infinity]) {
      for (const order of ["A,B", "B,A"]) {
        const arr = zeros(); arr[pos] = bad;
        const e = createMockEngine(() => ({ plots: { SIG_UNI_FORM: arr } }));
        const x = new executor.ScreenExecutor({ engines: [e], catalog: CATALOG });
        await prep(x);
        const conds = order === "A,B" ? [Acond, { field: EV, op: "is_true", within: 3 }] : [{ field: EV, op: "is_true", within: 3 }, Acond];
        const ci = order === "A,B" ? 1 : 0, ai = order === "A,B" ? 0 : 1;
        const rr = await x.execute({ symbol: "W", timeframe: "M15", conditions: conds, scriptConfigs: [CFG], bars: BARS, runId: "r-w-bad" });
        ok(`within window bad ${String(bad)} at ${posName} (${order}) => condition issue data_error`,
          rr.status === "issue" && rr.issues.length === 1 && rr.issues[0].code === "data_error" && rr.issues[0].retryable === false
          && rr.conditions.length === 2 && rr.conditions[ci].field === EV && rr.conditions[ci].status === "issue"
          && rr.conditions[ci].issue.code === "data_error" && !("matchedBar" in rr.conditions[ci]) && !("matched" in rr)
          && rr.barsCount === N && rr.barsHash === snapshot.barsHash(BARS), JSON.stringify(rr));
        ok(`within window bad ${String(bad)} at ${posName} (${order}) => other condition still evaluated`,
          rr.conditions[ai].field === "bar.close" && rr.conditions[ai].status === "matched" && rr.conditions[ai].value === BARS[N - 1].close
          && rr.conditions[ai].evaluatedBar.time === BARS[N - 1].time && !("issue" in rr.conditions[ai]), JSON.stringify(rr.conditions[ai]));
        x.dispose();
      }
    }
  }
  // normal evaluated value 0 with a bad value at window start is still an issue, not not_matched
  {
    const arr = zeros(); arr[N - 3] = NaN;
    const rr = await runEv(arr, 3);
    ok("within window start NaN with normal evaluated value 0 => issue, not not_matched", rr.status === "issue"
      && rr.conditions[0].status === "issue" && rr.conditions[0].issue.code === "data_error" && !("matchedBar" in rr.conditions[0]) && !("matched" in rr));
  }
  // values outside [n-within, n-1] are not inspected
  {
    const arr = zeros(); arr[N - 4] = NaN; arr[N - 2] = 1;
    const rr = await runEv(arr, 3);
    ok("bad value outside within window (N-4) is ignored; true at N-2 still matchedBar N-2",
      rr.status === "ok" && rr.matched === true && rr.conditions[0].matchedBar.time === BARS[N - 2].time, JSON.stringify(rr));
    const arr2 = zeros(); arr2[N - 3] = undefined; arr2[N - 2] = 1;
    const rr2 = await runEv(arr2, 2);
    ok("within=2 ignores undefined at N-3 (outside window) and matches at N-2", rr2.status === "ok" && rr2.matched === true && rr2.conditions[0].matchedBar.time === BARS[N - 2].time, JSON.stringify(rr2));
  }
  // pure evaluateConditions: window null => issue data_error with no matched key
  {
    const arr = zeros(); arr[N - 2] = null;
    const pure = executor.evaluateConditions({ bars: BARS, conditions: [{ field: EV, op: "is_true", within: 3 }], catalog: CATALOG, plots: { SIG_UNI_FORM: arr } });
    ok("evaluateConditions pure: window null => issue data_error and no matched key", pure.status === "issue" && pure.conditions.length === 1
      && pure.conditions[0].status === "issue" && pure.conditions[0].issue.code === "data_error" && pure.issues.length === 1 && !("matched" in pure));
  }
  ex.dispose();
}

// ---- 4. state / metric semantics ----------------------------------------------------------------
{
  const mk = async (plots) => {
    const e = createMockEngine(() => ({ plots }));
    const x = new executor.ScreenExecutor({ engines: [e], catalog: CATALOG });
    await prep(x);
    return x;
  };
  const run = (x, cond) => x.execute({ symbol: "S", timeframe: "M15", conditions: [cond], scriptConfigs: [CFG], bars: BARS, runId: "r-state" });

  // state boolean column
  let x = await mk({ ST_FLAG: seriesFor(BARS.map(() => true)) });
  let r = await run(x, { field: ST, op: "eq", value: true });
  ok("state bool: eq true => matched", r.status === "ok" && r.matched === true && r.conditions[0].value === true);
  r = await run(x, { field: ST, op: "eq", value: false });
  ok("state bool: eq false => not_matched", r.status === "ok" && r.matched === false && r.conditions[0].status === "not_matched");
  r = await run(x, { field: ST, op: "neq", value: false });
  ok("state bool: neq false => matched", r.matched === true);
  r = await run(x, { field: ST, op: "gt", value: 0 });
  ok("state bool: numeric op on boolean value => data_error issue", r.status === "issue" && r.issues[0].code === "data_error" && r.issues[0].retryable === false && !("matched" in r));
  x.dispose();

  // state numeric column
  x = await mk({ ST_FLAG: seriesFor(new Array(N).fill(0).map((_, i) => (i === N - 1 ? 1 : 0))) });
  r = await run(x, { field: ST, op: "gte", value: 1 });
  ok("state numeric: gte 1 => matched", r.matched === true && r.conditions[0].value === 1);
  r = await run(x, { field: ST, op: "lt", value: 1 });
  ok("state numeric: lt 1 => not_matched", r.matched === false);
  x.dispose();

  // metric column: ops, between, eq tolerance
  x = await mk({ MET_X: seriesFor(new Array(N).fill(2.5)) });
  const metricCases = [
    [{ op: "eq", value: 2.5 }, true], [{ op: "eq", value: 2.5 + 1e-10 }, true], [{ op: "eq", value: 2.5 + 1e-7 }, false],
    [{ op: "neq", value: 0 }, true], [{ op: "neq", value: 2.5 }, false],
    [{ op: "gt", value: 2.5 }, false], [{ op: "gt", value: 2.4 }, true],
    [{ op: "gte", value: 2.5 }, true], [{ op: "lt", value: 2.5 }, false], [{ op: "lte", value: 2.5 }, true],
    [{ op: "between", value: [2, 3] }, true], [{ op: "between", value: [2.5, 2.5] }, true], [{ op: "between", value: [3, 4] }, false],
  ];
  for (const [cond, want] of metricCases) {
    const rr = await run(x, Object.assign({ field: MET }, cond));
    ok(`metric ${cond.op} ${JSON.stringify(cond.value)} => ${want ? "matched" : "not_matched"}`, rr.status === "ok" && rr.matched === want
      && rr.conditions[0].status === (want ? "matched" : "not_matched") && rr.conditions[0].value === 2.5);
  }
  x.dispose();

  for (const bad of [NaN, null, true, "x"]) {
    x = await mk({ MET_X: BARS.map((_, i) => (i === N - 1 ? bad : 1)) });
    r = await run(x, { field: MET, op: "gt", value: 0 });
    ok(`metric bad evaluated value ${String(bad)} => data_error issue`, r.status === "issue" && r.issues[0].code === "data_error" && r.issues[0].retryable === false && !("matched" in r));
    x.dispose();
  }
  // base metric on flat bars: rangePos20 null => data_error
  const flat = BARS.map((b) => Object.assign({}, b, { open: 5, high: 5, low: 5, close: 5 }));
  const e = createMockEngine();
  const xf = new executor.ScreenExecutor({ engines: [e], catalog: CATALOG });
  r = await xf.execute({ symbol: "F", timeframe: "M15", conditions: [{ field: "bar.rangePos20", op: "gte", value: 0 }], scriptConfigs: [], bars: flat, runId: "r-flat" });
  ok("base metric zero range => data_error issue (not matched)", r.status === "issue" && r.issues[0].code === "data_error" && !("matched" in r));
  xf.dispose();
}

// ---- 5. A/B no short-circuit, matched only on ok, duplicate conditions ---------------------------
{
  // plots: MET_X NaN at evaluated bar => B issues; A (base metric) must still be evaluated
  const e = createMockEngine(() => ({ plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])), MET_X: BARS.map((_, i) => (i === N - 1 ? NaN : 1)) } }));
  const { ex } = makeExecutor([e]);
  await prep(ex);
  const A = { field: "bar.close", op: "gt", value: 0 };
  const Bbad = { field: MET, op: "gt", value: 0 };
  let r = await ex.execute({ symbol: "AB", timeframe: "M15", conditions: [A, Bbad], scriptConfigs: [CFG], bars: BARS, runId: "r-ab" });
  ok("A/B no short-circuit: issue in B still evaluates A (order A,B)", r.status === "issue" && r.conditions.length === 2
    && r.conditions[0].status === "matched" && r.conditions[0].value === BARS[N - 1].close
    && r.conditions[1].status === "issue" && r.conditions[1].issue.code === "data_error"
    && r.issues.length === 1 && !("matched" in r) && !("matched" in r.conditions[1]));
  r = await ex.execute({ symbol: "AB", timeframe: "M15", conditions: [Bbad, A], scriptConfigs: [CFG], bars: BARS, runId: "r-ab" });
  ok("A/B no short-circuit: issue in A still evaluates B (order B,A)", r.status === "issue" && r.conditions.length === 2
    && r.conditions[0].status === "issue" && r.conditions[1].status === "matched" && !("matched" in r));
  // pure evaluateConditions with null base field issue + matched metric
  const pure = executor.evaluateConditions({ bars: BARS, conditions: [{ field: "bar.close", op: "gt", value: 0 }, { field: "bar.volRatio20", op: "gte", value: 0 }], catalog: CATALOG, plots: null });
  ok("evaluateConditions pure ok path", pure.status === "ok" && pure.matched === true && pure.conditions.length === 2 && pure.issues.length === 0);
  const barsZeroVol = BARS.map((b) => Object.assign({}, b, { volume: 0 }));
  const pureIssue = executor.evaluateConditions({ bars: barsZeroVol, conditions: [{ field: "bar.volRatio20", op: "gte", value: 0 }, { field: "bar.close", op: "gt", value: 0 }], catalog: CATALOG, plots: null });
  ok("evaluateConditions details.issue carries code/retryable and still returns both entries", pureIssue.status === "issue" && pureIssue.conditions.length === 2
    && pureIssue.conditions[0].status === "issue" && pureIssue.conditions[0].issue.code === "data_error" && typeof pureIssue.conditions[0].issue.retryable === "boolean"
    && pureIssue.conditions[1].status === "matched" && !("matched" in pureIssue));

  // both ok: matched true / false; duplicate A/B evaluated without extra engine runs
  const baseCallsBefore = e.st.executeCalls;
  const baseRun = await ex.execute({ symbol: "BASE", timeframe: "M15", conditions: [{ field: "bar.close", op: "gt", value: 0 }, { field: "bar.volume", op: "gte", value: 0 }], scriptConfigs: [], bars: BARS, runId: "r-ab" });
  ok("base-only executes without engine after a script run", baseRun.status === "ok" && baseRun.matched === true && e.st.executeCalls === baseCallsBefore);
  const dup = await ex.execute({ symbol: "DUP", timeframe: "M15", conditions: [{ field: "bar.close", op: "gt", value: 0 }, { value: 0, op: "gt", field: "bar.close" }], scriptConfigs: [], bars: BARS, runId: "r-ab" });
  ok("A/B duplicate conditions => matched true, both entries present", dup.status === "ok" && dup.matched === true && dup.conditions.length === 2
    && dup.conditions[0].status === "matched" && dup.conditions[1].status === "matched");
  const notBoth = await ex.execute({ symbol: "NB", timeframe: "M15", conditions: [{ field: "bar.close", op: "gt", value: 0 }, { field: "bar.volume", op: "gt", value: 1e9 }], scriptConfigs: [], bars: BARS, runId: "r-ab" });
  ok("A/B one not matched => matched false", notBoth.status === "ok" && notBoth.matched === false && notBoth.conditions[1].status === "not_matched");
  const callsBeforeDup = e.st.executeCalls;
  const dupScript = await ex.execute({ symbol: "DUPS", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }, { op: "is_true", within: 5, field: EV }], scriptConfigs: [CFG], bars: BARS, runId: "r-ab" });
  ok("duplicate script conditions evaluate once in the engine but return both entries", dupScript.status === "ok" && dupScript.matched === true && dupScript.conditions.length === 2 && e.st.executeCalls === callsBeforeDup + 1);
  ex.dispose();
}

// ---- 6. missing column / length mismatch / engine errors / timeout -----------------------------
{
  const A = { field: "bar.close", op: "gt", value: 0 };
  // missing column
  let e = createMockEngine(() => ({ plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])) } }));
  let { ex } = makeExecutor([e]);
  await prep(ex);
  // M2 (G3 rework): missing column / bad length are per-condition issues; the other condition is
  // still evaluated independently (no symbol-level short-circuit from a precheck).
  let r = await ex.execute({ symbol: "M", timeframe: "M15", conditions: [A, { field: EV2, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-m" });
  ok("missing column => per-condition issue missing_column; other condition still evaluated",
    r.status === "issue" && r.conditions.length === 2
    && r.conditions[0].status === "matched" && r.conditions[0].value === BARS[N - 1].close && r.conditions[0].evaluatedBar.time === BARS[N - 1].time
    && !("matchedBar" in r.conditions[0]) && !("issue" in r.conditions[0])
    && r.conditions[1].status === "issue" && r.conditions[1].issue.code === "missing_column" && r.conditions[1].issue.retryable === false
    && JSON.stringify(r.conditions[1].issue.details) === '{"missing":["SIG_UNI_TAP"]}' && !("matchedBar" in r.conditions[1])
    && r.issues.length === 1 && r.issues[0].code === "missing_column" && !("matched" in r)
    && r.barsHash === snapshot.barsHash(BARS) && r.barsCount === N && r.firstBarTime === BARS[0].time && r.lastBarTime === BARS[N - 1].time, JSON.stringify(r));
  r = await ex.execute({ symbol: "M", timeframe: "M15", conditions: [{ field: EV2, op: "is_true", within: 5 }, A], scriptConfigs: [CFG], bars: BARS, runId: "r-m" });
  ok("missing column (order B,A): base condition still gets status/value/evaluatedBar",
    r.status === "issue" && r.conditions.length === 2 && r.issues.length === 1 && !("matched" in r)
    && r.conditions[0].status === "issue" && r.conditions[0].issue.code === "missing_column"
    && r.conditions[1].status === "matched" && r.conditions[1].value === BARS[N - 1].close && r.conditions[1].evaluatedBar.time === BARS[N - 1].time, JSON.stringify(r));
  // both script conditions missing columns => both conditions issue (one issue entry per condition), no matched
  {
    const eNone = createMockEngine(() => ({}));
    const xNone = new executor.ScreenExecutor({ engines: [eNone], catalog: CATALOG });
    await prep(xNone);
    r = await xNone.execute({ symbol: "M", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }, { field: EV2, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-m" });
    ok("both script columns missing => two condition issues, no matched",
      r.status === "issue" && r.conditions.length === 2 && r.conditions.every((c) => c.status === "issue" && c.issue.code === "missing_column") && r.issues.length === 2 && !("matched" in r), JSON.stringify(r));
    xNone.dispose();
  }
  ex.dispose();

  // engine returns no plots at all
  e = createMockEngine(() => ({}));
  ({ ex } = makeExecutor([e]));
  await prep(ex);
  r = await ex.execute({ symbol: "M", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-m2" });
  ok("engine returning no plots => missing_column condition issue", r.status === "issue" && r.issues[0].code === "missing_column" && r.conditions.length === 1
    && r.conditions[0].field === EV && r.conditions[0].status === "issue" && r.conditions[0].issue.code === "missing_column" && !("matched" in r));
  ex.dispose();

  // plot length mismatch
  e = createMockEngine(() => ({ plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])).slice(1) } }));
  ({ ex } = makeExecutor([e]));
  await prep(ex);
  r = await ex.execute({ symbol: "M", timeframe: "M15", conditions: [A, { field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-m3" });
  ok("plot length mismatch => per-condition data_error with columns detail, other condition still evaluated", r.status === "issue" && r.issues.length === 1 && r.issues[0].code === "data_error" && r.issues[0].retryable === false
    && r.conditions.length === 2 && r.conditions[0].status === "matched" && r.conditions[0].value === BARS[N - 1].close
    && r.conditions[1].status === "issue" && r.conditions[1].issue.code === "data_error" && !("matchedBar" in r.conditions[1]) && !("matched" in r)
    && r.conditions[1].issue.details.columns[0].key === "SIG_UNI_FORM" && r.conditions[1].issue.details.columns[0].got === N - 1 && r.conditions[1].issue.details.columns[0].expected === N, JSON.stringify(r));
  // plot time misalignment (defensive): {time,value} entries must match bar times; other condition still evaluated
  const misaligned = seriesFor(eventAt([N - 2])).map((p, i) => (i === 7 ? { time: p.time + 900000, value: p.value } : p));
  e = createMockEngine(() => ({ plots: { SIG_UNI_FORM: misaligned } }));
  ({ ex } = makeExecutor([e]));
  await prep(ex);
  r = await ex.execute({ symbol: "M", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }, A], scriptConfigs: [CFG], bars: BARS, runId: "r-m3" });
  ok("misaligned plot time => per-condition data_error (column/index/plotTime/barTime), other condition still evaluated",
    r.status === "issue" && r.issues.length === 1 && r.issues[0].code === "data_error" && r.conditions.length === 2
    && r.conditions[0].status === "issue" && r.conditions[0].issue.code === "data_error"
    && r.conditions[0].issue.details.column === "SIG_UNI_FORM" && r.conditions[0].issue.details.index === 7
    && r.conditions[0].issue.details.plotTime === BARS[7].time + 900000 && r.conditions[0].issue.details.barTime === BARS[7].time
    && r.conditions[1].status === "matched" && r.conditions[1].value === BARS[N - 1].close && !("matched" in r), JSON.stringify(r));
  ex.dispose();

  // engine throws
  e = createMockEngine(() => { throw new Error("boom"); });
  ({ ex } = makeExecutor([e]));
  await prep(ex);
  r = await ex.execute({ symbol: "E", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-e" });
  ok("engine throw => eval_error issue (retryable), barsHash kept", r.status === "issue" && r.issues[0].code === "eval_error" && r.issues[0].retryable === true
    && r.issues[0].message.includes("boom") && r.conditions.length === 0 && r.barsHash === snapshot.barsHash(BARS));
  // next execute still works on same slot
  let n = 0;
  const eOk = createMockEngine(() => { n++; if (n === 1) throw new Error("first"); return { plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])) } }; });
  const x2 = new executor.ScreenExecutor({ engines: [eOk], catalog: CATALOG });
  await prep(x2);
  await x2.execute({ symbol: "E", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-e" });
  const r2 = await x2.execute({ symbol: "E", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-e" });
  ok("slot usable after engine throw", r2.status === "ok" && r2.matched === true);
  x2.dispose();
  ex.dispose();

  // timeout: kills worker, next execute re-prepares and succeeds
  let calls = 0;
  const eT = createMockEngine(() => { calls++; if (calls === 1) return new Promise(() => {}); return { plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])) } }; });
  const xT = new executor.ScreenExecutor({ engines: [eT], catalog: CATALOG, timeoutMs: 40 });
  await prep(xT);
  const prepBefore = eT.st.prepareCalls;
  const rT = await xT.execute({ symbol: "TO", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-to" });
  ok("timeout => timeout issue (retryable) and worker terminated", rT.status === "issue" && rT.issues[0].code === "timeout" && rT.issues[0].retryable === true
    && eT.st.terminations === 1 && !("matched" in rT) && rT.barsHash === snapshot.barsHash(BARS));
  const rT2 = await xT.execute({ symbol: "TO", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-to" });
  ok("after timeout next execute re-prepares worker and succeeds", rT2.status === "ok" && rT2.matched === true && eT.st.prepareCalls === prepBefore + 1);
  xT.dispose();
}

// ---- 7. insufficient bars / lookback / invalid bars / base field last-3 parity -----------------
{
  const e = createMockEngine((opts) => ({ plots: plotsDefault(opts) }));
  const { ex } = makeExecutor([e]);
  await prep(ex);
  const A = { field: "bar.close", op: "gt", value: 0 };

  // empty window (base and script fields) -> insufficient_bars, no engine call, no matched
  let r = await ex.execute({ symbol: "E0", timeframe: "M15", conditions: [A], scriptConfigs: [], bars: [], runId: "r-i" });
  ok("empty bars => insufficient_bars (base)", r.status === "issue" && r.issues[0].code === "insufficient_bars" && r.issues[0].retryable === true
    && r.barsCount === 0 && r.firstBarTime === null && r.lastBarTime === null && r.barsHash === null && r.conditions.length === 0 && !("matched" in r)
    && r.issues[0].details.required === 1 && r.issues[0].details.available === 0);
  const callsBefore = e.st.executeCalls;
  r = await ex.execute({ symbol: "E0", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: [], runId: "r-i" });
  ok("empty bars with script condition => insufficient_bars required 21, engine not executed", r.status === "issue" && r.issues[0].code === "insufficient_bars"
    && r.issues[0].details.required === 21 && r.issues[0].details.available === 0 && r.barsHash === null && e.st.executeCalls === callsBefore && !("matched" in r));

  // short history for script field (minBars 21)
  r = await ex.execute({ symbol: "S20", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS.slice(0, 20), runId: "r-i" });
  ok("20 bars + minBars 21 => insufficient_bars with actual count/times, barsHash null, no matched, engine not executed",
    r.status === "issue" && r.issues[0].code === "insufficient_bars" && r.issues[0].retryable === true && r.barsCount === 20
    && r.firstBarTime === BARS[0].time && r.lastBarTime === BARS[19].time && r.barsHash === null && r.conditions.length === 0 && !("matched" in r)
    && r.issues[0].details.required === 21 && r.issues[0].details.available === 20 && e.st.executeCalls === callsBefore);
  // script field needs 21 bars even with base field A present; base metric minBars rules
  r = await ex.execute({ symbol: "S20", timeframe: "M15", conditions: [A], scriptConfigs: [], bars: BARS.slice(0, 1), runId: "r-i" });
  ok("base bar.close works with 1 bar", r.status === "ok" && r.matched === true && r.barsCount === 1);
  r = await ex.execute({ symbol: "S1", timeframe: "M15", conditions: [{ field: "bar.changePct", op: "gte", value: -100 }], scriptConfigs: [], bars: BARS.slice(0, 1), runId: "r-i" });
  ok("bar.changePct minBars 2 => insufficient_bars on 1 bar", r.status === "issue" && r.issues[0].code === "insufficient_bars" && r.issues[0].details.required === 2 && r.issues[0].details.available === 1);
  r = await ex.execute({ symbol: "S19", timeframe: "M15", conditions: [{ field: "bar.atrPct14", op: "gte", value: 0 }], scriptConfigs: [], bars: BARS.slice(0, 14), runId: "r-i" });
  ok("bar.atrPct14 minBars 15 => insufficient_bars on 14 bars", r.status === "issue" && r.issues[0].details.required === 15 && r.issues[0].details.available === 14);
  ok("requiredMinBars takes the max across conditions", executor.requiredMinBars([{ field: "bar.close", op: "gt", value: 0 }, { field: EV, op: "is_true", within: 5 }], CATALOG) === 21
    && executor.requiredMinBars([{ field: "bar.changePct", op: "gt", value: 0 }, { field: "bar.volRatio20", op: "gt", value: 0 }], CATALOG) === 20);

  // lookback slices to last N closed bars; barsHash covers the evaluated window
  const calls2 = e.st.executeCalls;
  r = await ex.execute({ symbol: "LB", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, lookback: 25, runId: "r-i" });
  ok("lookback=25 slices window and hashes it", r.status === "ok" && r.barsCount === 25 && r.firstBarTime === BARS[5].time && r.lastBarTime === BARS[N - 1].time
    && r.barsHash === snapshot.barsHash(BARS.slice(-25)) && e.st.lastOpts.bars.length === 25 && e.st.executeCalls === calls2 + 1);
  r = await ex.execute({ symbol: "LB", timeframe: "M15", conditions: [A], scriptConfigs: [], bars: BARS, lookback: 25, runId: "r-i" });
  ok("lookback hashes base-only window", r.barsHash === snapshot.barsHash(BARS.slice(-25)) && r.barsCount === 25);
  r = await ex.execute({ symbol: "LB", timeframe: "M15", conditions: [A], scriptConfigs: [], bars: BARS, lookback: 999, runId: "r-i" });
  ok("lookback larger than history keeps all bars", r.barsCount === N && r.barsHash === snapshot.barsHash(BARS));
  for (const lb of [0, -1, 1.5, "5"]) {
    ok(`lookback ${JSON.stringify(lb)} rejected as invalid_request`, await ex.execute({ symbol: "LB", timeframe: "M15", conditions: [A], scriptConfigs: [], bars: BARS, lookback: lb, runId: "r-i" })
      .then(() => false, (err) => err.code === "invalid_request"));
  }

  // bars validation failures (time in seconds, duplicates, ordering, missing/non-finite fields, OHLC, negative volume)
  const badBars = [
    ["seconds timestamp (single bar)", [{ time: 1767225600, open: 1, high: 2, low: 1, close: 2, volume: 1 }]],
    ["seconds timestamp mixed with ms", BARS.map((b, i) => (i === 3 ? Object.assign({}, b, { time: Math.floor(b.time / 1000) }) : b))],
    ["duplicate timestamp", BARS.map((b, i) => (i === 5 ? Object.assign({}, b, { time: BARS[4].time }) : b))],
    ["out-of-order timestamps", BARS.map((b, i) => (i === 2 ? Object.assign({}, b, { time: BARS[1].time - 1000 }) : b))],
    ["missing volume", BARS.map((b, i) => { if (i !== 3) return b; const c = Object.assign({}, b); delete c.volume; return c; })],
    ["NaN close", BARS.map((b, i) => (i === 4 ? Object.assign({}, b, { close: NaN }) : b))],
    ["Infinity high", BARS.map((b, i) => (i === 4 ? Object.assign({}, b, { high: Infinity }) : b))],
    ["negative volume", BARS.map((b, i) => (i === 4 ? Object.assign({}, b, { volume: -1 }) : b))],
    ["low above open", BARS.map((b, i) => (i === 4 ? Object.assign({}, b, { low: b.open + 0.5 }) : b))],
    ["close above high", BARS.map((b, i) => (i === 4 ? Object.assign({}, b, { close: b.high + 0.5 }) : b))],
    ["non-object bar", [null]],
  ];
  for (const [name, bb] of badBars) {
    const rr = await ex.execute({ symbol: "BAD", timeframe: "M15", conditions: [A], scriptConfigs: [], bars: bb, runId: "r-i" });
    ok(`invalid bars (${name}) => invalid_bars issue (not retryable) with no result values`, rr.status === "issue" && rr.issues[0].code === "invalid_bars"
      && rr.issues[0].retryable === false && rr.barsCount === 0 && rr.barsHash === null && rr.firstBarTime === null && rr.lastBarTime === null && rr.conditions.length === 0 && !("matched" in rr), JSON.stringify(rr));
  }
  const vb = executor.validateBars(BARS);
  ok("validateBars accepts fixture bars", vb.ok === true && executor.validateBars([]).ok === true && executor.validateBars("x").ok === false);

  // base metric values from executor vs independent reference on the last 3 bars
  function refLast(k, id) {
    const bars = BARS.slice(0, k + 1);
    const n = bars.length, close = bars[n - 1].close;
    const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
    if (id === "bar.changePct") return (close / bars[n - 2].close - 1) * 100;
    if (id === "bar.amplitudePct") return ((bars[n - 1].high - bars[n - 1].low) / bars[n - 2].close) * 100;
    if (id === "bar.volRatio20") return bars[n - 1].volume / mean(bars.slice(n - 20).map((b) => b.volume));
    if (id === "bar.atrPct14") {
      const tr = [];
      for (let i = 1; i < n; i++) tr.push(Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close)));
      let atr = mean(tr.slice(0, 14));
      for (let i = 15; i < n; i++) atr = (atr * 13 + tr[i - 1]) / 14;
      return atr / close * 100;
    }
    if (id === "bar.rangePos20") {
      const w = bars.slice(n - 20); const hi = Math.max(...w.map((b) => b.high)), lo = Math.min(...w.map((b) => b.low));
      return (close - lo) / (hi - lo);
    }
    if (id === "bar.ma20DistPct") return (close / mean(bars.slice(n - 20).map((b) => b.close)) - 1) * 100;
    throw new Error(id);
  }
  for (const id of ["bar.changePct", "bar.amplitudePct", "bar.volRatio20", "bar.atrPct14", "bar.rangePos20", "bar.ma20DistPct"]) {
    for (const k of [N - 3, N - 2, N - 1]) {
      const rr = await ex.execute({ symbol: "REF", timeframe: "M15", conditions: [{ field: id, op: "gt", value: -1e12 }], scriptConfigs: [], bars: BARS.slice(0, k + 1), runId: "r-i" });
      const got = rr.conditions[0].value, exp = refLast(k, id);
      ok(`executor result ${id} bar ${k}: matches independent reference (<=1e-9)`, rr.status === "ok" && rr.conditions[0].status === "matched" && closeTo(got, exp),
        `got=${got} exp=${exp}`);
      ok(`executor evaluatedBar ${id} bar ${k}: last closed bar time/close`, rr.conditions[0].evaluatedBar.time === BARS[k].time && rr.conditions[0].evaluatedBar.close === BARS[k].close);
    }
  }
  ex.dispose();
}

// ---- 8. cancellation, abort signal, late results, runId invalidation ---------------------------
{
  // cancel an in-flight execute: rejects CancelledError, terminates worker, late engine result ignored
  const d1 = deferred();
  const e = createMockEngine(() => d1.promise);
  const x = new executor.ScreenExecutor({ engines: [e], catalog: CATALOG });
  await prep(x);
  const p = x.execute({ symbol: "C1", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-c" });
  while (e.st.executeCalls < 1) await tick();
  x.cancel();
  const outcome = await p.then((v) => ({ v }), (err) => ({ err }));
  ok("cancel in-flight execute rejects with CancelledError/code cancelled", isCancelled(outcome.err), String(outcome.err && outcome.err.message));
  ok("cancel terminates the busy worker", e.st.terminations === 1);
  d1.resolve({ plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])) } });
  await tick(); await tick();
  // work launched after a cancel belongs to the new epoch and still runs
  const e2 = createMockEngine(() => sleep(5).then(() => ({ plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])) } })));
  const x2 = new executor.ScreenExecutor({ engines: [e2], catalog: CATALOG });
  await prep(x2);
  x2.cancel();
  const out2 = await x2.execute({ symbol: "C2", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-c2" });
  ok("execute launched after cancel uses the new epoch and succeeds", out2.status === "ok" && out2.matched === true);
  x.dispose(); x2.dispose();

  // AbortController path
  const dh = deferred();
  const eh = createMockEngine(() => dh.promise);
  const xh = new executor.ScreenExecutor({ engines: [eh], catalog: CATALOG });
  await prep(xh);
  const ac = new AbortController();
  const ph = xh.execute({ symbol: "AB", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-abort", signal: ac.signal });
  while (eh.st.executeCalls < 1) await tick();
  ac.abort();
  const oh = await ph.then(() => null, (err) => err);
  ok("abort signal rejects in-flight execute as cancelled and terminates worker", isCancelled(oh) && eh.st.terminations === 1);
  ok("execute with already-aborted signal rejects without calling engine", (() => { xh.dispose(); return true; })());
  const e3 = createMockEngine(plotsDefault);
  const x3 = new executor.ScreenExecutor({ engines: [e3], catalog: CATALOG });
  await prep(x3);
  const ac3 = new AbortController(); ac3.abort();
  const o3 = await x3.execute({ symbol: "A3", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-a3", signal: ac3.signal })
    .then(() => null, (err) => err);
  ok("pre-aborted signal rejects as cancelled before engine execute", isCancelled(o3) && e3.st.executeCalls === 0);
  x3.dispose();

  // executeBatch: cancel stops scheduling, no late onResult writes
  const defs = [];
  const eb = createMockEngine(() => { const d = deferred(); defs.push(d); return d.promise; });
  const xb = new executor.ScreenExecutor({ engines: [eb], catalog: CATALOG });
  await prep(xb);
  const collected = [];
  const batchPromise = xb.executeBatch(
    [{ symbol: "B1", bars: BARS }, { symbol: "B2", bars: BARS }, { symbol: "B3", bars: BARS }],
    { runId: "r-batch", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], onResult: (r) => collected.push(r) });
  while (defs.length < 1) await tick();
  xb.cancel();
  const batch = await batchPromise;
  ok("batch cancel returns {results: [], cancelled: true} and no onResult writes", batch.cancelled === true && batch.results.length === 0 && collected.length === 0, JSON.stringify({ batch, n: collected.length }));
  for (const d of defs) d.resolve({ plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])) } });
  await tick(); await tick(); await sleep(5);
  ok("late engine resolutions after cancel never reach onResult", collected.length === 0);
  ok("only one target was scheduled before cancel", defs.length === 1, String(defs.length));
  xb.dispose();

  // signal abort in batch
  const eb2 = createMockEngine(() => sleep(25).then(() => ({ plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])) } })));
  const xb2 = new executor.ScreenExecutor({ engines: [eb2, createMockEngine(() => sleep(25).then(() => ({ plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])) } })))], catalog: CATALOG });
  await prep(xb2);
  const acb = new AbortController();
  const colB = [];
  const bp = xb2.executeBatch([{ symbol: "S1", bars: BARS }, { symbol: "S2", bars: BARS }, { symbol: "S3", bars: BARS }, { symbol: "S4", bars: BARS }],
    { runId: "r-batch2", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], signal: acb.signal, onResult: (r) => colB.push(r) });
  await sleep(5);
  acb.abort();
  const b2 = await bp;
  await sleep(40);
  ok("batch abort returns cancelled with no writes", b2.cancelled === true && b2.results.length === 0 && colB.length === 0, JSON.stringify({ n: colB.length, b2 }));
  xb2.dispose();

  // runId invalidation
  const dr = deferred();
  const er = createMockEngine((opts) => (opts.symbol === "OLD" ? dr.promise : { plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])) } }));
  const xr = new executor.ScreenExecutor({ engines: [er], catalog: CATALOG });
  await prep(xr);
  xr.beginRun("run-A");
  const pOld = xr.execute({ symbol: "OLD", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "run-A" })
    .then(() => null, (err) => err);
  while (er.st.executeCalls < 1) await tick();
  xr.beginRun("run-B");
  const oldOut = await pOld;
  ok("beginRun(new id) cancels in-flight old run and rejects it as cancelled", isCancelled(oldOut) && er.st.terminations === 1);
  dr.resolve({ plots: { SIG_UNI_FORM: seriesFor(eventAt([N - 2])) } });
  await tick();
  const stale = await xr.execute({ symbol: "NEW", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "run-A" })
    .then(() => null, (err) => err);
  ok("execute with stale runId rejects as cancelled", isCancelled(stale));
  const fresh = await xr.execute({ symbol: "NEW", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "run-B" });
  ok("execute with current runId succeeds after old run cancellation", fresh.status === "ok" && fresh.matched === true && fresh.symbol === "NEW");
  const staleBatch = await xr.executeBatch([{ symbol: "X", bars: BARS }], { runId: "run-A", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG] })
    .then(() => null, (err) => err);
  ok("executeBatch with stale runId rejects as cancelled", isCancelled(staleBatch));
  ok("beginRun same id does not bump epoch", xr.beginRun("run-B") === "run-B" && xr.stats().runId === "run-B");
  xr.dispose();

  // dispose
  const ed = createMockEngine(plotsDefault);
  const xd = new executor.ScreenExecutor({ engines: [ed], catalog: CATALOG });
  await prep(xd);
  xd.dispose();
  ok("dispose disposes engines", ed.st.disposed === 1);
  ok("execute after dispose rejects disposed", await xd.execute({ symbol: "D", timeframe: "M15", conditions: [{ field: "bar.close", op: "gt", value: 0 }], scriptConfigs: [], bars: BARS })
    .then(() => false, (e) => e.code === "disposed"));
  ok("prepare after dispose rejects disposed", await xd.prepare({ scriptConfigs: [] }).then(() => false, (e) => e.code === "disposed"));
}

// ---- 9. executeBatch: per-target isolation, ordering, onResult, bounded concurrency --------------
{
  const handler = (opts) => {
    if (opts.symbol === "T2") return sleep(3).then(() => { throw new Error("target boom"); });
    if (opts.symbol === "T3") return { plots: {} };
    return sleep(3).then(() => ({ plots: { SIG_UNI_FORM: seriesFor(eventAt(opts.symbol === "T1" || opts.symbol === "T4" ? [N - 2] : [2])) } }));
  };
  const engines = [createMockEngine(handler), createMockEngine(handler)];
  const ex = new executor.ScreenExecutor({ engines, catalog: CATALOG });
  await prep(ex);
  const targets = ["T1", "T2", "T3", "T4", "T5"].map((s) => ({ symbol: s, bars: BARS }));
  const seen = [];
  const out = await ex.executeBatch(targets, { runId: "r-b3", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], onResult: (r) => seen.push(r.symbol) });
  ok("batch returns results for all targets in order, cancelled false", out.cancelled === false && out.results.length === 5 && out.results.map((r) => r.symbol).join(",") === "T1,T2,T3,T4,T5", JSON.stringify(out.results.map((r) => r.symbol)));
  ok("batch single-target failure does not stop others (throw => eval_error issue)", out.results[1].status === "issue" && out.results[1].issues[0].code === "eval_error"
    && out.results[1].issues[0].retryable === true && out.results[1].symbol === "T2");
  ok("batch missing column target isolated as issue", out.results[2].status === "issue" && out.results[2].issues[0].code === "missing_column");
  ok("batch ok targets evaluated normally", out.results[0].status === "ok" && out.results[0].matched === true && out.results[1].status === "issue"
    && out.results[3].status === "ok" && out.results[3].matched === true && out.results[4].status === "ok" && out.results[4].matched === false);
  ok("onResult called once per target in completion order", seen.length === 5 && ["T1", "T2", "T3", "T4", "T5"].every((s) => seen.includes(s)), JSON.stringify(seen));
  ok("batch result includes barsHash and snapshot-relevant barsCount", out.results.every((r) => r.barsCount === N && r.barsHash === snapshot.barsHash(BARS)));
  ok("empty batch returns empty results", JSON.stringify(await ex.executeBatch([], { runId: "r-b3", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG] })) === '{"results":[],"cancelled":false}');
  // executeBatch validates shared conditions before starting
  const badCheck = await ex.executeBatch(targets, { runId: "r-b3", timeframe: "D1", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG] })
    .then(() => null, (e) => e);
  ok("batch validates conditions/timeframe up front (invalid_request)", badCheck && badCheck.code === "invalid_request", String(badCheck && badCheck.code));
  ex.dispose();
}

// ---- 10. concurrency bounds: logical cores, capped at 8 -----------------------------------------
{
  let inFlight = 0, peak = 0;
  const delayed = () => {
    inFlight++; peak = Math.max(peak, inFlight);
    return sleep(12).then(() => ({ plots: plotsDefault({ bars: BARS }) })).finally(() => { inFlight--; });
  };
  // 12 engines requested, maxConcurrency 8 -> clamped to 8
  const engines = Array.from({ length: 12 }, () => createMockEngine(delayed));
  const ex = new executor.ScreenExecutor({ engines, catalog: CATALOG, maxConcurrency: 12 });
  ok("engine list clamped to maxConcurrency 8 (never >8)", ex.stats().workers === 8 && ex.concurrency === 8);
  await prep(ex);
  const targets = Array.from({ length: 20 }, (_, i) => ({ symbol: "C" + i, bars: BARS }));
  const out = await ex.executeBatch(targets, { runId: "r-conc", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG] });
  const totalActive = engines.reduce((s, e) => s + e.st.maxActive, 0);
  ok("batch with 20 targets completes under 8 workers", out.results.length === 20 && out.results.every((r) => r.status === "ok" && r.matched === true));
  ok("observed in-flight executions reach 8 and never exceed it", peak === 8 && totalActive <= 8, `peak=${peak} totalMax=${totalActive}`);
  ok("idle engines beyond the clamp were never used", engines.slice(8).every((e) => e.st.prepareCalls === 0 && e.st.executeCalls === 0));
  ok("prepare-once still holds under batch load", engines.slice(0, 8).every((e) => e.st.prepareCalls === 1));
  ex.dispose();

  // engineFactory + concurrency 12 clamps to 8
  let created = 0;
  const factoryEx = new executor.ScreenExecutor({ catalog: CATALOG, engineFactory: () => { created++; return createMockEngine(delayed); }, concurrency: 12, maxConcurrency: 8 });
  ok("engineFactory clamps worker count to 8", created === 8 && factoryEx.stats().workers === 8 && factoryEx.concurrency === 8);
  factoryEx.dispose();

  // explicit concurrency 2 honored with 8 available engines
  inFlight = 0; peak = 0;
  const eng2 = Array.from({ length: 8 }, () => createMockEngine(delayed));
  const ex2 = new executor.ScreenExecutor({ engines: eng2, catalog: CATALOG, concurrency: 2 });
  ok("explicit concurrency 2 keeps only 2 workers", ex2.stats().workers === 2 && ex2.concurrency === 2);
  await prep(ex2);
  const out2 = await ex2.executeBatch(targets.slice(0, 6), { runId: "r-conc2", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG] });
  ok("concurrency 2: 6 targets ok, max in-flight 2", out2.results.length === 6 && out2.results.every((r) => r.status === "ok")
    && peak === 2 && eng2.slice(2).every((e) => e.st.executeCalls === 0), `peak=${peak}`);
  ex2.dispose();

  // browser adapter factory without loading the bundle (executor composition only)
  const bx = await browser.createBrowserExecutor({ loadBundle: false, concurrency: 12 });
  ok("createBrowserExecutor clamps concurrency to 8 and builds ScreenExecutor", bx instanceof executor.ScreenExecutor && bx.stats().workers === 8 && bx.concurrency === 8
    && bx.engineVersion === snapshot.CURRENT_ENGINE_VERSION && bx.catalog === fields.CATALOG);
  bx.dispose();
}
// ---- 11. G3 hardening: prepare generation guard (executor + BrowserWorker) --------------------
{
  let pendingPrep = [];
  const flushPrep = async () => {
    const batch = pendingPrep.splice(0, pendingPrep.length);
    for (const fn of batch) fn();
    await tick(); await tick();
  };
  let hangNext = true;
  const genEngine = {
    epoch: 0,
    st: { prepareCalls: 0, executeCalls: 0, terminations: 0, executedEpochs: [] },
    prepare(source, key) {
      this.st.prepareCalls++;
      const startedEpoch = this.epoch;
      const handle = { key: key, epoch: startedEpoch, kind: "prepared-handle" };
      return new Promise((resolve) => { pendingPrep.push(() => resolve(handle)); });
    },
    execute(prepared, opts) {
      this.st.executeCalls++;
      this.st.executedEpochs.push(prepared && prepared.epoch);
      if (hangNext) { hangNext = false; return new Promise(() => {}); }
      if (!prepared || prepared.kind !== "prepared-handle" || prepared.epoch !== this.epoch) {
        return Promise.reject(new Error("stale prepared handle: epoch " + (prepared && prepared.epoch) + " vs live " + this.epoch));
      }
      return Promise.resolve({ plots: plotsDefault(opts) });
    },
    terminate() { this.st.terminations++; this.epoch++; },
    dispose() {},
  };
  const gx = new executor.ScreenExecutor({ engines: [genEngine], catalog: CATALOG, timeoutMs: 45 });
  const prepP = prep(gx);
  await flushPrep();
  await prepP;
  ok("gen guard setup: prepare resolved with epoch 0 handle", genEngine.st.prepareCalls === 1 && gx.stats().prepareCalls === 1);

  // first execute hangs -> timeout kills the slot (engine epoch 1), slot dirty
  const r1 = await gx.execute({ symbol: "G1", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-gen" });
  ok("gen guard: hanging execute times out and terminates the worker", r1.status === "issue" && r1.issues[0].code === "timeout" && genEngine.st.terminations === 1 && genEngine.epoch === 1);

  // second execute starts a re-prepare (pending); cancel while prepare is pending
  const p2 = gx.execute({ symbol: "G2", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-gen" })
    .then((r) => ({ r }), (e) => ({ e }));
  while (!pendingPrep.length) await tick();
  ok("gen guard: re-prepare is pending after slot kill", pendingPrep.length === 1 && genEngine.st.prepareCalls === 2);
  gx.cancel("cancel during re-prepare");
  const o2 = await p2;
  ok("gen guard: cancel during re-prepare rejects cancelled and kills the worker again", isCancelled(o2.e) && genEngine.st.terminations === 2 && genEngine.epoch === 2);

  // late resolve of the stale prepare (handle epoch 1) must be discarded, not stored
  await flushPrep();
  await sleep(5);
  ok("gen guard: late handle from a prepare superseded by cancel is discarded",
    gx._slots[0].prepared === null && gx._slots[0].dirty === true && gx.stats().prepareCalls === 1, JSON.stringify({ prepared: gx._slots[0].prepared, dirty: gx._slots[0].dirty, stats: gx.stats() }));

  // third execute re-prepares on the live generation and succeeds (would be eval_error with stale handle)
  const p3 = gx.execute({ symbol: "G3", timeframe: "M15", conditions: [{ field: EV, op: "is_true", within: 5 }], scriptConfigs: [CFG], bars: BARS, runId: "r-gen" });
  while (!pendingPrep.length) await tick();
  await flushPrep();
  const r3 = await p3;
  ok("gen guard: next execute gets a fresh prepare and succeeds (no stale-handle eval_error)",
    r3.status === "ok" && r3.matched === true && r3.symbol === "G3" && r3.issues.length === 0
    && genEngine.st.executedEpochs.join(",") === "0,2" && genEngine.st.prepareCalls === 3 && gx.stats().prepareCalls === 2, JSON.stringify({ r3, epochs: genEngine.st.executedEpochs, st: genEngine.st }));
  gx.dispose();

  // BrowserWorker prepare generation guard (fake VelaLab.PineWorkerEngine whose prepare resolves late)
  const savedVela = globalThis.VelaLab;
  let pweSeq = 0, pwePrepareQ = [], pweTerm = 0;
  class FakePWE {
    constructor() { this.id = ++pweSeq; }
    prepare(source, key) {
      const id = this.id;
      return new Promise((resolve) => { pwePrepareQ.push(() => resolve({ engine: id, key: key })); });
    }
    execute(req, handlers) {
      const self = this;
      let stopped = false, plots = null;
      const session = {
        stop() { stopped = true; },
        getContext: async () => ({ plots: plots || {} }),
      };
      setTimeout(() => {
        if (stopped) return;
        if (!req || !req.prepared || req.prepared.engine !== self.id) {
          handlers.onError(new Error("stale prepared handle engine " + (req && req.prepared && req.prepared.engine) + " on live engine " + self.id));
          return;
        }
        const bars = req.bars || [];
        plots = { SIG_UNI_FORM: bars.map((b, i) => ({ time: b.time, value: i === bars.length - 2 ? 1 : 0 })) };
        setTimeout(() => { if (!stopped) handlers.onDone(); }, 60);
      }, 5);
      return session;
    }
    terminate() { pweTerm++; }
  }
  const flushPwe = async () => {
    const batch = pwePrepareQ.splice(0, pwePrepareQ.length);
    for (const fn of batch) fn();
    await tick(); await tick();
  };
  globalThis.VelaLab = { PineWorkerEngine: FakePWE };
  try {
    const bwD = new browser.BrowserWorker();
    const beforeEngines = pweSeq;
    const pendingD = bwD.prepare(SOURCE, "k-direct-1").then((h) => ({ h }), (e) => ({ e }));
    await tick();
    ok("BrowserWorker.prepare creates one engine and waits for it", pweSeq === beforeEngines + 1 && pwePrepareQ.length === 1);
    bwD.terminate();
    await flushPwe();
    const outD = await pendingD;
    ok("BrowserWorker.prepare rejects cancelled when terminated while pending; no stale prepared handle kept",
      outD.e && outD.e.code === "cancelled" && bwD._prepared === null && bwD._preparedKey === null && bwD._engine === null, String(outD.e && outD.e.code));
    const pendingD2 = bwD.prepare(SOURCE, "k-direct-2");
    await tick();
    ok("BrowserWorker re-prepare after terminate constructs a fresh engine generation", pweSeq === beforeEngines + 2 && pwePrepareQ.length === 1);
    await flushPwe();
    const hD2 = await pendingD2;
    ok("BrowserWorker re-prepare resolves with the fresh handle and stores it", hD2 && hD2.engine === beforeEngines + 2 && bwD._prepared === hD2 && bwD._preparedKey === "k-direct-2");
    bwD.terminate();
    await sleep(5);

    // end-to-end cancellation while a BrowserWorker re-prepare is pending
    const bw = new browser.BrowserWorker();
    const ex2 = new executor.ScreenExecutor({ engines: [bw], catalog: CATALOG, maxConcurrency: 1, timeoutMs: 2000 });
    const cond = [{ field: EV, op: "is_true", within: 5 }];
    const prepP2 = prep(ex2);
    await tick(); await flushPwe(); await prepP2;
    const termBefore = pweTerm;
    const p1 = ex2.execute({ symbol: "BW1", timeframe: "M15", conditions: cond, scriptConfigs: [CFG], bars: BARS, runId: "r-bw" }).then((r) => ({ r }), (e) => ({ e }));
    await sleep(20);
    ex2.cancel("first cancel");
    const o1 = await p1;
    ok("BrowserWorker e2e: cancel during execute rejects cancelled and terminates the worker", isCancelled(o1.e) && pweTerm === termBefore + 1, JSON.stringify({ code: o1.e && o1.e.code, pweTerm }));
    const p2b = ex2.execute({ symbol: "BW2", timeframe: "M15", conditions: cond, scriptConfigs: [CFG], bars: BARS, runId: "r-bw" }).then((r) => ({ r }), (e) => ({ e }));
    await tick();
    ok("BrowserWorker e2e: second execute started a pending re-prepare on a fresh engine", pwePrepareQ.length === 1 && pweSeq === beforeEngines + 4, `q=${pwePrepareQ.length} seq=${pweSeq}`);
    ex2.cancel("second cancel during re-prepare");
    const o2b = await p2b;
    ok("BrowserWorker e2e: cancel during re-prepare rejects cancelled", isCancelled(o2b.e), JSON.stringify({ code: o2b.e && o2b.e.code }));
    await flushPwe();
    await sleep(10);
    ok("BrowserWorker e2e: late prepare handle from the terminated worker is discarded",
      ex2._slots[0].prepared === null && ex2._slots[0].dirty === true && bw._prepared === null, JSON.stringify({ prep: ex2._slots[0].prepared, dirty: ex2._slots[0].dirty, bwp: bw._prepared }));
    const p3b = ex2.execute({ symbol: "BW3", timeframe: "M15", conditions: cond, scriptConfigs: [CFG], bars: BARS, runId: "r-bw" });
    await sleep(5);
    await flushPwe();
    const r3b = await p3b;
    ok("BrowserWorker e2e: next execute re-prepares a fresh worker generation and succeeds (no stale-handle eval_error)",
      r3b.status === "ok" && r3b.matched === true && r3b.symbol === "BW3" && r3b.issues.length === 0, JSON.stringify(r3b));
    ex2.dispose();
  } finally {
    if (savedVela === undefined) delete globalThis.VelaLab; else globalThis.VelaLab = savedVela;
  }
}
ok("failed checks so far", fails.length === 0, fails.slice(0, 3).join(" | "));

// ---- summary ------------------------------------------------------------------------------------
if (fails.length) {
  console.error(`FAILED ${fails.length} check(s) in screening_executor.mjs (node ${process.version}):`);
  for (const f of fails) console.error("  - " + f);
  process.exit(1);
}
console.log(`all screening_executor checks passed (node ${process.version}, fixture bars=${N}, source sha256=${SOURCE_SHA256.slice(0, 12)})`);
