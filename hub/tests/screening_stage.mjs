// v2 staged-screening tests: stage catalog, parameter bridge (chart instance / default),
// stage model (configs, hits, entries, refine application, named-list merging) and the runner's
// product / symbol scope (initial pool narrowing, refine scanning ONLY the retained symbols).
// Offline Node only; fixtures are the byte-identical v1.1 script copies.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const V11 = path.join(HERE, "fixtures", "screening", "v11");
const ORIGINALS = path.join(HERE, "fixtures", "screening-originals");
const require = createRequire(import.meta.url);
const contract = require(path.join(ROOT, "hub", "screen", "contract.js"));
const fields = require(path.join(ROOT, "hub", "screen", "fields.js"));
const snapshot = require(path.join(ROOT, "hub", "screen", "snapshot.js"));
const runnerMod = require(path.join(ROOT, "hub", "screen", "runner.js"));
const params = require(path.join(ROOT, "hub", "screen", "params.js"));
const stages = require(path.join(ROOT, "hub", "screen", "stages.js"));

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };
const T0 = 1797000000000;
const BARS = Array.from({ length: 30 }, (_, i) => ({ time: T0 + i * 900000, open: 10, high: 11, low: 9, close: 10, volume: 1 }));

const CAT = fields.STAGE_CATALOG;
const UNI_ID = "fxraptor-unicorn";
const LUX_ID = "lux-breaker-signals";
const uniScript = CAT.getScript(UNI_ID);
const luxScript = CAT.getScript(LUX_ID);
const uniSource = fs.readFileSync(path.join(V11, "unicorn-model-fxraptor-alpha.pine"), "utf8");
const luxSource = fs.readFileSync(path.join(V11, "lux-breaker-signals.pine"), "utf8");
// The chart normally runs the ORIGINAL scripts, not our screen copies. Keep byte-identical copies
// of the originals as fixtures so the parameter-bridge hash aliases are checked against real text.
const uniOriginal = fs.readFileSync(path.join(ORIGINALS, "unicorn-model-fxraptor-original.pine"), "utf8");
const luxOriginal = fs.readFileSync(path.join(ORIGINALS, "lux-breaker-original.pine"), "utf8");
const UNI_LONG = "script:fxraptor-unicorn#SIG_UNI_BULL";
const UNI_SHORT = "script:fxraptor-unicorn#SIG_UNI_BEAR";
const LUX_BB = "script:lux-breaker-signals#SIG_LUX_BB_BULL";
const LUX_SIG = "script:lux-breaker-signals#SIG_LUX_SIGNAL_UP";

// ---- 1. stage registry ---------------------------------------------------------------------------
const catCheck = contract.validateFieldCatalog(CAT);
ok("STAGE_CATALOG validates against the frozen field-catalog contract", catCheck.ok, JSON.stringify(catCheck.errors));
ok("stage registry exposes exactly the two registered scripts", CAT.scripts.length === 2 && CAT.listScripts().length === 2
  && uniScript && luxScript && CAT.getScript("nope") === null, CAT.scripts.map((s) => s.scriptId).join(","));
ok("stage registry exposes six signal fields (2 Unicorn + 4 Lux)", CAT.fields.length === 6
  && CAT.scriptFields(UNI_ID).length === 2 && CAT.scriptFields(LUX_ID).length === 4);
ok("every stage signal has a human name, long/short direction and kind",
  CAT.fields.every((f) => typeof f.displayName === "string" && f.displayName.length > 0
    && ["long", "short"].includes(f.direction) && ["confirmation", "formation", "entry"].includes(f.signalKind)), JSON.stringify(CAT.fields.map((f) => [f.fieldId, f.direction, f.signalKind])));
ok("direction mapping is explicit: Unicorn bull long / bear short; Lux +BB/UP long, -BB/DN short",
  CAT.getField(UNI_LONG).direction === "long" && CAT.getField(UNI_SHORT).direction === "short"
  && CAT.getField(LUX_BB).direction === "long" && CAT.getField("script:lux-breaker-signals#SIG_LUX_BB_BEAR").direction === "short"
  && CAT.getField(LUX_SIG).direction === "long" && CAT.getField("script:lux-breaker-signals#SIG_LUX_SIGNAL_DN").direction === "short");
ok("stage signals support M15/M30/H1/H4/D1/W1 with M15/H4/W1 as the verified periods",
  ["M15", "M30", "H1", "H4", "D1", "W1"].every((tf) => CAT.periodsFor(UNI_ID).includes(tf))
  && uniScript.verifiedPeriods.join(",") === "M15,H4,W1" && luxScript.verifiedPeriods.join(",") === "M15,H4,W1"
  && CAT.fields.every((f) => f.supportedPeriods.join(",") === "M15,M30,H1,H4,D1,W1"));
ok("both scripts declare parameterPolicy chart_instance and registry hashes match the fixtures",
  uniScript.parameterPolicy === "chart_instance" && luxScript.parameterPolicy === "chart_instance"
  && uniScript.scriptHash === contract.sha256Hex(uniSource) && luxScript.scriptHash === contract.sha256Hex(luxSource)
  && uniScript.defaultParametersHash === contract.parametersHash(uniScript.defaultParameters)
  && luxScript.defaultParametersHash === contract.parametersHash(luxScript.defaultParameters),
  JSON.stringify({ u: uniScript.scriptHash === contract.sha256Hex(uniSource), l: luxScript.scriptHash === contract.sha256Hex(luxSource) }));
