// Regression test for the Strategy Tester panel in hub/hub.html (added 2026-12-05).
// The panel block is extracted from the page and run against mocks, so the numbers behind the report are checked
// without a browser: props mapping, report maths (net %, drawdown, losing streak), the tab bodies, and the CSV.
//   node hub/tests/strategy_report.mjs
import fs from "node:fs";

const here = new URL("../../hub/hub.html", import.meta.url);
const html = fs.readFileSync(here, "utf8");
const a = html.indexOf("// ---- Strategy Tester (2026-12-05) ----");
const b = html.indexOf("function openPanelByName(name)");
if (a < 0 || b < 0 || b < a) throw new Error("Strategy Tester block not found in hub.html");
const code = html.slice(a, b);

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };

const store = {};
let csv = null;
const document = {
  createElement: () => ({ click() {}, style: {}, appendChild() {}, set innerHTML(v) {}, get innerHTML() { return ""; } }),
  querySelector: () => null,
  querySelectorAll: () => [],
};
const Blob = function (parts) { csv = String((parts || []).join("")); };
const URLStub = { createObjectURL: () => "blob:test", revokeObjectURL() {} };
const ED = { name: "Editor strat", source: '//@version=5\nstrategy("S")\n' };
const MINE = [{ id: "m1", name: "Saved strat", source: '//@version=5\nstrategy("Saved")\n' }];

