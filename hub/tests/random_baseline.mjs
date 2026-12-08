// Offline test for the random baseline (建议 3). No network, no engine: the module only plans schedules, writes
// Pine and does the distribution maths. The real runs are scripts/evidence_random_baseline.py.
//
//     node hub/tests/random_baseline.mjs
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const RB = require(path.join(HERE, "..", "random_baseline.js"));

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log("  ok  " + name); };
const section = (t) => console.log("\n" + t);

section("1. the generator is reproducible");
ok("the same seed gives the same sequence", () => {
  const a = RB.rng(42), b = RB.rng(42), c = RB.rng(43);
  const sa = Array.from({ length: 20 }, () => a()), sb = Array.from({ length: 20 }, () => b());
  assert.deepEqual(sa, sb);
  assert.notDeepEqual(sa, Array.from({ length: 20 }, () => c()));
});
ok("values stay in [0,1)", () => {
  const r = RB.rng(7);
  for (let i = 0; i < 5000; i++) { const v = r(); assert.ok(v >= 0 && v < 1, String(v)); }
});
ok("the same plan gives the same schedule", () => {
  const plan = { bars: 1000, trades: 40, maxHold: 30, sides: ["long", "short"], seed: 11 };
  assert.deepEqual(RB.schedule(plan), RB.schedule(plan));
});
ok("a different seed gives a different schedule", () => {
  const plan = { bars: 1000, trades: 40, maxHold: 30, sides: ["long"], seed: 11 };
  assert.notDeepEqual(RB.schedule(plan), RB.schedule({ ...plan, seed: 12 }));
});

section("2. the schedule really is a null model of THIS strategy");
const plan = { bars: 2000, trades: 60, maxHold: 40, sides: ["long", "short", "long"], seed: 5 };
const s = RB.schedule(plan);
ok("exactly the requested number of trades", () => assert.equal(s.length, 60));
ok("every trade enters and exits inside the window", () => {
  s.forEach((t) => {
    assert.ok(t.entryBar >= 0 && t.entryBar < plan.bars, JSON.stringify(t));
    assert.ok(t.exitBar > t.entryBar, JSON.stringify(t));
    assert.ok(t.exitBar < plan.bars, JSON.stringify(t));
  });
});
ok("no two trades overlap", () => {
  for (let i = 1; i < s.length; i++) assert.ok(s[i].entryBar > s[i - 1].exitBar, `trade ${i} overlaps ${i - 1}`);
});
ok("sides follow the strategy's own sequence", () => {
  s.forEach((t, i) => assert.equal(t.side, plan.sides[i % plan.sides.length]));
});
ok("holding times are RANDOM, not fixed (the counter-example)", () => {
  const holds = s.map((t) => t.exitBar - t.entryBar);
  assert.equal(new Set(holds).size > 10, true, "holding times must vary: " + JSON.stringify(holds.slice(0, 10)));
  assert.equal(holds.every((h) => h === holds[0]), false);
});
ok("entry bars are spread over the whole window, not clustered", () => {
  const firstHalf = s.filter((t) => t.entryBar < plan.bars / 2).length;
  assert.ok(firstHalf > 15 && firstHalf < 45, `first half holds ${firstHalf} of ${s.length} entries`);
});
ok("holding times respect the strategy's own maximum", () => {
  s.forEach((t) => assert.ok(t.exitBar - t.entryBar <= plan.maxHold));
});
ok("a window too short for the trade count is cut down, never overlapping", () => {
  const few = RB.schedule({ bars: 10, trades: 50, maxHold: 5, seed: 1 });
  assert.ok(few.length <= 5 && few.length > 0);
  for (let i = 1; i < few.length; i++) assert.ok(few[i].entryBar > few[i - 1].exitBar);
});
ok("an empty plan gives an empty schedule instead of throwing", () => {
  assert.deepEqual(RB.schedule({ bars: 0, trades: 10, seed: 1 }), []);
  assert.deepEqual(RB.schedule({ bars: 100, trades: 0, seed: 1 }), []);
});

