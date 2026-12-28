// v1.1 Unicorn screen regression tests: catalog, OR logic, two script sources, HTF fetchSeries.
// Offline Node only; the two script fixtures are byte-identical copies of the screen copies.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const V11 = path.join(HERE, "fixtures", "screening", "v11");
const require = createRequire(import.meta.url);
const contract = require(path.join(ROOT, "hub", "screen", "contract.js"));
const fields = require(path.join(ROOT, "hub", "screen", "fields.js"));
const snapshot = require(path.join(ROOT, "hub", "screen", "snapshot.js"));
const executor = require(path.join(ROOT, "hub", "screen", "executor.js"));
const runnerMod = require(path.join(ROOT, "hub", "screen", "runner.js"));

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };
const T0 = 1797000000000;
const BARS = Array.from({ length: 30 }, (_, i) => ({ time: T0 + i * 900000, open: 10, high: 11, low: 9, close: 10, volume: 1 }));
const seriesAt = (idx) => BARS.map((b, i) => ({ time: b.time, value: i === idx ? 1 : 0 }));
const fieldA = fields.UNICORN_FIELDS[0].fieldId;
const fieldB = fields.UNICORN_FIELDS[1].fieldId;
const conditionA = { field: fieldA, op: "is_true", within: 5 };
const conditionB = { field: fieldB, op: "is_true", within: 5 };
const unicornConfig = {
  scriptId: fields.UNICORN_SCRIPT_ID, scriptHash: fields.UNICORN_SCRIPT_HASH,
  parameters: JSON.parse(JSON.stringify(fields.UNICORN_PARAMETERS)), parametersHash: fields.UNICORN_PARAMETERS_HASH,
};

// 1. Catalog and artifact identity.
const catCheck = contract.validateFieldCatalog(fields.SCREEN_CATALOG);
ok("v1.1 screen catalog validates two scripts", catCheck.ok, JSON.stringify(catCheck.errors));
ok("screen catalog exposes two Unicorn + four Lux Breaker events",
  fields.SCREEN_CATALOG.fields.length === 6
  && fields.UNICORN_FIELDS[0].fieldId === "script:fxraptor-unicorn#SIG_UNI_BULL"
  && fields.UNICORN_FIELDS[1].fieldId === "script:fxraptor-unicorn#SIG_UNI_BEAR"
  && fields.LUX_FIELDS.map((f) => f.fieldId).join(",") === "script:lux-breaker-signals#SIG_LUX_BB_BULL,script:lux-breaker-signals#SIG_LUX_BB_BEAR,script:lux-breaker-signals#SIG_LUX_SIGNAL_UP,script:lux-breaker-signals#SIG_LUX_SIGNAL_DN");
const unicornSource = fs.readFileSync(path.join(V11, "unicorn-model-fxraptor-alpha.pine"), "utf8");
ok("Unicorn fixture/source hash matches catalog", contract.sha256Hex(unicornSource) === fields.UNICORN_SCRIPT_HASH);
ok("Unicorn fixed parameters hash matches catalog", contract.parametersHash(fields.UNICORN_PARAMETERS) === fields.UNICORN_PARAMETERS_HASH);
ok("Unicorn fields are event/is_true/within with M15 only",
  fields.UNICORN_FIELDS.every((f) => f.kind === "event" && f.allowedOps.length === 1 && f.allowedOps[0] === "is_true"
    && f.defaultCondition.op === "is_true" && f.defaultCondition.within === 5 && f.supportedPeriods.join(",") === "M15"));
const luxSource = fs.readFileSync(path.join(V11, "lux-breaker-signals.pine"), "utf8");
ok("Lux fixture/source hash matches catalog", contract.sha256Hex(luxSource) === fields.LUX_SCRIPT_HASH);
ok("Lux fixed parameters hash matches catalog", contract.parametersHash(fields.LUX_PARAMETERS) === fields.LUX_PARAMETERS_HASH);
ok("Lux fields are event/is_true/within with M15 only",
  fields.LUX_FIELDS.every((f) => f.kind === "event" && f.allowedOps.length === 1 && f.allowedOps[0] === "is_true"
    && f.defaultCondition.op === "is_true" && f.defaultCondition.within === 5 && f.supportedPeriods.join(",") === "M15"));

