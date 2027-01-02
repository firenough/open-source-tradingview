// Stage v2 per-period validation for H4 and W1 (Node, offline).
//
// What is proved here:
//   * the W1 fixture (hub/tests/fixtures/screening/v2/w1_synth_bars.json) is a deterministic synthetic
//     weekly series (150 bars, 7-day steps, valid OHLCV) — not real market data;
//   * Lux Breaker Signals, run through the real PineTS runtime on the REAL H4 fixture (512 bars) and on
//     the synthetic W1 fixture, produces the registered events at exact bar indices;
//   * executor.evaluateConditions (the same pure evaluator the browser executor uses) turns those events
//     into matched / not_matched with the right matchedBar time+close and `within` window boundaries on
//     both H4 and W1, for single signals and same-script OR groups;
//   * stage configs for H4 / W1 validate for both scripts, and the registry lists M15/H4/W1 as verified.
//
// Unicorn (request.security / HTF) cannot run offline in Node: its H4/W1 behaviour (HTF period mapping
// H4->W1, W1->H1 via the script's "60" default slot, hit path, record fields) is covered by the browser
// suite hub/tests/screening_periods_ui.py with the real Vela worker engine.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const V11 = path.join(HERE, "fixtures", "screening", "v11");
const V2 = path.join(HERE, "fixtures", "screening", "v2");
const require = createRequire(import.meta.url);
const contract = require(path.join(ROOT, "hub", "screen", "contract.js"));
const fields = require(path.join(ROOT, "hub", "screen", "fields.js"));
const executor = require(path.join(ROOT, "hub", "screen", "executor.js"));
const stages = require(path.join(ROOT, "hub", "screen", "stages.js"));
const PINETS = path.join(ROOT, "build", "node_modules", "pinets", "dist", "pinets.min.cjs");
const { PineTS } = require(PINETS);

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };

const CAT = fields.STAGE_CATALOG;
const LUX_ID = "lux-breaker-signals";
const UNI_ID = "fxraptor-unicorn";
const LUX_BB = "script:lux-breaker-signals#SIG_LUX_BB_BULL";
const LUX_BEAR = "script:lux-breaker-signals#SIG_LUX_BB_BEAR";
const LUX_UP = "script:lux-breaker-signals#SIG_LUX_SIGNAL_UP";
const LUX_DN = "script:lux-breaker-signals#SIG_LUX_SIGNAL_DN";
const UNI_LONG = "script:fxraptor-unicorn#SIG_UNI_BULL";
const luxSource = fs.readFileSync(path.join(V11, "lux-breaker-signals.pine"), "utf8");
const BARS = JSON.parse(fs.readFileSync(path.join(V11, "ma2701_bars.json"), "utf8")).bars;
const H4 = BARS.H4;
const W1DOC = JSON.parse(fs.readFileSync(path.join(V2, "w1_synth_bars.json"), "utf8"));
const W1 = W1DOC.bars.W1;
const WEEK = 604800000;

// ---- 1. fixtures ---------------------------------------------------------------------------------
ok("W1 fixture is flagged synthetic and has 150 bars", W1DOC.synthetic === true && W1.length === 150, `${W1DOC.synthetic}/${W1.length}`);
ok("W1 fixture bars are weekly (Monday 2020-01-06 UTC start, 7-day steps, ascending)",
  W1[0].time === Date.UTC(2020, 0, 6) && W1.every((b, i) => i === 0 || b.time - W1[i - 1].time === WEEK)
  && W1[149].time === 1668384000000, `${W1[0].time}/${W1[149].time}`);
ok("W1 fixture OHLCV is structurally valid",
  W1.every((b) => Number.isFinite(b.open) && Number.isFinite(b.close) && b.high >= Math.max(b.open, b.close)
    && b.low <= Math.min(b.open, b.close) && b.volume > 0), "invalid OHLCV row");
ok("H4 fixture is the real 512-bar series (4h grid, ascending, keeps market gaps)",
  H4.length === 512 && H4.every((b, i) => i === 0 || (b.time > H4[i - 1].time && (b.time - H4[i - 1].time) % 14400000 === 0))
  && H4[491].close === 3456 && H4[491].time === 1797465600000,
  `${H4.length}/${H4[491].close}`);