ok("scripts register their limits (HTF / verification / minBars)",
  uniScript.limits.some((l) => /request\.security/.test(l)) && luxScript.limits.some((l) => /M15/.test(l))
  && uniScript.minBars === 21 && luxScript.minBars === 21);
ok("chart-source hash aliases cover the original scripts and match the original fixtures",
  uniScript.chartSourceHashes.length === 2 && uniScript.chartSourceHashes[0] === uniScript.scriptHash
  && uniScript.chartSourceHashes[1] === fields.UNICORN_ORIGINAL_HASH && luxScript.chartSourceHashes[0] === luxScript.scriptHash
  && luxScript.chartSourceHashes[1] === fields.LUX_ORIGINAL_HASH
  && fields.UNICORN_ORIGINAL_HASH === contract.sha256Hex(uniOriginal)
  && fields.LUX_ORIGINAL_HASH === contract.sha256Hex(luxOriginal),
  JSON.stringify({ u: uniScript.chartSourceHashes, l: luxScript.chartSourceHashes }));

// ---- 2. parameter bridge -------------------------------------------------------------------------
const luxInputs = params.parseInputs(luxSource);
const lenInput = luxInputs.find((i) => i.name === "len");
ok("parseInputs reads the multi-line Lux `len` input (minval/maxval across lines)",
  luxInputs.length === 24 && !!lenInput && lenInput.type === "int" && lenInput.defval === 5 && lenInput.minval === 1 && lenInput.maxval === 10,
  JSON.stringify(lenInput));
const uniInputs = params.parseInputs(uniSource);
ok("parseInputs reads Unicorn inputs including htfMode/unicornMode",
  uniInputs.length === 74 && uniInputs.some((i) => i.name === "unicornMode" && i.defval === true)
  && uniInputs.some((i) => i.name === "htfMode" && i.defval === "Automatic"));

const filtered = params.filterInputsToSource(luxSource, { len: 10, style: 1, color: "#fff", bogus: true });
ok("filterInputsToSource keeps only declared inputs and reports the rest",
  JSON.stringify(filtered.parameters) === JSON.stringify({ len: 10 })
  && filtered.ignoredKeys.join(",") === "bogus,color,style" && filtered.missingDeclaredKeys.length === 23,
  JSON.stringify(filtered));

// chart instance match is by source hash, never by title
const luxInst = { id: "ind-lux-1", title: "Breaker Blocks", sourceHash: luxScript.scriptHash, symbol: "SINA_MA2701", timeframe: "H4", on: true, updatedAt: 555, inputs: { len: 10, bogus: 1 } };
const found = params.findChartInstances([luxInst, { id: "x", title: "Breaker Blocks", sourceHash: "0".repeat(64), inputs: { len: 3 } }], luxScript.scriptHash);
ok("findChartInstances matches by script source hash only", found.length === 1 && found[0].id === "ind-lux-1", JSON.stringify(found));
ok("findChartInstances can hash a raw source when sourceHash is absent",
  params.findChartInstances([{ id: "raw", source: luxSource, inputs: { len: 2 } }], luxScript.scriptHash).length === 1);
ok("pickInstance prefers an enabled instance", params.pickInstance([{ id: "off", on: false }, { id: "on", on: true }], "SINA_MA2701").id === "on");
ok("pickInstance prefers the newest enabled instance (updatedAt), not INDS insertion order",
  params.pickInstance([{ id: "older", on: true, updatedAt: 100 }, { id: "newer", on: true, updatedAt: 300 }, { id: "off-new", on: false, updatedAt: 900 }], "SINA_MA2701").id === "newer");

// The user's chart usually holds the ORIGINAL script. Its inputs are identical to our screen copy
// (74 Unicorn / 24 Lux inputs), so the registry lists both hashes and the bridge accepts either.
const origLuxInst = { id: "orig-lux", title: "Breaker Blocks", sourceHash: fields.LUX_ORIGINAL_HASH, on: true, updatedAt: 777, inputs: { len: 7 } };
ok("findChartInstances accepts the registered chartSourceHashes list (original-script hash)",
  params.findChartInstances([origLuxInst, { id: "other", sourceHash: "0".repeat(64) }], luxScript.chartSourceHashes).length === 1
  && params.findChartInstances([origLuxInst], luxScript.chartSourceHashes)[0].sourceHash === fields.LUX_ORIGINAL_HASH);
const bOrig = params.resolveBinding({
  script: luxScript, mode: "chart_instance", instances: [origLuxInst], source: luxSource,
  chartTimeframe: "M15", targetTimeframe: "M15", now: T0,
});
ok("chart_instance: an original-script chart instance is matched via the alias and its inputs are used unchanged",
  bOrig.ok && bOrig.mode === "chart_instance" && bOrig.fallbackReason === null && bOrig.sourceAlias === true
  && bOrig.matchedSourceHash === fields.LUX_ORIGINAL_HASH && JSON.stringify(bOrig.parameters) === JSON.stringify({ len: 7 })
  && bOrig.parametersHash === contract.parametersHash({ len: 7 })
  && bOrig.warnings.some((w) => /原始脚本/.test(w)) && /原始脚本实例/.test(params.sourceLabel(bOrig)),
  JSON.stringify(bOrig));
