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

const api = new Function(
  "localStorage", "document", "Blob", "URL", "ED", "MINE", "$", "st", "ask", "esc", "setTimeout",
  code + `
  return {
    btProps, btFacts, btKv, btReport, btMetaHtml, btCsv, BT, btDepthText, btScriptProblem,
    setBTR: (x) => { BTR = x; }, getBTR: () => BTR,
    setBT: (o) => Object.assign(BT, o), setSRC: (s) => { BT_SRC = s; }, setTAB: (t) => { BT_TAB = t; },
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
);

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

console.log(fails.length ? "FAIL:\n  " + fails.join("\n  ") : "PASS (props, report maths, tabs, warnings, depth, script guard, CSV)");
process.exit(fails.length ? 1 : 0);