// ---- 2. Lux on H4 / W1 through the real PineTS runtime -------------------------------------------
async function luxPlots(bars, pineTf) {
  const orig = { log: console.log, info: console.info, warn: console.warn };
  console.log = () => {}; console.info = () => {}; console.warn = () => {};
  let res;
  try { res = await new PineTS(bars, "SINA_MA2701", pineTf, bars.length).run(luxSource); }
  finally { console.log = orig.log; console.info = orig.info; console.warn = orig.warn; }
  const out = {};
  for (const k of ["SIG_LUX_BB_BULL", "SIG_LUX_BB_BEAR", "SIG_LUX_SIGNAL_UP", "SIG_LUX_SIGNAL_DN"]) {
    const v = res.plots[k];
    const arr = Array.isArray(v) ? v : (v && Array.isArray(v.data) ? v.data : null);
    if (!arr) throw new Error("missing Lux plot " + k);
    // PineTS rows carry {title, value, options}; the engine adapter attaches the bar time.
    out[k] = arr.map((x, i) => ({ time: bars[i].time, value: x && typeof x === "object" ? x.value : x }));
  }
  return out;
}
const truthyIdx = (plots, k) => plots[k].map((x, i) => ((x.value === true || (typeof x.value === "number" && x.value > 0)) ? i : -1)).filter((i) => i >= 0);

const H4_PLOTS = await luxPlots(H4, "240");
const W1_PLOTS = await luxPlots(W1, "W");
ok("Lux on real H4 (512 bars): BB_BULL at 163/248/277/376/491",
  JSON.stringify(truthyIdx(H4_PLOTS, "SIG_LUX_BB_BULL")) === "[163,248,277,376,491]", JSON.stringify(truthyIdx(H4_PLOTS, "SIG_LUX_BB_BULL")));
ok("Lux on real H4: BB_BEAR at 71/116/268, SIGNAL_UP none, SIGNAL_DN at 272/273",
  JSON.stringify(truthyIdx(H4_PLOTS, "SIG_LUX_BB_BEAR")) === "[71,116,268]"
  && JSON.stringify(truthyIdx(H4_PLOTS, "SIG_LUX_SIGNAL_UP")) === "[]"
  && JSON.stringify(truthyIdx(H4_PLOTS, "SIG_LUX_SIGNAL_DN")) === "[272,273]",
  JSON.stringify({ bear: truthyIdx(H4_PLOTS, "SIG_LUX_BB_BEAR"), up: truthyIdx(H4_PLOTS, "SIG_LUX_SIGNAL_UP"), dn: truthyIdx(H4_PLOTS, "SIG_LUX_SIGNAL_DN") }));
ok("Lux on synthetic W1 (150 bars): BB_BULL at 66, BB_BEAR at 138, SIGNAL_UP/DN none",
  JSON.stringify(truthyIdx(W1_PLOTS, "SIG_LUX_BB_BULL")) === "[66]" && JSON.stringify(truthyIdx(W1_PLOTS, "SIG_LUX_BB_BEAR")) === "[138]"
  && JSON.stringify(truthyIdx(W1_PLOTS, "SIG_LUX_SIGNAL_UP")) === "[]" && JSON.stringify(truthyIdx(W1_PLOTS, "SIG_LUX_SIGNAL_DN")) === "[]",
  JSON.stringify({ bull: truthyIdx(W1_PLOTS, "SIG_LUX_BB_BULL"), bear: truthyIdx(W1_PLOTS, "SIG_LUX_BB_BEAR"), up: truthyIdx(W1_PLOTS, "SIG_LUX_SIGNAL_UP"), dn: truthyIdx(W1_PLOTS, "SIG_LUX_SIGNAL_DN") }));

// ---- 3. executor window semantics on H4 / W1 -------------------------------------------------------
function evalLux(bars, plots, cond) {
  // executor.evaluateConditions requires every plot column to have exactly bars.length entries.
  const sliced = {};
  for (const k of Object.keys(plots)) sliced[k] = plots[k].slice(0, bars.length);
  return executor.evaluateConditions({ bars, conditions: [cond], catalog: CAT, plotsByScript: { [LUX_ID]: sliced }, logic: "and" });
}
const cBB5 = { field: LUX_BB, op: "is_true", within: 5 };
const cBear5 = { field: LUX_BEAR, op: "is_true", within: 5 };
const cGroup5 = { fields: [LUX_BB, LUX_BEAR], op: "is_true", within: 5 };