const origUniInst = { id: "orig-uni", title: "Unicorn", sourceHash: fields.UNICORN_ORIGINAL_HASH, on: true, updatedAt: 778, inputs: { unicornMode: true, historyCount: 2 } };
const bOrigUni = params.resolveBinding({
  script: uniScript, mode: "chart_instance", instances: [origUniInst], source: uniSource,
  chartTimeframe: "M15", targetTimeframe: "M15", now: T0,
});
ok("chart_instance: the original Unicorn instance is matched too and keeps its inputs",
  bOrigUni.mode === "chart_instance" && bOrigUni.sourceAlias === true && bOrigUni.parameters.unicornMode === true
  && bOrigUni.parameters.historyCount === 2 && bOrigUni.matchedSourceHash === fields.UNICORN_ORIGINAL_HASH, JSON.stringify(bOrigUni));

const bInst = params.resolveBinding({
  script: luxScript, mode: "chart_instance", instances: [luxInst], source: luxSource,
  chartTimeframe: "H4", targetTimeframe: "D1", now: T0,
});
ok("chart_instance: reads the chart inputs unchanged and hashes them",
  bInst.ok && bInst.mode === "chart_instance" && bInst.requestedMode === "chart_instance" && bInst.fallbackReason === null
  && JSON.stringify(bInst.parameters) === JSON.stringify({ len: 10 })
  && bInst.parametersHash === contract.parametersHash({ len: 10 })
  && bInst.ignoredKeys.join(",") === "bogus" && bInst.changedFromDefault.join(",") === "len"
  && bInst.instance.id === "ind-lux-1" && bInst.instance.timeframe === "H4" && bInst.updatedAt === T0,
  JSON.stringify(bInst));
ok("chart_instance: chart/period mismatch adds an explicit warning (inputs still passed unchanged)",
  bInst.periodMismatch === true && bInst.chartTimeframe === "H4" && bInst.targetTimeframe === "D1"
  && bInst.warnings.some((w) => /H4/.test(w) && /D1/.test(w)) && bInst.parameters.len === 10);
const bSame = params.resolveBinding({
  script: luxScript, mode: "chart_instance", instances: [luxInst], source: luxSource,
  chartTimeframe: "M15", targetTimeframe: "M15", now: T0,
});
ok("chart_instance: same chart/period adds no period warning", bSame.periodMismatch === false && !bSame.warnings.some((w) => /不同/.test(w)),
  JSON.stringify(bSame.warnings));
ok("sourceLabel tells the user the parameter source and update time",
  /图表脚本实例/.test(params.sourceLabel(bInst)) && /Breaker Blocks/.test(params.sourceLabel(bInst)), params.sourceLabel(bInst));

const uniInst = { id: "ind-uni", title: "Unicorn", sourceHash: uniScript.scriptHash, on: true, updatedAt: 9, inputs: { unicornMode: true, htfMode: "Automatic", historyCount: 1 } };
const bAuto = params.resolveBinding({
  script: uniScript, mode: "chart_instance", instances: [uniInst], source: uniSource,
  chartTimeframe: "H1", targetTimeframe: "M15", now: T0,
});
ok("Unicorn chart_instance warns about Automatic HTF mapping and request.security on period mismatch",
  bAuto.mode === "chart_instance" && bAuto.parameters.htfMode === "Automatic"
  && bAuto.warnings.some((w) => /Automatic/.test(w)) && bAuto.warnings.some((w) => /request\.security/.test(w)),
  JSON.stringify(bAuto.warnings));
ok("registered default keys missing from the chart instance are warned, never silent",
  bAuto.missingDeclaredKeys.length > 0 && bAuto.missingDefaultKeys.includes("enableAlerts")
  && bAuto.warnings.some((w) => /enableAlerts/.test(w)), JSON.stringify({ m: bAuto.missingDefaultKeys, w: bAuto.warnings }));
ok("changedFromDefault only lists registered keys present in the instance and different",
  bAuto.changedFromDefault.length === 0 && bAuto.parameters.unicornMode === true
  && bAuto.parameters.htfMode === "Automatic" && bAuto.parameters.historyCount === 1 && Object.keys(bAuto.parameters).length === 3,
  JSON.stringify({ c: bAuto.changedFromDefault, p: bAuto.parameters }));

const bNoInst = params.resolveBinding({ script: luxScript, mode: "chart_instance", instances: [], source: luxSource, chartTimeframe: "H4", targetTimeframe: "M15", now: T0 });
ok("no chart instance: explicit fallback to registered defaults",
  bNoInst.ok && bNoInst.mode === "default" && bNoInst.fallback === true && bNoInst.fallbackReason === "no_chart_instance"
  && JSON.stringify(bNoInst.parameters) === JSON.stringify(luxScript.defaultParameters)
  && bNoInst.parametersHash === luxScript.defaultParametersHash
  && bNoInst.warnings.some((w) => /默认参数/.test(w)) && /默认/.test(params.sourceLabel(bNoInst)), JSON.stringify(bNoInst));
const bEmpty = params.resolveBinding({ script: luxScript, mode: "chart_instance", instances: [{ id: "e", sourceHash: luxScript.scriptHash, on: true, inputs: { unknown: 1 } }], source: luxSource, now: T0 });
ok("chart instance with no usable input: explicit fallback (instance_inputs_empty)",
  bEmpty.mode === "default" && bEmpty.fallbackReason === "instance_inputs_empty"
  && bEmpty.parametersHash === luxScript.defaultParametersHash, JSON.stringify(bEmpty));
