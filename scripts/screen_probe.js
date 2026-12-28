#!/usr/bin/env node
/**
 * TradeX screen probe (developer tool for the screening panel; NOT loaded by the app runtime).
 *
 * Usage (Node 24, offline):
 *   node scripts/screen_probe.js "<path>[,<path>...]" [--json] [--bars N]
 * Paths may be one or more .pine files, comma-separated lists, or directories (searched recursively).
 *
 * For each script it prints:
 *   compile result, Pine version, existing plot columns (data columns from PinTS run; candle/bar style
 *   columns are listed separately and never count as data), alertcondition variables,
 *   if-block event candidates, request.security call count, 600-bar synthetic M15 run time,
 *   and one of the five S2 classes (same rubric as the 调研 §9.1/§9.4 survey):
 *     A 直用    existing readable data columns (plot/plotshape)
 *     B 加一行  alertcondition variables exist -> one plot(...) line per signal
 *     C 需捕获  signals live inside if blocks / alert() only -> capture flags needed
 *     D 阻塞    compile/run fails (e.g. missing external library)
 *     E 延后    HTF dependent: 2+ request.security call sites (needs fetchSeries, v2)
 *   E is evaluated before runtime compile so a security-dependent script is still E when the
 *   offline runtime cannot evaluate request.security. A single request.security call with usable
 *   alertcondition signals is reported as class B with htf=true (e.g. clean pro).
 *
 * Fields use the same engine/version and constructor as the survey (Node 24, offline):
 *   new PineTS(bars, "SINA_RB0", "15", bars.length).run(src)
 * build/node_modules/pinets/dist/pinets.min.cjs (PineTS 0.13.1). Bars are a deterministic
 * 600 x M15 synthetic series; no network and no repo data are read.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const PINETS = path.join(ROOT, "build", "node_modules", "pinets", "dist", "pinets.min.cjs");
const SYNTH_BARS = 600;
const SYNTH_STEP_SEC = 900;        // M15
const SYNTH_SYMBOL = "SINA_RB0";   // same constructor args as the 调研 §9.1 survey
const SYNTH_TF = "15";
const RUN_TIMEOUT_MS = 60000;

const CLASS_LABEL = {
  A: "A 直用",
  B: "B 加一行",
  C: "C 需捕获",
  D: "D 阻塞",
  E: "E 延后",
};

const KEYWORDS = new Set([
  "and", "or", "not", "if", "else", "for", "to", "by", "while", "var", "varip", "int", "float", "bool",
  "string", "color", "na", "true", "false", "series", "simple", "const", "input", "export", "import",
  "method", "type", "switch", "return", "break", "continue",
]);

function usage() {
  console.error('usage: node scripts/screen_probe.js "<path>[,<path>...]" [--json] [--bars N]');
}

function parseArgs(argv) {
  const paths = [];
  let json = false;
  let bars = SYNTH_BARS;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--bars") {
      bars = Number(argv[++i]);
      if (!Number.isFinite(bars) || bars < 50) { usage(); process.exit(2); }
    } else if (a === "-h" || a === "--help") { usage(); process.exit(0); }
    else if (a.startsWith("--")) { usage(); process.exit(2); }
    else paths.push(a);
  }
  return { paths, json, bars: Math.round(bars) };
}

function expandPaths(args) {
  const out = [];
  const add = (p) => {
    let st;
    try { st = fs.statSync(p); } catch (e) { out.push({ path: p, missing: true }); return; }
    if (st.isDirectory()) {
      const walk = (dir) => {
        for (const name of fs.readdirSync(dir).sort()) {
          const f = path.join(dir, name);
          const s = fs.statSync(f);
          if (s.isDirectory()) walk(f);
          else if (name.endsWith(".pine")) out.push({ path: f });
        }
      };
      walk(p);
    } else out.push({ path: p });
  };
  for (const raw of args) {
    for (const part of String(raw).split(",")) {
      const p = part.trim();
      if (p) add(p);
    }
  }
  return out;
}

/** Deterministic 600 x M15 synthetic bars (Unix seconds) with valid OHLCV and enough movement to exercise state machines. */
function syntheticBars(n) {
  const bars = [];
  let seed = 20261222;
  let close = 3000;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let i = 0; i < n; i++) {
    const open = close;
    const drift = Math.sin(i / 37) * 6 + (rnd() - 0.5) * 14;
    close = Math.round(Math.max(1, open + drift) * 100) / 100;
    const high = Math.round((Math.max(open, close) + rnd() * 7) * 100) / 100;
    const low = Math.round((Math.min(open, close) - rnd() * 7) * 100) / 100;
    const time = 1797000000 + i * SYNTH_STEP_SEC;
    bars.push({ time, open, high, low, close, volume: 1000 + Math.floor(rnd() * 900) });
  }
  return bars;
}

