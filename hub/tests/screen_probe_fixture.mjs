// screen_probe.js fixture test (S2 developer tool) — offline, no browser, no network, no repo data.
//   node hub/tests/screen_probe_fixture.mjs
//
// Covers classes A-E plus the style-column rule:
//   A named plot column | B alertcondition only | C if-block capture | D missing import | E 2+ security sites
// The synthetic bars are deterministic, so non-zero counts are asserted literally where they are known.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const PROBE = path.join(ROOT, "scripts", "screen_probe.js");
const FIXTURES = path.join(HERE, "fixtures", "screening");

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };
const runProbe = (args) => spawnSync(process.execPath, [PROBE, ...args], {
  cwd: ROOT,
  encoding: "utf8",
  timeout: 120000,
  maxBuffer: 64 * 1024 * 1024,
});
const parseJsonRun = (args, label) => {
  const r = runProbe(args);
  ok(`${label}: exit 0`, r.status === 0, `status=${r.status} stderr=${String(r.stderr || "").slice(0, 300)}`);
  let doc = null;
  try { doc = JSON.parse(r.stdout); } catch (e) { ok(`${label}: stdout is valid JSON`, false, String(e).slice(0, 200)); }
  return { r, doc };
};

// --- 1. the tool itself is an offline Node script using the chart engine copy -------------------------------
const probeSrc = fs.readFileSync(PROBE, "utf8");
ok("probe uses the bundled PineTS min.cjs", /pinets\.min\.cjs/.test(probeSrc));
ok("probe requires no network modules", !/require\(["'](https?|http2|net|dns|tls)["']\)/.test(probeSrc) && !/\bfetch\s*\(/.test(probeSrc));
ok("fixtures are self-written and no fixture mentions my-pine", [...fs.readdirSync(FIXTURES).filter((f) => f.endsWith(".pine"))]
  .every((f) => !/my-pine|LunqFX|TradingView/.test(fs.readFileSync(path.join(FIXTURES, f), "utf8"))));
ok("six fixtures exist", fs.readdirSync(FIXTURES).filter((f) => f.endsWith(".pine")).length === 6);

// --- 2. one JSON run over the whole fixture directory -----------------------------------------------------
const { r: rDir, doc } = parseJsonRun([FIXTURES, "--json"], "fixture dir");
if (doc) {
  ok("meta probe id", doc.probe === "screen_probe");
  ok("meta pinets version", doc.pinets === "0.13.1", String(doc.pinets));
  ok("meta node version is reported", /^v\d+\./.test(String(doc.node)), String(doc.node));
  ok("meta synth: 600 M15 bars, 900s step, SINA_RB0 / tf 15",
    doc.synth && doc.synth.bars === 600 && doc.synth.timeframe === "M15" && doc.synth.stepSec === 900
    && doc.synth.symbol === "SINA_RB0" && doc.synth.pineTf === "15", JSON.stringify(doc.synth));
  ok("directory run includes the six probe fixtures plus the three v11 screen copies",
    Array.isArray(doc.results) && doc.results.length === 9
      && doc.results.some((x) => x.file === "unicorn-model-fxraptor-alpha.pine")
      && doc.results.some((x) => x.file === "unicorn-breaker-block.pine")
      && doc.results.some((x) => x.file === "lux-breaker-signals.pine"),
    String(doc.results && doc.results.length));
  const by = Object.fromEntries((doc.results || []).map((x) => [x.file, x]));
  const dataCols = (x) => x.columns.filter((c) => !c.style);
  const styleCols = (x) => x.columns.filter((c) => c.style);

  // A: named plot column readable
  const A = by["probe_a_named.pine"];
  ok("A: exists and compiled", A && A.compileOk === true && A.runtimeVersion === 6, A && String(A.error));
  ok("A: class A 直用", A && A.class === "A" && A.classLabel === "A 直用" && A.classReason.includes("1 existing data columns"), A && A.classReason);
  ok("A: SIG_FX_A is the only data column, kind plot, explicit title",
    A && dataCols(A).length === 1 && dataCols(A)[0].key === "SIG_FX_A" && dataCols(A)[0].kind === "plot"
    && dataCols(A)[0].explicitTitle === true && dataCols(A)[0].bars === 600, JSON.stringify(A && dataCols(A)));
  ok("A: deterministic synthetic series (nonNull 600, nonZero 345)",
    A && dataCols(A)[0].nonNull === 600 && dataCols(A)[0].nonZero === 345, JSON.stringify(A && dataCols(A)[0]));
  ok("A: no alertcondition / security / if candidates",
    A && A.static.alertcondition.length === 0 && A.security.count === 0 && A.security.lines.length === 0
    && A.static.ifBlocks.length === 0 && A.htf === false);

  // B: alertcondition variable, no data column
  const B = by["probe_b_alert.pine"];
  ok("B: compiled, class B 加一行", B && B.compileOk === true && B.class === "B" && B.classLabel === "B 加一行", B && B.classReason);
  ok("B: alertcondition variable fixtureUp at line 6",
    B && B.static.alertcondition.length === 1 && B.static.alertcondition[0].vars.join(",") === "fixtureUp"
    && B.static.alertcondition[0].line === 6, JSON.stringify(B && B.static.alertcondition));
  ok("B: no data columns", B && dataCols(B).length === 0 && styleCols(B).length === 0);

  // C: if-block capture, with decoy words in a comment and a string
  const C = by["probe_c_capture.pine"];
  ok("C: compiled, class C 需捕获", C && C.compileOk === true && C.class === "C" && C.classLabel === "C 需捕获", C && C.classReason);
  ok("C: decoy text is not counted as alertcondition or security",
    C && C.static.alertcondition.length === 0 && C.security.count === 0, JSON.stringify(C && C.static));
  ok("C: one if-block candidate at line 7",
    C && C.static.ifBlocks.length === 1 && C.static.ifBlocks[0].line === 7
    && C.static.ifBlocks[0].condition.includes("close > open"), JSON.stringify(C && C.static.ifBlocks));
  ok("C: no data columns", C && dataCols(C).length === 0);

  // D: missing import -> compile fails
  const D = by["probe_d_import.pine"];
  ok("D: compile failed, class D 阻塞", D && D.compileOk === false && D.class === "D" && D.classLabel === "D 阻塞", D && D.classReason);
  ok("D: error names the missing import", D && /imports/.test(D.error) && /NoSuchLibrary/.test(D.error), D && D.error);
  ok("D: no columns when compilation fails", D && D.columns.length === 0 && D.runMs >= 0);

  // E: two request.security sites -> E takes priority over the readable plot column
  const E = by["probe_e_htf.pine"];
  ok("E: 2 security call sites at lines 6,7", E && E.security.count === 2 && E.security.lines.join(",") === "6,7", JSON.stringify(E && E.security));
  ok("E: class E 延后 and htf true", E && E.class === "E" && E.classLabel === "E 延后" && E.htf === true, E && E.classReason);
  ok("E: the plot column is still listed (E precedes A)", E && dataCols(E).length === 1 && dataCols(E)[0].key === "SIG_FX_HTF");

  // Style columns: plotcandle must not count as a data column
  const S = by["probe_style_only.pine"];
  ok("style: plotcandle listed as style column FX_CANDLES",
    S && styleCols(S).length === 1 && styleCols(S)[0].key === "FX_CANDLES" && styleCols(S)[0].kind === "plotcandle"
    && S.columns.length === 1, JSON.stringify(S && S.columns));
  ok("style: not class A (class C)", S && S.class === "C" && dataCols(S).length === 0, S && S.classReason);

  // Text-mode output shape (same run style as documented)
  const rText = runProbe([path.join(FIXTURES, "probe_a_named.pine")]);
  const text = String(rText.stdout || "");
  ok("text mode exit 0", rText.status === 0);
  ok("text mode has compile/version/columns/time/class lines",
    /编译: OK \(runtime v6\)/.test(text) && /版本: 6/.test(text) && /已有列: SIG_FX_A\(plot\)/.test(text)
    && /耗时: 600bar x1 = \d+ms/.test(text) && /分类: A 直用 — 1 existing data columns/.test(text), text.slice(0, 400));
  const rStyleText = runProbe([path.join(FIXTURES, "probe_style_only.pine")]);
  ok("text mode lists style columns separately",
    /样式列\(不计数据列\): 1 个 — FX_CANDLES/.test(String(rStyleText.stdout || ""))
    && /已有列: 无/.test(String(rStyleText.stdout || "")), String(rStyleText.stdout || "").slice(0, 300));
}

// --- 3. determinism and --bars -----------------------------------------------------------------------------
const a1 = parseJsonRun([path.join(FIXTURES, "probe_a_named.pine"), "--json", "--bars", "120"], "A run 1");
const a2 = parseJsonRun([path.join(FIXTURES, "probe_a_named.pine"), "--json", "--bars", "120"], "A run 2");
if (a1.doc && a2.doc) {
  const strip = (d) => {
    const x = JSON.parse(JSON.stringify(d.results[0]));
    delete x.runMs; delete x.warnings;
    return x;
  };
  ok("--bars 120: synth bars and series length follow the flag",
    a1.doc.synth.bars === 120 && strip(a1.doc).columns[0].bars === 120 && strip(a1.doc).columns[0].nonNull === 120,
    JSON.stringify(a1.doc.synth));
  ok("two runs with the same bars produce identical results (excluding wall time)",
    JSON.stringify(strip(a1.doc)) === JSON.stringify(strip(a2.doc)));
} else if (!a1.doc && !a2.doc) {
  ok("determinism runs produced JSON", false, "both runs failed to produce JSON");
}

// --- 4. CLI arg handling ------------------------------------------------------------------------------------
const badBars = runProbe([path.join(FIXTURES, "probe_a_named.pine"), "--bars", "10"]);
ok("--bars below 50 is rejected with exit 2", badBars.status === 2, `status=${badBars.status}`);
const noArgs = runProbe([]);
ok("no paths prints usage and exits 2", noArgs.status === 2 && /usage: node scripts\/screen_probe\.js/.test(String(noArgs.stderr || "")));
const missing = parseJsonRun([path.join(FIXTURES, "probe_a_named.pine"), path.join(FIXTURES, "no_such_probe_file.pine"), "--json"], "missing path");
if (missing.doc) {
  const m = missing.doc.results.find((x) => x.file === "no_such_probe_file.pine");
  ok("missing path is reported as class D with a clear error", m && m.class === "D" && m.compileOk === false && m.error === "file not found", JSON.stringify(m));
}

if (fails.length) {
  console.log(`\n${fails.length} FAILED`);
  fails.forEach((f) => console.log("  -", f));
  process.exit(1);
}
console.log(`\nall screen_probe fixture checks passed (node ${process.versions.node})`);