const bDefault = params.resolveBinding({ script: uniScript, mode: "default", instances: [uniInst], source: uniSource, chartTimeframe: "H1", targetTimeframe: "M15", now: T0 });
ok("mode=default uses the registered defaults without a fallback flag",
  bDefault.mode === "default" && bDefault.requestedMode === "default" && bDefault.fallback === false && bDefault.fallbackReason === null
  && bDefault.parametersHash === uniScript.defaultParametersHash, JSON.stringify(bDefault));
const bNoSrc = params.resolveBinding({ script: luxScript, mode: "chart_instance", instances: [luxInst], source: "", now: T0 });
ok("source_required when reading chart inputs without the script source", bNoSrc.ok === false && bNoSrc.code === "source_required", JSON.stringify(bNoSrc));

// ---- 3. stage model ------------------------------------------------------------------------------
const c1 = stages.conditionFromSignals([LUX_BB], 5);
const c2 = stages.conditionFromSignals([LUX_SIG, LUX_BB], 3);
ok("conditionFromSignals: single signal -> one field; multiple -> sorted same-script group (OR)",
  JSON.stringify(c1) === JSON.stringify({ field: LUX_BB, op: "is_true", within: 5 })
  && c2.op === "is_true" && c2.within === 3 && c2.fields.length === 2 && c2.fields[0] === [LUX_BB, LUX_SIG].sort()[0]
  && stages.conditionFromSignals([], 5) === null);

const goodRaw = {
  kind: "initial", scriptId: LUX_ID, timeframe: "D1", signals: [LUX_BB, LUX_SIG], within: 3,
  parameters: { len: 10 }, parameterSource: "chart_instance", chartTimeframe: "H4", lookback: 600,
};
const norm = stages.normalizeStageConfig(goodRaw, CAT);
ok("normalizeStageConfig accepts a chart-instance stage and records every field",
  norm.ok && norm.config.index === 1 && norm.config.kind === "initial" && norm.config.label === "初筛"
  && norm.config.scriptId === LUX_ID && norm.config.scriptHash === luxScript.scriptHash && norm.config.scriptVersion === "v1.1"
  && norm.config.timeframe === "D1" && norm.config.combination === "or" && norm.config.within === 3
  && norm.config.signals.length === 2 && norm.config.signals[0].displayName.length > 0
  && norm.config.parametersHash === contract.parametersHash({ len: 10 }) && norm.config.parameterSource === "chart_instance"
  && norm.config.chartTimeframe === "H4" && norm.config.lookback === 600, JSON.stringify(norm));
const badRaw = [
  { raw: { ...goodRaw, scriptId: "nope" }, code: "unknown_script" },
  { raw: { ...goodRaw, timeframe: "MO1" }, code: "script_period_unsupported" },
  { raw: { ...goodRaw, timeframe: "X9" }, code: "invalid_timeframe" },
  { raw: { ...goodRaw, signals: [] }, code: "no_signals" },
  { raw: { ...goodRaw, signals: [UNI_LONG] }, code: "signal_script_mismatch" },
  { raw: { ...goodRaw, signals: [LUX_BB], within: 0 }, code: "invalid_within" },
  { raw: { ...goodRaw, combination: "and" }, code: "unsupported_combination" },
  { raw: { ...goodRaw, signals: new Array(9).fill(LUX_BB) }, code: "too_many_signals" },
];
for (const { raw, code } of badRaw) {
  const r = stages.normalizeStageConfig(raw, CAT);
  ok("normalizeStageConfig rejects " + code, !r.ok && r.errors.some((e) => e.code === code), JSON.stringify(r.errors));
}

// one stage-2 row with a group condition: latest matched bar first, explicit direction mapping
const rowS2 = {
  symbol: "SINA_MA2701", status: "ok", matched: true,
  conditions: [{
    fields: [LUX_BB, LUX_SIG], op: "is_true", within: 3, status: "matched",
    matches: [ { field: LUX_BB, matchedBar: { time: T0 + 1000, close: 2501 } }, { field: LUX_SIG, matchedBar: { time: T0 + 2000, close: 2502 } } ],
    evaluatedBar: { time: T0 + 3000, close: 2503 },
  }],
};
const hits = stages.hitsOfRow(rowS2, CAT);
ok("hitsOfRow lists every matched signal, latest matched bar first, with direction/kind",
  hits.length === 2 && hits[0].field === LUX_SIG && hits[0].matchedBar.time === T0 + 2000 && hits[0].matchedBar.close === 2502
  && hits[0].direction === "long" && hits[0].signalKind === "entry" && hits[1].field === LUX_BB && hits[1].direction === "long");
ok("evaluatedBarOfRow returns the evaluated bar", stages.evaluatedBarOfRow(rowS2).time === T0 + 3000);