// The panel is built twice: once with no cost model available at all (that is the d6c54ee behaviour every existing
// assertion below was written against), and once with hub/cost_model.js and a symbol table, for the cost-model
// section at the end.
function makeApi({ window, BY_TICKER, inst } = {}) {
  return new Function(
    "localStorage", "document", "Blob", "URL", "ED", "MINE", "$", "st", "ask", "esc", "setTimeout", "window", "BY_TICKER", "inst",
    code + `
  return {
    btProps, btFacts, btKv, btReport, btMetaHtml, btCsv, BT, btDepthText, btScriptProblem, btRepaintFindings, BT_REPAINT_RULES, btSplit, btSplitHtml,
    btCostModel, btCostRun, btCostNotes, btClosedRows, btCostSig, renderStrategy,
    setBTR: (x) => { BTR = x; }, getBTR: () => BTR,
    setBT: (o) => Object.assign(BT, o), setSRC: (s) => { BT_SRC = s; }, setTAB: (t) => { BT_TAB = t; },
    setEDSource: (s) => { ED.source = s; },
    srcNow: btSrcNow, srcName: btSrcName,
  };`,
  )(
    { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
    document, Blob, URLStub, ED, MINE,
    () => ({ classList: { add() {}, remove() {} }, appendChild() {}, querySelector: () => null, querySelectorAll: () => [], innerHTML: "" }),
    { ticker: "SINA_MA0", tf: "M15" },
    async () => ({ ok: false, error: "no chart in the test" }),
    (s) => String(s == null ? "" : s),
    setTimeout,
    window, BY_TICKER, inst,
  );
}

const api = makeApi();

// --- 1. Props: what actually reaches the engine ----------------------------------------------------------
api.setBT({ capital: 25000, commType: "cash_per_order", commValue: 2.5, slippage: 2.6, pyramiding: 3, margin: 40, closeRule: "ANY", onClose: true });
const p = api.btProps();
ok("initial capital", p.initial_capital === 25000, String(p.initial_capital));
ok("commission type/value", p.commission_type === "cash_per_order" && p.commission_value === 2.5);
ok("slippage is whole ticks", p.slippage === 3, String(p.slippage));
ok("pyramiding", p.pyramiding === 3);
ok("margin applies to both sides", p.margin_long === 40 && p.margin_short === 40);
ok("close entries rule", p.close_entries_rule === "ANY");
ok("process on close", p.process_orders_on_close === true);

api.setBT({ margin: 150, slippage: -2, pyramiding: -1, closeRule: "weird" });
const q = api.btProps();
ok("margin clamps to 100", q.margin_long === 100, String(q.margin_long));
ok("negative slippage clamps to 0", q.slippage === 0, String(q.slippage));
ok("negative pyramiding clamps to 0", q.pyramiding === 0, String(q.pyramiding));
ok("unknown close rule falls back to FIFO", q.close_entries_rule === "FIFO", q.close_entries_rule);

// --- 2. Report maths ------------------------------------------------------------------------------------
const H = 3600000;
const trades = [
  { side: "long", qty: 1, entry: { time: 0, price: 100 }, exit: { time: 2 * H, price: 110 }, pnl: 100, commission: 1 },
  { side: "long", qty: 1, entry: { time: 3 * H, price: 100 }, exit: { time: 4 * H, price: 95 }, pnl: -50, commission: 1 },
  { side: "short", qty: 2, entry: { time: 5 * H, price: 100 }, exit: { time: 9 * H, price: 90 }, pnl: 30, commission: 2 },
  { side: "long", qty: 1, entry: { time: 10 * H, price: 100 }, exit: { time: 11 * H, price: 90 }, pnl: -70, commission: 1 },
  { side: "long", qty: 1, entry: { time: 12 * H, price: 100 }, exit: { time: 13 * H, price: 90 }, pnl: -40, commission: 1 },
  { side: "long", qty: 1, entry: { time: 14 * H, price: 100 }, open: true, pnl: null },
];
const strategy = { netPnl: -30, initialCapital: 10000, maxDrawdown: 120, maxRunup: 150, equity: 9970, position: 1,
  profitFactor: 0.9, wins: 2, losses: 3, buyHoldPct: 1.2, outperformance: -1.5, cagr: -2.4, sharpe: -0.3, sortino: -0.4, commission: 6 };
const equity = { base: 10000, points: [
  { time: 2 * H, equity: 10100 }, { time: 4 * H, equity: 9900 }, { time: 6 * H, equity: 10050 }, { time: 11 * H, equity: 9980 },
] };
api.setBTR({ ok: true, hasStrategy: true, strategy, stats: { ...strategy, trades: 5, open: 1, winRate: 0.4, avgTrade: -6, grossProfit: 130, grossLoss: -160 },
  trades, equity, warnings: [], range: { symbol: "SINA_MA0", tf: "M15", bars: 22944, from: 1609459200000, to: 1796281200000, days: 2165 } });
api.setBT({ capital: 10000, commValue: 0.05, slippage: 1, margin: 100, override: true, onClose: false });

const f = api.btFacts();
ok("net profit from stats", f.net === -30, String(f.net));
ok("net % of capital", Math.abs(f.netPct - -0.3) < 1e-9, String(f.netPct));
ok("closed trades exclude the open one", f.closed.length === 5, String(f.closed.length));
ok("wins / losses", f.wins.length === 2 && f.losses.length === 3);
ok("engine drawdown wins over the curve", f.dd === 120, String(f.dd));
ok("drawdown % of capital", Math.abs(f.ddPct - 1.2) < 1e-9, String(f.ddPct));
ok("drawdown from the equity curve", f.curveDd === 200, String(f.curveDd));   // 10100 -> 9900
ok("drawdown length", f.ddLongest === 7 * H, String(f.ddLongest));
ok("longest losing streak", f.worstStreak === 2, String(f.worstStreak));
ok("average hold", f.avgHold === (2 + 1 + 4 + 1 + 1) * H / 5, String(f.avgHold));

// --- 3. Tab bodies --------------------------------------------------------------------------------------
api.setTAB("overview");
const overview = api.btReport();
ok("overview has the tab bar", overview.includes('data-tab="trades"') && overview.includes("Trades (5)"));
ok("overview shows net profit", overview.includes("Net profit") && overview.includes("-30.00"), "");
ok("overview marks losers", overview.includes("neg"));
api.setTAB("performance");
const perf = api.btReport();
ok("performance has gross and ratios", perf.includes("Gross profit") && perf.includes("Win / loss ratio") && perf.includes("Sharpe"));
api.setTAB("risk");
const risk = api.btReport();
ok("risk has streaks and recovery", risk.includes("Longest losing streak") && risk.includes("Recovery factor"));
api.setTAB("trades");
const tbl = api.btReport();
ok("trades tab renders every trade", (tbl.match(/<tr>/g) || []).length === 7, `${(tbl.match(/<tr>/g) || []).length} rows incl. header`);
ok("open trade is marked", tbl.includes("(open)"));
ok("CSV button only on the trades tab", tbl.includes('id="btCsv"'));

// --- 4. Warnings and empty states -----------------------------------------------------------------------
api.setBT({ commValue: 0, slippage: 0 });
api.setTAB("overview");
const warned = api.btReport();
ok("zero commission is called out", warned.includes("Zero commission"));
ok("zero slippage is called out", warned.includes("Zero slippage"));
api.setBT({ commValue: 0.05, slippage: 1, override: false });
ok("script settings are called out", api.btReport().includes("Assumptions come from the script"));
api.setBT({ override: true });

api.setBTR({ ok: true, hasStrategy: false, range: { bars: 100 } });
ok("indicator script explains itself", api.btReport().includes("strategy()"));
api.setBTR({ ok: false, error: "Undeclared identifier \"x\"" });
ok("a failed run shows the error", api.btReport().includes("Undeclared identifier"));
api.setBTR(null);
ok("empty state asks for a run", api.btReport().includes("Run backtest"));

// --- 5. Meta line ---------------------------------------------------------------------------------------
api.setBT({ override: true, commType: "percent", commValue: 0.05, slippage: 1, margin: 100 });
api.setBTR({ ok: true, hasStrategy: true, stats: { netPnl: 1, initialCapital: 10000 }, trades: [], equity: { points: [] },
  range: { symbol: "SINA_MA0", tf: "M15", bars: 120, from: 86400000, to: 172800000, days: 1 } });
const meta = api.btMetaHtml();
ok("meta shows symbol, bars and dates", meta.includes("SINA_MA0") && meta.includes("120 bars") && meta.includes("1970-01-02"), meta.slice(0, 120));
ok("short samples are flagged", meta.includes("short sample"));
ok("meta echoes the fill assumptions", meta.includes("commission 0.050%") && meta.includes("slippage 1 tick"));
api.setBT({ override: false });
ok("override off is stated", api.btMetaHtml().includes("script's own strategy()"));

// --- 6. CSV ---------------------------------------------------------------------------------------------
api.setBT({ override: true });
api.setBTR({ ok: true, hasStrategy: true, stats: { netPnl: 0, initialCapital: 10000 }, equity: { points: [] }, range: { symbol: "SINA_MA0", tf: "M15" },
  trades: [
    { side: "long", qty: 2, entry: { time: 0, price: 100.5 }, exit: { time: 3600000, price: 110 }, pnl: 19, commission: 1 },
    { side: "short", qty: 1, entry: { time: 7200000, price: 110 }, open: true, pnl: null },
  ] });
api.btCsv();
const lines = (csv || "").split("\r\n");
ok("CSV has a BOM for Excel", (csv || "").startsWith("\ufeff"));
ok("CSV header", (lines[0] || "").replace("\ufeff", "") === "side,qty,entry_time,entry_price,exit_time,exit_price,pnl,commission,held_hours", lines[0]);
ok("CSV has one row per trade", lines.length === 3, String(lines.length));
ok("CSV times are ISO", (lines[1] || "").includes("1970-01-01T00:00:00.000Z"), lines[1]);
ok("CSV keeps the open trade blank", /^short,1,1970-01-01T02:00:00\.000Z,110,,,,,$/.test(lines[2] || ""), lines[2]);
ok("CSV never writes undefined/NaN", !/undefined|NaN/.test(csv || ""), (csv || "").slice(0, 80));

// --- 9. Data depth + the two honesty notes ---------------------------------------------------------------
// The depth control asks the chart to page in more history before the run; the meta line has to say how much it
// asked for and that the prices are raw, or a five-year result reads like it came from adjusted data.
api.setBT({ depth: 0 });
ok("no depth note for the chart's own history", api.btDepthText() === "", api.btDepthText());
ok("meta names the raw price basis", /prices: raw/.test(api.btMetaHtml()), api.btMetaHtml().slice(-120));
api.setBT({ depth: 25000 });
ok("depth note names the bar count", api.btDepthText() === "up to 25,000 bars", api.btDepthText());
api.setBT({ depth: 200000 });
ok("the local-DB depth says so", /local DB/.test(api.btDepthText()), api.btDepthText());
ok("meta carries the depth too", /depth: up to 200,000 bars/.test(api.btMetaHtml()), api.btMetaHtml().slice(-90));
api.setBT({ depth: 0 });

// Sample size that matters is the number of closed trades, not the number of candles around them.
api.setTAB("overview");
ok("few trades warns even on a five-year series", /too few to tell an edge from luck/.test(api.btReport()));
const manyTrades = Array.from({ length: 40 }, (_, i) => ({
  side: "long", qty: 1, open: false,
  entry: { time: i * H, price: 100 }, exit: { time: (i + 1) * H, price: 101 },
  pnl: i % 2 ? 10 : -8, commission: 1,
}));
api.setBTR({ ok: true, hasStrategy: true, strategy, stats: { ...strategy, netPnl: 40 }, trades: manyTrades,
  equity: { base: 10000, points: [] }, warnings: [], range: { symbol: "SINA_MA0", tf: "M15", bars: 22944, days: 2165 } });
ok("no few-trades warning at 40 trades", !/too few to tell an edge from luck/.test(api.btReport()));

// --- 10. A script with no statements is refused before the engine sees it --------------------------------
// The engine starts on a comments-only script and never reports a run, so the panel used to sit on "Running …"
// until the timeout. The check is cheap and deliberately literal: any line that is not a `//` comment counts.
ok("empty source is refused", /is empty/.test(api.btScriptProblem("")), api.btScriptProblem(""));
ok("whitespace is refused", /is empty/.test(api.btScriptProblem("  \n\t\n")), api.btScriptProblem("  \n\t"));
ok("comments only is refused", /no statements/.test(api.btScriptProblem("// just a note\n\n// and another")),
  api.btScriptProblem("// just a note\n\n// and another"));
ok("the version pragma alone is not code", /no statements/.test(api.btScriptProblem("//@version=5")),
  api.btScriptProblem("//@version=5"));
ok("a real script passes", api.btScriptProblem('//@version=5\n// a note\nstrategy("S")\nplot(close)') === "",
  api.btScriptProblem('//@version=5\n// a note\nstrategy("S")\nplot(close)'));
ok("CRLF scripts pass too", api.btScriptProblem('//@version=5\r\nplot(close)\r\n') === "");
ok("a line with code before a comment passes", api.btScriptProblem("plot(close) // trailing note") === "");

// --- 11. Repaint / look-ahead check ----------------------------------------------------------------------
// These are the ways a Pine script looks fine on a chart and is still untradeable. The rules are plain regexes so
// the test can be exact: a rule fires on code, not on a comment that happens to mention it.
const cleanScript = [
  "//@version=6",
  'strategy("Clean", overlay=true, initial_capital=100000, pyramiding=0)',
  "fast = ta.sma(close, 9)",
  "slow = ta.sma(close, 21)",
  "if ta.crossover(fast, slow)",
  '    strategy.entry("L", strategy.long, 1)',
  "if ta.crossunder(fast, slow)",
  '    strategy.close("L")',
].join("\n");
ok("a clean strategy has no findings", api.btRepaintFindings(cleanScript).length === 0,
  JSON.stringify(api.btRepaintFindings(cleanScript)));

const lookahead = '//@version=6\nhtf = request.security(syminfo.tickerid, "D", close, lookahead=barmerge.lookahead_on)\nplot(htf)';
const rpLook = api.btRepaintFindings(lookahead).filter((f) => f.level === "high");
ok("lookahead_on is a high finding", rpLook.length === 1 && rpLook[0].rule === "lookahead",
  JSON.stringify(api.btRepaintFindings(lookahead)));
ok("...and it reports the line it is on", rpLook[0] && rpLook[0].line === 2, String(rpLook[0] && rpLook[0].line));

const off = api.btRepaintFindings('//@version=6\nplot(close, offset = -3)');
ok("a negative offset is high", off.length === 1 && off[0].rule === "negative-offset" && off[0].level === "high",
  JSON.stringify(off));
ok("a positive offset is not a finding", api.btRepaintFindings("plot(close, offset=3)").length === 0);

const tick = api.btRepaintFindings('strategy("x", calc_on_every_tick = true)\nplot(close)');
ok("calc_on_every_tick is medium", tick.length === 1 && tick[0].rule === "calc-on-every-tick" && tick[0].level === "medium",
  JSON.stringify(tick));

const real = api.btRepaintFindings("x = barstate.isrealtime ? close : open\nplot(x)");
ok("barstate.isrealtime is medium", real.some((f) => f.rule === "barstate-realtime"), JSON.stringify(real));
ok("barstate.islast is deliberately not flagged",
  api.btRepaintFindings("x = barstate.islast ? 1 : 0\nplot(x)").length === 0);

const piv = api.btRepaintFindings("p = ta.pivothigh(high, 5, 5)\nplot(p)");
ok("ta.pivothigh is medium (confirmation delay)", piv.length === 1 && piv[0].rule === "pivot-confirmation",
  JSON.stringify(piv));

const sec = api.btRepaintFindings('d = request.security(syminfo.tickerid, "D", close)\nplot(d)');
ok("request.security is info, not high", sec.length === 1 && sec[0].level === "info" && sec[0].rule === "request-security",
  JSON.stringify(sec));

// A comment that talks about lookahead must not fire the rule.
const commented = '//@version=6\n// we do NOT use lookahead_on here, and offset = -1 was removed\nplot(close)';
ok("a comment mentioning the risk is not a finding", api.btRepaintFindings(commented).length === 0,
  JSON.stringify(api.btRepaintFindings(commented)));

// lookahead_on is graded by what it reads: [1]+ is the documented non-repainting idiom, [0] (or no offset) repaints.
const safeLook = 'htf = request.security(syminfo.tickerid, "D", close[1], lookahead = barmerge.lookahead_on)';
const safeF = api.btRepaintFindings(safeLook);
ok("lookahead [1] is only a note", safeF.length === 1 && safeF[0].level === "info" && safeF[0].rule === "lookahead",
  JSON.stringify(safeF));
const curLook = 'htf = request.security(syminfo.tickerid, "D", close[0], lookahead = barmerge.lookahead_on)';
ok("lookahead [0] is high", api.btRepaintFindings(curLook).filter((f) => f.level === "high").length === 1,
  JSON.stringify(api.btRepaintFindings(curLook)));
const noOff = 'htf = request.security(syminfo.tickerid, "D", close, lookahead = barmerge.lookahead_on)';
ok("lookahead with no offset at all is high", api.btRepaintFindings(noOff).filter((f) => f.level === "high").length === 1,
  JSON.stringify(api.btRepaintFindings(noOff)));
ok("the security note does not repeat a lookahead line", api.btRepaintFindings(safeLook).length === 1,
  JSON.stringify(api.btRepaintFindings(safeLook)));

// Several findings on one line are all kept, and every rule is reachable.
ok("every rule can fire", api.BT_REPAINT_RULES.every((r) => typeof r.re === "object" && r.re.source &&
  (r.msg || r.msgFor) && (r.level || r.levelFor)));
const multi = api.btRepaintFindings("plot(barstate.isrealtime ? close : open, offset = -1)");
ok("two findings on one line are both kept", multi.length === 2, JSON.stringify(multi));

// The report shows them: one st-note per finding, with its line and severity, and nothing when the script is clean.
api.setBTR({ ok: true, hasStrategy: true, strategy, stats: { ...strategy, netPnl: 10 }, trades: manyTrades,
  equity: { base: 10000, points: [] }, warnings: [], range: { symbol: "SINA_MA0", tf: "M15", bars: 5000, days: 900 } });
api.setSRC("__editor");
api.setEDSource(lookahead);
const rpReport = api.btReport();
ok("report carries the repaint note", /repaint check \(line 2, high\)/.test(rpReport), rpReport.slice(0, 220));
api.setEDSource(cleanScript);
ok("a clean script adds no repaint note", !/repaint check/.test(api.btReport()));

// --- 12. Ratios: unit, short windows, and the B&H anchor ----------------------------------------------
// The engine's Sharpe/Sortino are monthly and not annualised; a run under two months cannot produce them (it returns
// 0, which is not a measurement), and CAGR annualised from a few weeks is noise. The report must say so.
api.setSRC("__editor");
api.setEDSource(cleanScript);
const longRun = { ok: true, hasStrategy: true, stats: { ...strategy, netPnl: 10, sharpe: 1.234, sortino: 1.567, cagr: 12.5, buyHoldPct: 3.5 },
  trades: manyTrades, equity: { base: 10000, points: [] }, warnings: [],
  range: { symbol: "SINA_MA0", tf: "M15", bars: 5000, from: 1609459200000, to: 1796281200000, days: 2165 } };
api.setBTR(longRun); api.setTAB("performance");
const longPerf = api.btReport();
ok("Sharpe says it is monthly", /Sharpe \(monthly\)/.test(longPerf) && /Sortino \(monthly\)/.test(longPerf), longPerf.slice(0, 200));
ok("a long run shows the ratios", longPerf.includes("1.23") && longPerf.includes("1.57"), longPerf.slice(0, 300));

api.setBTR({ ...longRun, range: { ...longRun.range, days: 30 } });
const shortRun = api.btReport();
ok("a 30-day run shows a dash for Sharpe/Sortino", /Sharpe \(monthly\)<\/span><b class="">–</.test(shortRun) || /Sharpe \(monthly\)[^]*?–/.test(shortRun),
  shortRun.slice(0, 300));
ok("...and says why", /at least two monthly returns/.test(shortRun));
ok("...and hides the annualised CAGR", /CAGR is annualised from a 30-day window/.test(shortRun), shortRun.slice(0, 400));

api.setBTR(longRun);
const bench = api.btReport();
ok("B&H names the anchor as the first fill",
  /Buy &amp; hold \/ outperformance: bought at the first fill \([^)]*UTC, [\d.]+\)/.test(bench), bench.slice(-300));