// 2. OR / AND evaluation on the Unicorn plots (event windows and no short-circuit).
const plotsOnlyBull = { "fxraptor-unicorn": { SIG_UNI_BULL: seriesAt(28), SIG_UNI_BEAR: seriesAt(0) } };
const evalPair = (logic, plots) => executor.evaluateConditions({
  bars: BARS, conditions: [conditionA, conditionB], catalog: fields.UNICORN_CATALOG, plotsByScript: plots, logic,
});
const orOne = evalPair("or", plotsOnlyBull);
const andOne = evalPair("and", plotsOnlyBull);
ok("OR: one matched condition is enough; the other still evaluates", orOne.status === "ok" && orOne.matched === true
  && orOne.conditions[0].status === "matched" && orOne.conditions[1].status === "not_matched");
ok("AND: one matched + one not_matched is false", andOne.status === "ok" && andOne.matched === false);
const plotsBoth = { "fxraptor-unicorn": { SIG_UNI_BULL: seriesAt(28), SIG_UNI_BEAR: seriesAt(27) } };
ok("OR: none matched is false", evalPair("or", { "fxraptor-unicorn": { SIG_UNI_BULL: seriesAt(0), SIG_UNI_BEAR: seriesAt(0) } }).matched === false);
ok("AND: both matched is true", evalPair("and", plotsBoth).matched === true);
const orIssue = evalPair("or", { "fxraptor-unicorn": { SIG_UNI_BULL: seriesAt(28) } });
ok("OR still reports a missing-column issue (no silent false/true fallback)",
  orIssue.status === "issue" && orIssue.matched === undefined && orIssue.conditions[0].status === "matched" && orIssue.conditions[1].status === "issue");

// 2b. v1.2 same-script multi-signal group: one condition selecting both directions = OR.
const groupCond = { fields: [fieldA, fieldB], op: "is_true", within: 5 };
const gv = contract.validateCondition(groupCond, fields.SCREEN_CATALOG);
ok("same-script signal group validates and normalizes with sorted fields", gv.ok
  && gv.condition.fields.length === 2 && gv.condition.fields.slice().sort().join(",") === [fieldA, fieldB].sort().join(","), JSON.stringify(gv));
const groupedOne = executor.evaluateConditions({ bars: BARS, conditions: [groupCond], catalog: fields.SCREEN_CATALOG, plotsByScript: plotsOnlyBull, logic: "and" });
ok("group OR wins when only one selected direction is true", groupedOne.status === "ok" && groupedOne.matched === true
  && groupedOne.conditions[0].fields.length === 2 && groupedOne.conditions[0].matches.length === 1
  && groupedOne.conditions[0].matches[0].field === fieldA && groupedOne.conditions[0].matchedBar.time === BARS[28].time, JSON.stringify(groupedOne));
const groupedBoth = executor.evaluateConditions({ bars: BARS, conditions: [groupCond], catalog: fields.SCREEN_CATALOG, plotsByScript: plotsBoth, logic: "and" });
ok("group OR records every matched signal and makes matchedBar the latest one",
  groupedBoth.status === "ok" && groupedBoth.matched === true && groupedBoth.conditions[0].matches.length === 2
  && groupedBoth.conditions[0].matchedBar.time === BARS[28].time
  && groupedBoth.conditions[0].matches.some((m) => m.field === fieldB && m.matchedBar.time === BARS[27].time), JSON.stringify(groupedBoth.conditions[0]));
const mixed = contract.validateCondition({ fields: [fieldA, "script:lux-breaker-signals#SIG_LUX_BB_BULL"], op: "is_true", within: 5 }, fields.SCREEN_CATALOG);
ok("one condition cannot mix two scripts", !mixed.ok && mixed.errors.some((e) => e.code === "group_scripts_mixed"), JSON.stringify(mixed));
const mixedBase = contract.validateCondition({ fields: [fieldA, "bar.close"], op: "is_true", within: 5 }, fields.SCREEN_CATALOG);
ok("one condition cannot mix base fields/signals", !mixedBase.ok, JSON.stringify(mixedBase));

