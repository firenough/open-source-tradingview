// Offline smoke test for the random-baseline WIRING in the shell (建议 3). The generator, the Pine and the
// distribution maths are covered by hub/tests/random_baseline.mjs; this one checks that the panel still measures
// the baseline the same way it measures the strategy, and that a short sample is never reported as a result.
//
//     node hub/tests/random_wiring.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const hub = fs.readFileSync(path.join(HUB, "hub.html"), "utf8");
let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log("  ok  " + name); };

console.log("\nthe shell loads the module");
ok("script tag", () => assert.match(hub, /<script src="random_baseline\.js"><\/script>/));
ok("the panel has its own section and button", () => {
  assert.match(hub, /<h4>随机基线 Random baseline<\/h4>/);
  assert.match(hub, /rbtn\.className = "btn rb-btn"/);
  assert.match(hub, /rbtn\.onclick = rbRun/);
});

console.log("\nthe baseline is measured exactly like the strategy");
ok("same net definition: model net when a model applies, engine net otherwise", () => {
  const i = hub.indexOf("function rbNetOf(r)");
  const body = hub.slice(i, i + 700);
  assert.match(body, /const spec = btCostModel\(\)\.spec;/);
  assert.match(body, /const c = btCostApi\(\)\.reprice\(spec, r\.trades \|\| \[\], pv\);/);
  assert.match(body, /return c\.sum\.modelNet - c\.sum\.openCost;/);       // the report's own formula
  assert.match(body, /if \(s\.netPnl != null\) return s\.netPnl;/);
});
ok("same props as the run under test", () => assert.match(hub, /const opts = BT\.override \? \{ props: btProps\(\) \} : \{\};\s*\n\s*const t0 = Date\.now\(\);/));
ok("the plan copies the strategy's window, trade count, sides and size", () => {
  const i = hub.indexOf("function rbPlan()");
  const body = hub.slice(i, i + 1200);
  assert.match(body, /bars: rg\.bars \|\| 0, trades: closed\.length/);
  assert.match(body, /sides: closed\.map\(\(t\) => \(t\.side === "short" \? "short" : "long"\)\)/);
  assert.match(body, /qty: qtys\.length \? qtys\[Math\.floor\(qtys\.length \/ 2\)\] : 1/);
  assert.match(body, /maxHold: Math\.max\(2, Math\.round\(holds\.length \? api\.quantile\(holds, 0\.9\) : 1\)\)/);
});

console.log("\na new backtest invalidates the baseline");
ok("the old quantiles are dropped when the report changes", () => {
  const i = hub.indexOf("async function btRun()");
  const body = hub.slice(i, i + 2400);
  assert.match(body, /if \(RB\.sum \|\| RB\.verdict\) \{ RB\.sum = null; RB\.verdict = null;/);
  assert.match(body, /回测已更新：随机基线要按新的窗口、笔数和净利重跑。/);
});

console.log("\nit never reports a baseline it did not run");
ok("a missing sample aborts the whole baseline", () => {
  const i = hub.indexOf("async function rbRun()");
  const body = hub.slice(i, i + 2200);
  assert.match(body, /RB\.note = `第 \$\{i \+ 1\} 次随机运行没有返回结果/);
  assert.match(body, /RB\.nets = \[\];\s*\n\s*break;/);
});
ok("quantiles are only built from a complete sample", () => {
  const i = hub.indexOf("async function rbRun()");
  const body = hub.slice(i, i + 3600);   // the loop grew a budget block; the slice has to reach the summary
  assert.match(body, /if \(RB\.nets\.length === RB\.n\) \{/);
  assert.match(body, /RB\.sum = api\.summarise\(RB\.nets\);/);
  assert.match(body, /else \{\s*\n\s*RB\.sum = null;/);
});
ok("no run at all is reported as 未做, with the reason", () => {
  const i = hub.indexOf("async function rbRun()");
  const body = hub.slice(i, i + 1200);
  assert.match(body, /未做随机基线：hub\/random_baseline\.js 没有加载。/);
  assert.match(body, /未做随机基线：先跑一次回测/);
  assert.match(body, /未做随机基线：这次回测没有已平仓交易/);
});
ok("the panel says so too when there is no result", () => {
  const i = hub.indexOf("function rbResultHtml()");
  const body = hub.slice(i, i + 900);
  assert.match(body, /未做随机基线：hub\/random_baseline\.js 没有加载。/);
  assert.match(body, /尚未运行。/);
});
ok("a sample under 200 is flagged, not quietly accepted", () => {
  const i = hub.indexOf("function rbResultHtml()");
  const body = hub.slice(i, i + 2200);
  assert.match(body, /const small = RB\.capped/);
  assert.match(body, /小于 200：分位不稳，判据不可靠。/);
});
ok("the criterion is printed with the numbers", () => {
  const i = hub.indexOf("function rbResultHtml()");
  assert.match(hub.slice(i, i + 1800), /esc\(api\.CRITERION\)/);
});
ok("the verdict and the quantiles come from the module, not from the panel", () => {
  const i = hub.indexOf("function rbResultHtml()");
  const body = hub.slice(i, i + 1400);
  assert.match(body, /5% 分位/);
  assert.match(body, /50% 分位/);
  assert.match(body, /95% 分位/);
  assert.match(body, /RB\.verdict \? RB\.verdict\.text/);
});

console.log("\nthe run stops at the time budget, not at a fixed N");
ok("a 60 s budget is in the state", () => assert.match(hub, /budget: 60/));
ok("the loop stops once the budget is spent", () => assert.match(hub, /if \(spent >= RB\.budget\)/));
ok("never before ten runs", () => assert.match(hub, /if \(RB\.done >= 10\)/));
ok("a capped run is still summarised (few samples, not no samples)", () => {
  assert.match(hub, /RB\.n = RB\.done;/);
  assert.match(hub, /RB\.nets\.length === RB\.n/);
});
ok("the result says the budget ran out and the tails are unstable", () => {
  assert.match(hub, /预算 \$\{btInt\(RB\.budget\)\} s 用完/);
  assert.match(hub, /5%\/95% 分位不稳/);
});
ok("the input names the budget", () => assert.match(hub, /Runs \(N, 60 s 预算\)/));
ok("a strategy with more trades than the window can hold is refused, not silently truncated", () => {
  assert.match(hub, /const cap = api\.maxTrades\(plan\.bars\);/);
  assert.match(hub, /if \(plan\.trades > cap\)/);
  assert.match(hub, /笔数无法照抄，比较不成立/);
});
console.log(`\nall random_wiring checks passed (${pass})`);