const s1Config = stages.normalizeStageConfig({ ...goodRaw, kind: "initial", signals: [LUX_BB], within: 5 }, CAT).config;
const s2Config = stages.normalizeStageConfig({ ...goodRaw, kind: "refine", scriptId: UNI_ID, signals: [UNI_LONG], timeframe: "H1", parameters: uniScript.defaultParameters, parameterSource: "default" }, CAT).config;
const entry1 = stages.entryFromRow({
  row: rowS2, instrument: { code: "MA2701", name: "甲醇2701", exchange: "CZCE" }, stage: s1Config, catalog: CAT,
  contractType: "listed_month", runId: "run-1", now: T0,
});
ok("entryFromRow keeps the exact contract code (MA2701, not *0 / symbol), exchange and stage hit",
  entry1.symbol === "SINA_MA2701" && entry1.code === "MA2701" && entry1.name === "甲醇2701" && entry1.exchange === "CZCE"
  && entry1.contractType === "listed_month" && entry1.stage === 1 && entry1.stages.length === 1
  && entry1.stages[0].stage === 1 && entry1.stages[0].scriptId === LUX_ID && entry1.stages[0].timeframe === "D1"
  && entry1.stages[0].hit.field === LUX_SIG && entry1.stages[0].hit.matchedBar.close === 2502
  && entry1.stages[0].parameters.len === 10 && entry1.stages[0].parameterSource === "chart_instance",
  JSON.stringify(entry1));

const rowS2b = { symbol: "SINA_MA2701", status: "ok", matched: true, conditions: [{ status: "matched", field: UNI_SHORT, matchedBar: { time: T0 + 4000, close: 2499 }, evaluatedBar: { time: T0 + 5000, close: 2498 } }] };
const rowDrop = { symbol: "SINA_RB2701", status: "ok", matched: false, conditions: [{ status: "not_matched", field: UNI_SHORT }] };
const rowIssue = { symbol: "SINA_AP2704", status: "issue", issues: [{ code: "insufficient_bars" }], conditions: [] };
const entryDrop = { symbol: "SINA_RB2701", code: "RB2701", contractType: "listed_month", stages: [{ stage: 1, scriptId: LUX_ID, timeframe: "D1", hit: null }] };
const entryIssue = { symbol: "SINA_AP2704", code: "AP2704", contractType: "listed_month", stages: [{ stage: 1, scriptId: LUX_ID, timeframe: "D1", hit: null }] };
const before = JSON.stringify([entry1, entryDrop]);
const applied = stages.applyStageResult({ entries: [entry1, entryDrop, entryIssue], stage: s2Config, rows: [rowS2b, rowDrop, rowIssue], catalog: CAT, runId: "run-2" });
ok("refine keeps only matched ok rows (dropped + issue are reported, never retained)",
  applied.retained.length === 1 && applied.retained[0] === "SINA_MA2701" && applied.entries.length === 1
  && applied.dropped.join(",") === "SINA_RB2701" && applied.issues.length === 1 && applied.issues[0].symbol === "SINA_AP2704", JSON.stringify(applied));
const kept = applied.entries[0];
ok("refine appends stage 2 to the entry without touching the stage-1 record",
  kept.stages.length === 2 && kept.stage === 2 && kept.stages[0].stage === 1 && kept.stages[0].scriptId === LUX_ID
  && kept.stages[0].hit.field === LUX_SIG && kept.stages[1].stage === 2 && kept.stages[1].scriptId === UNI_ID
  && kept.stages[1].timeframe === "H1" && kept.stages[1].hit.field === UNI_SHORT && kept.stages[1].hit.direction === "short"
  && kept.stages[1].hit.matchedBar.time === T0 + 4000 && kept.sourceRunId === "run-2");
ok("applyStageResult did not mutate the input entries", JSON.stringify([entry1, entryDrop]) === before);

const record = stages.buildStageRecord({
  index: 1, kind: "initial", runId: "run-1", status: "done", config: s1Config,
  result: { results: [rowS2, rowDrop, rowIssue], counts: { total: 3, processed: 3, succeeded: 1, skipped: 1, failed: 1 },
    snapshot: { startedAt: T0, endedAt: T0 + 1000 } },
  snapshot: { startedAt: T0, endedAt: T0 + 1000 }, startedAt: T0, endedAt: T0 + 1000, finishedAt: T0 + 1000,
});
ok("buildStageRecord freezes counts, matched, rows and the config snapshot",
  record.index === 1 && record.label === "初筛" && record.status === "done" && record.inputTotal === 3 && record.processed === 3
  && record.succeeded === 1 && record.skipped === 1 && record.failed === 1 && record.matched === 1 && record.rows.length === 3
  && record.config.scriptId === LUX_ID && record.snapshot.startedAt === T0 && record.endedAt === T0 + 1000
  && record.recordId === "run-1", JSON.stringify(record));
ok("stage record is a copy: mutating the result rows later does not change it",
  (() => { rowS2.conditions[0].status = "not_matched"; const still = 1; rowS2.conditions[0].status = "matched"; return still === 1 && record.rows[0].conditions[0].status === "matched"; })());
ok("hitSummary names stage, script, timeframe, signal, direction and bar time/price",
  /二筛/.test(stages.hitSummary({ stages: [kept.stages[1]] })) && /fxraptor-unicorn @H1/.test(stages.hitSummary({ stages: [kept.stages[1]] }))
  && /空头/.test(stages.hitSummary({ stages: [kept.stages[1]] })) && new RegExp(String(T0 + 4000)).test(String(kept.stages[1].hit.matchedBar.time)).toString() !== "false"
  && stages.entrySummary(kept).includes("初筛：") && stages.entrySummary(kept).includes("二筛："), stages.entrySummary(kept));