// 3. Two different script sources on one executor (A breaker event, B Unicorn bull).
const FIELDS = fields.CATALOG.fields.concat(fields.UNICORN_FIELDS);
const MERGED = {
  version: "unicorn-two-script-test",
  fields: FIELDS,
  getField(id) { return FIELDS.find((f) => f.fieldId === id) || null; },
  listFields() { return FIELDS; },
  scriptFields(id) { return FIELDS.filter((f) => f.fieldId.startsWith("script:" + id + "#")); },
};
const breakerSource = fs.readFileSync(path.join(V11, "unicorn-breaker-block.pine"), "utf8");
const sources = { "breaker-fvg": breakerSource, "fxraptor-unicorn": unicornSource };
const breakerCfg = {
  scriptId: "breaker-fvg", scriptHash: fields.BREAKER_SCRIPT_HASH,
  parameters: JSON.parse(JSON.stringify(fields.BREAKER_PARAMETERS)), parametersHash: fields.BREAKER_PARAMETERS_HASH,
};
const bothConfigs = [breakerCfg, unicornConfig];
let prepareCalls = 0, executeCalls = 0;
const mockEngine = {
  async prepare(source, key) { prepareCalls++; return { key }; },
  async execute(handle, opts) {
    executeCalls++;
    const fx = handle.key.includes("fxraptor-unicorn");
    return fx
      ? { plots: { SIG_UNI_BULL: seriesAt(0), SIG_UNI_BEAR: seriesAt(0) } }
      : { plots: { SIG_UNI_FORM: seriesAt(28) } };
  },
  terminate() {},
};
const ex = new executor.ScreenExecutor({ engines: [mockEngine], catalog: MERGED, sources, maxConcurrency: 1 });
const prep = await ex.prepare({ scriptConfigs: bothConfigs });
ok("executor prepares both script sources once per worker", prep.scripts === 2 && prep.prepareCalls === 2 && prepareCalls === 2, JSON.stringify({ prep, prepareCalls }));
const conditionsBothScripts = [{ field: "script:breaker-fvg#SIG_UNI_FORM", op: "is_true", within: 5 }, conditionA];
const orTwo = await ex.execute({ symbol: "TWO", timeframe: "M15", conditions: conditionsBothScripts, scriptConfigs: bothConfigs, logic: "or", bars: BARS });
const andTwo = await ex.execute({ symbol: "TWO", timeframe: "M15", conditions: conditionsBothScripts, scriptConfigs: bothConfigs, logic: "and", bars: BARS });
ok("two-script OR: breaker matched + Unicorn not_matched => matched", orTwo.status === "ok" && orTwo.matched === true
  && orTwo.conditions[0].status === "matched" && orTwo.conditions[1].status === "not_matched", JSON.stringify(orTwo));
ok("two-script AND: same two statuses => not matched", andTwo.status === "ok" && andTwo.matched === false, JSON.stringify(andTwo));
ok("two-script execute runs both scripts per symbol on the same slot", executeCalls === 4 && ex._slots[0].preparedByScript.size === 2,
  JSON.stringify({ executeCalls, prepared: ex._slots[0].preparedByScript && ex._slots[0].preparedByScript.size }));
ok("two-script run records logic in validation result", contract.validateRunConditions({ conditions: conditionsBothScripts, scriptConfigs: bothConfigs, timeframe: "M15", logic: "or" }, MERGED).logic === "or");

