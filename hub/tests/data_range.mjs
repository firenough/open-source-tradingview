// Regression test for dataRangeOf() in hub/vela.html: the range a report/replay header shows must be the series
// the ENGINE actually ran, not the page's mirror of the first page load.
//
// Why this exists (2026-12-05): the chart pages history in from /api/bars until it has `bars` candles (10 000 by
// default). Every page after the first arrives with `to`, and the mirror `lastBars` is only replaced by a load
// WITHOUT `to` — so it stayed at 10 000 while `orchestrator.rawBars` held 22 960 (five years). The Tester and the
// Replay header both read dataRangeOf(), so both printed "10 000 bars · 10 days" for a five-year backtest. No
// test covered dataRangeOf at all; this one does.
//   node hub/tests/data_range.mjs
import fs from "node:fs";

const html = fs.readFileSync(new URL("../../hub/vela.html", import.meta.url), "utf8");
const cut = (from, to) => {
  const a = html.indexOf(from), b = html.indexOf(to);
  if (a < 0 || b < 0 || b <= a) throw new Error(`block not found: ${from}`);
  return html.slice(a, b);
};
const code = cut("const bareSymbol =", "function normTrade(t)");

const fails = [];
const checks = { n: 0 };
const ok = (name, cond, detail = "") => {
  checks.n++;
  if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`);
};

// A chart mock: the real series (rawBars) and the page mirror (lastBars) deliberately disagree.
const bar = (t) => ({ time: t, open: 1, high: 1, low: 1, close: 1, volume: 0 });
const DEEP = Array.from({ length: 22960 }, (_, i) => bar(1_609_724_700_000 + i * 900_000));
const MIRROR = DEEP.slice(-10000);

const make = ({ rawBars, mirror }) => new Function(
  "ws", "lastBars", "window", "LabTF",
  code + "\n return { dataRangeOf, barsGuardError };",
)(
  { chart: { market: { symbol: "lab:SINAC_sh600519", timeframe: "15" }, orchestrator: rawBars ? { rawBars } : {} } },
  mirror,
  { LabDefaultSymbol: "SINAC_sh600519", LabDefaultTF: "M15" },
  { fromAny: (v) => ({ "15": "M15", "60": "H1" }[v] || "M1") },
);

// --- 1. The engine's series wins over the mirror ------------------------------------------------------
const r = make({ rawBars: DEEP, mirror: MIRROR }).dataRangeOf();
ok("reports the engine's bar count (22 960), not the mirror's 10 000", r.bars === 22960, String(r.bars));
ok("range starts with the engine's first bar", r.from === DEEP[0].time, String(r.from));
ok("range ends with the engine's last bar", r.to === DEEP[DEEP.length - 1].time, String(r.to));
ok("span is the engine's span (~1 790 days)", Math.abs(r.days - Math.round((DEEP[DEEP.length - 1].time - DEEP[0].time) / 86400000)) <= 1,
  String(r.days));
ok("symbol still comes from the chart market", r.symbol === "SINAC_sh600519", r.symbol);
ok("timeframe still comes from the chart market", r.tf === "M15", r.tf);

// --- 2. No orchestrator series (older engine / very early call) -> mirror ----------------------------
const m = make({ rawBars: null, mirror: MIRROR }).dataRangeOf();
ok("falls back to the mirror when there is no series", m.bars === 10000, String(m.bars));
ok("fallback still reports a usable span", m.from === MIRROR[0].time && m.to === MIRROR[MIRROR.length - 1].time);

// --- 3. Nothing loaded yet ----------------------------------------------------------------------------
const e = make({ rawBars: null, mirror: [] }).dataRangeOf();
ok("an empty chart reports 0 bars and no times", e.ok === true && e.bars === 0 && e.from === null && e.to === null,
  JSON.stringify(e));

// --- 4. Replay truncates the series, and the range must shrink with it -------------------------------
const truncated = make({ rawBars: DEEP.slice(0, 300), mirror: MIRROR }).dataRangeOf();
ok("inside a replay the range is the revealed prefix", truncated.bars === 300, String(truncated.bars));

// --- 5. No candles means no run: runScript never reports back on an empty chart, so refuse up front -----
// (The Tester used to sit on "Running …" for its whole timeout on a chart that had not loaded yet.)
ok("an empty chart refuses a run with a reason",
  /no candles/i.test(make({ rawBars: null, mirror: [] }).barsGuardError()),
  make({ rawBars: null, mirror: [] }).barsGuardError());
ok("a loaded chart passes the guard", make({ rawBars: DEEP, mirror: MIRROR }).barsGuardError() === "",
  make({ rawBars: DEEP, mirror: MIRROR }).barsGuardError());
ok("a partial replay prefix still counts as candles",
  make({ rawBars: DEEP.slice(0, 2), mirror: MIRROR }).barsGuardError() === "");

print();

function print() {
  console.log(`${checks.n - fails.length}/${checks.n} passed${fails.length ? "\n" + fails.map((f) => "  FAIL " + f).join("\n") : ""}`);
  if (fails.length) process.exitCode = 1;
}