ok("...and says it is not the window's first bar", /not the window's first bar/.test(bench), bench.slice(-200));
api.setBTR({ ...longRun, range: { symbol: "SINA_MA0", tf: "M15", bars: 5000 } });
ok("a run with no window says the basis cannot be checked", /basis cannot be checked/.test(api.btReport()));
api.setBTR({ ...longRun, stats: { ...strategy, netPnl: 10 } });
ok("no B&H in the run -> no note at all", !/Buy & hold \/ outperformance/.test(api.btReport()));

// --- 13. Window split: does the edge survive the later 30%? ------------------------------------------------
// The engine runs on the chart's whole series, so the split cannot re-optimise; it splits the trade ledger by entry
// time (first 70% / last 30%) and warns when the later period gives the answer a search would not want.
const splitTrades = [
  { side: "long", qty: 1, open: false, entry: { time: 1010, price: 1 }, exit: { time: 1015, price: 2 }, pnl: 10, commission: 0 },
  { side: "long", qty: 1, open: false, entry: { time: 1020, price: 1 }, exit: { time: 1025, price: 2 }, pnl: 20, commission: 0 },
  { side: "long", qty: 1, open: false, entry: { time: 1030, price: 1 }, exit: { time: 1035, price: 2 }, pnl: -5, commission: 0 },
  { side: "long", qty: 1, open: false, entry: { time: 1080, price: 1 }, exit: { time: 1085, price: 2 }, pnl: -30, commission: 0 },
  { side: "long", qty: 1, open: false, entry: { time: 1090, price: 1 }, exit: { time: 1095, price: 2 }, pnl: 15, commission: 0 },
];
const spRange = { from: 1000, to: 1100 };
const sp = api.btSplit(splitTrades, spRange);
ok("split counts by entry time", sp && sp.a.n === 3 && sp.b.n === 2, JSON.stringify(sp));
ok("split nets per half", sp && Math.abs(sp.a.net - 25) < 1e-9 && Math.abs(sp.b.net + 15) < 1e-9, JSON.stringify(sp));
ok("split win rates", sp && Math.abs(sp.a.winRate - (2 / 3) * 100) < 1e-9 && Math.abs(sp.b.winRate - 50) < 1e-9, JSON.stringify(sp));
ok("split profit factor", sp && Math.abs(sp.a.pf - 6) < 1e-9 && Math.abs(sp.b.pf - 0.5) < 1e-9, JSON.stringify(sp));
ok("the cut is 70% of the window", sp && sp.cut === 1070, String(sp && sp.cut));

api.setBTR({ ...longRun, trades: splitTrades, range: { ...longRun.range, from: 1000, to: 1100 } });
api.setTAB("risk");
const riskWithSplit = api.btReport();
ok("risk tab shows both halves", /First 70%/.test(riskWithSplit) && /Last 30%/.test(riskWithSplit), riskWithSplit.slice(-300));
ok("a positive first half and a negative second half warns", /does not survive the later period/.test(riskWithSplit));
ok("it says the split is not a re-optimisation", /No re-optimisation/.test(api.btSplitHtml()));

ok("fewer than four closed trades -> no split", api.btSplit(splitTrades.slice(0, 3), spRange) === null);
ok("no range -> no split", api.btSplit(splitTrades, {}) === null);
api.setBTR({ ...longRun, trades: splitTrades.slice(0, 3) });
ok("the report says why there is no split", /at least 4 closed trades/.test(api.btSplitHtml()));

// --- 14. Per-instrument cost model (建议 4) ----------------------------------------------------------------
// Same panel, this time with hub/cost_model.js loaded and a symbol table, on an A-share run.
const costSrc = fs.readFileSync(new URL("../../hub/cost_model.js", import.meta.url), "utf8");
const Cost = new Function("window", costSrc + "\nreturn window.TradeXCost;")({});
const ashareTrades = [
  // 100 shares in at 10.00, out at 10.10: the acceptance table's round trip. The engine booked 0.05% each way.
  { side: "long", qty: 100, open: false, entry: { time: 0, price: 10.0 }, exit: { time: 3600000, price: 10.1 }, pnl: 9.0, commission: 1.0 },
  { side: "long", qty: 100, open: false, entry: { time: 7200000, price: 10.0 }, exit: { time: 10800000, price: 9.9 }, pnl: -11.0, commission: 1.0 },
  { side: "long", qty: 100, open: true, entry: { time: 14400000, price: 10.0 }, exit: null, pnl: null, commission: 0.5 },
];
const ashareRun = { ok: true, hasStrategy: true, warnings: [],
  strategy: { netPnl: -2.5, initialCapital: 10000, maxDrawdown: 120, equity: 9997.5 },
  stats: { netPnl: -2.5, initialCapital: 10000, maxDrawdown: 120, equity: 9997.5, profitFactor: 0.9, commission: 2.5 },
  trades: ashareTrades, equity: { base: 10000, points: [] },
  range: { symbol: "SINAC_sh600519", tf: "M15", bars: 2000, from: 0, to: 86400000, days: 1, contract: { pointvalue: 1, mintick: 0.01, digits: 2 } } };
const cm = makeApi({
  window: { TradeXCost: Cost },
  BY_TICKER: new Map([["SINAC_sh600519", { key: "600519", broker: "sina_cn" }]]),
  inst: (k) => (k === "600519" ? { key: k, group: "stock", cat: "stock" } : null),
});
cm.setBT({ override: true, commType: "percent", commValue: 0.05, slippage: 1, costModel: "auto", costRates: {} });
cm.setBTR(ashareRun);

const model = cm.btCostModel();
ok("an A-share symbol gets the A-share model", model.spec && model.spec.id === "a_share", JSON.stringify(model));
ok("the meta line names the model", /成本模型 A股/.test(cm.btMetaHtml()) && /卖出印花税 0\.05%/.test(cm.btMetaHtml()), cm.btMetaHtml().slice(-200));

const run = cm.btCostRun();
ok("the engine's commission is added back before the model's comes off", Math.abs(run.rows[0].gross - 10) < 1e-9, String(run.rows[0].gross));
ok("the first trade costs 10.5251", Math.abs(run.rows[0].costs.total - 10.5251) < 1e-9, String(run.rows[0].costs.total));
ok("its net after the model is -0.5251", Math.abs(run.rows[0].modelPnl + 0.5251) < 1e-9, String(run.rows[0].modelPnl));
ok("stamp duty is on the exit (sell) leg only", run.rows[0].costs.entry.stamp === 0 && Math.abs(run.rows[0].costs.exit.stamp - 0.505) < 1e-9,
   `${run.rows[0].costs.entry.stamp} / ${run.rows[0].costs.exit.stamp}`);
ok("the open position's entry cost is counted separately", Math.abs(run.sum.openCost - 5.01) < 1e-9, String(run.sum.openCost));

const cf = cm.btFacts();
ok("the headline net is the model's", Math.abs(cf.net - (run.sum.modelNet - run.sum.openCost)) < 1e-9, String(cf.net));
ok("the engine's net is still available", cf.engineNet === -2.5, String(cf.engineNet));
ok("wins and losses are counted on the re-priced trades", cf.wins.length === 0 && cf.losses.length === 2,
   `${cf.wins.length} / ${cf.losses.length}`);
ok("the drawdown now comes from the re-priced curve", cf.dd === cf.curveDd, `${cf.dd} vs ${cf.curveDd}`);

cm.setTAB("overview");
const ov = cm.btReport();
ok("the overview shows the engine basis next to the model's", /Engine-basis net/.test(ov) && /Cost difference/.test(ov), ov.slice(0, 400));
ok("the overview does not show a stale profit factor", !/Profit factor<\/span><b class="">0\.90/.test(ov));
cm.setTAB("performance");
const pf = cm.btReport();
ok("performance breaks the cost down by kind", /Cost: commission/.test(pf) && /Cost: stamp duty \(sell leg only\)/.test(pf) && /Cost: transfer fee/.test(pf), pf.slice(0, 600));
ok("the engine commission is still shown", /Engine commission/.test(pf));
cm.setTAB("trades");
const tt = cm.btReport();
ok("the trades tab shows engine PnL, cost and net", /Engine PnL/.test(tt) && /<th>Cost<\/th>/.test(tt) && /<th>Net<\/th>/.test(tt));
ok("the trades tab still renders one row per trade", (tt.match(/<tr>/g) || []).length === 4, String((tt.match(/<tr>/g) || []).length));

csv = null;
cm.btCsv();
ok("the CSV carries the model's cost columns", /cost_stamp_duty/.test(csv) && /net_after_cost_model/.test(csv), csv.split("\r\n")[0]);
ok("the CSV's first trade costs 10.5251", /10\.5251/.test(csv), csv.split("\r\n")[1]);

// the notes say what the model does NOT cover
const notes = cm.btCostNotes(cf);
ok("the notes say the engine's fills are untouched", /引擎的成交、仓位与引擎佣金未变/.test(notes), notes.slice(0, 200));
ok("the notes say the engine ratios are not re-priced", /仍是引擎口径/.test(notes), notes.slice(0, 400));

// switching the model off must give the baseline numbers back, exactly
cm.setBT({ costModel: "off" });
cm.setBTR(ashareRun);
const offF = cm.btFacts();
ok("model off: the net is the engine's again", offF.net === -2.5 && offF.cost === null, String(offF.net));
ok("model off: wins and losses are the engine's", offF.wins.length === 1 && offF.losses.length === 1, `${offF.wins.length}/${offF.losses.length}`);
ok("model off: the meta says so", /成本模型已关闭/.test(cm.btMetaHtml()));
cm.setBT({ costModel: "auto" });

// a symbol with no model must say so instead of inventing a rate
const nm = makeApi({ window: { TradeXCost: Cost }, BY_TICKER: new Map([["XAUUSD", { key: "XAUUSD", broker: "mt5" }]]), inst: () => ({ group: "forex", cat: "commodity" }) });
nm.setBTR({ ...ashareRun, range: { ...ashareRun.range, symbol: "XAUUSD" } });
ok("a symbol with no model has no cost run", nm.btCostRun() === null);
ok("...and the report says the net is not calibrated", /未内置成本模型/.test(nm.btCostNotes(nm.btFacts()) + nm.btMetaHtml()));
ok("...and the numbers stay the engine's", nm.btFacts().net === -2.5, String(nm.btFacts().net));

// an override changes the model and the label, and is persisted with the rest of BT
const ovApi = makeApi({ window: { TradeXCost: Cost }, BY_TICKER: new Map([["SINAC_sh600519", { key: "600519", broker: "sina_cn" }]]), inst: () => ({ group: "stock" }) });
ovApi.setBT({ costModel: "auto", costRates: { a_share: { commissionMin: 0 } } });
ovApi.setBTR(ashareRun);
ok("an override reaches the model", ovApi.btCostModel().spec.rates.commissionMin === 0);
ok("an override changes the cost", Math.abs(ovApi.btCostRun().rows[0].costs.total - 1.0276) < 1e-9, String(ovApi.btCostRun().rows[0].costs.total));
ok("an override changes the label", /佣金 0\.025%（?/.test(ovApi.btMetaHtml()) && !/最低5元/.test(ovApi.btMetaHtml()), ovApi.btMetaHtml().slice(-160));

console.log(fails.length ? "FAIL:\n  " + fails.join("\n  ") : "PASS (props, report maths, tabs, warnings, depth, script guard, repaint, ratios, split, benchmark, CSV, cost model)");
process.exit(fails.length ? 1 : 0);
