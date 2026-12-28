// S4 runner unit tests (offline, Node only): request building (/api/bars closed=1, panel timeframe,
// to=dataCutoff), seconds->ms conversion, pool/fallback/exchange handling, progress conservation,
// success/skipped/failed classification, all-failed -> run.error, per-symbol isolation, retry
// accounting without double counting, bars cache / A-B bar sharing, cancellation & late results,
// new-run invalidation, stale rules (chart symbol/timeframe ignored, results never cleared),
// events bus/sequencing, config/cost validation, forward-log payload + client failure handling.
//   node hub/tests/screening_runner.mjs
import fs from "node:fs";
import path from "node:path";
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
const eventsMod = require(path.join(ROOT, "hub", "screen", "events.js"));
const runnerMod = require(path.join(ROOT, "hub", "screen", "runner.js"));

const fails = [];
let checks = 0;
const ok = (name, cond, detail = "") => { checks++; if (!cond) fails.push(`${name}${detail ? "  [" + String(detail).slice(0, 300) + "]" : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));
const clone = (v) => JSON.parse(JSON.stringify(v));
function deferred() { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; }
async function waitUntil(pred, timeoutMs = 1500) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("waitUntil timeout");
    await sleep(2);
  }
}
async function flush(n = 6) { for (let i = 0; i < n; i++) await sleep(1); }

// ---- fixtures ---------------------------------------------------------------------------------
const SOURCE = fs.readFileSync(path.join(FIX, "columns.pine.txt"), "utf8");
const SOURCE_SHA = contract.sha256Hex(SOURCE);
const BARS = JSON.parse(fs.readFileSync(path.join(FIX, "bars.json"), "utf8")).bars;
const N = BARS.length;
const START0 = 1767260000000; // fixed clock well after every fixture bar (ms)
const DATA_CUTOFF = 1767255000000; // fixed closing clock (>= last bar time, < startedAt)
const EV = "script:breaker-fvg#SIG_UNI_FORM";
const EV_HIT = "script:breaker-fvg#SIG_UNI_HIT";
const CONDITIONS_SCRIPT = [[{ field: EV, op: "is_true", within: 3 }], [{ field: EV, op: "is_true", within: 3 }, { field: "bar.close", op: "gt", value: 0 }]];

// Catalog that binds the breaker columns to the self-written fixture source hash (mock engine).
const breaker0 = fields.CATALOG.scriptFields("breaker-fvg")[0];
const TEST_FIELDS = fields.CATALOG.fields.map((f) => (contract.isScriptFieldId(f.fieldId) ? Object.assign(clone(f), { scriptHash: SOURCE_SHA }) : clone(f)));
const CATALOG = {
  version: "s4-test-catalog",
  fields: TEST_FIELDS,
  getField(id) { return TEST_FIELDS.find((f) => f.fieldId === id) || null; },
};
const PARAMS = clone(breaker0.parameters);
const CFG = { scriptId: "breaker-fvg", scriptHash: SOURCE_SHA, parameters: PARAMS, parametersHash: contract.parametersHash(PARAMS) };
const SOURCES = { "breaker-fvg": SOURCE };

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}
const toApiBars = (msBars) => msBars.map((b) => ({ time: b.time / 1000, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }));

// Instrument definitions; exchange can be overridden per item.
function makePool(defs, opts = {}) {
  const list = defs.map((d) => {
    const raw = typeof d === "string" ? { code: d } : d;
    return Object.assign({
      symbol: raw.symbol || ("SINA_" + raw.code),
      code: raw.code,
      name: raw.code,
      exchange: raw.exchange || opts.exchange || "CZCE",
      group: "commodity",
      assetClass: "futures",
      status: "active",
      available: true,
      liquidity: "normal",
      periods: contract.PERIODS.slice(),
      periodDepth: { M15: 1023 },
      minBars: 1,
    }, raw);
  });
  const contractType = opts.contractType || "listed_month";
  return {
    source: "sina",
    contractType,
    fallbackReason: opts.fallbackReason === undefined ? (contractType === "main_continuous" ? "month_list_unavailable" : null) : opts.fallbackReason,
    poolVersion: opts.poolVersion || "pv-test-1",
    asOf: opts.asOf === undefined ? START0 - 60000 : opts.asOf,
    marginPolicy: {},
    instruments: list,
  };
}

// Injected fetch router: records every request and delegates by path.
function makeRouter(handlers = {}) {
  const calls = { all: [], bars: [], pool: [], log: [] };
  async function fetchFn(url, init = {}) {
    const method = init.method || "GET";
    calls.all.push({ url, method, headers: init.headers || {}, body: init.body });
    const u = new URL(url, "http://runner.local");
    if (u.pathname === "/api/screening/pool") {
      calls.pool.push({ url, method, params: Object.fromEntries(u.searchParams) });
      if (handlers.pool) return handlers.pool(u, init, calls);
      return response(404, { error: "no pool handler" });
    }
    if (u.pathname === "/api/bars") {
      const rec = { url, symbol: u.searchParams.get("symbol"), params: Object.fromEntries(u.searchParams), init };
      calls.bars.push(rec);
      if (handlers.bars) return handlers.bars(rec.symbol, u, init, calls);
      return response(404, { error: "no bars handler" });
    }
    if (u.pathname === "/api/screening/log") {
      let parsed = null;
      try { parsed = init.body ? JSON.parse(init.body) : null; } catch (_) { parsed = null; }
      const rec = { url, method, headers: init.headers || {}, body: parsed, raw: init.body, init };
      calls.log.push(rec);
      if (handlers.log) return handlers.log(rec, init, calls);
      return response(200, { ok: true });
    }
    return response(404, { error: "unknown path " + u.pathname });
  }
  return { fetch: fetchFn, calls };
}
const barsOK = (u, barsOverride) => {
  const limit = Number(u.searchParams.get("limit")) || BARS.length;
  const src = barsOverride || BARS;
  return response(200, toApiBars(src.slice(-limit)));
};

// Mock engine adapter for ScreenExecutor: handler(opts, st) -> {plots} or throws/rejects.
function createEngine(handler) {
  const st = { prepareCalls: 0, executeCalls: 0, terminations: 0, symbols: [], lastOpts: null };
  return {
    st,
    prepare(source, key) { st.prepareCalls++; return Promise.resolve({ key, source }); },
    execute(prepared, opts) {
      st.executeCalls++; st.symbols.push(opts.symbol); st.lastOpts = opts;
      return Promise.resolve().then(() => handler(opts, st, prepared));
    },
    terminate() { st.terminations++; },
  };
}
// Event plot aligned to the bar window the engine actually receives.
function eventPlot(opts, indices) {
  const bars = opts.bars;
  const hit = new Set(indices.map((i) => (i < 0 ? bars.length + i : i)));
  return bars.map((b, i) => ({ time: b.time, value: hit.has(i) ? 1 : 0 }));
}
const emptyPlots = (opts) => ({ plots: {} });

function makeRunner(opts = {}) {
  const ex = opts.executor || new executor.ScreenExecutor({ engines: opts.engines || [], catalog: CATALOG });
  const runner = new runnerMod.ScreenRunner(Object.assign({
    executor: ex,
    catalog: CATALOG,
    baseUrl: "http://hub.test",
    now: () => START0,
    retryDelayMs: 0,
    fetchConcurrency: 4,
  }, opts));
  return { runner, ex };
}

// Forward-log record shape check against docs/screening/forward-log.schema.json (subset used by S4).
const HASH_RE = /^[0-9a-f]{64}$/;
const OPS = ["is_true", "eq", "neq", "gt", "gte", "lt", "lte", "between"];
const EXCHANGES = ["SHFE", "INE", "DCE", "CZCE", "CFFEX", "GFEX"];
const PERIODS = contract.PERIODS;
function hasExactKeys(obj, keys) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const a = Object.keys(obj).sort();
  const b = keys.slice().sort();
  return a.length === b.length && a.every((k, i) => k === b[i]);
}
function validBarRef(b) {
  return hasExactKeys(b, ["time", "close"]) && Number.isInteger(b.time) && b.time >= 0 && typeof b.close === "number" && Number.isFinite(b.close);
}
function validLogCondition(c) {
  if (!c || typeof c !== "object" || Array.isArray(c)) return false;
  for (const k of Object.keys(c)) if (["field", "op", "value", "within"].indexOf(k) < 0) return false;
  if (typeof c.field !== "string" || !c.field) return false;
  if (OPS.indexOf(c.op) < 0) return false;
  if (c.within !== undefined && !(Number.isInteger(c.within) && c.within >= 1 && c.within <= 1000)) return false;
  return true;
}
function validateForwardRecord(rec) {
  const errs = [];
  if (!rec || typeof rec !== "object") return ["record must be an object"];
  if (rec.schemaVersion !== "screen-forward-log-v1") errs.push("schemaVersion");
  if (rec.kind === "run") {
    if (!hasExactKeys(rec, ["schemaVersion", "kind", "runId", "loggedAt", "source", "contractType", "fallbackReason", "poolVersion", "exchanges", "poolActiveTotal", "timeframe", "lookback", "conditions", "scriptConfigs", "engineVersion", "dataCutoff", "startedAt", "endedAt", "counts", "targetBars", "denominator"])) errs.push("run keys");
    if (typeof rec.runId !== "string" || !rec.runId) errs.push("runId");
    if (!Number.isInteger(rec.loggedAt) || rec.loggedAt < 0) errs.push("loggedAt");
    if (rec.source !== "sina") errs.push("source");
    if (["listed_month", "main_continuous"].indexOf(rec.contractType) < 0) errs.push("contractType");
    if ([null, "month_list_unavailable"].indexOf(rec.fallbackReason) < 0) errs.push("fallbackReason");
    if (rec.contractType === "listed_month" && rec.fallbackReason !== null) errs.push("fallbackReason listed");
    if (rec.contractType === "main_continuous" && rec.fallbackReason !== "month_list_unavailable") errs.push("fallbackReason main");
    if (typeof rec.poolVersion !== "string" || !rec.poolVersion) errs.push("poolVersion");
    if (!Array.isArray(rec.exchanges) || rec.exchanges.length === 0 || !rec.exchanges.every((ex) => EXCHANGES.indexOf(ex) >= 0)) errs.push("exchanges");
    else if (rec.exchanges.some((ex, i) => i > 0 && !(rec.exchanges[i - 1] < ex))) errs.push("exchanges order/unique");
    if (!Number.isInteger(rec.poolActiveTotal) || rec.poolActiveTotal < 0) errs.push("poolActiveTotal");
    if (PERIODS.indexOf(rec.timeframe) < 0) errs.push("timeframe");
    if (!Number.isInteger(rec.lookback) || rec.lookback < 1) errs.push("lookback");
    if (!Array.isArray(rec.conditions) || rec.conditions.length < 1 || rec.conditions.length > 2 || !rec.conditions.every(validLogCondition)) errs.push("conditions");
    if (!Array.isArray(rec.scriptConfigs)) errs.push("scriptConfigs");
    else for (const sc of rec.scriptConfigs) {
      if (!hasExactKeys(sc, ["scriptId", "scriptHash", "parameters", "parametersHash"])) errs.push("scriptConfig keys");
      else if (typeof sc.scriptId !== "string" || !HASH_RE.test(sc.scriptHash) || typeof sc.parameters !== "object" || !HASH_RE.test(sc.parametersHash)) errs.push("scriptConfig values");
    }
    if (typeof rec.engineVersion !== "string" || !rec.engineVersion) errs.push("engineVersion");
    if (!Number.isInteger(rec.dataCutoff) || rec.dataCutoff < 0) errs.push("dataCutoff");
    if (!Number.isInteger(rec.startedAt) || rec.startedAt < 0) errs.push("startedAt");
    if (!Number.isInteger(rec.endedAt) || rec.endedAt < 0) errs.push("endedAt");
    if (!hasExactKeys(rec.counts, ["total", "processed", "succeeded", "skipped", "failed"])) errs.push("counts keys");
    else for (const k of ["total", "processed", "succeeded", "skipped", "failed"]) if (!Number.isInteger(rec.counts[k]) || rec.counts[k] < 0) errs.push("counts." + k);
    if (!Array.isArray(rec.targetBars)) errs.push("targetBars");
    else for (const tb of rec.targetBars) {
      if (!hasExactKeys(tb, ["symbol", "barsCount", "firstBarTime", "lastBarTime", "barsHash"])) { errs.push("targetBar keys"); continue; }
      if (typeof tb.symbol !== "string" || !tb.symbol) errs.push("targetBar.symbol");
      if (!Number.isInteger(tb.barsCount) || tb.barsCount < 0) errs.push("targetBar.barsCount");
      if (tb.firstBarTime !== null && (!Number.isInteger(tb.firstBarTime) || tb.firstBarTime < 0)) errs.push("targetBar.firstBarTime");
      if (tb.lastBarTime !== null && (!Number.isInteger(tb.lastBarTime) || tb.lastBarTime < 0)) errs.push("targetBar.lastBarTime");
      if (tb.barsHash !== null && (typeof tb.barsHash !== "string" || !HASH_RE.test(tb.barsHash))) errs.push("targetBar.barsHash");
    }
    if (rec.targetBars && Array.isArray(rec.targetBars) && rec.targetBars.length !== rec.counts.total) errs.push("targetBars length vs counts.total");
    if (!hasExactKeys(rec.denominator, ["scanned", "passed", "pendingOutcomes"])) errs.push("denominator keys");
    else for (const k of ["scanned", "passed", "pendingOutcomes"]) if (!Number.isInteger(rec.denominator[k]) || rec.denominator[k] < 0) errs.push("denominator." + k);
  } else if (rec.kind === "trigger") {
    if (!hasExactKeys(rec, ["schemaVersion", "kind", "triggerId", "runId", "loggedAt", "symbol", "code", "exchange", "field", "condition", "matchedBar", "evaluatedBar", "triggerPrice", "direction", "directionRule", "barsHash"])) errs.push("trigger keys");
    for (const k of ["triggerId", "runId", "symbol", "code", "field", "directionRule"]) if (typeof rec[k] !== "string" || !rec[k]) errs.push(k);
    if (!Number.isInteger(rec.loggedAt) || rec.loggedAt < 0) errs.push("loggedAt");
    if (EXCHANGES.indexOf(rec.exchange) < 0) errs.push("exchange");
    if (!validLogCondition(rec.condition)) errs.push("condition");
    if (!validBarRef(rec.matchedBar)) errs.push("matchedBar");
    if (!validBarRef(rec.evaluatedBar)) errs.push("evaluatedBar");
    if (typeof rec.triggerPrice !== "number" || !Number.isFinite(rec.triggerPrice)) errs.push("triggerPrice");
    if (["bullish", "bearish", "neutral", "unknown"].indexOf(rec.direction) < 0) errs.push("direction");
    if (typeof rec.barsHash !== "string" || !HASH_RE.test(rec.barsHash)) errs.push("barsHash");
  } else {
    errs.push("unknown/unsupported kind " + String(rec.kind));
  }
  return errs;
}
function collectEvents(runner) {
  const list = [];
  const unsub = runner.subscribe((e) => list.push(e));
  return { list, unsub };
}
function checkProgressSeries(list, label) {
  const progress = list.filter((e) => e.type === "run.progress");
  let last = 0;
  for (const e of progress) {
    if (e.type !== "run.progress") continue;
    const c = e.counts;
    if (!(c.processed === c.succeeded + c.skipped + c.failed)) return `${label}: progress conservation broken in ${JSON.stringify(e)}`;
    if (!(c.processed >= last)) return `${label}: progress processed not monotonic`;
    last = c.processed;
  }
  return null;
}

async function main() {
  // =============================================================================================
  // 1) Baseline base-field run: request URL assertions, seconds->ms, events, snapshot, log
  // =============================================================================================
  {
    const pool = makePool([
      { code: "AP2704", exchange: "CZCE" },
      { code: "MA2703", exchange: "CZCE" },
      { code: "M2701", exchange: "DCE" },
      { code: "RB2701", exchange: "SHFE" },
      { code: "SC2701", exchange: "INE" },
    ]);
    const router = makeRouter({ bars: (symbol, u) => barsOK(u), pool: () => response(200, pool) });
    const { runner } = makeRunner({ fetch: router.fetch });
    const logPool = await runner.loadPool();
    ok("loadPool returns the S1 pool response unchanged", logPool.poolVersion === "pv-test-1" && logPool.instruments.length === 5 && router.calls.pool.length === 1);
    const evs = collectEvents(runner);
    const handle = runner.startRun({
      runId: "run-t1",
      pool, exchanges: ["CZCE", "DCE"], timeframe: "M15", lookback: 24,
      conditions: [{ field: "bar.close", op: "gt", value: 0 }],
      startedAt: START0, dataCutoff: DATA_CUTOFF,
    });
    ok("startRun exposes runId and currentRunId", handle.runId === "run-t1" && runner.currentRunId === "run-t1" && runner.isRunning() === true);
    const result = await handle.done;
    const logState = await handle.log;
    ok("baseline run completes done", result.status === "done" && result.runId === "run-t1", JSON.stringify(result).slice(0, 200));
    ok("baseline results exclude unselected exchanges", result.results.length === 3 && result.results.map((r) => r.symbol).join(",") === "SINA_AP2704,SINA_M2701,SINA_MA2703", result.results.map((r) => r.symbol).join(","));
    ok("bars fetch called once per target (no pool poll during run)", router.calls.bars.length === 3 && router.calls.pool.length === 1);
    const allUrlOk = router.calls.bars.every((c) =>
      c.params.source === "sina" && c.params.tf === "M15" && c.params.limit === "24" && c.params.to === String(DATA_CUTOFF)
      && c.params.now === String(DATA_CUTOFF) && c.params.closed === "1" && c.params.symbol && c.url.indexOf("/api/bars?") >= 0);
    ok("every /api/bars URL carries source=sina, tf=panel timeframe, limit=lookback, to=dataCutoff, now=dataCutoff (same closed-judgment clock), closed=1", allUrlOk, JSON.stringify(router.calls.bars[0] && router.calls.bars[0].url));
    ok("all targets of one run share the same dataCutoff clock (now == to per request)",
      router.calls.bars.length === 3 && new Set(router.calls.bars.map((c) => c.params.now)).size === 1
      && new Set(router.calls.bars.map((c) => c.params.to)).size === 1, router.calls.bars.map((c) => c.params.now));
    const row = result.results[0];
    const windowBars = BARS.slice(-24);
    ok("result row fields match executor contract", row.status === "ok" && row.matched === true && row.barsCount === 24 && row.firstBarTime === windowBars[0].time && row.lastBarTime === windowBars[23].time, JSON.stringify(row).slice(0, 300));
    ok("barsHash matches independent barsHash of the converted ms window", row.barsHash === snapshot.barsHash(windowBars));
    ok("metric condition value/evaluatedBar and no matchedBar", row.conditions.length === 1 && row.conditions[0].status === "matched" && row.conditions[0].value === windowBars[23].close && row.conditions[0].evaluatedBar.time === windowBars[23].time && row.conditions[0].evaluatedBar.close === windowBars[23].close && row.conditions[0].matchedBar === undefined, JSON.stringify(row.conditions[0]));
    ok("result row has only contract keys", hasExactKeys(row, ["symbol", "status", "matched", "conditions", "issues", "barsCount", "firstBarTime", "lastBarTime", "barsHash"]));
    ok("counts conserve: processed = succeeded + skipped + failed = total", result.counts.total === 3 && result.counts.processed === 3 && result.counts.succeeded === 3 && result.counts.skipped === 0 && result.counts.failed === 0);
    const snap = result.snapshot;
    ok("snapshot carries request fields + exchanges + startedAt/endedAt + poolAsOf", snap.source === "sina" && snap.contractType === "listed_month" && snap.fallbackReason === null && snap.poolVersion === "pv-test-1" && snap.timeframe === "M15" && snap.lookback === 24 && snap.dataCutoff === DATA_CUTOFF && snap.engineVersion === snapshot.CURRENT_ENGINE_VERSION && snap.startedAt === START0 && snap.endedAt === START0 && JSON.stringify(snap.exchanges) === '["CZCE","DCE"]' && snap.poolAsOf === pool.asOf && Array.isArray(snap.conditions) && snap.conditions[0].field === "bar.close" && Array.isArray(snap.scriptConfigs) && snap.scriptConfigs.length === 0, JSON.stringify(snap).slice(0, 400));
    ok("run result snapshot validates", snapshot.validateSnapshot(snap).ok);
    ok("result top-level keys follow run result schema", hasExactKeys(result, ["runId", "status", "counts", "results", "snapshot"]));
    // events
    ok("events all validate", evs.list.every((e) => eventsMod.validateEvent(e).ok), JSON.stringify(evs.list.find((e) => !eventsMod.validateEvent(e).ok)));
    ok("event sequence starts at run.started seq 1 and ends at run.done", evs.list[0].type === "run.started" && evs.list[0].seq === 1 && evs.list[evs.list.length - 1].type === "run.done" && evs.list.every((e) => e.runId === "run-t1"));
    ok("event seq is strictly increasing 1..N", evs.list.every((e, i) => e.seq === i + 1), evs.list.map((e) => e.seq).join(","));
    ok("event counts: 1 started + 3 symbol.done + 3 progress + 1 done", evs.list.length === 8 && evs.list.filter((e) => e.type === "symbol.done").length === 3 && evs.list.filter((e) => e.type === "run.progress").length === 3 && evs.list.filter((e) => e.type === "symbol.issue").length === 0);
    ok("progress conservation holds at every progress event", checkProgressSeries(evs.list, "t1") === null, checkProgressSeries(evs.list, "t1"));
    const lastProgress = evs.list.filter((e) => e.type === "run.progress").pop();
    const doneEv = evs.list[evs.list.length - 1];
    ok("final progress equals terminal counts and result counts", JSON.stringify(lastProgress.counts) === JSON.stringify(result.counts) && JSON.stringify(doneEv.counts) === JSON.stringify(result.counts));
    ok("run.done carries snapshot + result and no matched key at run level", doneEv.snapshot && doneEv.result && doneEv.status === "done" && doneEv.result.results.length === 3);
    // forward log
    ok("forward log posted exactly once after run.done", router.calls.log.length === 1 && router.calls.log[0].method === "POST" && String(router.calls.log[0].headers["Content-Type"]).indexOf("application/json") >= 0);
    ok("log state ok and runner.lastLog updated", logState.status === "ok" && logState.httpStatus === 200 && runner.lastLog().status === "ok");
    const payload = router.calls.log[0].body;
    ok("log payload envelope", payload && payload.schemaVersion === "screen-forward-log-v1" && payload.runId === "run-t1" && Array.isArray(payload.records) && payload.records.length === 1 && payload.records[0].kind === "run");
    ok("log run record validates against schema shape", validateForwardRecord(payload.records[0]).length === 0, validateForwardRecord(payload.records[0]).join(","));
    const runRec = payload.records[0];
    ok("log run record carries counts/denominator and snapshot config", runRec.counts.total === 3 && runRec.counts.processed === 3 && runRec.counts.succeeded === 3 && runRec.denominator.scanned === 3 && runRec.denominator.passed === 3 && runRec.denominator.pendingOutcomes === 0 && runRec.timeframe === "M15" && runRec.lookback === 24 && runRec.dataCutoff === DATA_CUTOFF && runRec.poolVersion === "pv-test-1" && runRec.engineVersion === snapshot.CURRENT_ENGINE_VERSION && runRec.startedAt === START0 && runRec.endedAt === START0);
    ok("log run record carries sorted exchanges, poolActiveTotal and per-target bars (G4-1)",
      JSON.stringify(runRec.exchanges) === '["CZCE","DCE"]' && runRec.poolActiveTotal === 5 && runRec.targetBars.length === 3
      && runRec.targetBars.every((tb, i) => tb.symbol === result.results[i].symbol && tb.barsCount === result.results[i].barsCount && tb.firstBarTime === result.results[i].firstBarTime && tb.lastBarTime === result.results[i].lastBarTime && tb.barsHash === result.results[i].barsHash),
      JSON.stringify({ exchanges: runRec.exchanges, poolActiveTotal: runRec.poolActiveTotal, targetBars: runRec.targetBars }));
    // no events after done
    const countAtDone = evs.list.length;
    await flush();
    ok("no events emitted after run.done", evs.list.length === countAtDone && runner.currentRunId === null);
    ok("runner.lastResult/lastSnapshot expose the frozen result", runner.lastResult().runId === "run-t1" && runner.lastSnapshot().poolVersion === "pv-test-1");
    evs.unsub();
  }

  // =============================================================================================
  // 2) Script run: matched events, missing_column / insufficient_bars classification, progress,
  //    engine prepare-once, A/B no short-circuit, forward-log triggers
  // =============================================================================================
  {
    const pool = makePool([
      { code: "AP2704", exchange: "CZCE" },
      { code: "MA2703", exchange: "CZCE" },
      { code: "M2701", exchange: "CZCE" },
      { code: "RB2701", exchange: "CZCE" },
    ]);
    const engine = createEngine((opts) => {
      if (opts.symbol === "SINA_AP2704") return { plots: { SIG_UNI_FORM: eventPlot(opts, [opts.bars.length - 2]) } };
      if (opts.symbol === "SINA_MA2703") return { plots: { SIG_UNI_FORM: eventPlot(opts, []) } };
      if (opts.symbol === "SINA_M2701") return { plots: {} }; // missing column
      return { plots: { SIG_UNI_FORM: eventPlot(opts, [opts.bars.length - 2]) } };
    });
    const router = makeRouter({
      bars: (symbol, u) => (symbol === "SINA_RB2701" ? barsOK(u, BARS.slice(-10)) : barsOK(u)),
    });
    const { runner, ex } = makeRunner({ fetch: router.fetch, engines: [engine, engine] });
    const evs = collectEvents(runner);
    const handle = runner.startRun({
      runId: "run-t2",
      pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30,
      conditions: CONDITIONS_SCRIPT[1],
      scriptConfigs: [CFG], sources: SOURCES,
      startedAt: START0,
    });
    const result = await handle.done;
    const logState = await handle.log;
    ok("script run completes done (partial failures do not error)", result.status === "done" && result.runId === "run-t2", JSON.stringify(result.counts));
    ok("counts classify succeeded=2 skipped=1 failed=1 processed=4=total", JSON.stringify(result.counts) === JSON.stringify({ total: 4, processed: 4, succeeded: 2, skipped: 1, failed: 1 }), JSON.stringify(result.counts));
    const bySym = Object.fromEntries(result.results.map((r) => [r.symbol, r]));
    ok("AP2704 event matched with matchedBar and metric B matched", bySym.SINA_AP2704.status === "ok" && bySym.SINA_AP2704.matched === true && bySym.SINA_AP2704.conditions.length === 2
      && bySym.SINA_AP2704.conditions[0].status === "matched" && bySym.SINA_AP2704.conditions[0].matchedBar.time === BARS[N - 2].time && bySym.SINA_AP2704.conditions[0].matchedBar.close === BARS[N - 2].close
      && bySym.SINA_AP2704.conditions[1].status === "matched", JSON.stringify(bySym.SINA_AP2704));
    ok("MA2703 event not matched -> ok, matched false", bySym.SINA_MA2703.status === "ok" && bySym.SINA_MA2703.matched === false && bySym.SINA_MA2703.conditions[0].status === "not_matched" && bySym.SINA_MA2703.conditions[0].value === 0 && bySym.SINA_MA2703.conditions[0].matchedBar === undefined);
    ok("M2701 missing column is per-condition issue; other condition still evaluated (no short-circuit)", bySym.SINA_M2701.status === "issue" && bySym.SINA_M2701.matched === undefined && bySym.SINA_M2701.conditions.length === 2
      && bySym.SINA_M2701.conditions[0].status === "issue" && bySym.SINA_M2701.conditions[0].issue.code === "missing_column" && bySym.SINA_M2701.issues[0].code === "missing_column"
      && bySym.SINA_M2701.conditions[1].status === "matched" && bySym.SINA_M2701.conditions[1].value === BARS[N - 1].close, JSON.stringify(bySym.SINA_M2701));
    ok("RB2701 short history -> symbol-level insufficient_bars, conditions []", bySym.SINA_RB2701.status === "issue" && bySym.SINA_RB2701.issues.length === 1 && bySym.SINA_RB2701.issues[0].code === "insufficient_bars" && bySym.SINA_RB2701.conditions.length === 0 && bySym.SINA_RB2701.barsCount === 10 && bySym.SINA_RB2701.barsHash === null && !("matched" in bySym.SINA_RB2701), JSON.stringify(bySym.SINA_RB2701));
    ok("short-history symbol never reaches the engine", !engine.st.symbols.includes("SINA_RB2701") && engine.st.executeCalls === 3 && engine.st.symbols.length === 3, JSON.stringify(engine.st.symbols));
    ok("prepare compiled once per worker for the script run", engine.st.prepareCalls === 2);
    ok("symbol events: symbol.done x2 + symbol.issue x2", evs.list.filter((e) => e.type === "symbol.done").length === 2 && evs.list.filter((e) => e.type === "symbol.issue").length === 2);
    ok("symbol.issue event carries the first issue", evs.list.filter((e) => e.type === "symbol.issue").every((e) => e.issue && e.issue.code));
    ok("progress conservation holds (script run)", checkProgressSeries(evs.list, "t2") === null, checkProgressSeries(evs.list, "t2"));
    ok("last progress equals result counts", JSON.stringify(evs.list.filter((e) => e.type === "run.progress").pop().counts) === JSON.stringify(result.counts));
    // log payload: one trigger from AP2704 event column only (metric B matched but has no matchedBar)
    ok("log posted once for script run", router.calls.log.length === 1 && logState.status === "ok");
    const payload = router.calls.log[0].body;
    ok("log records = run + one trigger", payload.records.length === 2 && payload.records[0].kind === "run" && payload.records[1].kind === "trigger", JSON.stringify(payload.records.map((r) => r.kind)));
    ok("trigger record validates against schema shape", validateForwardRecord(payload.records[1]).length === 0, validateForwardRecord(payload.records[1]).join(","));
    const trig = payload.records[1];
    ok("trigger identity and values", trig.triggerId === "run-t2:SINA_AP2704:" + EV + ":" + BARS[N - 2].time && trig.runId === "run-t2" && trig.symbol === "SINA_AP2704" && trig.code === "AP2704" && trig.exchange === "CZCE" && trig.field === EV
      && JSON.stringify(trig.condition) === JSON.stringify({ field: EV, op: "is_true", within: 3 })
      && trig.matchedBar.time === BARS[N - 2].time && trig.matchedBar.close === BARS[N - 2].close
      && trig.evaluatedBar.time === BARS[N - 1].time && trig.evaluatedBar.close === BARS[N - 1].close
      && trig.triggerPrice === BARS[N - 2].close && trig.direction === "unknown" && trig.directionRule === runnerMod.TRIGGER_DIRECTION_RULE && trig.barsHash === bySym.SINA_AP2704.barsHash, JSON.stringify(trig));
    const runRec = payload.records[0];
    ok("run record denominator scanned=4 passed=1 pendingOutcomes=1 and counts mirror result", runRec.denominator.scanned === 4 && runRec.denominator.passed === 1 && runRec.denominator.pendingOutcomes === 1 && JSON.stringify(runRec.counts) === JSON.stringify(result.counts));
    const rbEntry = runRec.targetBars.find((t) => t.symbol === "SINA_RB2701");
    const apEntry = runRec.targetBars.find((t) => t.symbol === "SINA_AP2704");
    ok("run record targetBars covers all 4 targets with symbol->barsHash (skipped row hash null, counts kept)",
      JSON.stringify(runRec.exchanges) === '["CZCE"]' && runRec.poolActiveTotal === 4 && runRec.targetBars.length === 4
      && runRec.targetBars.map((t) => t.symbol).join(",") === result.results.map((r) => r.symbol).join(",")
      && apEntry.barsHash === bySym.SINA_AP2704.barsHash && apEntry.barsCount === 30
      && rbEntry.barsHash === null && rbEntry.barsCount === 10 && rbEntry.firstBarTime === BARS[N - 10].time && rbEntry.lastBarTime === BARS[N - 1].time,
      JSON.stringify(runRec.targetBars));
    ex.dispose();
  }

  // =============================================================================================
  // 3) All-failed -> run.error; partial failure -> run.done; zero targets -> done with zero counts
  // =============================================================================================
  {
    const pool = makePool([{ code: "AP2704" }, { code: "MA2703" }]);
    const router = makeRouter({ bars: () => response(502, { error: "upstream down" }) });
    const { runner } = makeRunner({ fetch: router.fetch, retries: 0 });
    const evs = collectEvents(runner);
    const handle = runner.startRun({ runId: "run-e1", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    const result = await handle.done;
    const logState = await handle.log;
    ok("all failed => status error", result.status === "error" && JSON.stringify(result.counts) === JSON.stringify({ total: 2, processed: 2, succeeded: 0, skipped: 0, failed: 2 }), JSON.stringify(result.counts));
    ok("each failed row is fetch_error retryable with details", result.results.length === 2 && result.results.every((r) => r.status === "issue" && r.issues[0].code === "fetch_error" && r.issues[0].retryable === true && r.issues[0].details.attempts === 1 && r.issues[0].details.httpStatus === 502 && r.barsCount === 0 && r.barsHash === null && !("matched" in r)));
    const term = evs.list[evs.list.length - 1];
    ok("terminal event is run.error (no run.done)", term.type === "run.error" && term.status === "error" && term.issue.code === "eval_error" && term.error.code === "all_failed" && term.error.byCode.fetch_error === 2 && evs.list.filter((e) => e.type === "run.done").length === 0);
    ok("run.error still reports counts/snapshot/result", term.counts.failed === 2 && term.snapshot.poolVersion === "pv-test-1" && term.result.status === "error");
    ok("no forward log post on run.error; log state skipped", router.calls.log.length === 0 && logState.status === "skipped" && logState.reason === "run_error");
    ok("progress conservation holds for all-failed run", checkProgressSeries(evs.list, "e1") === null);
    evs.unsub();
  }
  {
    // partial failure: one ok, one fetch error -> status done
    const pool = makePool([{ code: "AP2704" }, { code: "MA2703" }]);
    const router = makeRouter({ bars: (symbol, u) => (symbol === "SINA_MA2703" ? response(502, { error: "upstream down" }) : barsOK(u)) });
    const { runner } = makeRunner({ fetch: router.fetch, retries: 0 });
    const handle = runner.startRun({ runId: "run-p1", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    const result = await handle.done;
    await handle.log;
    ok("partial failure (1 ok + 1 failed) stays done, distinguishable from all-failed", result.status === "done" && JSON.stringify(result.counts) === JSON.stringify({ total: 2, processed: 2, succeeded: 1, skipped: 0, failed: 1 }), JSON.stringify(result.counts));
    ok("partial failure log posted with failed count", router.calls.log.length === 1 && router.calls.log[0].body.records[0].counts.failed === 1 && router.calls.log[0].body.records[0].denominator.scanned === 2);
  }
  {
    // partial failure where failed is NOT the last row and ok row still completes
    const pool = makePool([{ code: "A2701" }, { code: "B2701" }, { code: "C2701" }]);
    const router = makeRouter({ bars: (symbol, u) => (symbol === "SINA_A2701" ? response(502, { error: "boom" }) : barsOK(u)) });
    const { runner } = makeRunner({ fetch: router.fetch, retries: 0 });
    const result = await runner.startRun({ runId: "run-p2", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 }).done;
    ok("first-target failure does not interrupt others; row order follows input pool order", result.status === "done" && result.results.length === 3 && result.results[0].symbol === "SINA_A2701" && result.results[0].status === "issue" && result.results[1].status === "ok" && result.results[2].status === "ok" && result.counts.failed === 1 && result.counts.succeeded === 2, JSON.stringify(result.counts));
  }
  {
    // zero targets (selected exchange absent from pool) -> done, total 0, no bars requests
    const pool = makePool([{ code: "AP2704", exchange: "CZCE" }]);
    const router = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner } = makeRunner({ fetch: router.fetch });
    const evs = collectEvents(runner);
    const handle = runner.startRun({ runId: "run-z1", pool, exchanges: ["CFFEX"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    const result = await handle.done;
    const logState = await handle.log;
    ok("zero-target run completes done with zero counts and no bars request", result.status === "done" && JSON.stringify(result.counts) === JSON.stringify({ total: 0, processed: 0, succeeded: 0, skipped: 0, failed: 0 }) && result.results.length === 0 && router.calls.bars.length === 0);
    ok("zero-target events: run.started then run.done", evs.list.length === 2 && evs.list[0].type === "run.started" && evs.list[0].total === 0 && evs.list[1].type === "run.done");
    ok("zero-target log posted with zeros", logState.status === "ok" && router.calls.log.length === 1 && router.calls.log[0].body.records[0].denominator.scanned === 0 && validateForwardRecord(router.calls.log[0].body.records[0]).length === 0);
    const zeroRun = router.calls.log[0].body.records[0];
    ok("zero-target run record keeps selected exchanges, poolActiveTotal and empty targetBars", JSON.stringify(zeroRun.exchanges) === '["CFFEX"]' && zeroRun.poolActiveTotal === 1 && Array.isArray(zeroRun.targetBars) && zeroRun.targetBars.length === 0, JSON.stringify({ exchanges: zeroRun.exchanges, poolActiveTotal: zeroRun.poolActiveTotal, targetBars: zeroRun.targetBars }));
    evs.unsub();
  }

  // =============================================================================================
  // 4) Retry accounting: retryable retried, exhausted attempts recorded, 4xx not retried, counts once
  // =============================================================================================
  {
    const pool = makePool([{ code: "AP2704" }, { code: "MA2703" }]);
    const attempts = { SINA_AP2704: 0, SINA_MA2703: 0 };
    const router = makeRouter({
      bars: (symbol, u, init, calls) => {
        attempts[symbol]++;
        if (symbol === "SINA_AP2704") {
          if (attempts[symbol] === 1) return response(502, { error: "temporary" });
          return barsOK(u);
        }
        return response(502, { error: "still down" });
      },
    });
    const { runner } = makeRunner({ fetch: router.fetch, retries: 2 });
    const evs = collectEvents(runner);
    const handle = runner.startRun({ runId: "run-r1", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    const result = await handle.done;
    const logState = await handle.log;
    ok("retry run logs once", logState.status === "ok" && router.calls.log.length === 1);
    ok("retry then success: S1 2 attempts, S2 3 attempts", attempts.SINA_AP2704 === 2 && attempts.SINA_MA2703 === 3, JSON.stringify(attempts));
    const bySym = Object.fromEntries(result.results.map((r) => [r.symbol, r]));
    ok("retried symbol succeeds with one result row", bySym.SINA_AP2704.status === "ok" && bySym.SINA_AP2704.matched === true && result.results.length === 2);
    ok("exhausted retries -> fetch_error details.attempts=3 retryable true", bySym.SINA_MA2703.status === "issue" && bySym.SINA_MA2703.issues[0].code === "fetch_error" && bySym.SINA_MA2703.issues[0].retryable === true && bySym.SINA_MA2703.issues[0].details.attempts === 3 && bySym.SINA_MA2703.issues[0].details.httpStatus === 502);
    ok("retries never double count: processed=2 succeeded=1 failed=1, progress events 2", JSON.stringify(result.counts) === JSON.stringify({ total: 2, processed: 2, succeeded: 1, skipped: 0, failed: 1 }) && evs.list.filter((e) => e.type === "run.progress").length === 2 && evs.list.filter((e) => e.type === "symbol.done").length === 1 && evs.list.filter((e) => e.type === "symbol.issue").length === 1);
    ok("progress conservation with retries", checkProgressSeries(evs.list, "r1") === null);
    ok("total HTTP attempts = 5 recorded through injected fetch", router.calls.bars.length === 5, router.calls.bars.length);
    evs.unsub();
  }
  {
    // 400 is not retried (attempts=1, retryable false); network exception is retried
    const pool = makePool([{ code: "A2701" }, { code: "B2701" }]);
    let aCalls = 0, bCalls = 0;
    const router = makeRouter({
      bars: (symbol, u) => {
        if (symbol === "SINA_A2701") { aCalls++; return response(400, { error: "unsupported timeframe for closed filter: X" }); }
        bCalls++;
        throw new Error("socket hang up");
      },
    });
    const { runner } = makeRunner({ fetch: router.fetch, retries: 2 });
    const result = await runner.startRun({ runId: "run-r2", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 }).done;
    const bySym = Object.fromEntries(result.results.map((r) => [r.symbol, r]));
    ok("HTTP 400 fetch_error is not retried", aCalls === 1 && bySym.SINA_A2701.issues[0].code === "fetch_error" && bySym.SINA_A2701.issues[0].retryable === false && bySym.SINA_A2701.issues[0].details.attempts === 1 && bySym.SINA_A2701.issues[0].details.httpStatus === 400 && bySym.SINA_A2701.issues[0].details.attempts > 0);
    ok("network exception is retried up to retries+1 with retryable true", bCalls === 3 && bySym.SINA_B2701.issues[0].code === "fetch_error" && bySym.SINA_B2701.issues[0].retryable === true && bySym.SINA_B2701.issues[0].details.attempts === 3 && bySym.SINA_B2701.issues[0].details.httpStatus === null);
    ok("retry failure message keeps network cause", bySym.SINA_B2701.issues[0].message.indexOf("socket hang up") >= 0, bySym.SINA_B2701.issues[0].message);
  }
  {
    // non-array 200 body is a retryable fetch_error; malformed JSON too
    const pool = makePool([{ code: "A2701" }]);
    let calls = 0;
    const router = makeRouter({ bars: () => { calls++; return response(200, { error: "bad" }); } });
    const { runner } = makeRunner({ fetch: router.fetch, retries: 1 });
    const result = await runner.startRun({ runId: "run-r3", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 }).done;
    ok("200 non-array body -> retryable fetch_error (2 attempts) with actual httpStatus 200", calls === 2 && result.results[0].issues[0].code === "fetch_error" && result.results[0].issues[0].retryable === true && result.results[0].issues[0].details.attempts === 2 && result.results[0].issues[0].details.httpStatus === 200, JSON.stringify(result.results[0]));

    // HTTP 200 with malformed JSON: retryable fetch_error, keeps actual HTTP status 200 (G4-4)
    const badJsonRouter = makeRouter({
      bars: () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token <"); }, text: async () => "<html>" }),
    });
    const { runner: badJsonRunner } = makeRunner({ fetch: badJsonRouter.fetch, retries: 0, logging: false });
    const badJsonRes = await badJsonRunner.startRun({ runId: "run-bad-json", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 }).done;
    ok("200 malformed JSON -> retryable fetch_error details {attempts:1, httpStatus:200}",
      badJsonRes.results[0].issues[0].code === "fetch_error" && badJsonRes.results[0].issues[0].retryable === true
      && badJsonRes.results[0].issues[0].details.attempts === 1 && badJsonRes.results[0].issues[0].details.httpStatus === 200,
      JSON.stringify(badJsonRes.results[0]));
  }

  // =============================================================================================
  // 5) Bars tests: executor invalid_bars/timeout/eval_error isolation, seconds conversion strictness
  // =============================================================================================
  {
    // seconds not converted -> invalid; here test malformed API bars (string time) -> invalid_bars issue
    const pool = makePool([{ code: "A2701" }]);
    const router = makeRouter({
      bars: (symbol, u) => response(200, [{ time: "bad", open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }]),
    });
    const { runner } = makeRunner({ fetch: router.fetch });
    const result = await runner.startRun({ runId: "run-b1", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 }).done;
    ok("malformed API bar time -> executor invalid_bars issue row (failed)", result.status === "error" && result.results[0].issues[0].code === "invalid_bars" && result.results[0].barsHash === null);
    ok("barsFromApi converts seconds to ms and keeps NaN for bad timestamps", (() => { const out = runnerMod.barsFromApi([{ time: 10, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 }, { time: "x", open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 }]); return out[0].time === 10000 && Number.isNaN(out[1].time); })());
  }
  {
    // engine error for one symbol -> eval_error issue, other symbol still ok; timeout kills worker
    const pool = makePool([{ code: "A2701" }, { code: "B2701" }]);
    let hang = false;
    const engine = createEngine((opts) => {
      if (opts.symbol === "SINA_A2701") throw new Error("script runtime exploded");
      if (hang) return new Promise(() => {});
      return { plots: { SIG_UNI_FORM: eventPlot(opts, [opts.bars.length - 2]) } };
    });
    const router = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner, ex } = makeRunner({ fetch: router.fetch, engines: [engine, engine] });
    const r1 = await runner.startRun({ runId: "run-x1", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: EV, op: "is_true", within: 3 }], scriptConfigs: [CFG], sources: SOURCES, startedAt: START0 }).done;
    const bySym = Object.fromEntries(r1.results.map((r) => [r.symbol, r]));
    ok("engine throw is isolated to that symbol as eval_error", bySym.SINA_A2701.status === "issue" && bySym.SINA_A2701.issues[0].code === "eval_error" && bySym.SINA_B2701.status === "ok" && bySym.SINA_B2701.matched === true && r1.status === "done", JSON.stringify(r1.results.map((r) => [r.symbol, r.status, r.issues && r.issues[0] && r.issues[0].code])));
    hang = true;
    const r2 = await runner.startRun({ runId: "run-x2", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: EV, op: "is_true", within: 3 }], scriptConfigs: [CFG], sources: SOURCES, startedAt: START0, timeoutMs: 25 }).done;
    const r2BySym = Object.fromEntries(r2.results.map((r) => [r.symbol, r]));
    ok("engine timeout -> timeout issue (retryable) and no hang", r2.status === "error" && r2.results.length === 2 && r2BySym.SINA_B2701.status === "issue" && r2BySym.SINA_B2701.issues[0].code === "timeout" && r2BySym.SINA_B2701.issues[0].retryable === true && r2BySym.SINA_A2701.issues[0].code === "eval_error", JSON.stringify({ status: r2.status, counts: r2.counts, rows: r2.results.map((r) => [r.status, r.issues]) }));
    ok("timeout terminated worker(s)", engine.st.terminations >= 1);
    ex.dispose();
  }

  // =============================================================================================
  // 6) Cancellation: fetch in flight, late resolution ignored, abort signal, supersede ordering
  // =============================================================================================
  {
    const pool = makePool([{ code: "A2701" }, { code: "B2701" }, { code: "C2701" }]);
    const d1 = deferred();
    let calls = 0;
    const router = makeRouter({
      bars: (symbol, u) => {
        calls++;
        if (symbol === "SINA_A2701") return barsOK(u);
        if (symbol === "SINA_B2701") return d1.promise;
        return barsOK(u);
      },
    });
    const { runner } = makeRunner({ fetch: router.fetch, fetchConcurrency: 1 });
    const evs = collectEvents(runner);
    const handle = runner.startRun({ runId: "run-c1", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    await waitUntil(() => evs.list.some((e) => e.type === "symbol.done" && e.symbol === "SINA_A2701"));
    ok("before cancel: first symbol done, run still active", runner.isRunning() === true && evs.list.some((e) => e.type === "run.progress" && e.counts.processed === 1) && calls === 2);
    const t0 = Date.now();
    const cancelledReturn = handle.cancel("user");
    const elapsed = Date.now() - t0;
    const result = await handle.done;
    ok("cancel returns true and terminates synchronously (<1000 ms)", cancelledReturn === true && elapsed < 1000, elapsed);
    ok("cancelled result: status cancelled, counts kept, remaining reported", result.status === "cancelled" && result.results.length === 1 && JSON.stringify(result.counts) === JSON.stringify({ total: 3, processed: 1, succeeded: 1, skipped: 0, failed: 0 }), JSON.stringify(result.counts));
    const term = evs.list[evs.list.length - 1];
    ok("terminal run.cancelled event has reason/remaining/counts/snapshot", term.type === "run.cancelled" && term.reason === "user" && term.remaining === 2 && term.status === "cancelled" && term.counts.processed === 1 && term.snapshot && term.result.status === "cancelled");
    ok("cancelled run never emits run.done/run.error", evs.list.filter((e) => e.type === "run.done" || e.type === "run.error").length === 0);
    const lenAtCancel = evs.list.length;
    d1.resolve(response(200, toApiBars(BARS.slice(-30))));
    await flush(10);
    ok("late fetch result after cancel is ignored (no result/progress/done events)", evs.list.length === lenAtCancel && runner.lastResult().results.length === 1 && calls === 2, `events ${lenAtCancel}->${evs.list.length} calls=${calls}`);
    ok("cancel twice is a no-op", handle.cancel("again") === false && evs.list.length === lenAtCancel);
    ok("currentRunId cleared after cancel", runner.currentRunId === null && runner.isRunning() === false);
    evs.unsub();
  }
  {
    // abort via config.signal, and pre-aborted signal
    const pool = makePool([{ code: "A2701" }]);
    const d = deferred();
    const router = makeRouter({ bars: () => d.promise });
    const { runner } = makeRunner({ fetch: router.fetch });
    const evs = collectEvents(runner);
    const ac = new AbortController();
    const handle = runner.startRun({ runId: "run-c2", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0, signal: ac.signal });
    await waitUntil(() => router.calls.bars.length === 1);
    ac.abort();
    const result = await handle.done;
    ok("AbortSignal abort cancels run with reason aborted", result.status === "cancelled" && evs.list[evs.list.length - 1].type === "run.cancelled" && evs.list[evs.list.length - 1].reason === "aborted");
    // pre-aborted signal: starts and cancels without any fetch
    const ac2 = new AbortController(); ac2.abort();
    const beforeCalls = router.calls.bars.length;
    const handle2 = runner.startRun({ runId: "run-c3", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0, signal: ac2.signal });
    const result2 = await handle2.done;
    ok("already-aborted signal yields immediate run.cancelled without fetch", result2.status === "cancelled" && router.calls.bars.length === beforeCalls && evs.list.filter((e) => e.type === "run.cancelled" && e.runId === "run-c3").length === 1);
    evs.unsub();
  }
  {
    // engine work cancelled mid-execution; next run works; no late result from old run
    const pool = makePool([{ code: "A2701" }, { code: "B2701" }]);
    let hang = true;
    const dHang = deferred();
    const engine = createEngine((opts) => {
      if (hang) return dHang.promise;
      return { plots: { SIG_UNI_FORM: eventPlot(opts, [opts.bars.length - 2]) } };
    });
    const router = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner, ex } = makeRunner({ fetch: router.fetch, engines: [engine], concurrency: 1 });
    const evs = collectEvents(runner);
    const h1 = runner.startRun({ runId: "run-c4", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: EV, op: "is_true", within: 3 }], scriptConfigs: [CFG], sources: SOURCES, startedAt: START0 });
    await waitUntil(() => engine.st.executeCalls === 1);
    const t0 = Date.now();
    h1.cancel("user");
    const r1 = await h1.done;
    const elapsed = Date.now() - t0;
    ok("cancel during engine execution is immediate (<1000 ms)", r1.status === "cancelled" && elapsed < 1000, elapsed);
    ok("cancel terminates the engine worker", engine.st.terminations >= 1 && evs.list[evs.list.length - 1].type === "run.cancelled");
    const lenAtCancel = evs.list.length;
    dHang.resolve({ plots: { SIG_UNI_FORM: eventPlot({ bars: BARS.slice(-30) }, [28]) } });
    await flush(10);
    ok("late engine result after cancel never becomes a result/event", evs.list.length === lenAtCancel && runner.lastResult().status === "cancelled" && runner.lastResult().results.length === 0, `events ${lenAtCancel}->${evs.list.length}`);
    hang = false;
    const h2 = runner.startRun({ runId: "run-c5", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: EV, op: "is_true", within: 3 }], scriptConfigs: [CFG], sources: SOURCES, startedAt: START0 });
    const r2 = await h2.done;
    ok("run after cancel rebuilds worker and succeeds", r2.status === "done" && r2.results.every((r) => r.status === "ok" && r.matched === true) && engine.st.prepareCalls >= 2, JSON.stringify({ status: r2.status, prep: engine.st.prepareCalls, term: engine.st.terminations }));
    ok("after-cancel events belong only to new runId", evs.list.filter((e) => e.runId === "run-c4").length === lenAtCancel && evs.list.slice(lenAtCancel).every((e) => e.runId === "run-c5"));
    evs.unsub();
    ex.dispose();
  }
  {
    // new run supersedes old run: old handle cancelled, old late events never pollute new run
    const poolA = makePool([{ code: "A2701" }, { code: "B2701" }]);
    const poolB = makePool([{ code: "C2701" }]);
    const dBarsA = deferred();
    const router = makeRouter({
      bars: (symbol, u) => (symbol === "SINA_A2701" ? dBarsA.promise : barsOK(u)),
    });
    const { runner } = makeRunner({ fetch: router.fetch });
    const evs = collectEvents(runner);
    const hA = runner.startRun({ runId: "run-old", pool: poolA, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    await waitUntil(() => router.calls.bars.some((c) => c.symbol === "SINA_A2701"));
    const hB = runner.startRun({ runId: "run-new", pool: poolB, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    const rA = await hA.done;
    ok("superseded run resolves cancelled before new run starts", rA.status === "cancelled" && evs.list.filter((e) => e.runId === "run-old").slice(-1)[0].type === "run.cancelled" && evs.list.filter((e) => e.runId === "run-old").slice(-1)[0].reason === "superseded");
    const firstNew = evs.list.findIndex((e) => e.runId === "run-new");
    ok("all old-run events precede the first new-run event", firstNew > 0 && evs.list.slice(firstNew).every((e) => e.runId === "run-new"), `firstNew=${firstNew}`);
    const rB = await hB.done;
    await hB.log;
    const lastNewIndex = evs.list.length;
    dBarsA.resolve(response(200, toApiBars(BARS.slice(-30))));
    await flush(10);
    ok("new run completes ok and old late fetch adds nothing", rB.status === "done" && rB.results.length === 1 && rB.results[0].status === "ok" && evs.list.length === lastNewIndex && evs.list.every((e, i) => i >= firstNew ? e.runId === "run-new" : e.runId === "run-old"));
    ok("old handle.cancel after settle is a no-op", hA.cancel("late") === false && runner.currentRunId === null);
    evs.unsub();
  }

  // =============================================================================================
  // 7) Cache / A-B share bars / duplicate conditions dedupe
  // =============================================================================================
  {
    const pool = makePool([
      { code: "AP2704", exchange: "CZCE" },
      { symbol: "SINA_AP2704", code: "AP2704", exchange: "CZCE" }, // duplicate symbol entry
      { code: "MA2703", exchange: "CZCE" },
    ]);
    const engine = createEngine((opts) => ({ plots: { SIG_UNI_FORM: eventPlot(opts, [opts.bars.length - 2]), SIG_UNI_HIT: eventPlot(opts, [opts.bars.length - 2]) } }));
    const router = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner, ex } = makeRunner({ fetch: router.fetch, engines: [engine, engine] });
    const result = await runner.startRun({
      runId: "run-ab1", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30,
      conditions: [{ field: EV, op: "is_true", within: 3 }, { field: EV_HIT, op: "is_true", within: 3 }],
      scriptConfigs: [CFG], sources: SOURCES, startedAt: START0,
    }).done;
    await sleep(5);
    ok("duplicate pool symbols deduped: 2 targets, 2 bars requests", result.counts.total === 2 && router.calls.bars.length === 2, `total=${result.counts.total} barsCalls=${router.calls.bars.length}`);
    ok("A/B on same symbol share one bars fetch and one engine execute per symbol", engine.st.executeCalls === 2 && result.results.every((r) => r.conditions.length === 2 && r.conditions[0].status === "matched" && r.conditions[1].status === "matched" && r.matched === true));
    ok("single engine execute per symbol serves both A/B conditions (executor evaluates both)", engine.st.executeCalls === 2 && engine.st.lastOpts.bars.length === 30 && result.results.every((r) => r.conditions.length === 2));
    const logCall = router.calls.all.filter((c) => c.url.indexOf("/api/screening/log") >= 0);
    ok("two triggers per matched symbol for two event columns", logCall.length === 1 && JSON.parse(logCall[0].body).records.length === 1 + 4 && JSON.parse(logCall[0].body).records.filter((r) => r.kind === "trigger").every((r) => validateForwardRecord(r).length === 0));
    ex.dispose();

    // duplicate identical conditions: one engine execute, two condition results, one trigger per symbol
    const engine2 = createEngine((opts) => ({ plots: { SIG_UNI_FORM: eventPlot(opts, [opts.bars.length - 2]) } }));
    const router2 = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner: runner2, ex: ex2 } = makeRunner({ fetch: router2.fetch, engines: [engine2] });
    const dup = { field: EV, op: "is_true", within: 3 };
    const r2 = await runner2.startRun({ runId: "run-ab2", pool: makePool([{ code: "AP2704" }]), exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [dup, clone(dup)], scriptConfigs: [CFG], sources: SOURCES, startedAt: START0 }).done;
    await sleep(5);
    ok("identical A/B conditions still produce two results and one engine execution", r2.results[0].conditions.length === 2 && r2.results[0].conditions.every((c) => c.status === "matched") && engine2.st.executeCalls === 1);
    const log2 = router2.calls.log[0].body;
    ok("duplicate conditions produce a single trigger (triggerId dedupe)", log2.records.filter((r) => r.kind === "trigger").length === 1 && log2.records[0].denominator.passed === 1 && log2.records[0].denominator.pendingOutcomes === 1);
    ex2.dispose();
  }

  // =============================================================================================
  // 8) Stale rules
  // =============================================================================================
  {
    const pool = makePool([{ code: "AP2704", exchange: "CZCE" }, { code: "MA2703", exchange: "DCE" }], { poolVersion: "pv-stale-1" });
    const engine = createEngine((opts) => ({ plots: { SIG_UNI_FORM: eventPlot(opts, []) } }));
    const router = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner, ex } = makeRunner({ fetch: router.fetch, engines: [engine], now: () => START0 });
    const empty = runner.checkStale({ conditions: [{ field: "bar.open", op: "gt", value: 0 }] });
    ok("checkStale without any run: not stale", empty.stale === false && empty.changed.length === 0 && empty.reason === "no_snapshot");
    const result = await runner.startRun({
      runId: "run-s1", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30,
      conditions: [{ field: EV, op: "is_true", within: 3 }], scriptConfigs: [CFG], sources: SOURCES,
      startedAt: START0, dataCutoff: DATA_CUTOFF,
    }).done;
    await sleep(5);
    const baseConds = [{ field: EV, op: "is_true", within: 3 }];
    ok("no changes -> not stale", runner.checkStale().stale === false && runner.checkStale({}).changed.length === 0);
    ok("checkStale with identical config -> not stale", runner.checkStale({
      conditions: clone(baseConds), timeframe: "M15", exchanges: ["CZCE"], poolVersion: "pv-stale-1",
      scriptConfigs: [CFG], dataCutoff: DATA_CUTOFF, lookback: 30, engineVersion: snapshot.CURRENT_ENGINE_VERSION,
    }).stale === false);
    const triggerCases = [
      ["condition field", { conditions: [{ field: EV_HIT, op: "is_true", within: 3 }] }, "conditions"],
      ["condition op", { conditions: [{ field: "bar.close", op: "gte", value: 0 }] }, "conditions"],
      ["condition value", { conditions: [{ field: "bar.close", op: "gt", value: 1 }] }, "conditions"],
      ["condition within", { conditions: [{ field: EV, op: "is_true", within: 4 }] }, "conditions"],
      ["panel timeframe", { timeframe: "M5" }, "timeframe"],
      ["exchanges", { exchanges: ["CZCE", "DCE"] }, "exchanges"],
      ["poolVersion string", { poolVersion: "pv-stale-2" }, "poolVersion"],
      ["poolVersion via pool object", { pool: makePool([{ code: "AP2704" }], { poolVersion: "pv-stale-3" }) }, "poolVersion"],
      ["scriptHash", { scriptConfigs: [Object.assign({}, CFG, { scriptHash: "a".repeat(64) })] }, "scriptConfigs"],
      ["script parameters", { scriptConfigs: [Object.assign({}, CFG, { parameters: { pivLen: 6 }, parametersHash: contract.parametersHash({ pivLen: 6 }) })] }, "scriptConfigs"],
      ["dataCutoff", { dataCutoff: DATA_CUTOFF - 1 }, "dataCutoff"],
      ["lookback", { lookback: 20 }, "lookback"],
      ["engineVersion", { engineVersion: "vela-0.10.19/vela-pinets-0.3.5/pinets-0.13.1/bundle-000000000000" }, "engineVersion"],
    ];
    for (const [label, next, want] of triggerCases) {
      const res = runner.checkStale(next);
      ok(`stale trigger: ${label} -> ${want}`, res.stale === true && res.changed.length === 1 && res.changed[0] === want, JSON.stringify(res));
    }
    const chartOnly = runner.checkStale({ chartTimeframe: "H1", chartSymbol: "SINA_MA2703", chartSymbolName: "MA2703", timeframe: "M15" });
    ok("chart timeframe/symbol changes never trigger stale", chartOnly.stale === false && chartOnly.changed.length === 0, JSON.stringify(chartOnly));
    const chartOnly2 = runner.checkStale({ chartTimeframe: "D1", chartSymbol: "SINA_RB2701" });
    ok("unknown/chart keys ignored by checkStale", chartOnly2.stale === false && chartOnly2.changed.length === 0);
    // changing conditions never clears existing results/snapshot
    const beforeResult = JSON.stringify(runner.lastResult());
    const beforeSnap = JSON.stringify(runner.lastSnapshot());
    runner.checkStale({ conditions: [{ field: "bar.close", op: "lt", value: 1 }], exchanges: ["DCE"], timeframe: "H1", poolVersion: "other" });
    ok("checkStale never mutates or clears lastResult/lastSnapshot", JSON.stringify(runner.lastResult()) === beforeResult && JSON.stringify(runner.lastSnapshot()) === beforeSnap && runner.lastResult().results.length === result.results.length);
    // exchanges order-insensitive:
    ok("exchanges comparison ignores selection order", runner.checkStale({ exchanges: ["CZCE"] }).stale === false && runner.checkStale({ exchanges: ["CZCE", "DCE"] }).changed[0] === "exchanges");
    ok("lastSnapshot carries the frozen run snapshot including exchanges", runner.lastSnapshot().exchanges.join(",") === "CZCE" && runner.lastSnapshot().conditions[0].within === 3);
    ex.dispose();
  }

  // =============================================================================================
  // 9) Config / cost validation & fallback confirmation
  // =============================================================================================
  {
    const pool = makePool([{ code: "A2701" }, { code: "B2701" }, { code: "C2701" }]);
    const router = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner } = makeRunner({ fetch: router.fetch });
    const base = { pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 };
    const throwsCode = (fn, code) => { try { fn(); return false; } catch (e) { return e && e.code === code; } };
    ok("missing pool rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { pool: null })), "invalid_request"));
    ok("bad pool source rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { pool: Object.assign({}, pool, { source: "x" }) })), "invalid_request"));
    ok("empty exchanges rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { exchanges: [] })), "invalid_request"));
    ok("unknown exchange rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { exchanges: ["NASDAQ"] })), "invalid_request"));
    ok("non-open timeframe rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { timeframe: "D2" })), "invalid_request"));
    ok("lookback 0 rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { lookback: 0 })), "invalid_request"));
    ok("lookback non-integer rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { lookback: 1.5 })), "invalid_request"));
    ok("lookback above 1023 cost cap rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { lookback: 1024 })), "invalid_request"));
    ok("lookback 1023 accepted (zero-target pool)", (() => {
      const h = runner.startRun(Object.assign({}, base, { exchanges: ["CFFEX"], lookback: 1023, runId: "run-lb" }));
      return h && h.runId === "run-lb";
    })());
    await sleep(5);
    ok("zero conditions rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { conditions: [] })), "invalid_request"));
    ok("three conditions rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { conditions: [{ field: "bar.close", op: "gt", value: 0 }, { field: "bar.open", op: "gt", value: 0 }, { field: "bar.high", op: "gt", value: 0 }] })), "invalid_request"));
    ok("script condition without scriptConfigs rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { conditions: [{ field: EV, op: "is_true", within: 3 }] })), "invalid_request"));
    ok("script field outside supported periods rejected (M5)", throwsCode(() => runner.startRun(Object.assign({}, base, { timeframe: "M5", conditions: [{ field: EV, op: "is_true", within: 3 }], scriptConfigs: [CFG], sources: SOURCES })), "invalid_request"));
    ok("dataCutoff after startedAt rejected", throwsCode(() => runner.startRun(Object.assign({}, base, { dataCutoff: START0 + 1 })), "invalid_request"));
    ok("maxTargets cost limit rejected with invalid_request and no fetch", (() => {
      const r2 = makeRunner({ fetch: router.fetch, maxTargets: 2 });
      const before = router.calls.bars.length;
      let caught = null;
      try { r2.runner.startRun(Object.assign({}, base, { runId: "run-mt" })); } catch (e) { caught = e; }
      return caught && caught.code === "invalid_request" && caught.message.indexOf("maxTargets") >= 0 && router.calls.bars.length === before;
    })());
    // constructor option validation
    ok("retries out of range rejected at construction", throwsCode(() => new runnerMod.ScreenRunner({ executor: new executor.ScreenExecutor({ engines: [], catalog: CATALOG }), catalog: CATALOG, retries: 4 }), "invalid_request") && throwsCode(() => new runnerMod.ScreenRunner({ executor: new executor.ScreenExecutor({ engines: [], catalog: CATALOG }), catalog: CATALOG, retries: -1 }), "invalid_request"));
    ok("fetchConcurrency out of range rejected at construction", (() => { const ex = new executor.ScreenExecutor({ engines: [], catalog: CATALOG }); return throwsCode(() => new runnerMod.ScreenRunner({ executor: ex, catalog: CATALOG, fetchConcurrency: 9 }), "invalid_request") && throwsCode(() => new runnerMod.ScreenRunner({ executor: ex, catalog: CATALOG, fetchConcurrency: 0 }), "invalid_request"); })());
    ok("missing executor rejected", throwsCode(() => new runnerMod.ScreenRunner({ catalog: CATALOG }), "invalid_request"));
  }
  {
    // fallback pool requires explicit confirmation; snapshot/log record main_continuous
    const pool = makePool([{ code: "RB0", symbol: "SINA_RB0", exchange: "SHFE" }], { contractType: "main_continuous", poolVersion: "pv-main-1" });
    const router = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner } = makeRunner({ fetch: router.fetch });
    const cfg = { runId: "run-f1", pool, exchanges: ["SHFE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 };
    let caught = null;
    try { runner.startRun(cfg); } catch (e) { caught = e; }
    ok("main_continuous fallback without confirmation rejected (fallback_not_confirmed)", caught && caught.code === "fallback_not_confirmed" && router.calls.bars.length === 0);
    const result = await runner.startRun(Object.assign({}, cfg, { confirmFallback: true })).done;
    const logCall = router.calls.all.filter((c) => c.url.indexOf("/api/screening/log") >= 0);
    ok("confirmed fallback run records contractType/fallbackReason in snapshot and log", result.status === "done" && result.snapshot.contractType === "main_continuous" && result.snapshot.fallbackReason === "month_list_unavailable" && logCall.length === 1 && JSON.parse(logCall[0].body).records[0].contractType === "main_continuous" && JSON.parse(logCall[0].body).records[0].fallbackReason === "month_list_unavailable" && validateForwardRecord(JSON.parse(logCall[0].body).records[0]).length === 0);
  }
  {
    // validation failure while a run is live must not cancel the live run
    const pool = makePool([{ code: "A2701" }]);
    const d = deferred();
    const router = makeRouter({ bars: () => d.promise });
    const { runner } = makeRunner({ fetch: router.fetch });
    const h = runner.startRun({ runId: "run-live", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    let caught = null;
    try { runner.startRun({ runId: "run-bad", pool, exchanges: [], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 }); } catch (e) { caught = e; }
    ok("invalid startRun leaves the live run untouched", caught && caught.code === "invalid_request" && runner.currentRunId === "run-live" && runner.isRunning() === true);
    d.resolve(response(200, toApiBars(BARS.slice(-30))));
    const res = await h.done;
    ok("live run still completes after rejected startRun", res.status === "done" && res.runId === "run-live");
  }
  {
    // pool fetch error handling & loadPool validation
    const router = makeRouter({ pool: () => response(503, { error: "pool unavailable: main_continuous_unavailable" }) });
    const { runner } = makeRunner({ fetch: router.fetch });
    let err = null;
    try { await runner.loadPool(); } catch (e) { err = e; }
    ok("loadPool non-2xx -> pool_fetch_failed with server error", err && err.code === "pool_fetch_failed" && err.message.indexOf("main_continuous_unavailable") >= 0);
    const routerBad = makeRouter({ pool: () => response(200, { source: "sina", contractType: "listed_month", fallbackReason: null, poolVersion: "x", asOf: 1, instruments: [{ symbol: "SINA_X", code: "X", exchange: "BAD" }] }) });
    const { runner: rBad } = makeRunner({ fetch: routerBad.fetch });
    let err2 = null;
    try { await rBad.loadPool(); } catch (e) { err2 = e; }
    ok("loadPool invalid instrument rejected", err2 && err2.code === "pool_fetch_failed" && err2.message.indexOf("exchange") >= 0);
    const router409 = makeRouter({ pool: () => response(409, { error: "pool unavailable: month_list_available", reason: "month_list_available" }) });
    const { runner: r409 } = makeRunner({ fetch: router409.fetch });
    let err3 = null;
    try { await r409.loadPool({ contractType: "main_continuous" }); } catch (e) { err3 = e; }
    ok("loadPool 409 maps to pool_unavailable and passes contractType", err3 && err3.code === "pool_unavailable" && router409.calls.pool[0].params.contractType === "main_continuous");
    // no fetch implementation -> clear error (temporarily hide global fetch)
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = undefined;
      const { runner: noFetch } = makeRunner({ fetch: undefined });
      let e1 = null, e2 = null;
      try { await noFetch.loadPool(); } catch (e) { e1 = e; }
      try { noFetch.startRun({ pool: makePool([{ code: "A2701" }]), exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 }); } catch (e) { e2 = e; }
      ok("missing fetch implementation -> fetch_unavailable (no implicit network)", e1 && e1.code === "fetch_unavailable" && e2 && e2.code === "fetch_unavailable");
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // =============================================================================================
  // 10) Forward-log client failure modes, ordering, timeout, disabled
  // =============================================================================================
  {
    // log 500: result already done, log failure recorded, does not reject done
    const pool = makePool([{ code: "AP2704" }]);
    const router = makeRouter({
      bars: (symbol, u) => barsOK(u),
      log: () => response(500, { error: "disk full" }),
    });
    const { runner } = makeRunner({ fetch: router.fetch });
    const handle = runner.startRun({ runId: "run-lg1", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    const result = await handle.done;
    const logState = await handle.log;
    ok("done resolves independently of log failure", result.status === "done");
    ok("log failure recorded with http status and message", logState.status === "failed" && logState.httpStatus === 500 && logState.error === "disk full" && runner.lastLog().status === "failed" && router.calls.log.length === 1);
  }
  {
    // log network exception + timeout with hanging log request
    const pool = makePool([{ code: "AP2704" }]);
    const router = makeRouter({
      bars: (symbol, u) => barsOK(u),
      log: () => { throw new Error("connect ECONNREFUSED"); },
    });
    const { runner } = makeRunner({ fetch: router.fetch });
    const handle = runner.startRun({ runId: "run-lg2", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    await handle.done;
    const logState = await handle.log;
    ok("log network error recorded without throwing", logState.status === "failed" && logState.error.indexOf("ECONNREFUSED") >= 0 && runner.lastResult().status === "done");

    const dLog = deferred();
    const router2 = makeRouter({ bars: (symbol, u) => barsOK(u), log: () => dLog.promise });
    const { runner: runner2 } = makeRunner({ fetch: router2.fetch, logTimeoutMs: 25 });
    const h2 = runner2.startRun({ runId: "run-lg3", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    const doneResult = await h2.done;
    ok("done resolves while log request is still pending", doneResult.status === "done" && runner2.lastLog().status === "pending");
    const log2 = await h2.log;
    ok("log timeout recorded as failed (does not block result)", log2.status === "failed" && log2.error.indexOf("timed out") >= 0 && log2.runId === "run-lg3");
    dLog.resolve(response(200, { ok: true }));
    await flush();
  }
  {
    // logging disabled and skipped on cancelled; single post per run
    const pool = makePool([{ code: "AP2704" }]);
    const router = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner } = makeRunner({ fetch: router.fetch, logging: false });
    const h = runner.startRun({ runId: "run-lg4", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    await h.done;
    const ls = await h.log;
    ok("logging:false skips post and records reason disabled", ls.status === "skipped" && ls.reason === "disabled" && router.calls.log.length === 0);
  }
  {
    // result snapshot and log payload are frozen copies (payload snapshot equals result snapshot fields)
    const pool = makePool([{ code: "AP2704" }]);
    const router = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner } = makeRunner({ fetch: router.fetch });
    const h = runner.startRun({ runId: "run-lg5", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0, dataCutoff: DATA_CUTOFF });
    const res = await h.done;
    const ls = await h.log;
    const runRec = router.calls.log[0].body.records[0];
    ok("log run record mirrors snapshot (request + times)", ls.status === "ok" && runRec.timeframe === res.snapshot.timeframe && runRec.lookback === res.snapshot.lookback && runRec.dataCutoff === res.snapshot.dataCutoff && runRec.startedAt === res.snapshot.startedAt && runRec.endedAt === res.snapshot.endedAt && runRec.poolVersion === res.snapshot.poolVersion && runRec.engineVersion === res.snapshot.engineVersion && JSON.stringify(runRec.conditions) === JSON.stringify(res.snapshot.conditions) && JSON.stringify(runRec.scriptConfigs) === JSON.stringify(res.snapshot.scriptConfigs));
    ok("log body is valid JSON and its records carry schemaVersion", router.calls.log[0].raw.indexOf('"schemaVersion":"screen-forward-log-v1"') >= 0 && router.calls.log[0].body.records.every((r) => r.schemaVersion === "screen-forward-log-v1"));
  }

  // =============================================================================================
  // 11) Events API: typed subscriptions, unsubscribe, listener isolation, event copy
  // =============================================================================================
  {
    const pool = makePool([{ code: "A2701" }]);
    const router = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner } = makeRunner({ fetch: router.fetch });
    const seenAll = [];
    const seenDone = [];
    const seenProg = [];
    const offAll = runner.subscribe((e) => seenAll.push(e));
    const offDone = runner.on("symbol.done", (e) => seenDone.push(e));
    const offProg = runner.on("run.progress", (e) => {
      seenProg.push(e);
      e.type = "tampered"; // listeners receive copies; mutating must not affect others/runner
    });
    let thrown = 0;
    runner.on("run.started", () => { thrown++; throw new Error("listener bug"); });
    const h = runner.startRun({ runId: "run-ev1", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    const res = await h.done;
    await h.log;
    ok("listener exception swallowed and run still completes", res.status === "done" && thrown === 1);
    ok("typed subscriptions only receive their type", seenDone.length === 1 && seenDone[0].type === "symbol.done" && seenProg.length === 1 && seenAll.length === 4, `all=${seenAll.length} done=${seenDone.length} prog=${seenProg.length}`);
    ok("event payload delivered to all subscribers is intact despite a mutating listener", seenAll.some((e) => e.type === "run.progress") && seenAll[seenAll.length - 1].type === "run.done");
    offDone(); offProg(); offAll();
    const h2 = runner.startRun({ runId: "run-ev2", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    await h2.done; await h2.log;
    ok("unsubscribe stops delivery", seenAll.length === 4 && seenDone.length === 1 && seenProg.length === 1);
    ok("EventBus.makeEvent validates required fields", (() => {
      try { eventsMod.makeEvent({ type: "run.done", runId: "", seq: 1, at: 1 }); return false; } catch (_) { return true; }
    })() && (() => {
      try { eventsMod.makeEvent({ type: "bogus", runId: "r", seq: 1, at: 1 }); return false; } catch (_) { return true; }
    })());
    ok("options-derived runId is generated and unique", (() => {
      const h3 = runner.startRun({ pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
      const h4 = runner.startRun({ pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
      const okIds = typeof h3.runId === "string" && h3.runId.startsWith("run-") && h4.runId !== h3.runId;
      h3.cancel("test"); h4.cancel("test");
      return okIds;
    })());
  }

  // =============================================================================================
  // 11b) Event isolation (G4-2): nested counts/result/snapshot mutation in listeners never
  //      reaches runner state, final result, lastResult/lastSnapshot, or another subscriber
  // =============================================================================================
  {
    const pool = makePool([{ code: "AP2704" }]);
    const router = makeRouter({ bars: (symbol, u) => barsOK(u) });
    const { runner } = makeRunner({ fetch: router.fetch, logging: false });
    const observed = {};
    runner.subscribe((ev) => {
      if (ev.type !== "run.progress") return;
      observed.firstStatus = ev.result.conditions[0].status;
      ev.counts.processed = 999;
      ev.counts.succeeded = 777;
      ev.result.counts.failed = 55;
      ev.result.conditions[0].status = "not_matched";
      ev.result.conditions[0].evaluatedBar.close = -1;
      ev.result.matched = false;
    });
    runner.subscribe((ev) => {
      if (ev.type !== "run.progress") return;
      observed.secondStatus = ev.result.conditions[0].status;
      observed.secondProcessed = ev.counts.processed;
      observed.secondClose = ev.result.conditions[0].evaluatedBar.close;
    });
    runner.on("run.progress", (ev) => { observed.typedStatus = ev.result.conditions[0].status; });
    runner.on("run.done", (ev) => {
      observed.doneStatus = ev.result.results[0].conditions[0].status;
      ev.counts.processed = -1;
      ev.result.counts.succeeded = -2;
      ev.result.results[0].conditions[0].status = "tampered";
      ev.snapshot.exchanges[0] = "DCE";
      ev.snapshot.conditions[0].op = "lt";
    });
    const h = runner.startRun({ runId: "run-ev3", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30, conditions: [{ field: "bar.close", op: "gt", value: 0 }], startedAt: START0 });
    const res = await h.done;
    const ls = await h.log;
    ok("nested event mutations never reach final result or runner.lastResult/lastSnapshot",
      res.results[0].conditions[0].status === "matched" && res.results[0].matched === true
      && res.results[0].conditions[0].evaluatedBar.close === BARS[N - 1].close
      && JSON.stringify(res.counts) === JSON.stringify({ total: 1, processed: 1, succeeded: 1, skipped: 0, failed: 0 })
      && JSON.stringify(runner.lastResult()) === JSON.stringify(res)
      && runner.lastSnapshot().exchanges.join(",") === "CZCE" && runner.lastSnapshot().conditions[0].op === "gt",
      JSON.stringify({ res, last: runner.lastResult(), snap: runner.lastSnapshot() }).slice(0, 400));
    ok("each listener receives its own deep copy (nested mutations invisible to other subscribers)",
      observed.firstStatus === "matched" && observed.secondStatus === "matched" && observed.secondProcessed === 1
      && observed.secondClose === BARS[N - 1].close && observed.typedStatus === "matched" && observed.doneStatus === "matched",
      JSON.stringify(observed));
    // EventBus standalone: deep clone per subscriber, original event object untouched
    const bus = new eventsMod.EventBus();
    const src = { type: "run.progress", runId: "r", seq: 1, at: 1, counts: { processed: 1 }, result: { conditions: [{ status: "matched" }] } };
    let firstSaw = null;
    let secondSaw = null;
    bus.subscribe((ev) => { firstSaw = ev.result.conditions[0].status; ev.result.conditions[0].status = "changed"; ev.counts.processed = 5; });
    bus.subscribe((ev) => { secondSaw = { status: ev.result.conditions[0].status, processed: ev.counts.processed }; });
    const delivered = bus.emit(src);
    ok("EventBus deep-clones payloads per subscriber and keeps source event intact",
      delivered === 2 && firstSaw === "matched" && secondSaw.status === "matched" && secondSaw.processed === 1
      && src.result.conditions[0].status === "matched" && src.counts.processed === 1,
      JSON.stringify({ delivered, firstSaw, secondSaw, src }));
    ok("disabled logging state still isolated from listener mutation", ls.status === "skipped" && ls.reason === "disabled");
  }

  // =============================================================================================
  // 12) Sample payload fixture (docs/screening/fixtures/runner_forward_log_payload_sample.json)
  // =============================================================================================
  {
    const samplePath = path.join(ROOT, "docs", "screening", "fixtures", "runner_forward_log_payload_sample.json");
    if (fs.existsSync(samplePath)) {
      const sample = JSON.parse(fs.readFileSync(samplePath, "utf8"));
      ok("sample payload envelope valid", sample.schemaVersion === "screen-forward-log-v1" && typeof sample.runId === "string" && Array.isArray(sample.records) && sample.records.length >= 2 && sample.records[0].kind === "run" && sample.records[0].runId === sample.runId);
      ok("sample payload records all validate against forward-log shape", sample.records.every((r) => validateForwardRecord(r).length === 0), JSON.stringify(sample.records.map((r) => validateForwardRecord(r))));
      ok("sample trigger ids stay within runId", sample.records.filter((r) => r.kind === "trigger").every((r) => r.runId === sample.runId && r.triggerId.indexOf(sample.runId + ":") === 0));
      const sampleRun = sample.records[0];
      ok("sample run record carries exchanges, poolActiveTotal and per-target barsHash (G4-1)",
        JSON.stringify(sampleRun.exchanges) === '["CZCE"]' && sampleRun.poolActiveTotal === 2
        && sampleRun.targetBars.length === 2 && sampleRun.targetBars[0].symbol === "SINA_AP2704" && sampleRun.targetBars[1].symbol === "SINA_MA2703"
        && sampleRun.targetBars[0].barsHash === sample.records[1].barsHash && HASH_RE.test(sampleRun.targetBars[1].barsHash)
        && sampleRun.targetBars.every((t) => t.barsCount === 30),
        JSON.stringify(sampleRun.targetBars));
    } else {
      ok("sample payload fixture exists", false, samplePath);
    }
  }

  // =============================================================================================
  // 13) Concurrency default (G4-3): follows executor worker count / hardware cores (clamped 1..8),
  //     never a fixed 6; 8-worker config runs 8 targets in flight; explicit option stays a throttle
  // =============================================================================================
  {
    const codes = Array.from({ length: 24 }, (_, i) => "T" + String(i + 1).padStart(4, "0"));
    const pool = makePool(codes.map((code) => ({ code: code })));
    let activeFetch = 0, maxFetch = 0, activeExec = 0, maxExec = 0;
    const engines = Array.from({ length: 8 }, () => ({
      prepare(source, key) { return Promise.resolve({ key: key, source: source }); },
      execute(prepared, opts) {
        activeExec++;
        maxExec = Math.max(maxExec, activeExec);
        return sleep(15).then(() => { activeExec--; return { plots: { SIG_UNI_FORM: eventPlot(opts, []) } }; });
      },
      terminate() {},
    }));
    const ex8 = new executor.ScreenExecutor({ engines: engines, catalog: CATALOG });
    const router = makeRouter({
      bars: async (symbol, u) => { activeFetch++; maxFetch = Math.max(maxFetch, activeFetch); await sleep(15); activeFetch--; return barsOK(u); },
    });
    const r8 = new runnerMod.ScreenRunner({ executor: ex8, catalog: CATALOG, baseUrl: "http://hub.test", now: () => START0, retryDelayMs: 0, fetch: router.fetch, logging: false });
    ok("default fetchConcurrency resolves to executor worker count (8, not fixed 6)", ex8.concurrency === 8 && r8.fetchConcurrency === 8, "ex=" + ex8.concurrency + " runner=" + r8.fetchConcurrency);
    const res8 = await r8.startRun({
      runId: "run-conc8", pool, exchanges: ["CZCE"], timeframe: "M15", lookback: 30,
      conditions: [{ field: EV, op: "is_true", within: 3 }], scriptConfigs: [CFG], sources: SOURCES, startedAt: START0,
    }).done;
    ok("8-worker config runs 24 targets with 8 concurrent fetches and 8 concurrent engine executions",
      res8.status === "done" && JSON.stringify(res8.counts) === JSON.stringify({ total: 24, processed: 24, succeeded: 24, skipped: 0, failed: 0 })
      && router.calls.bars.length === 24 && maxFetch === 8 && maxExec === 8,
      JSON.stringify({ counts: res8.counts, maxFetch, maxExec }));
    ex8.dispose();

    // explicit fetchConcurrency stays an override/throttle
    let activeFetch3 = 0, maxFetch3 = 0, activeExec3 = 0, maxExec3 = 0;
    const engines3 = Array.from({ length: 8 }, () => ({
      prepare(source, key) { return Promise.resolve({ key: key, source: source }); },
      execute(prepared, opts) {
        activeExec3++;
        maxExec3 = Math.max(maxExec3, activeExec3);
        return sleep(15).then(() => { activeExec3--; return { plots: { SIG_UNI_FORM: eventPlot(opts, []) } }; });
      },
      terminate() {},
    }));
    const ex3 = new executor.ScreenExecutor({ engines: engines3, catalog: CATALOG });
    const pool12 = makePool(codes.slice(0, 12).map((code) => ({ code: code })));
    const router3 = makeRouter({
      bars: async (symbol, u) => { activeFetch3++; maxFetch3 = Math.max(maxFetch3, activeFetch3); await sleep(15); activeFetch3--; return barsOK(u); },
    });
    const r3 = new runnerMod.ScreenRunner({ executor: ex3, catalog: CATALOG, baseUrl: "http://hub.test", now: () => START0, retryDelayMs: 0, fetch: router3.fetch, logging: false, fetchConcurrency: 3 });
    const res3 = await r3.startRun({
      runId: "run-conc3", pool: pool12, exchanges: ["CZCE"], timeframe: "M15", lookback: 30,
      conditions: [{ field: EV, op: "is_true", within: 3 }], scriptConfigs: [CFG], sources: SOURCES, startedAt: START0,
    }).done;
    ok("explicit fetchConcurrency=3 throttles 8-worker executor to 3 in-flight fetches/executions",
      r3.fetchConcurrency === 3 && res3.status === "done" && res3.counts.succeeded === 12 && maxFetch3 === 3 && maxExec3 === 3,
      JSON.stringify({ maxFetch3, maxExec3, counts: res3.counts }));
    ex3.dispose();

    // pure resolver: explicit > executor.concurrency > hardware cores > 8; clamped to 1..8
    const R = runnerMod.resolveFetchConcurrency;
    let rejected9 = false, rejected0 = false;
    try { R({ fetchConcurrency: 9 }, { concurrency: 8 }, 8); } catch (e) { rejected9 = e && e.code === "invalid_request"; }
    try { R({ fetchConcurrency: 0 }, { concurrency: 8 }, 8); } catch (e) { rejected0 = e && e.code === "invalid_request"; }
    ok("resolveFetchConcurrency: explicit > executor.concurrency > hardware cores > 8, clamped 1..8",
      R({ fetchConcurrency: 5 }, { concurrency: 8 }, 8) === 5
      && R({}, { concurrency: 8 }, 4) === 8
      && R({}, { concurrency: 2 }, 8) === 2
      && R({}, { concurrency: 16 }, 8) === 8
      && R({}, { concurrency: 0 }, 4) === 4
      && R({}, null, 6) === 6
      && R({}, null, 16) === 8
      && R({}, null, null) === 8
      && runnerMod.DEFAULT_FETCH_CONCURRENCY === 8);
    ok("resolveFetchConcurrency rejects out-of-range explicit values", rejected9 && rejected0);
  }

  if (fails.length) {
    console.error("FAILED " + fails.length + " check(s):");
    for (const f of fails) console.error("  - " + f);
    process.exit(1);
  }
  console.log("all S4 runner checks passed (Node " + process.version + ", " + checks + " checks)");
}

main().catch((e) => {
  console.error("UNCAUGHT in screening_runner test: ", e && e.stack || e);
  process.exit(2);
});
