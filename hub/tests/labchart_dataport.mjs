// Regression test for the P0 data port in hub/vela.html (labChart.backtest / validate / dataRange).
// Dependency-free: extracts the data-port block from the page and runs it against a mocked chart.runScript,
// so field mapping, stats, equity curve, warning capture, removal and failure paths are checked without a browser.
//   node hub/tests/labchart_dataport.mjs
import fs from "node:fs";

const html = fs.readFileSync(new URL("../../hub/vela.html", import.meta.url), "utf8");
const a = html.indexOf("// ---- P0 data port");
const b = html.indexOf("window.labChart = {");
if (a < 0 || b < 0 || b < a) throw new Error("data-port block not found");
const code = html.slice(a, b);

let removed = 0, scriptRuns = 0, lastOpts = null;
const trades = [
  { id: "t1", side: "long", qty: 1, entry: { id: "L", time: 1000, price: 100 }, exit: { id: "X", time: 2000, price: 110 }, open: false, pnl: 100, commission: 2 },
  { id: "t2", side: "short", qty: 1, entry: { id: "L", time: 3000, price: 100 }, exit: { id: "X", time: 4000, price: 105 }, open: false, pnl: -50, commission: 2 },
  { id: "t3", side: "long", qty: 1, entry: { id: "L", time: 5000, price: 100 }, exit: { id: "X", time: 6000, price: 130 }, open: false, pnl: 300, commission: 2 },
  { id: "t4", side: "long", qty: 1, entry: { id: "L", time: 7000, price: 100 }, open: true },
];
const strategy = { position: 1, avgPrice: 100, equity: 10500, openPnl: 50, netPnl: 450, grossProfit: 600, grossLoss: -150,
  wins: 2, losses: 1, even: 0, maxDrawdown: 120, maxRunup: 200, initialCapital: 10000, cagr: 12.3, sharpe: 0.9, sortino: 1.1 };

const makeOk = () => ({ ok: true, remove: () => { removed++; }, run: {
  id: "bt:1", title: "SMA cross", kind: "strategy", cause: "initial", bar: 2, time: 2000, forming: false, complete: true,
  warnings: [{ message: "lookahead_on", method: "request.security", bar: 2 }],
  plots: { eq: 10500, dd: -120 }, strategy, trades: async () => trades } });

const chart = {
  market: { symbol: "lab:SINA_MA0", timeframe: "15" },
  runScript: async (_src, opts) => { scriptRuns++; lastOpts = opts; return makeOk(); },
};
const ws = { chart };
const LabTF = { fromAny: (t) => (t === "15" ? "M15" : t) };
const win = { LabDefaultSymbol: "SINA_MA0", LabDefaultTF: "M15" };
const lastBars = [{ time: 1796281200000 }, { time: 1796282100000 }];

const api = new Function("lastBars", "ws", "LabTF", "window", "performance",
  code + "\nreturn { runOnce, statsOf, equityOf, dataRangeOf, normTrade };")(lastBars, ws, LabTF, win, performance);

const fails = [];
const is = (cond, msg, extra) => { if (!cond) fails.push(`${msg}${extra === undefined ? "" : " -> " + JSON.stringify(extra)}`); };

const bt = await api.runOnce("strategy('x')", { inputs: { length: 20 } }, "backtest");
is(bt.ok === true, "backtest ok", bt.error);
is(bt.title === "SMA cross" && bt.kind === "strategy", "title/kind", bt);
is(bt.warnings.length === 1 && bt.warnings[0].method === "request.security", "warnings mapped", bt.warnings);
is(JSON.stringify(bt.plots) === JSON.stringify(["eq", "dd"]), "plot keys", bt.plots);
is(removed === 1, "script removed exactly once", removed);
is(lastOpts && /^bt:/.test(lastOpts.id) && lastOpts.inputs.length === 20, "options passed through", lastOpts);

const s = bt.stats;
is(s.trades === 3 && s.open === 1, "closed/open count", s);
is(s.wins === 2 && s.losses === 1, "wins/losses", s);
is(Math.abs(s.winRate - 2 / 3) < 1e-9, "winRate", s.winRate);
is(s.netPnl === 450, "netPnl from strategy", s.netPnl);
is(s.profitFactor === 4, "profitFactor 600/150", s.profitFactor);
is(Math.abs(s.avgTrade - 350 / 3) < 1e-9, "avgTrade", s.avgTrade);
is(s.commission === 6, "commission sum", s.commission);
is(s.cagr === 12.3 && s.sharpe === 0.9 && s.sortino === 1.1, "ratios copied", s);
is(bt.trades[3].open === true && bt.trades[3].exit === null, "open trade normalized", bt.trades[3]);

const eq = bt.equity;
is(eq.base === 10000 && eq.points.length === 3, "equity points", eq);
is(JSON.stringify(eq.points.map((p) => p.pnl)) === JSON.stringify([100, 50, 350]), "cumulative pnl", eq.points);
is(eq.points[2].equity === 10350 && eq.endPnl === 350, "equity end", eq);
is(eq.open && eq.open.side === "long", "open position reported", eq.open);

const val = await api.runOnce("indicator('x')", {}, "validate");
is(val.ok === true && val.warnings.length === 1 && val.stats === undefined, "validate shape", val);
is(removed === 2, "validate also removes", removed);

const before = removed;
chart.runScript = async () => ({ ok: false, error: new Error("boom: line 3") });
const bad = await api.runOnce("bad", {}, "backtest");
is(bad.ok === false && bad.error === "boom: line 3", "failure reported", bad);
is(removed === before, "failure keeps the chart untouched", removed);

const empty = await api.runOnce("   ", {}, "backtest");
is(empty.ok === false && /empty/.test(empty.error), "empty source rejected", empty);

const dr = api.dataRangeOf();
is(dr.symbol === "SINA_MA0" && dr.tf === "M15" && dr.bars === 2 && dr.days === 0, "dataRange", dr);

console.log(fails.length ? "FAIL:\n" + fails.join("\n") : `PASS: all data-port checks (scriptRuns=${scriptRuns})`);
process.exit(fails.length ? 1 : 0);
