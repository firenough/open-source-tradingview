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
for (const bad of ["W", "1W", "12H", "3m", "D2", "abc", "", null]) {
  ok(`strict ${JSON.stringify(bad)} -> null`, LabTF.fromAny(bad, true) === null, String(LabTF.fromAny(bad, true)));
}
ok("strict keeps the known ones", LabTF.fromAny("240", true) === "H4" && LabTF.fromAny("1D", true) === "D1");

// --- the lenient mode is unchanged for the UI (a chart always needs a code) --------------------------------
ok("lenient still falls back to M1", LabTF.fromAny("W") === "M1" && LabTF.fromAny("nonsense") === "M1");

// --- the vocabulary is complete and consistent -------------------------------------------------------------
ok("list matches sec", LabTF.list.every((tf) => LabTF.sec[tf] > 0), JSON.stringify(LabTF.list));
ok("every code round-trips", LabTF.list.every((tf) => LabTF.fromAny(String(LabTF.sec[tf] / 60), true) === tf ||
  tf === "D1" || tf === "H4"));

console.log(`${fails.length ? "FAIL " + fails.length : "PASS"}  timeframes`);
if (fails.length) { fails.forEach((f) => console.log("  x " + f)); process.exit(1); }
