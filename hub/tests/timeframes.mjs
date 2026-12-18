// LabTF.fromAny: the timeframe vocabulary shared by every page. The data path (vela getBars) uses strict mode so an
// unknown Pine timeframe fails instead of silently becoming M1 — `request.security(sym, "W", close)` used to receive
// 1-minute candles and the chart looked fine.
//   node hub/tests/timeframes.mjs
import fs from "node:fs";

const js = fs.readFileSync(new URL("../../hub/lab.js", import.meta.url), "utf8");
const a = js.indexOf("window.LabTF = {"), b = js.indexOf("\n};", a);
if (a < 0 || b < 0) throw new Error("LabTF block not found in lab.js");
const LabTF = new Function("const window = {};\n" + js.slice(a, b + 3) + "\nreturn window.LabTF;")();

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };

// --- the values the pages actually pass -------------------------------------------------------------------
for (const [input, want] of [["1", "M1"], ["5", "M5"], ["15", "M15"], ["30", "M30"], ["60", "H1"], ["240", "H4"],
  ["1D", "D1"], ["1d", "D1"], ["1h", "H1"], ["15m", "M15"], ["M15", "M15"]]) {
  ok(`fromAny(${JSON.stringify(input)}) = ${want}`, LabTF.fromAny(input) === want, String(LabTF.fromAny(input)));
}

// --- strict mode: no series -> null, never a silent M1 ----------------------------------------------------
for (const bad of ["12H", "3m", "D7", "abc", "", null]) {
  ok(`strict ${JSON.stringify(bad)} -> null`, LabTF.fromAny(bad, true) === null, String(LabTF.fromAny(bad, true)));
}
ok("strict keeps the known ones", LabTF.fromAny("240", true) === "H4" && LabTF.fromAny("1D", true) === "D1");

// --- month vs minute: TradingView's upper M is MONTHS, lower m is minutes (2026-12-16 diagnostic) ----------
// `request.security(sym, "1M", ...)` on a D1 chart used to be mapped to M1, so the "monthly" candle was a
// one-minute series. Multi-month and seconds still have no series: strict must say no, not hand back M1.
for (const bad of ["15M", "30S"]) {
  ok(`strict ${JSON.stringify(bad)} (multi-month / seconds) -> null`, LabTF.fromAny(bad, true) === null,
    String(LabTF.fromAny(bad, true)));
}
// Week, month and N-day/N-week are folded from D1 by the data layer (2026-12-16/18); the parser maps
// TradingView's names to our derived codes. 1M = 1 month, 1W = 1 week, 15M = 15 months (still no series).
ok("1M / M are months", LabTF.fromAny("1M", true) === "MO1" && LabTF.fromAny("M", true) === "MO1");
ok("W / 1W are weeks", LabTF.fromAny("W", true) === "W1" && LabTF.fromAny("1W", true) === "W1");
ok("N-day is folded", LabTF.fromAny("2D", true) === "D2" && LabTF.fromAny("15D", true) === "D15"
  && LabTF.fromAny("45D", true) === "D45");
ok("N-week is folded", LabTF.fromAny("2W", true) === "W2" && LabTF.fromAny("3W", true) === "W3"
  && LabTF.fromAny("15W", true) === "W15");
ok("derived codes round-trip", ["W1", "MO1", "D2", "D3", "D4", "D15", "D45", "W2", "W3", "W15"]
  .every((tf) => LabTF.fromAny(tf, true) === tf));
ok("unsupported N-day / N-week are refused", LabTF.fromAny("7D", true) === null && LabTF.fromAny("7W", true) === null);
ok("lower-case m is still minutes", LabTF.fromAny("1m", true) === "M1" && LabTF.fromAny("15m", true) === "M15");
ok("our own M15 is minutes, not months", LabTF.fromAny("M15", true) === "M15");
ok("15M and 15m are different things", LabTF.fromAny("15M", true) === null && LabTF.fromAny("15m", true) === "M15");
ok("a bare number is minutes", LabTF.fromAny("60", true) === "H1" && LabTF.fromAny("240", true) === "H4");
ok("hours and days accept either case", LabTF.fromAny("1h", true) === "H1" && LabTF.fromAny("1H", true) === "H1"
  && LabTF.fromAny("1d", true) === "D1" && LabTF.fromAny("1D", true) === "D1");
ok("N hours are refused when there is no series", LabTF.fromAny("3h", true) === null);
ok("4h is our H4", LabTF.fromAny("4h", true) === "H4");
ok("derived codes carry a bar duration", ["D2", "D3", "D4", "D15", "D45", "W2", "W3", "W15"].every((tf) => LabTF.sec[tf] > 0));

// --- the lenient mode is unchanged for the UI (a chart always needs a code) --------------------------------
ok("lenient keeps the known week and falls back to M1 for nonsense", LabTF.fromAny("W") === "W1" && LabTF.fromAny("nonsense") === "M1");

// --- the vocabulary is complete and consistent -------------------------------------------------------------
ok("list matches sec", LabTF.list.every((tf) => LabTF.sec[tf] > 0), JSON.stringify(LabTF.list));
ok("every code round-trips", LabTF.list.every((tf) => LabTF.fromAny(String(LabTF.sec[tf] / 60), true) === tf ||
  tf === "D1" || tf === "H4"));

console.log(`${fails.length ? "FAIL " + fails.length : "PASS"}  timeframes`);
if (fails.length) { fails.forEach((f) => console.log("  x " + f)); process.exit(1); }