section("3. the generated Pine");
const src = RB.pine(s, { seed: 5, capital: 1000000, qty: 100 });
ok("is a v5 strategy with the size and capital fixed", () => {
  assert.match(src, /^\/\/@version=5/m);
  assert.match(src, /strategy\("Random baseline \(seed 5\)", overlay=false, initial_capital=1000000, default_qty_type=strategy\.fixed, default_qty_value=100, pyramiding=0\)/);
});
ok("carries every planned entry and exit in one event list", () => {
  const bars = src.match(/rbBars = array\.from\(([^)]*)\)/)[1].split(",").map((x) => +x.trim());
  const kinds = src.match(/rbKind = array\.from\(([^)]*)\)/)[1].split(",").map((x) => +x.trim());
  assert.equal(bars.length, kinds.length);
  assert.equal(bars.length, s.length * 2);
  s.forEach((t, i) => {
    assert.equal(bars[i * 2], t.entryBar);
    assert.equal(kinds[i * 2], 1);
    assert.equal(bars[i * 2 + 1], t.exitBar);
    assert.equal(kinds[i * 2 + 1], 0);
  });
});
ok("walks the list with ONE pointer, so the per-bar cost does not grow with the trade count", () => {
  assert.match(src, /var int rbP = 0/);
  assert.match(src, /if rbP < array\.size\(rbBars\) and bar_index == array\.get\(rbBars, math\.min\(rbP, array\.size\(rbBars\) - 1\)\)/);
  // the engine evaluates both sides of `and`, so the index must be clamped, not only guarded
  assert.match(src, /math\.min\(rbP, array\.size\(rbBars\) - 1\)/);
  assert.match(src, /    rbP \+= 1/);
  // the counter-example: one `if bar_index == N` per event, which costs conditions x bars
  assert.equal((src.match(/if bar_index == \d+/g) || []).length, 0);
});
ok("enters with the planned side and closes the trade it just opened", () => {
  assert.match(src, /strategy\.entry\("R" \+ str\.tostring\(rbId\), array\.get\(rbSide, rbP\) == 1 \? strategy\.short : strategy\.long\)/);
  assert.match(src, /strategy\.close\("R" \+ str\.tostring\(rbId\)\)/);
  const sides = src.match(/rbSide = array\.from\(([^)]*)\)/)[1].split(",").map((x) => +x.trim());
  s.forEach((t, i) => assert.equal(sides[i * 2], t.side === "short" ? 1 : 0));
});
ok("says in the file that the fills and costs are the caller's", () => {
  assert.match(src, /Fills, commission, slippage and the cost model are the caller's\./);
});
ok("has no indicator or plot: the engine must be able to run it as a strategy", () => {
  assert.equal(/plot\(|indicator\(/.test(src), false);
});
ok("a schedule with no exits still produces a runnable script", () => {
  const one = RB.pine([{ entryBar: 5, exitBar: 5, side: "long" }], { seed: 1, capital: 1, qty: 1 });
  assert.match(one, /rbBars = array\.from\(5\)/);
  assert.match(one, /rbKind = array\.from\(1\)/);
});

section("4. holding times taken from the strategy");
ok("are read from its closed trades and converted to bars", () => {
  const trades = [
    { entry: { time: 0 }, exit: { time: 10 * 60000 } },
    { entry: { time: 0 }, exit: { time: 30 * 60000 } },
    { entry: { time: 0 }, exit: { time: 20 * 60000 } },
    { entry: { time: 0 }, exit: null },
  ];
  assert.deepEqual(RB.holdBars(trades, 60000), [10, 20, 30]);
});
ok("a trade with no exit is ignored, not counted as zero", () => {
  assert.deepEqual(RB.holdBars([{ entry: { time: 0 }, exit: null }], 60000), []);
});

section("5. the distribution maths");
ok("quantiles interpolate like numpy", () => {
  const v = [1, 2, 3, 4, 5];
  assert.equal(RB.quantile(v, 0.5), 3);
  assert.equal(RB.quantile(v, 0.05), 1.2);
  assert.equal(RB.quantile(v, 0.95), 4.8);
  assert.equal(RB.quantile(v, 0), 1);
  assert.equal(RB.quantile(v, 1), 5);
});
ok("summarise reports n, the three quantiles and the range", () => {
  const sum = RB.summarise([5, -3, 0, 12, 7, 1, -8, 4, 9, 2]);
  assert.equal(sum.n, 10);
  assert.equal(sum.min, -8);
  assert.equal(sum.max, 12);
  assert.ok(sum.p5 <= sum.p50 && sum.p50 <= sum.p95);
  assert.equal(RB.summarise([]).n, 0);
  assert.equal(RB.summarise([NaN, null, 3]).n, 1);
});
ok("two independent baselines of the same size agree to within a few percent of the median", () => {
  // The acceptance asks for this: run the baseline twice, the quantiles must not move by 10% or more.
  const nets = (seed) => Array.from({ length: 200 }, (_, i) => {
    const sch = RB.schedule({ bars: 5000, trades: 120, maxHold: 25, sides: ["long"], seed: seed + i });
    // a stand-in "net": the sum of the holding times, which is what the real runs replace with real money
    return sch.reduce((n, t) => n + (t.exitBar - t.entryBar) - 20, 0);
  });
  const a = RB.summarise(nets(1000)), b = RB.summarise(nets(9000));
  assert.ok(Math.abs(a.p50 - b.p50) / Math.abs(a.p50) < 0.1, `p50 ${a.p50} vs ${b.p50}`);
  assert.ok(Math.abs(a.p95 - b.p95) / Math.abs(a.p95) < 0.1, `p95 ${a.p95} vs ${b.p95}`);
});

section("6. the verdict");
const sum = RB.summarise(Array.from({ length: 200 }, (_, i) => i - 100));   // p5 ~ -90, p95 ~ 90
ok("a net above the 95th percentile is 'outside' and may be called edge", () => {
  const v = RB.verdict(500, sum);
  assert.equal(v.state, "above");
  assert.match(v.text, /高于随机基线 95% 分位/);
  assert.match(v.text, /有 edge/);
});
ok("a net inside the band is NOT edge", () => {
  const v = RB.verdict(0, sum);
  assert.equal(v.state, "inside");
  assert.match(v.text, /不能说明有 edge/);
});
ok("a net below the 5th percentile is worse than random", () => {
  assert.equal(RB.verdict(-500, sum).state, "below");
});
ok("without samples it says the baseline was not done, and says nothing about edge", () => {
  const v = RB.verdict(100, RB.summarise([]));
  assert.equal(v.state, "none");
  assert.match(v.text, /未做随机基线/);
  assert.equal(/edge/.test(v.text), false);
});
ok("the criterion is stated in words", () => {
  assert.match(RB.CRITERION, /需落在随机基线分布之外/);
  assert.match(RB.CRITERION, /95% 分位/);
});

// The 60 s budget: 200 runs at 1.73 s take 346 s, so the count comes from the measured per-run time.
const budget = RB.budgetCount;
ok("60 s at 1.73 s/run fits 34 runs", () => assert.equal(budget(1.73, 60, 200), 34));
ok("a fast run still stops at the cap", () => assert.equal(budget(0.05, 60, 200), 200));
ok("never fewer than ten runs", () => assert.equal(budget(30, 60, 200), 10));
ok("an unknown per-run time defaults to the cap (the loop's budget is the real guard)", () => {
  assert.equal(budget(0, 60, 200), 200);
  assert.equal(budget(NaN, 60, 200), 200);
});
ok("a zero budget does not divide by zero", () => assert.ok(Number.isFinite(budget(1.73, 0, 200))));
// The trade count must be copyable: a window holds at most one non-overlapping trade per two bars.
ok("the window's trade capacity is bars/2", () => {
  assert.equal(RB.maxTrades(1000), 500);
  assert.equal(RB.maxTrades(0), 0);
  assert.equal(RB.maxTrades(3), 1);
});
ok("a schedule never exceeds that capacity", () => {
  const s = RB.schedule({ bars: 1000, trades: 900, minHold: 1, maxHold: 5, sides: ["long"], seed: 7 });
  assert.ok(s.length <= RB.maxTrades(1000), String(s.length));
});
ok("a strategy that fits is copied exactly", () => {
  const s = RB.schedule({ bars: 1000, trades: 400, minHold: 1, maxHold: 5, sides: ["long"], seed: 7 });
  assert.equal(s.length, 400);
});
console.log(`\nall random_baseline checks passed (${pass})`);