/**
 * Blank comments (and optionally string contents) while preserving newline positions so line numbers stay valid.
 * Returns the transformed source.
 */
function stripSource(src, blankStrings) {
  const out = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i], d = i + 1 < n ? src[i + 1] : "";
    if (c === "/" && d === "/") {
      while (i < n && src[i] !== "\n") { out.push(" "); i++; }
    } else if (c === "/" && d === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        out.push(src[i] === "\n" ? "\n" : " ");
        i++;
      }
      if (i < n) { out.push(" ", " "); i += 2; }
    } else if (c === '"' || c === "'") {
      const q = c;
      out.push(q);
      i++;
      while (i < n) {
        const ch = src[i];
        if (ch === "\\" && i + 1 < n) {
          out.push(blankStrings ? " " : ch, blankStrings ? " " : src[i + 1]);
          i += 2;
          continue;
        }
        if (ch === q) { out.push(q); i++; break; }
        out.push(blankStrings && ch !== "\n" ? " " : ch);
        i++;
      }
    } else {
      out.push(c);
      i++;
    }
  }
  return out.join("");
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === "\n") line++;
  return line;
}

function parseAlertconditions(codeStripped) {
  const out = [];
  const re = /\balertcondition\s*\(/g;
  let m;
  while ((m = re.exec(codeStripped)) !== null) {
    const start = m.index + m[0].length;
    let depth = 1, i = start, inStr = null;
    let firstArgEnd = -1;
    for (; i < codeStripped.length; i++) {
      const ch = codeStripped[i];
      if (inStr) {
        if (ch === "\\") { i++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'") { inStr = ch; continue; }
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        depth--;
        if (depth === 0) break;
      } else if (ch === "," && depth === 1 && firstArgEnd < 0) {
        firstArgEnd = i;
        break;
      }
    }
    const end = firstArgEnd > 0 ? firstArgEnd : i;
    const expr = codeStripped.slice(start, end).trim().replace(/\s+/g, " ");
    const vars = [];
    const idRe = /[A-Za-z_][A-Za-z0-9_.]*/g;
    let im;
    while ((im = idRe.exec(expr)) !== null) {
      const name = im[0];
      if (KEYWORDS.has(name) || name.includes(".")) continue;
      const next = expr.slice(im.index + name.length).match(/^\s*(.)/);
      if (next && next[1] === "(") continue;          // function call
      if (!vars.includes(name)) vars.push(name);
    }
    out.push({ line: lineOf(codeStripped, m.index), condition: expr, vars });
  }
  return out;
}

function parseIfBlocks(codeStripped) {
  const out = [];
  const lines = codeStripped.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const m = lines[idx].match(/^\s*if\s+(.+?)\s*$/);
    if (!m) continue;
    out.push({ line: idx + 1, condition: m[1].replace(/\s+/g, " ").slice(0, 90) });
  }
  return out;
}

function parseSecurityCalls(noStrings) {
  const out = [];
  const re = /\brequest\.security\s*\(/g;
  let m;
  while ((m = re.exec(noStrings)) !== null) out.push(lineOf(noStrings, m.index));
  return out;
}

function parseVersion(src) {
  const m = src.match(/\/\/\s*@version\s*=\s*(\d+)/);
  return m ? Number(m[1]) : 1;
}

function seriesOf(entry) {
  if (!entry || !Array.isArray(entry.data)) return null;
  if (entry.data.length > 0 && entry.data.every((x) => x && typeof x === "object" && "value" in x)) {
    return entry.data.map((x) => x.value);
  }
  const first = entry.data[0];
  if (first && Array.isArray(first.value)) return first.value;
  return null;
}

function columnsFromPlots(plots) {
  const cols = [];
  for (const key of Object.keys(plots || {})) {
    if (key.startsWith("__")) continue;
    const entry = plots[key];
    const series = seriesOf(entry);
    let nonNull = 0, nonZero = 0, firstVal = null, lastVal = null;
    if (Array.isArray(series)) {
      for (const v of series) {
        if (v === null || v === undefined) continue;
        if (typeof v === "number" && Number.isNaN(v)) continue;
        nonNull++;
        if (v !== 0 && v !== false) nonZero++;
      }
      firstVal = series.length ? series.find((v) => v !== null && v !== undefined) : null;
      lastVal = series.length ? series[series.length - 1] : null;
    }
    const opts = (entry && entry.options) || {};
    const dataOpts = (Array.isArray(entry && entry.data) && entry.data[0] && entry.data[0].options) || {};
    const o = Object.keys(opts).length ? opts : dataOpts;
    // The runtime records the Pine call site on each plot entry (plot#N / plotshape#N / plotcandle#N ...).
    const callsite = entry && typeof entry._callsiteId === "string" ? entry._callsiteId : "";
    const csKind = (callsite.match(/^([a-z]+)#\d+$/) || [])[1] || "";
    // plotcandle / plotbar carry wick/border colours or a candle style; they are chart styling, not data columns.
    const style = csKind === "plotcandle" || csKind === "plotbar" || "wickcolor" in o || "bordercolor" in o || o.style === "candle";
    const kindMatch = key.match(/^(plot|plotshape|plotchar|plotcandle|plotbar|plotarrow)#\d+$/);
    const kind = csKind || (style
      ? (/plotbar/.test(key) ? "plotbar" : "plotcandle")
      : (kindMatch ? kindMatch[1] : "plot"));
    cols.push({
      key,
      kind,
      style,
      title: entry && entry.title !== undefined && entry.title !== null && entry.title !== "" ? entry.title : null,
      explicitTitle: !/^(plot|plotshape|plotchar|plotcandle|plotbar|plotarrow)#\d+$/.test(key),
      bars: Array.isArray(series) ? series.length : null,
      nonNull,
      nonZero,
      firstVal: typeof firstVal === "number" ? firstVal : null,
      lastVal: typeof lastVal === "number" ? lastVal : null,
    });
  }
  return cols;
}

function dataColumns(entry) {
  return (entry.columns || []).filter((c) => !c.style);
}

function styleColumns(entry) {
  return (entry.columns || []).filter((c) => c.style);
}

function classify(r) {
  if (r.security && r.security.count >= 2) {
    return { class: "E", classReason: `${r.security.count} request.security call sites (HTF/data dependency, v2)` };
  }
  if (r.compileOk && dataColumns(r).length > 0) {
    const cols = dataColumns(r);
    const untitled = cols.filter((c) => !c.explicitTitle).length;
    return {
      class: "A",
      classReason: `${cols.length} existing data columns are readable${untitled ? ` (${untitled} untitled plotshape, add title=)` : ""}`,
    };
  }
  if (r.static && r.static.alertcondition && r.static.alertcondition.length > 0) {
    const suffix = r.compileOk ? "" : " (runtime failed; HTF/security unsupported offline)";
    return { class: "B", classReason: "alertcondition variables exist; add plot(var ? 1 : 0, \"SIG_...\")" + suffix };
  }
  if (!r.compileOk) return { class: "D", classReason: "compile/run failed" };
  return { class: "C", classReason: "no data columns and no alertcondition variables; capture if-block events" };
}

async function probeFile(file, bars) {
  const entry = { path: file, file: path.basename(file), compileOk: false, error: null };
  let src;
  try {
    src = fs.readFileSync(file, "utf8");
  } catch (e) {
    entry.error = `read failed: ${String(e && e.message || e).slice(0, 200)}`;
    return finalize(entry, null);
  }
  const noStrings = stripSource(src, true);
  entry.bytes = Buffer.byteLength(src, "utf8");
  entry.lines = src.split(/\r?\n/).length;
  entry.version = parseVersion(src);
  entry.static = {
    // counts use the source with comments AND string contents blanked, so decoys in text never match
    alertcondition: parseAlertconditions(noStrings),
    ifBlocks: parseIfBlocks(noStrings),
    requestSecurityLines: parseSecurityCalls(noStrings),
  };
  entry.security = { count: entry.static.requestSecurityLines.length, lines: entry.static.requestSecurityLines };

  let res = null;
  let run = null;
  const t0 = performance.now();
  const started = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${RUN_TIMEOUT_MS} ms`)), RUN_TIMEOUT_MS);
    (async () => {
      try {
        const { PineTS } = require(PINETS);
        const out = await new PineTS(bars, SYNTH_SYMBOL, SYNTH_TF, bars.length).run(src);
        clearTimeout(timer);
        resolve(out);
      } catch (e) {
        clearTimeout(timer);
        reject(e);
      }
    })();
  });
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  console.log = () => {}; console.info = () => {}; console.warn = () => {}; console.error = () => {};
  try {
    res = await started;
    entry.compileOk = true;
  } catch (e) {
    entry.error = String((e && e.stack) || e).split("\n")[0].slice(0, 300);
  } finally {
    console.log = orig.log; console.info = orig.info; console.warn = orig.warn; console.error = orig.error;
  }
  run = Math.round(performance.now() - t0);
  entry.runMs = run;
  entry.runtimeVersion = res ? (res.pineVersion ?? null) : null;
  entry.columns = res ? columnsFromPlots(res.plots) : [];
  entry.warnings = res && Array.isArray(res.warnings) ? res.warnings.length : 0;
  return finalize(entry, res);
}

function finalize(entry, res) {
  entry.columns = entry.columns || [];
  entry.security = entry.security || { count: 0, lines: [] };
  entry.static = entry.static || { alertcondition: [], ifBlocks: [], requestSecurityLines: [] };
  const c = classify(entry);
  entry.class = c.class;
  entry.classLabel = CLASS_LABEL[c.class];
  entry.classReason = c.classReason;
  entry.htf = entry.security.count > 0;
  return entry;
}

function printText(r) {
  console.log(`=== ${r.path}`);
  if (r.compileOk) {
    console.log(`编译: OK${r.runtimeVersion != null ? ` (runtime v${r.runtimeVersion})` : ""}`);
  } else {
    console.log(`编译: FAIL ${r.error || "unknown error"}`);
  }
  console.log(`版本: ${r.version}`);
  const dc = (r.columns || []).filter((c) => !c.style);
  const sc = (r.columns || []).filter((c) => c.style);
  console.log(`已有列: ${dc.length ? dc.map((c) => `${c.key}(${c.kind}${c.explicitTitle ? "" : ",无title"})`).join(", ") : "无"}`);
  if (sc.length) console.log(`样式列(不计数据列): ${sc.length} 个 — ${sc.map((c) => c.key).join(", ")}`);
  console.log(`alertcondition 变量: ${r.static.alertcondition.length
    ? r.static.alertcondition.map((a) => `${a.vars.join("&") || a.condition}@L${a.line}`).join(", ")
    : "无"}`);
  const ifs = r.static.ifBlocks;
  console.log(`if 块事件候选: ${ifs.length
    ? ifs.slice(0, 8).map((b) => `L${b.line}: ${b.condition}`).join(" ; ") + (ifs.length > 8 ? ` ... (+${ifs.length - 8})` : "")
    : "无"}`);
  console.log(`request.security: ${r.security.count} 处${r.security.lines.length ? ` @L${r.security.lines.join(",")}` : ""}`);
  console.log(`耗时: 600bar x1 = ${r.runMs ?? "-"}ms`);
  console.log(`分类: ${r.classLabel}${r.htf ? " +HTF(htf=true)" : ""} — ${r.classReason}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.paths.length) { usage(); process.exit(2); }
  const files = expandPaths(args.paths);
  if (!files.length) { console.error("no .pine files found"); process.exit(2); }
  const bars = syntheticBars(args.bars);
  const results = [];
  for (const f of files) {
    if (f.missing) {
      const r = finalize({ path: f.path, file: path.basename(f.path), compileOk: false, error: "file not found", version: null, runMs: null }, null);
      results.push(r);
      if (!args.json) printText(r);
      continue;
    }
    const r = await probeFile(f.path, bars);
    results.push(r);
    if (!args.json) printText(r);
  }
  if (args.json) {
    console.log(JSON.stringify({
      probe: "screen_probe",
      pinets: (() => { try { return require(path.join(ROOT, "build", "node_modules", "pinets", "package.json")).version; } catch (e) { return null; } })(),
      node: process.version,
      synth: { bars: bars.length, timeframe: "M15", stepSec: SYNTH_STEP_SEC, symbol: SYNTH_SYMBOL, pineTf: SYNTH_TF },
      results,
    }, null, 2));
  }
}

main().catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});