// H4: last BB_BULL event = bar 491 (2026-12-17T00:00Z, close 3456)
let r = evalLux(H4.slice(0, 494), H4_PLOTS, cBB5);
ok("H4 Lux BB_BULL: within 5 at cut 494 (window 489..493) matches bar 491 with its time+close",
  r.status === "ok" && r.matched === true && r.conditions[0].status === "matched"
  && r.conditions[0].matchedBar.time === H4[491].time && r.conditions[0].matchedBar.close === 3456
  && r.conditions[0].evaluatedBar.time === H4[493].time, JSON.stringify(r.conditions[0]));
ok("H4 Lux BB_BULL: within 5 at cut 496 (window 491..495) still matches (inclusive lower bound)",
  evalLux(H4.slice(0, 496), H4_PLOTS, cBB5).matched === true);
ok("H4 Lux BB_BULL: within 5 at cut 497 (window 492..496) no longer matches",
  evalLux(H4.slice(0, 497), H4_PLOTS, cBB5).matched === false);
ok("H4 Lux BB_BULL: within 5 at cut 501 (window 496..500) does not match",
  evalLux(H4.slice(0, 501), H4_PLOTS, cBB5).matched === false);
ok("H4 Lux BB_BULL: within 1 at cut 492 (last bar is the event bar 491) matches",
  evalLux(H4.slice(0, 492), H4_PLOTS, { field: LUX_BB, op: "is_true", within: 1 }).matched === true);

r = evalLux(H4.slice(0, 494), H4_PLOTS, cGroup5);
ok("H4 OR group (BB_BULL|BB_BEAR) within 5 at cut 494: matches only BB_BULL at bar 491",
  r.status === "ok" && r.matched === true && r.conditions[0].matches.length === 1
  && r.conditions[0].matches[0].field === LUX_BB && r.conditions[0].matchedBar.time === H4[491].time
  && r.conditions[0].matchedBar.close === H4[491].close, JSON.stringify(r.conditions[0]));
r = evalLux(H4.slice(0, 273), H4_PLOTS, cGroup5);
ok("H4 OR group within 5 at cut 273 (window 268..272): matches only BB_BEAR at bar 268",
  r.status === "ok" && r.matched === true && r.conditions[0].matches.length === 1
  && r.conditions[0].matches[0].field === LUX_BEAR && r.conditions[0].matchedBar.time === H4[268].time,
  JSON.stringify(r.conditions[0]));
ok("H4 Lux BB_BEAR: within 5 at cut 273 matches bar 268; at cut 501 (window 496..500) does not",
  evalLux(H4.slice(0, 273), H4_PLOTS, cBear5).conditions[0].matchedBar.time === H4[268].time
  && evalLux(H4.slice(0, 501), H4_PLOTS, cBear5).matched === false);

// W1: BB_BULL at bar 66, BB_BEAR at bar 138
r = evalLux(W1.slice(0, 69), W1_PLOTS, cBB5);
ok("W1 Lux BB_BULL: within 5 at cut 69 (window 64..68) matches bar 66 with its time+close",
  r.status === "ok" && r.matched === true && r.conditions[0].matchedBar.time === W1[66].time
  && r.conditions[0].matchedBar.close === W1[66].close && r.conditions[0].evaluatedBar.time === W1[68].time,
  JSON.stringify(r.conditions[0]));
ok("W1 Lux BB_BULL: window boundaries — cut 67 (62..66) and cut 71 (66..70) match; cut 66 (61..65) and cut 72 (67..71) do not",
  evalLux(W1.slice(0, 67), W1_PLOTS, cBB5).matched === true && evalLux(W1.slice(0, 66), W1_PLOTS, cBB5).matched === false
  && evalLux(W1.slice(0, 71), W1_PLOTS, cBB5).matched === true && evalLux(W1.slice(0, 72), W1_PLOTS, cBB5).matched === false);