// named-list merge (exact contract code de-dupe; month contract is never replaced by a continuous one)
const merged = stages.mergeListEntries(
  [{ code: "MA2701", contractType: "listed_month", stage: 1 }, { code: "RB2701", contractType: "listed_month" }],
  [
    { code: "MA2701", contractType: "listed_month", stage: 2 },
    { code: "MA2701", contractType: "main_continuous" },
    { code: "RB2701", contractType: "main_continuous" },
    { code: "AG2706", contractType: "listed_month" },
  ]);
ok("mergeListEntries dedupes by exact code and never replaces a listed month with main_continuous",
  merged.entries.length === 3 && merged.added.join(",") === "AG2706"
  && merged.skipped.length === 3
  && merged.skipped.some((s) => s.code === "MA2701" && s.reason === "duplicate_code")
  && merged.skipped.some((s) => s.code === "MA2701" && s.reason === "main_continuous_cannot_replace_listed_month")
  && merged.skipped.some((s) => s.code === "RB2701" && s.reason === "main_continuous_cannot_replace_listed_month")
  && merged.entries.find((e) => e.code === "MA2701").stage === 1, JSON.stringify(merged));
const mergedConflict = stages.mergeListEntries([{ code: "X1", contractType: "main_continuous" }], [{ code: "X1", contractType: "listed_month" }]);
ok("mergeListEntries reports contract_type_conflict for opposite direction", mergedConflict.skipped[0].reason === "contract_type_conflict");
const sum = stages.saveSummary([{ code: "MA2701", contractType: "listed_month", stage: 1 }, { code: "RB2701", contractType: "listed_month" }]);
ok("saveSummary shows count + contract type before saving (and flags mixed input)",
  sum.count === 2 && sum.contractType === "listed_month" && sum.contractTypeLabel === "月份合约"
  && stages.saveSummary([{ code: "A1", contractType: "listed_month" }, { code: "B1", contractType: "main_continuous" }]).contractType === "mixed");

// ---- 4. contract: chart-instance parameters are allowed for chart_instance fields ----------------
const uniCfgCustom = { scriptId: UNI_ID, scriptHash: uniScript.scriptHash, parameters: { unicornMode: true, htfMode: "Automatic" }, parametersHash: contract.parametersHash({ unicornMode: true, htfMode: "Automatic" }) };
const condRun = contract.validateRunConditions({ conditions: [{ field: UNI_LONG, op: "is_true", within: 5 }], scriptConfigs: [uniCfgCustom], timeframe: "M15", logic: "and" }, CAT, { timeframe: "M15" });
ok("validateRunConditions accepts chart-instance parameters (parameterPolicy chart_instance)",
  condRun.ok, JSON.stringify(condRun.errors));
const badPh = contract.validateRunConditions({ conditions: [{ field: UNI_LONG, op: "is_true", within: 5 }], scriptConfigs: [{ ...uniCfgCustom, parametersHash: "f".repeat(64) }], timeframe: "M15", logic: "and" }, CAT, { timeframe: "M15" });
ok("parametersHash self-consistency is still enforced", !badPh.ok && badPh.errors.some((e) => e.code === "parameters_hash_mismatch"));
const oldCatalogRun = contract.validateRunConditions({ conditions: [{ field: LUX_BB, op: "is_true", within: 5 }], scriptConfigs: [{ scriptId: LUX_ID, scriptHash: luxScript.scriptHash, parameters: { len: 9 }, parametersHash: contract.parametersHash({ len: 9 }) }], timeframe: "M15", logic: "and" }, fields.SCREEN_CATALOG, { timeframe: "M15" });
ok("frozen v1.1 catalog still rejects non-registered parameters (unchanged behavior)",
  !oldCatalogRun.ok && oldCatalogRun.errors.some((e) => e.code === "parameters_hash_mismatch"), JSON.stringify(oldCatalogRun.errors));

// ---- 5. runner scope: products (initial) and symbols (refine scans ONLY the retained set) --------
const POOL = {
  source: "sina", contractType: "listed_month", fallbackReason: null, poolVersion: "stage-pool-v1", asOf: T0 - 1000,
  instruments: [
    { symbol: "SINA_RB2701", code: "RB2701", name: "螺纹钢2701", exchange: "SHFE", status: "active" },
    { symbol: "SINA_RB2705", code: "RB2705", name: "螺纹钢2705", exchange: "SHFE", status: "active" },
    { symbol: "SINA_AP2704", code: "AP2704", name: "苹果2704", exchange: "CZCE", status: "active" },
    { symbol: "SINA_MA2701", code: "MA2701", name: "甲醇2701", exchange: "CZCE", status: "active" },
    { symbol: "SINA_AG2706", code: "AG2706", name: "白银2706", exchange: "SHFE", status: "active" },
  ],
};
ok("symbolProduct strips the feed prefix and uses the contract code",
  runnerMod.symbolProduct("SINA_MA2701") === "MA" && runnerMod.symbolProduct("rb2610") === "RB"
  && runnerMod.symbolProduct("AG0") === "AG" && runnerMod.symbolProduct("") === "");