// 4. Runner supplies HTF bars through fetchSeries with the run's cutoff and closed filter.
const CALLS = [];
const htfSeries = (tf, n) => Array.from({ length: n }, (_, i) => ({
  time: (T0 + i * 900000) / 1000, open: 10, high: 11, low: 9, close: 10, volume: 1,
}));
let seen = null;
const fakeExec = {
  concurrency: 1,
  async prepare() { return { scripts: 0, workers: 0, prepareCalls: 0 }; },
  beginRun(runId) { return runId; },
  async execute(p) {
    const h4 = await p.fetchSeries(p.symbol, "240", { from: T0, to: T0 + 30 * 900000 });
    const d1 = await p.fetchSeries(p.symbol, "1D", { from: T0, to: T0 + 30 * 900000 });
    const unsupported = await p.fetchSeries(p.symbol, "150", { from: T0, to: T0 + 30 * 900000 });
    seen = { logic: p.logic, h4: h4.length, d1: d1.length, unsupported: unsupported.length, ms: h4[0] && h4[0].time };
    return {
      symbol: p.symbol, status: "ok", matched: h4.length > 0 && d1.length > 0 && unsupported.length === 0,
      conditions: [], issues: [], barsCount: p.bars.length, firstBarTime: p.bars[0].time, lastBarTime: p.bars[p.bars.length - 1].time,
      barsHash: snapshot.barsHash(p.bars),
    };
  },
  cancel() {}, dispose() {},
};
const fetchMock = async (url) => {
  const u = new URL(url, "http://test.invalid");
  const tf = u.searchParams.get("tf");
  CALLS.push({ path: u.pathname, tf, limit: u.searchParams.get("limit"), to: u.searchParams.get("to"), now: u.searchParams.get("now"), closed: u.searchParams.get("closed") });
  if (u.pathname !== "/api/bars") throw new Error("unexpected fetch " + u.pathname);
  const body = tf === "H4" ? htfSeries("H4", 20) : tf === "D1" ? htfSeries("D1", 20) : htfSeries("M15", 30);
  return { ok: true, status: 200, json: async () => body };
};
const r = new runnerMod.ScreenRunner({
  executor: fakeExec, catalog: fields.UNICORN_CATALOG, fetch: fetchMock, logging: false,
  now: () => T0 + 1000,
});
const start = T0;
const pool = { source: "sina", contractType: "listed_month", fallbackReason: null, poolVersion: "unicorn-test-pool", instruments: [
  { symbol: "SINA_TEST", code: "TEST", name: "Test", exchange: "SHFE", status: "active" },
] };
const handle = r.startRun({
  runId: "unicorn-htf-test", pool, exchanges: ["SHFE"], timeframe: "M15", lookback: 30,
  conditions: [conditionA], logic: "or", scriptConfigs: [unicornConfig], sources: { "fxraptor-unicorn": unicornSource },
  startedAt: start, dataCutoff: start, logging: false,
});
const done = await handle.done;
const htfCalls = CALLS.filter((c) => c.tf === "H4" || c.tf === "D1");
ok("runner completes the Unicorn HTF run", done.status === "done" && done.results && done.results.length === 1 && done.results[0].status === "ok"
  && done.results[0].matched === true, JSON.stringify(done));
ok("runner fetched H4 + D1 via the injected fetchSeries callback", htfCalls.length === 2 && seen && seen.h4 === 20 && seen.d1 === 20
  && seen.unsupported === 0, JSON.stringify({ htfCalls, seen }));
ok("runner HTF URL uses closed=1, dataCutoff as now/to, and the native period",
  htfCalls.every((c) => c.path === "/api/bars" && c.closed === "1" && c.now === String(start) && c.to === String(start)
    && (c.tf === "H4" || c.tf === "D1") && c.limit === (c.tf === "H4" ? "512" : "189")), JSON.stringify(htfCalls));
ok("runner passes OR logic to the executor", seen && seen.logic === "or", JSON.stringify(seen));
ok("runner result carries the OR snapshot", done.snapshot && done.snapshot.logic === "or", JSON.stringify(done.snapshot));
r.dispose();

if (fails.length) {
  console.error(`FAILED ${fails.length} check(s) in screening_unicorn.mjs (node ${process.version}):`);
  for (const f of fails) console.error("  - " + f);
  process.exit(1);
}
console.log("all screening_unicorn checks passed");