ok("W1 Lux BB_BULL: within 5 at cut 150 (window 145..149) does not match",
  evalLux(W1.slice(0, 150), W1_PLOTS, cBB5).matched === false);
r = evalLux(W1.slice(0, 69), W1_PLOTS, cGroup5);
ok("W1 OR group within 5 at cut 69: matches only BB_BULL at bar 66",
  r.status === "ok" && r.matched === true && r.conditions[0].matches.length === 1
  && r.conditions[0].matches[0].field === LUX_BB && r.conditions[0].matchedBar.time === W1[66].time, JSON.stringify(r.conditions[0]));
r = evalLux(W1.slice(0, 142), W1_PLOTS, cGroup5);
ok("W1 OR group within 5 at cut 142 (window 137..141): matches only BB_BEAR at bar 138",
  r.status === "ok" && r.matched === true && r.conditions[0].matches.length === 1
  && r.conditions[0].matches[0].field === LUX_BEAR && r.conditions[0].matchedBar.time === W1[138].time, JSON.stringify(r.conditions[0]));
ok("W1 Lux BB_BEAR: within 5 at cut 142 matches bar 138; at cut 149 does not",
  evalLux(W1.slice(0, 142), W1_PLOTS, cBear5).conditions[0].matchedBar.time === W1[138].time
  && evalLux(W1.slice(0, 149), W1_PLOTS, cBear5).matched === false);

// ---- 4. stage configs + registry ------------------------------------------------------------------
const luxScript = CAT.getScript(LUX_ID);
const uniScript = CAT.getScript(UNI_ID);
function normCfg(o) {
  return stages.normalizeStageConfig(Object.assign({
    kind: "initial", parameterSource: "default", chartTimeframe: o.timeframe, lookback: 600,
  }, o), CAT);
}
const luxH4 = normCfg({ scriptId: LUX_ID, timeframe: "H4", signals: [LUX_BB], within: 5, parameters: luxScript.defaultParameters });
const luxW1 = normCfg({ scriptId: LUX_ID, timeframe: "W1", signals: [LUX_BB, LUX_BEAR], within: 5, parameters: luxScript.defaultParameters });
const uniH4 = normCfg({ scriptId: UNI_ID, timeframe: "H4", signals: [UNI_LONG], within: 5, parameters: uniScript.defaultParameters });
const uniW1 = normCfg({ scriptId: UNI_ID, timeframe: "W1", signals: [UNI_LONG], within: 5, parameters: uniScript.defaultParameters });
ok("stage config accepts Lux on H4 and W1 (single signal and OR group) with a recorded timeframe",
  luxH4.ok && luxH4.config.timeframe === "H4" && luxH4.config.label === "初筛"
  && luxW1.ok && luxW1.config.timeframe === "W1" && luxW1.config.signals.length === 2
  && luxW1.config.parametersHash === contract.parametersHash({ len: 5 }), JSON.stringify([luxH4.errors, luxW1.errors]));
ok("stage config accepts Unicorn on H4 and W1",
  uniH4.ok && uniH4.config.timeframe === "H4" && uniH4.config.scriptId === UNI_ID
  && uniW1.ok && uniW1.config.timeframe === "W1" && uniW1.config.scriptId === UNI_ID, JSON.stringify([uniH4.errors, uniW1.errors]));
ok("registry marks M15/H4/W1 verified for both scripts and still advertises M15/M30/H1/H4/D1/W1 support",
  uniScript.verifiedPeriods.join(",") === "M15,H4,W1" && luxScript.verifiedPeriods.join(",") === "M15,H4,W1"
  && ["M15", "M30", "H1", "H4", "D1", "W1"].every((tf) => uniScript.supportedPeriods.includes(tf) && luxScript.supportedPeriods.includes(tf)));

if (fails.length) {
  console.log(`\n${fails.length} screening_periods check(s) failed:`);
  for (const f of fails) console.log("  - " + f);
  process.exit(1);
}
console.log(`\nall screening_periods checks passed (node ${process.versions.node}, pinets ${(() => { try { return require(path.join(ROOT, "build", "node_modules", "pinets", "package.json")).version; } catch (e) { return "?"; } })()})`);
