// Regression test for the Bar Replay panel in hub/hub.html (added 2026-12-05).
// The Tester + Replay blocks are extracted from the page and run against mocks, so the arithmetic behind the panel
// is checked without a browser: start-window clamping, the timeframe's bar interval, and every readout state
// (active / ended / error / indicator-without-strategy / long / short / flat).
//   node hub/tests/replay_panel.mjs
import fs from "node:fs";

const html = fs.readFileSync(new URL("../../hub/hub.html", import.meta.url), "utf8");
const cut = (from, to) => {
  const a = html.indexOf(from), b = html.indexOf(to);
  if (a < 0 || b < 0 || b <= a) throw new Error(`block not found: ${from}`);
  return html.slice(a, b);
};
const code = cut("// ---- Strategy Tester (2026-12-05) ----", "// ---- Strategy Lab (2026-12-05)")
  + cut("// ---- Bar Replay (2026-12-05) ----", "function openPanelByName(name)");

const fails = [];
const checks = { n: 0 };
const ok = (name, cond, detail = "") => {
  checks.n++;
  if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`);
};

const store = {};
const ED = { name: "Editor script", source: "//@version=5\nstrategy(\"E\")\n" };
const MINE = [{ id: "m1", name: "Saved strat", source: "//@version=5\nstrategy(\"M\")\n" }];

const api = new Function(
  "localStorage", "document", "ED", "MINE", "$", "st", "ask", "esc", "setTimeout", "requestAnimationFrame", "BT_RANGE_IN",
  code + `
  return {
    RP, RPX, RP_TF, rpBarMs, rpFromFor, rpBackBars, rpMetaHtml, rpStartHtml, rpCtlHtml, rpKvHtml, rpReadHtml,
    rpSrcNow, rpSrcName, btProps, btTime, btNum, btInt,
    setState: (s) => { RPX.state = s; }, setRun: (r) => { RPX.run = r; }, setActive: (a) => { RPX.active = a; },
    setBounds: (b) => { RPX.bounds = b; }, setRange: (r) => { RPX.range = r; }, setTotal: (n) => { RPX.total = n; },
    setTimes: (t) => { RPX.times = t; }, getTimes: () => RPX.times, setFrom: (v) => { RPX.from = v; },
    setErr: (e) => { RPX.err = e; }, setEnded: (e) => { RPX.ended = e; },
    setBT: (o) => Object.assign(BT, o), setRP: (o) => Object.assign(RP, o),
    getRange: () => BT_RANGE,
  };`,
)(
  { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
  { createElement: () => ({ style: {}, appendChild() {}, add() {}, append() {}, addEventListener() {}, set innerHTML(v) {}, get innerHTML() { return ""; } }), querySelector: () => null, querySelectorAll: () => [] },
  ED, MINE,
  () => null,
  { ticker: "SINA_MA0", tf: "M15" },
  async () => ({ ok: false, error: "no chart in the test" }),
  (s) => String(s == null ? "" : s),
  setTimeout, (f) => f(), null,
);

const H = 3600000, M = 60000;
const bounds = { first: 1_700_000_000_000, last: 1_700_000_000_000 + 400 * 15 * M };

// --- 1. Bar interval ------------------------------------------------------------------------------------
ok("M15 is 15 minutes", api.rpBarMs({ tf: "M15" }) === 900000, String(api.rpBarMs({ tf: "M15" })));
ok("H1 is one hour", api.rpBarMs({ tf: "H1" }) === H);
ok("D1 is one day", api.rpBarMs({ tf: "D1" }) === 86400000);
// A series with session gaps must not stretch the interval when the timeframe is known.
ok("timeframe wins over the average gap", api.rpBarMs({ tf: "M15", from: 0, to: 900 * 24 * H, bars: 10000 }) === 900000,
  String(api.rpBarMs({ tf: "M15", from: 0, to: 900 * 24 * H, bars: 10000 })));
ok("an unknown timeframe falls back to the series", api.rpBarMs({ tf: "W1", from: 0, to: 9 * H, bars: 10 }) === H,
  String(api.rpBarMs({ tf: "W1", from: 0, to: 9 * H, bars: 10 })));
ok("no range falls back to the shell timeframe", api.rpBarMs(null) === 900000, String(api.rpBarMs(null)));

// --- 2. Start window ------------------------------------------------------------------------------------
const from200 = api.rpFromFor(bounds, 900000, 200);
ok("200 bars back from the last bar", from200 === bounds.last - 200 * 900000, String(from200));
ok("counting back gives 200", api.rpBackBars(bounds, 900000, from200) === 200, String(api.rpBackBars(bounds, 900000, from200)));
ok("never starts before the first bar", api.rpFromFor(bounds, 900000, 100000) === bounds.first);
ok("always leaves one bar to reveal", api.rpFromFor(bounds, 900000, 0) === bounds.last - 900000);
ok("no bounds -> 0", api.rpFromFor(null, 900000, 200) === 0);

// --- 2b. Session markets: "N bars" must mean N BARS, not N x the period on a wall clock ------------------
// An A-share day is four trading hours, so 200 M15 bars span ~9 calendar days and nights and weekends are not
// bars. The old (wall-clock) maths picked a start only ~40 bars before the end while the panel printed "200 bars
// to reveal". The fix maps the count onto the real bar times; without them it still falls back to the old maths,
// which is why the fallback cases above keep working unchanged.
const sessionTimes = [];
{
  const DAY = Date.UTC(2025, 0, 6, 1, 30);            // 09:30 +08:00, a Monday
  for (let d = 0; d < 400; d++) {                      // 26 trading minutes a day is not realistic,
    const day = DAY + d * 86400000;                    // but 16 x 15 min = one A-share session is
    for (let b = 0; b < 16; b++) sessionTimes.push(day + b * 900000);
  }
}
const sBounds = { first: sessionTimes[0], last: sessionTimes[sessionTimes.length - 1] };
const exact200 = sessionTimes[sessionTimes.length - 201];
ok("Last 200 on a session market lands on the 200th bar (not 50 wall-clock hours)",
  api.rpFromFor(sBounds, 900000, 200, sessionTimes) === exact200,
  new Date(api.rpFromFor(sBounds, 900000, 200, sessionTimes)).toISOString() + " vs " + new Date(exact200).toISOString());
ok("counting that start back gives exactly 200",
  api.rpBackBars(sBounds, 900000, exact200, sessionTimes) === 200, String(api.rpBackBars(sBounds, 900000, exact200, sessionTimes)));
ok("the wall-clock fallback is still available and still approximate",
  api.rpFromFor(sBounds, 900000, 200) === sBounds.last - 200 * 900000 && api.rpBackBars(sBounds, 900000, exact200) !== 200);
ok("times never start before the first bar", api.rpFromFor(sBounds, 900000, 100000, sessionTimes) === sessionTimes[0]);
ok("times always leave one bar to reveal", api.rpFromFor(sBounds, 900000, 0, sessionTimes) === sessionTimes[sessionTimes.length - 2]);
api.setTimes(sessionTimes);
api.setBounds(sBounds); api.setRP({ back: 200 }); api.setActive(false); api.setState(null);
const sPick = api.rpStartHtml();
ok("picker says 200 bars to reveal on a session market", sPick.includes("200 bars to reveal"), sPick.match(/\d+ bars to reveal/)?.[0]);
ok("slider ends at the second-to-last BAR", sPick.includes(`max="${sessionTimes[sessionTimes.length - 2]}"`), sPick.match(/max="\d+"/)?.[0]);
api.setTimes(null);

// --- 3. Header / meta -----------------------------------------------------------------------------------
api.setRange({ symbol: "SINA_MA0", tf: "M15", bars: 10000, from: bounds.first, to: bounds.last, days: 41 });
api.setBT({ override: true, capital: 100000 });
let meta = api.rpMetaHtml();
ok("meta names the market", meta.includes("SINA_MA0") && meta.includes("M15") && meta.includes("10,000 bars"), meta.slice(0, 120));
ok("meta says who owns the fills", /tester fills/.test(meta));
api.setBT({ override: false });
ok("script's own fills when override is off", /the script's own strategy\(\)/.test(api.rpMetaHtml()));
api.setBT({ override: true });

// --- 4. Start picker ------------------------------------------------------------------------------------
api.setBounds(bounds); api.setRP({ back: 200 }); api.setState(null); api.setActive(false); api.setFrom(0);
const pick = api.rpStartHtml();
ok("picker shows the chosen start", pick.includes("2023-11-14") || /rpFrom/.test(pick), pick.slice(0, 160));
ok("picker has a slider over the series", /type="range"/.test(pick) && pick.includes(`step="900000"`));
ok("picker stops one bar before the end", pick.includes(`max="${bounds.last - 900000}"`), pick.match(/max="\d+"/)?.[0]);
ok("picker offers the presets", (pick.match(/data-back=/g) || []).length === 5);
ok("200 bars to reveal", pick.includes("200 bars to reveal"));

// --- 5. Readout: waiting, indicator, strategy -----------------------------------------------------------
api.setBounds(null);
ok("no bars -> waits for the chart", api.rpStartHtml().includes("Waiting for the chart"));
api.setBounds(bounds);

api.setActive(true); api.setState({ active: true, remaining: 40, cursorTime: bounds.last - 40 * 900000 }); api.setTotal(50);
ok("no run yet -> waiting note", api.rpReadHtml().includes("Waiting for the script's first run"));

api.setRun({ time: bounds.last - 40 * 900000, strategy: null });
ok("indicator script says why there is nothing to report", api.rpReadHtml().includes("draws an indicator, not a strategy"));

api.setRun({ time: bounds.last - 40 * 900000, strategy: { position: 2, equity: 100500.5, netPnl: 500.5, openPnl: 12.25, maxDrawdown: 190.7, wins: 12, losses: 7, initialCapital: 100000 } });
const read = api.rpReadHtml();
ok("progress counts the revealed bars", read.includes("10 / 50 revealed") && read.includes("40 left"), read.slice(0, 120));
ok("position shown as long 2", read.includes("long 2"));
ok("net pnl with percent", read.includes("+500.50") && read.includes("+0.50%"));
ok("open pnl and drawdown", read.includes("+12.25") && read.includes("-190.70"));
ok("closed trades = wins + losses", read.includes("19") && read.includes("12 / 7"));
ok("strategy line names the run's bar", read.includes("Strategy at") && read.includes(new Date(bounds.last - 40 * 900000).toISOString().slice(0, 16).replace("T", " ")));

api.setRun({ time: bounds.last, strategy: { position: -1.5, equity: 99000, netPnl: -1000, openPnl: -3, maxDrawdown: 1200, wins: 3, losses: 9, initialCapital: 100000 } });
const short = api.rpReadHtml();
ok("short position with size", short.includes("short 1.50"), short.match(/short [\d.]+/)?.[0]);
ok("losing run is marked negative", short.includes("-1,000.00") && short.includes("-1.00%"));

api.setRun({ time: bounds.last, strategy: { position: 0, equity: 100000, netPnl: 0, openPnl: 0, maxDrawdown: 0, wins: 0, losses: 0, initialCapital: 100000 } });
ok("flat position", api.rpReadHtml().includes("flat"));

// --- 6. Errors and the end state ------------------------------------------------------------------------
api.setErr("the chart did not load the script");
ok("error wins over everything", api.rpReadHtml().includes("the chart did not load the script"));
api.setErr("");

api.setActive(false); api.setEnded("finished");
api.setRun({ time: bounds.last, strategy: { position: 0, equity: 101000, netPnl: 1000, openPnl: 0, maxDrawdown: 0, wins: 5, losses: 4, initialCapital: 100000 } });
const ended = api.rpReadHtml();
ok("end state names the reason", /Replay finished/.test(ended), ended.slice(0, 100));
ok("end state keeps the final numbers", ended.includes("+1,000.00"));
ok("end state marks the numbers as a snapshot", ended.includes("Last run, before Stop") && !ended.includes("Strategy at"));
ok("end state has no progress bar", !ended.includes("revealed"));
api.setRun(null);
ok("stopped without a run says so instead of waiting", /Stopped before the script reported/.test(api.rpReadHtml()));

// --- 7. Playback controls -------------------------------------------------------------------------------
api.setActive(true); api.setState({ active: true, playing: false });
let ctl = api.rpCtlHtml();
ok("play enabled while paused", /data-rp="play"(?! disabled)/.test(ctl.replace(/\s+/g, " ")), ctl.replace(/\s+/g, " ").slice(0, 200));
ok("pause disabled while paused", /data-rp="pause" disabled/.test(ctl.replace(/\s+/g, " ")));
ok("four speeds", (ctl.match(/<option/g) || []).length === 4);
api.setState({ active: true, playing: true });
ctl = api.rpCtlHtml().replace(/\s+/g, " ");
ok("pause enabled while playing", /data-rp="pause"(?! disabled)/.test(ctl));
ok("play disabled while playing", /data-rp="play" disabled/.test(ctl));

// --- 8. Script selection --------------------------------------------------------------------------------
ok("editor source by default", api.rpSrcNow() === ED.source && api.rpSrcName() === "Editor script");
api.setRP({ src: "m1" });
ok("saved script resolves to its source", api.rpSrcNow() === MINE[0].source && api.rpSrcName() === "Saved strat");
api.setRP({ src: "gone" });
ok("a deleted script falls back to the editor", api.rpSrcNow() === ED.source);

console.log(fails.length ? `FAIL ${fails.length} of ${checks.n}\n  ` + fails.join("\n  ") : `PASS ${checks.n} checks  replay panel`);
process.exit(fails.length ? 1 : 0);