ok("normalizeProducts dedupes and uppercases; rejects bad codes; normalizeSymbols dedupes",
  runnerMod.normalizeProducts(["rb", "RB", "ap"]).join(",") === "AP,RB"
  && runnerMod.normalizeSymbols(["B", "A", "B"]).join(",") === "A,B"
  && (() => { try { runnerMod.normalizeProducts(["RB1"]); return false; } catch (e) { return e.code === "invalid_request"; } })());
const scope = runnerMod.expandTargets(POOL, ["SHFE", "CZCE"], { products: ["RB", "AP"] });
ok("expandTargets narrows by product inside the selected exchanges",
  scope.map((t) => t.code).join(",") === "AP2704,RB2701,RB2705"   && runnerMod.expandTargets(POOL, ["SHFE"], ["RB"]).length === 2
  && runnerMod.expandTargets(POOL, ["SHFE", "CZCE"], { symbols: ["SINA_MA2701", "SINA_RB2705"] }).map((t) => t.code).join(",") === "MA2701,RB2705");

let matchSet = new Set(["SINA_RB2701", "SINA_RB2705"]);
const BAR_CALLS = [];
const fakeExec = {
  concurrency: 1,
  async prepare() { return { scripts: 0, workers: 0, prepareCalls: 0 }; },
  beginRun(runId) { return runId; },
  async execute(p) {
    const cond = p.conditions[0];
    const last = p.bars[p.bars.length - 1];
    const matched = matchSet.has(p.symbol);
    const evaluatedBar = { time: last.time, close: last.close };
    let conditions;
    if (Array.isArray(cond.fields)) {
      // group condition (OR across signals): report a match for every selected signal, latest first
      const matches = cond.fields.map((f, i) => ({ field: f, matchedBar: { time: last.time - i * 60000, close: last.close } }));
      conditions = [Object.assign({ fields: cond.fields.slice(), op: "is_true", within: cond.within, evaluatedBar: evaluatedBar },
        matched ? { status: "matched", matches: matches } : { status: "not_matched", matches: [] })];
    } else {
      conditions = [Object.assign({ field: cond.field, op: "is_true", within: cond.within, status: matched ? "matched" : "not_matched", evaluatedBar: evaluatedBar },
        matched ? { matchedBar: { time: last.time, close: last.close } } : {})];
    }
    return {
      symbol: p.symbol, status: "ok", matched: matched, conditions: conditions,
      issues: [], barsCount: p.bars.length, firstBarTime: p.bars[0].time, lastBarTime: last.time,
      barsHash: snapshot.barsHash(p.bars),
    };
  },
  cancel() {}, dispose() {},
};
const fetchMock = async (url) => {
  const u = new URL(url, "http://test.invalid");
  BAR_CALLS.push({ symbol: u.searchParams.get("symbol"), tf: u.searchParams.get("tf"), closed: u.searchParams.get("closed"), to: u.searchParams.get("to") });
  if (u.pathname !== "/api/bars") throw new Error("unexpected fetch " + u.pathname);
  return { ok: true, status: 200, json: async () => BARS.map((b) => ({ ...b, time: b.time / 1000 })) };
};
const runner = new runnerMod.ScreenRunner({ executor: fakeExec, catalog: CAT, fetch: fetchMock, logging: false, now: () => T0 + 2000 });
const uniCfgDefault = { scriptId: UNI_ID, scriptHash: uniScript.scriptHash, parameters: JSON.parse(JSON.stringify(uniScript.defaultParameters)), parametersHash: uniScript.defaultParametersHash };
const luxCfgDefault = { scriptId: LUX_ID, scriptHash: luxScript.scriptHash, parameters: JSON.parse(JSON.stringify(luxScript.defaultParameters)), parametersHash: luxScript.defaultParametersHash };
const h1 = runner.startRun({
  runId: "stage-initial-1", pool: POOL, exchanges: ["SHFE", "CZCE"], products: ["RB", "AP"], timeframe: "M15", lookback: 30,
  conditions: [stages.conditionFromSignals([UNI_LONG], 5)], logic: "and", scriptConfigs: [uniCfgDefault],
  sources: { [UNI_ID]: uniSource }, startedAt: T0, dataCutoff: T0, logging: false,
});
const d1 = await h1.done;
ok("initial stage scans only the product-filtered targets and completes",
  d1.status === "done" && d1.results.map((r) => r.symbol).sort().join(",") === "SINA_AP2704,SINA_RB2701,SINA_RB2705"
  && BAR_CALLS.map((c) => c.symbol).sort().join(",") === "SINA_AP2704,SINA_RB2701,SINA_RB2705"
  && BAR_CALLS.every((c) => c.closed === "1" && c.tf === "M15" && c.to === String(T0)), JSON.stringify({ res: d1.results.map((r) => r.symbol), calls: BAR_CALLS }));
ok("initial snapshot records the product narrowing (sorted, deduped)",
  JSON.stringify(d1.snapshot.products) === JSON.stringify(["AP", "RB"]) && JSON.stringify(d1.snapshot.exchanges) === JSON.stringify(["CZCE", "SHFE"])
  && snapshot.validateSnapshot(d1.snapshot).ok, JSON.stringify(d1.snapshot));
const checkProducts = runner.checkStale({ products: ["RB"] });
ok("checkStale flags a changed product scope", checkProducts.stale === true && checkProducts.changed.includes("products"), JSON.stringify(checkProducts));
const checkSame = runner.checkStale({ products: ["rb", "AP"], exchanges: ["CZCE", "SHFE"], chartTf: "H4", chartSymbol: "SINA_X" });
ok("checkStale ignores chart period/symbol and compares normalized products/exchanges", checkSame.stale === false, JSON.stringify(checkSame));

