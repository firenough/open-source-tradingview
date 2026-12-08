// Random baseline (建议 3, 2026-12-08) — "is this strategy better than entering at random?".
//
// The baseline is NOT a simulation written here: it is a generated Pine strategy that the SAME engine runs on the
// SAME window with the SAME fill assumptions and the SAME cost model. Only the timing is random. That is what makes
// the comparison meaningful, and it is why the counter-example ("random entries with a fixed holding time") is
// rejected: a fixed holding time makes the baseline a different kind of strategy, not a null model of this one.
//
// What is randomised:
//   * the bar each trade enters on (uniform inside its own slot, so trades never overlap and all stay in the window)
//   * how long it is held (uniform between 1 bar and the strategy's own 90th-percentile holding time)
// What is matched to the strategy under test:
//   * the window (bar 0 .. bars-1 of the very series the report was computed on)
//   * the number of trades (exactly the strategy's closed-trade count)
//   * the side of every trade (the strategy's own side sequence, so the cost structure is the same — an A-share
//     short leg pays stamp duty exactly where the strategy's does)
//   * the size (the median qty of the strategy's trades) and, through the caller, the props and the cost model
//
// Everything here is pure: hub/tests/random_baseline.mjs.
(function (root) {
  // mulberry32: small, fast, and the same sequence on every machine, so a baseline can be re-run and compared.
  function rng(seed) {
    let a = (Number(seed) || 0) >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Holding time of the strategy's own trades, in bars. */
  function holdBars(trades, barMs) {
    const out = [];
    (trades || []).forEach((t) => {
      if (!t || !t.entry || !t.exit || t.entry.time == null || t.exit.time == null) return;
      const n = Math.round((t.exit.time - t.entry.time) / (barMs || 1));
      if (n > 0) out.push(n);
    });
    return out.sort((x, y) => x - y);
  }

  /** Quantile of a sorted array, linear interpolation (the same definition R and numpy use). */
  function quantile(sorted, q) {
    const n = sorted.length;
    if (!n) return null;
    if (n === 1) return sorted[0];
    const pos = (n - 1) * Math.min(1, Math.max(0, q)), lo = Math.floor(pos), hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  /**
   * How many runs fit a time budget. 200 runs at 1.73 s take 346 s, which is six times what the acceptance allowed,
   * so the panel runs until the budget is spent instead of a fixed N and reports the N it actually got.
   * secsPerRun: measured seconds per run. budget: seconds. cap: the most runs to ask for.
   */
  function budgetCount(secsPerRun, budget, cap) {
    const s = Math.max(0.05, +secsPerRun || 0);
    const b = Math.max(0, +budget || 0);
    return Math.max(10, Math.min(Math.floor(+cap || 200), Math.floor(b / s)));
  }

  /**
   * The most non-overlapping trades a window can hold: a trade needs two bars. A strategy with more closed trades
   * than this cannot be copied exactly, and a baseline with a different trade count is not a null model of it.
   */
  function maxTrades(bars) {
    return Math.max(0, Math.floor((+bars || 0) / 2));
  }

  /**
   * One random schedule.
   * plan = { bars, trades, minHold=1, maxHold, sides=[...], seed }
   * -> [{ entryBar, exitBar, side }] with exactly `trades` entries, none overlapping, all inside [0, bars-1].
   */
  function schedule(plan) {
    const bars = Math.floor(+plan.bars || 0), want = Math.floor(+plan.trades || 0);
    if (!(bars > 0) || !(want > 0)) return [];
    const n = Math.min(want, Math.floor(bars / 2));           // a trade needs at least two bars
    const slot = bars / n;
    const minHold = Math.max(1, Math.floor(+plan.minHold || 1));
    const rnd = rng(plan.seed);
    const out = [];
    for (let i = 0; i < n; i++) {
      const from = Math.floor(i * slot), to = Math.floor((i + 1) * slot) - 1;   // inclusive slot
      const room = to - from;                                                   // bars available in this slot
      const hi = Math.max(minHold, Math.min(Math.floor(+plan.maxHold || minHold), room));
      const hold = Math.min(room, minHold + Math.floor(rnd() * (hi - minHold + 1)));
      const entry = from + Math.floor(rnd() * Math.max(1, room - hold + 1));
      const side = (plan.sides && plan.sides[i % plan.sides.length]) || "long";
      out.push({ entryBar: entry, exitBar: Math.min(to, entry + hold), side });
    }
    return out;
  }

  /**
   * The Pine source for one schedule. The caller passes the props, so this only fixes the entries and the exits.
   *
   * Encoding: ONE pointer over a merged event list, so the per-bar cost does not grow with the trade count. (The
   * obvious form — one `if bar_index == N` per event — costs conditions x bars: 502 conditions on 10 000 bars took
   * ~2.7 s per run, which alone would blow the 60 s budget for 200 runs.)
   */
  function pine(sched, opts) {
    const o = opts || {};
    const evBars = [], evKind = [], evSide = [];
    sched.forEach((t) => {
      evBars.push(t.entryBar); evKind.push(1); evSide.push(t.side === "short" ? 1 : 0);
      if (t.exitBar > t.entryBar) { evBars.push(t.exitBar); evKind.push(0); evSide.push(0); }
    });
    const head = [
      "//@version=5",
      `strategy("Random baseline${o.seed != null ? " (seed " + o.seed + ")" : ""}", overlay=false,`
        + ` initial_capital=${+o.capital || 1000000}, default_qty_type=strategy.fixed, default_qty_value=${+o.qty || 1},`
        + " pyramiding=0)",
      "// Generated by hub/random_baseline.js: random entry bars and random holding times, the strategy's own",
      "// trade count, sides and size. Fills, commission, slippage and the cost model are the caller's.",
      `var array<int> rbBars = array.from(${evBars.join(", ")})`,
      `var array<int> rbKind = array.from(${evKind.join(", ")})     // 1 = entry, 0 = close the trade just entered`,
      `var array<int> rbSide = array.from(${evSide.join(", ")})     // 1 = short, 0 = long (entries only)`,
      "var int rbP = 0",
      "var int rbId = 0",
      // The index is clamped as well as guarded: the engine evaluates both sides of `and`, so an unguarded
      // array.get() past the end throws ("Index 502 is out of bounds") the moment the list is exhausted.
      "if rbP < array.size(rbBars) and bar_index == array.get(rbBars, math.min(rbP, array.size(rbBars) - 1))",
      "    if array.get(rbKind, rbP) == 1",
      "        rbId += 1",
      '        strategy.entry("R" + str.tostring(rbId), array.get(rbSide, rbP) == 1 ? strategy.short : strategy.long)',
      "    else",
      '        strategy.close("R" + str.tostring(rbId))',
      "    rbP += 1",
    ];
    return head.join("\n") + "\n";
  }

  /** Distribution summary of N net results. */
  function summarise(nets) {
    const v = (nets || []).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    return {
      n: v.length,
      p5: quantile(v, 0.05), p50: quantile(v, 0.5), p95: quantile(v, 0.95),
      mean: v.length ? v.reduce((s, x) => s + x, 0) / v.length : null,
      min: v.length ? v[0] : null, max: v.length ? v[v.length - 1] : null,
    };
  }

  /** Is the strategy's net outside the random distribution? */
  function verdict(net, sum) {
    if (!sum || !sum.n || !Number.isFinite(net)) {
      return { state: "none", text: "未做随机基线：没有可用的随机样本。" };
    }
    const f = (x) => (x == null ? "–" : Number(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    if (net > sum.p95) return { state: "above", text: `策略净利 ${f(net)} 高于随机基线 95% 分位（${f(sum.p95)}）：落在分布之外，可以认为有 edge。` };
    if (net < sum.p5) return { state: "below", text: `策略净利 ${f(net)} 低于随机基线 5% 分位（${f(sum.p5)}）：比随机入场还差。` };
    return { state: "inside", text: `策略净利 ${f(net)} 落在随机基线 5%–95% 分位区间内（${f(sum.p5)} … ${f(sum.p95)}）：与随机入场无法区分，不能说明有 edge。` };
  }

  const CRITERION = "判据：策略净利需落在随机基线分布之外（高于 95% 分位）才算有 edge；落在区间内说明这组结果与随机入场没有区别。";

  const api = { budgetCount, maxTrades, rng, holdBars, quantile, schedule, pine, summarise, verdict, CRITERION };
  root.TradeXRandomBaseline = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
