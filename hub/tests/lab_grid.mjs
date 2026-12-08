// Regression test for the Strategy Lab grid (hub/hub.html, 2026-12-05): the parts that decide what a heatmap means,
// checked without a browser. The panel block is extracted from the page and run against stdlib mocks.
//   node hub/tests/lab_grid.mjs
import fs from "node:fs";

const html = fs.readFileSync(new URL("../../hub/hub.html", import.meta.url), "utf8");
const a = html.indexOf("// ---- Strategy Tester (2026-12-05) ----");
const b = html.indexOf("function openPanelByName(name)");
if (a < 0 || b < 0 || b < a) throw new Error("Strategy block not found in hub.html");
const code = html.slice(a, b);

const fails = [];
let checks = 0;
const ok = (name, cond, detail = "") => { checks++; if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };

const store = {};
let csvText = "";
const documentStub = {
  documentElement: {},
  createElement: () => ({ click() {}, style: {}, appendChild() {}, set innerHTML(v) {}, get innerHTML() { return ""; } }),
  querySelector: () => null,
  querySelectorAll: () => [],
};
const BlobStub = function (parts) { csvText = String((parts || []).join("")); };
const URLStub = { createObjectURL: () => "blob:test", revokeObjectURL() {} };
const ED = { name: "Grid strat", source: "" };
const MINE = [];