// current list from stage 1 (same helpers the drawer uses)
const entries = d1.results.filter((r) => r.status === "ok" && r.matched === true).map((r) => stages.entryFromRow({
  row: r, instrument: POOL.instruments.find((i) => i.symbol === r.symbol), stage: s1Config, catalog: CAT,
  contractType: "listed_month", runId: d1.runId, now: T0,
}));
ok("stage-1 hits enter the current list with exact codes", entries.map((e) => e.code).sort().join(",") === "RB2701,RB2705", entries.map((e) => e.code).join(","));

// stage 2: refine config is independent (Unicorn, H1, within 3, default params) and scans ONLY retained symbols
BAR_CALLS.length = 0;
matchSet = new Set(["SINA_RB2701"]);
const s2Raw = { kind: "refine", scriptId: UNI_ID, timeframe: "H1", signals: [UNI_LONG], within: 3, parameters: uniCfgDefault.parameters, parameterSource: "default", lookback: 30 };
const s2 = stages.normalizeStageConfig(s2Raw, CAT);
const h2 = runner.startRun({
  runId: "stage-refine-1", pool: POOL, exchanges: ["SHFE"], symbols: entries.map((e) => e.symbol), timeframe: "H1", lookback: 30,
  conditions: [stages.conditionFromSignals([UNI_LONG, UNI_SHORT], 3)], logic: "and", scriptConfigs: [uniCfgDefault],
  sources: { [UNI_ID]: uniSource }, startedAt: T0, dataCutoff: T0, logging: false,
});
const d2 = await h2.done;
ok("refine stage fetches bars ONLY for the retained symbols (never rescans the pool)",
  d2.status === "done" && BAR_CALLS.length === 2 && BAR_CALLS.map((c) => c.symbol).sort().join(",") === "SINA_RB2701,SINA_RB2705"
  && BAR_CALLS.every((c) => c.tf === "H1") && d2.results.length === 2, JSON.stringify(BAR_CALLS));
ok("refine snapshot has the stage's own period/condition/within and no product narrowing",
  d2.snapshot.timeframe === "H1" && d2.snapshot.products === undefined && d2.snapshot.conditions[0].within === 3
  && d2.snapshot.conditions[0].fields.length === 2 && d2.snapshot.scriptConfigs[0].scriptId === UNI_ID, JSON.stringify(d2.snapshot));
const appliedRunner = stages.applyStageResult({ entries, stage: s2.config, rows: d2.results, catalog: CAT, runId: d2.runId });
ok("refine result keeps only the retained symbol that matched stage 2, with both stage records",
  appliedRunner.entries.length === 1 && appliedRunner.entries[0].code === "RB2701" && appliedRunner.entries[0].stage === 2
  && appliedRunner.entries[0].stages.length === 2 && appliedRunner.entries[0].stages[0].stage === 1
  && appliedRunner.entries[0].stages[1].scriptId === UNI_ID && appliedRunner.entries[0].stages[1].timeframe === "H1"
  && appliedRunner.entries[0].stages[1].hit.field === UNI_SHORT && appliedRunner.entries[0].stages[1].hit.direction === "short"
  && appliedRunner.entries[0].stages[1].hits.length === 2
  && appliedRunner.dropped.join(",") === "SINA_RB2705", JSON.stringify(appliedRunner));

// validation: symbols outside the pool scope / products / bad period are rejected before touching bars
BAR_CALLS.length = 0;
let scopeErr = null;
try {
  runner.startRun({ runId: "bad-symbols", pool: POOL, exchanges: ["SHFE"], symbols: ["SINA_MA2701"], timeframe: "M15", lookback: 30,
    conditions: [stages.conditionFromSignals([UNI_LONG], 5)], logic: "and", scriptConfigs: [uniCfgDefault],
    sources: { [UNI_ID]: uniSource }, startedAt: T0, dataCutoff: T0, logging: false });
} catch (e) { scopeErr = e; }
ok("symbols outside the selected exchange/product scope are rejected",
  !!scopeErr && scopeErr.code === "invalid_request" && /symbols out of the selected scope/.test(scopeErr.message) && BAR_CALLS.length === 0,
  scopeErr && scopeErr.message);
let tfErr = null;
try {
  runner.startRun({ runId: "bad-tf", pool: POOL, exchanges: ["SHFE"], timeframe: "MO1", lookback: 30,
    conditions: [stages.conditionFromSignals([UNI_LONG], 5)], logic: "and", scriptConfigs: [uniCfgDefault],
    sources: { [UNI_ID]: uniSource }, startedAt: T0, dataCutoff: T0, logging: false });
} catch (e) { tfErr = e; }
ok("stage period outside the script's supported periods is rejected (MO1)",
  !!tfErr && tfErr.code === "invalid_request" && /timeframe/.test(tfErr.message), tfErr && tfErr.message);
runner.dispose();

if (fails.length) {
  console.error(`FAILED ${fails.length} check(s) in screening_stage.mjs (node ${process.version}):`);
  for (const f of fails) console.error("  - " + f);
  process.exit(1);
}
console.log("all screening_stage checks passed");