const api = new Function(
  "localStorage", "document", "Blob", "URL", "ED", "MINE", "$", "st", "ask", "esc", "setTimeout", "getComputedStyle",
  code + `
  return {
    labSplitArgs, labInputsOf, labDefault, labValues, labPlan, labSyncParams, labRow, labShort,
    labSpread, labT, labTone, labMatrix, labBest, labBodyHtml, labRankHtml, labCsv, labSelOf, labGridStats,
    labNeighbourCheck, labFootHtml,
    LAB_METRICS, LAB_PAR, BT, setBT: (o) => Object.assign(BT, o),
    setRun: (r) => { LAB_RUN = r; }, setTab: (t) => { LAB_TAB = t; }, setSel: (s) => { LAB_SEL = s; },
    setMetric: (k) => { LAB.metric = k; }, setBusy: (v) => { LAB_BUSY = v; }, setErr: (s) => { LAB_ERR = s; },
    setProg: (i, n) => { LAB_PROG = { i, n }; }, getRun: () => LAB_RUN,
  };`,
)(
  { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
  documentStub, BlobStub, URLStub, ED, MINE,
  () => ({ classList: { add() {}, remove() {} }, appendChild() {}, querySelector: () => null, querySelectorAll: () => [], innerHTML: "" }),
  { ticker: "SINA_MA0", tf: "M15" },
  async () => ({ ok: false, error: "no chart in the test" }),
  (s) => String(s == null ? "" : s),
  setTimeout,
  (el) => ({ getPropertyValue: (n) => ({ "--ok": "#46a76f", "--bad": "#d65b4b", "--panel": "#151412", "--text": "#e6dfd2" }[n] || "") }),
);

// --- 1. Reading inputs out of a Pine script ------------------------------------------------------------
const SRC = `//@version=5
strategy("Sweep me", overlay=true)
fast = input.int(9, "Fast Length", minval=1)
slow = input.int(21, "Slow Length", minval=2)
mult = input.float(1.5, "Multiplier", step=0.5, minval=0.5, maxval=4)
src = input.source(close, "Source")
useFilter = input.bool(true, "Use filter")
len = input(14, "Legacy length")
odd = input.int(2 + 3, "Computed default")
// commented = input.int(5, "Not an input")
titled = input.int(3, "Fast, long version")
`;
const defs = api.labInputsOf(SRC);
const by = (n) => defs.find((d) => d.name === n) || {};
ok("finds every input", defs.length === 8, String(defs.length));
ok("int default and title", by("fast").type === "int" && by("fast").defval === 9 && by("fast").title === "Fast Length");
ok("minval is read", by("fast").minval === 1 && by("slow").minval === 2);
ok("float keeps step", by("mult").type === "float" && by("mult").step === 0.5 && by("mult").maxval === 4);
ok("source is not sweepable", by("src").numeric === false, JSON.stringify(by("src")));
ok("bool is not sweepable", by("useFilter").numeric === false);
ok("legacy input() is a number", by("len").numeric === true && by("len").defval === 14 && by("len").type === "int");
ok("computed default is still numeric", by("odd").numeric === true && !isFinite(by("odd").defval));
ok("a commented line is not an input", !defs.some((d) => d.name === "commented"));
ok("a comma inside the title does not split the args", by("titled").title === "Fast, long version", by("titled").title);

// Commas inside calls and strings survive the split.
const parts = api.labSplitArgs(`1, "a, b", math.round(close, 2), minval=0`);
ok("split keeps quoted commas", parts.length === 4 && parts[1] === '"a, b"' && parts[2] === "math.round(close, 2)", parts.join(" | "));

// --- 2. Default ranges and value lists -----------------------------------------------------------------
const dFast = api.labDefault(by("fast"));            // defval 9, no step -> step 2, so 5..13 (minval 1 does not bite)
ok("int default range sits around the default", dFast.from === 5 && dFast.to === 13 && dFast.step === 2, JSON.stringify(dFast));
const dClamp = api.labDefault({ type: "int", defval: 2, minval: 1, maxval: 3, step: 2 });
ok("minval/maxval cut the range", dClamp.from === 1 && dClamp.to === 3, JSON.stringify(dClamp));
ok("defaults start unchecked", dFast.on === false);
const dOdd = api.labDefault(by("odd"));              // computed default -> must still be finite
ok("computed default still gives a usable range", isFinite(dOdd.from) && isFinite(dOdd.to) && dOdd.step > 0, JSON.stringify(dOdd));

ok("5..13 step 2 is five values", JSON.stringify(api.labValues({ from: 5, to: 13, step: 2 })) === "[5,7,9,11,13]");
ok("reversed range is normalised", JSON.stringify(api.labValues({ from: 13, to: 5, step: 2 })) === "[5,7,9,11,13]");
ok("a zero step yields nothing", api.labValues({ from: 1, to: 9, step: 0 }).length === 0);
ok("float steps do not accumulate error", JSON.stringify(api.labValues({ from: 0.5, to: 2, step: 0.5 })) === "[0.5,1,1.5,2]");
ok("an axis is capped at 12 values", api.labValues({ from: 1, to: 100, step: 1 }).length === 12);
ok("a single value is still a list", JSON.stringify(api.labValues({ from: 7, to: 7, step: 1 })) === "[7]");

// --- 3. The plan (what the Run button will actually do) ------------------------------------------------
const par = {};
const synced = api.labSyncParams(SRC);
const onNames = synced.filter((p) => api.LAB_PAR[p.name] && api.LAB_PAR[p.name].on).map((p) => p.name);
ok("the first two numeric inputs are checked by default", onNames.join(",") === "fast,slow", onNames.join(","));
Object.assign(par, api.LAB_PAR);
const plan = api.labPlan(SRC, par, 200);
ok("two axes", plan.axes.length === 2, String(plan.axes.length));
ok("5 x 5 = 25 runs", plan.total === 25 && plan.combos.length === 25, `${plan.total}/${plan.combos.length}`);
ok("the plan is allowed", plan.ok === true);
ok("every combo carries both axes", plan.combos.every((c) => "fast" in c && "slow" in c));
ok("combos are the product", plan.combos[0].fast === 5 && plan.combos[0].slow === 11, JSON.stringify(plan.combos[0]));

const wide = Object.assign({}, par, { fast: { on: true, from: 1, to: 12, step: 1 }, slow: { on: true, from: 2, to: 24, step: 2 } });
const over = api.labPlan(SRC, wide, 100);
ok("a plan over the cap is refused", over.ok === false && over.reason === "too many" && over.combos.length === 0, JSON.stringify({ total: over.total, reason: over.reason }));
const under = api.labPlan(SRC, wide, 400);
ok("the same plan passes a higher cap", under.ok === true && under.total === 144);

const oneAxis = api.labPlan(SRC, Object.assign({}, par, { slow: { on: false, from: 17, to: 25, step: 2 } }), 200);
ok("unchecking an axis halves the grid", oneAxis.axes.length === 1 && oneAxis.total === 5);
const none = api.labPlan(SRC, {}, 200);
ok("no checked axis is not a plan", none.ok === false && none.reason === "no params");

// --- 4. One cell's numbers ------------------------------------------------------------------------------
const res = {
  ok: true, hasStrategy: true, ms: 900,
  stats: { netPnl: 1000, profitFactor: 1.5, maxDrawdown: -250, initialCapital: 10000, sharpe: 0.8 },
  trades: [{ pnl: 600 }, { pnl: -100 }, { pnl: 500 }, { pnl: null, open: true }],
};
const row = api.labRow({ fast: 5, slow: 17 }, res);
ok("net profit", row.net === 1000);
ok("net % of the run's own capital", Math.abs(row.netPct - 10) < 1e-9, String(row.netPct));
ok("drawdown is kept as a magnitude", row.dd === 250 && Math.abs(row.ddPct - 2.5) < 1e-9, `${row.dd}/${row.ddPct}`);
ok("open trades are not counted", row.trades === 3, String(row.trades));
ok("win rate counts closed winners", Math.abs(row.winRate - (2 / 3) * 100) < 1e-9, String(row.winRate));
ok("a failed run keeps its error", api.labRow({}, { ok: false, error: "boom" }).error === "boom");
ok("an indicator is not a strategy", api.labRow({}, { ok: true, hasStrategy: false }).ok === false);

// --- 5. Direction: a lower drawdown has to read as "better" --------------------------------------------
const rows = [
  api.labRow({ fp: 1 }, { ok: true, hasStrategy: true, stats: { netPnl: 100, maxDrawdown: -100, initialCapital: 1000 }, trades: [] }),
  api.labRow({ fp: 2 }, { ok: true, hasStrategy: true, stats: { netPnl: 500, maxDrawdown: -400, initialCapital: 1000 }, trades: [] }),
];
const spNet = api.labSpread(rows, "net"), spDd = api.labSpread(rows, "ddPct");
ok("spread covers the grid", spNet.min === 100 && spNet.max === 500, JSON.stringify(spNet));
ok("more profit scores +1", api.labT(spNet, 1, 500) === 1);
ok("less profit scores -1", api.labT(spNet, 1, 100) === -1);
ok("smaller drawdown scores +1", api.labT(spDd, -1, 10) === 1);
ok("bigger drawdown scores -1", api.labT(spDd, -1, 40) === -1);
ok("a flat grid has no colour", api.labT({ min: 5, max: 5 }, 1, 5) === 0);

// --- 6. Colour: readable on both sides of the theme ----------------------------------------------------
const pal = { up: "#46a76f", down: "#d65b4b", bg: "#151412", text: "#e6dfd2" };   // tradex --ok/--bad
const lum = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (x, y) => { const l1 = lum(x), l2 = lum(y); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
const neutral = api.labTone(0, pal);
ok("the middle of the scale is the panel colour", neutral.bg === "#151412", neutral.bg);
ok("the middle of the scale uses the theme text", neutral.ink === "#e6dfd2", neutral.ink);
const strong = api.labTone(1, pal), weak = api.labTone(0.35, pal);
ok("the extreme end is greener than a weak cell", lum(strong.bg) > lum(weak.bg) && strong.bg !== weak.bg, `${strong.bg} / ${weak.bg}`);
ok("sign picks the side", api.labTone(-1, pal).bg !== strong.bg);
for (const [label, theme] of Object.entries({
  dark: pal,
  // The real palettes: the heatmap reads --ok / --bad (success/failure), not the candle colours.
  light: { up: "#4e7d2c", down: "#c0442b", bg: "#f6f4f0", text: "#1d1b18" },
  amber: { up: "#8fb36a", down: "#c9553c", bg: "#1b1a17", text: "#e6dfd2" },
  moon: { up: "#3f7a57", down: "#a8433a", bg: "#dcd3c2", text: "#222836" },
})) {
  let worst = 99;
  for (const t of [-1, -0.6, -0.2, 0, 0.2, 0.6, 1]) worst = Math.min(worst, contrast(api.labTone(t, theme).bg, api.labTone(t, theme).ink));
  ok(`cell text stays readable (${label})`, worst >= 4.5, worst.toFixed(2));
}

// --- 7. The matrix: two axes, and three axes folded onto two -------------------------------------------
const axes2 = [
  { name: "fast", title: "Fast", values: [5, 9] },
  { name: "slow", title: "Slow", values: [17, 21] },
];
const mk = (v, net) => api.labRow(v, { ok: true, hasStrategy: true, stats: { netPnl: net, initialCapital: 1000 }, trades: [] });
const mx = api.labMatrix([mk({ fast: 5, slow: 17 }, 100), mk({ fast: 5, slow: 21 }, 300), mk({ fast: 9, slow: 17 }, -50)], axes2, "net");
ok("every run lands in its cell", mx.cells.size === 3, String(mx.cells.size));
ok("cell order is x|y", mx.cells.get("0|1").val === 300);
ok("empty cells stay empty", mx.cells.get("1|1") === undefined);
const mx3 = api.labMatrix([
  ...[1, 2, 3].map((m) => mk({ fast: 5, slow: 17, mult: m }, m === 3 ? 900 : m * 100)),
], [...axes2.slice(0, 2), { name: "mult", title: "Mult", values: [1, 2, 3] }], "net");
ok("three axes fold onto two", mx3.cells.size === 1 && mx3.cells.get("0|0").n === 3, JSON.stringify([...mx3.cells]));
ok("the folded cell keeps the best run", mx3.cells.get("0|0").val === 900 && mx3.cells.get("0|0").row.values.mult === 3);
// No drawdown numbers at all: the cell still exists (neutral, "–"), instead of leaving a hole in the grid.
const mxNull = api.labMatrix([mk({ fast: 5, slow: 17 }, 100), mk({ fast: 5, slow: 21 }, 900)], axes2, "ddPct");
ok("a metric with no values keeps the cell", mxNull.cells.get("0|0") && mxNull.cells.get("0|0").val === null, JSON.stringify([...mxNull.cells.keys()]));

// --- 8. Rendering the two views ------------------------------------------------------------------------
const run = { axes: axes2, rows: [mk({ fast: 5, slow: 17 }, 100), mk({ fast: 5, slow: 21 }, 300), mk({ fast: 9, slow: 17 }, -50)],
  startMs: 0, ms: 2700, srcName: "Grid strat", range: { symbol: "SINA_MA0", tf: "M15", bars: 10000 } };
api.setRun(run); api.setMetric("net"); api.setSel({ x: 0, y: 1 }); api.setTab("heat"); api.setErr(""); api.setBusy(false);
const heat = api.labBodyHtml();
ok("heatmap draws a cell per run", (heat.match(/data-x="/g) || []).length === 3, String((heat.match(/data-x="/g) || []).length));
ok("the selected cell is marked", /class="hc[^"]*\bsel\b/.test(heat), (heat.match(/class="hc[^"]*"/g) || []).join(" "));
ok("the best cell is marked", /class="hc[^"]*\bbest\b/.test(heat));
ok("the legend names the metric", heat.includes("Net profit") && heat.includes("higher is better"));
ok("the detail line shows the picked cell", heat.includes("Slow <b>21</b>") && heat.includes("+300.00"), heat.slice(0, 0) || "");
ok("the footer counts the runs", heat.includes("3 runs"));

api.setSel(null); api.setTab("rank");
const rank = api.labBodyHtml();
const order = [...rank.matchAll(/<tr data-row="(\d+)"/g)].map((m) => +m[1]);
ok("ranked puts the best net first", order[0] === 1 && order[1] === 0, order.join(","));
ok("ranked shows the axis columns", rank.includes(">Fast<") && rank.includes(">Slow<"));
api.setMetric("ddPct");
ok("switching the metric re-ranks without a re-run", api.labBodyHtml().includes("Max drawdown %"));

// --- 9. CSV -------------------------------------------------------------------------------------------
api.setMetric("net");
api.labCsv();
const csv = csvText.replace(/^\ufeff/, "");
const lines = csv.split("\r\n");
ok("csv header lists the axes", lines[0] === "fast,slow,net,net_pct,profit_factor,max_dd,max_dd_pct,win_rate,trades,sharpe,ms", lines[0]);
ok("csv has a line per run", lines.length === 4, String(lines.length));
ok("csv writes real numbers", lines[1].startsWith("5,17,100.00,"), lines[1]);
ok("csv has no NaN or undefined", !/NaN|undefined/.test(csv), csv.slice(0, 80));

// --- Top-1: plateau or spike? -----------------------------------------------------------------------------
// "Best of these N runs" is a fact; calling it the optimum is a claim. A winner whose neighbours sit near the
// bottom of the grid is a spike worth re-checking, and the check has to work for drawdown (smaller is better) too.
const ax3 = [
  { name: "fast", title: "Fast", values: [5, 9, 13] },
  { name: "slow", title: "Slow", values: [17, 21, 25] },
];
const flatRows = [];
for (const f of ax3[0].values) for (const s of ax3[1].values) flatRows.push(mk({ fast: f, slow: s }, 100));
const flat = api.labNeighbourCheck(flatRows, ax3, "net");
ok("a flat grid is not a spike", !!flat && flat.isolated === false && flat.relDrop === 0, JSON.stringify(flat));

const spikeRows = [];
for (const f of ax3[0].values) for (const s of ax3[1].values) spikeRows.push(mk({ fast: f, slow: s }, f === 9 && s === 21 ? 500 : 50));
const spike = api.labNeighbourCheck(spikeRows, ax3, "net");
ok("an isolated best is flagged", !!spike && spike.isolated === true, JSON.stringify(spike));
ok("...with its four neighbours", !!spike && spike.neighbours === 4, String(spike && spike.neighbours));

const mkd = (v, dd) => api.labRow(v, { ok: true, hasStrategy: true, stats: { maxDrawdown: dd, initialCapital: 1000 }, trades: [] });
const ddRows = [];
for (const f of ax3[0].values) for (const s of ax3[1].values) ddRows.push(mkd({ fast: f, slow: s }, f === 9 && s === 21 ? 5 : 30));
api.setMetric("ddPct");
const ddSpike = api.labNeighbourCheck(ddRows, ax3, "ddPct");
ok("a lone low drawdown is a spike too (direction-aware)", !!ddSpike && ddSpike.isolated === true, JSON.stringify(ddSpike));
api.setMetric("net");

// One neighbour is not enough evidence to call a corner a plateau.
const cornerRows = [mk({ fast: 5, slow: 17 }, 500), mk({ fast: 9, slow: 17 }, 50)];
const corner = api.labNeighbourCheck(cornerRows, [{ name: "fast", values: [5, 9] }, { name: "slow", values: [17] }], "net");
ok("a corner with one neighbour is not called a spike", !!corner && corner.isolated === false && corner.neighbours === 1,
  JSON.stringify(corner));

// The footer says what the grid was, and calls it a bounded search.
const footRun = { rows: spikeRows, axes: ax3, ms: 42000, srcName: "Sweep me" };
api.setRun(footRun); api.setBusy(false); api.setMetric("net");
const foot = api.labFootHtml(footRun);
ok("the footer calls it a bounded search, not an optimum", /bounded search/.test(foot) && /not a global optimum/.test(foot), foot.slice(0, 200));
ok("the footer names the axes and the run count", foot.includes("fast × slow") && foot.includes("9 runs"), foot.slice(0, 200));
ok("the footer states the Top-1 inputs", /Top-1: fast=9 slow=21/.test(foot), foot.slice(0, 300));
ok("the footer warns about the spike", /looks like a spike/.test(foot), foot.slice(-200));

// --- the whole grid, not just its winner ------------------------------------------------------------------
// A single lucky cell should not look like a parameter region: the footer reports the grid's median and how many
// cells make money for PnL metrics (for drawdown, "profitable" has no meaning, so only the median is shown).
const gs = api.labGridStats(spikeRows, "net");
ok("grid median ignores the spike", gs && gs.n === 9 && gs.median === 50, JSON.stringify(gs));
ok("grid counts the profitable cells", gs && gs.profitable === 9, JSON.stringify(gs));
const mixed = [mk({ fast: 5, slow: 17 }, 100), mk({ fast: 5, slow: 21 }, -50), mk({ fast: 9, slow: 17 }, 300),
  mk({ fast: 9, slow: 21 }, 0), mk({ fast: 13, slow: 17 }, 50)];
const gs2 = api.labGridStats(mixed, "net");
ok("median of an odd count", gs2 && gs2.median === 50, JSON.stringify(gs2));
ok("zero is not profitable", gs2 && gs2.profitable === 3, JSON.stringify(gs2));
ok("an even count takes the upper middle", api.labGridStats(mixed.slice(0, 4), "net").median === 100,
  JSON.stringify(api.labGridStats(mixed.slice(0, 4), "net")));
ok("no usable rows -> null", api.labGridStats([], "net") === null);
ok("the footer states the median", /median/.test(foot), foot.slice(0, 260));
ok("the footer counts profitable runs for PnL metrics", /runs profitable/.test(foot), foot.slice(0, 260));

// The grid ranks cells by the same net the Tester reports: when a cost model applies, the engine's netPnl is not the
// number either panel should show (A-shares: engine -5724.63 vs model -6457.07), so the row must re-price.
ok("a grid cell is re-priced with the cost model", /btCostApi\(\)\.reprice\(spec, r\.trades \|\| \[\], pv\)/.test(code));
console.log(`${fails.length ? "FAIL " + fails.length + "/" + checks : "PASS " + checks + " checks"}  lab grid`);
if (fails.length) { fails.forEach((f) => console.log("  x " + f)); process.exit(1); }
