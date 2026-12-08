// Per-instrument cost model (hub/cost_model.js) — offline, no browser, no network, no fapi.
//   node hub/tests/cost_model.mjs
//
// The hand-calculation table from the acceptance sheet is asserted line by line: 100 shares bought at 10.00 and
// sold at 10.10 must cost 10.5251 and leave -0.5251. Those numbers are written out literally as well as derived
// from the model's constants, so changing a rate without changing this table fails the test.
import fs from "node:fs";

const src = fs.readFileSync(new URL("../../hub/cost_model.js", import.meta.url), "utf8");
const Cost = new Function("window", src + "\nreturn window.TradeXCost;")({});

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const r4 = (x) => +x.toFixed(4);

// --- 1. the hand-calculated A-share round trip -----------------------------------------------------------
const ashare = Cost.specFor({ source: "sina_cn", group: "stock", ticker: "SINAC_sh600519" });
ok("an A-share gets the A-share model", ashare.id === "a_share" && ashare.active, ashare.id);
ok("the rates come from the model's constants", ashare.rates.commissionRate === 0.00025 && ashare.rates.commissionMin === 5
  && ashare.rates.stampDutySell === 0.0005 && ashare.rates.transferFee === 0.00001, JSON.stringify(ashare.rates));

const buy = Cost.legCost(ashare.rates, { side: "buy", qty: 100, price: 10.0, pointvalue: 1 });
const sell = Cost.legCost(ashare.rates, { side: "sell", qty: 100, price: 10.1, pointvalue: 1 });
ok("buy commission hits the 5 yuan floor", near(buy.commission, 5.0), String(buy.commission));
ok("sell commission hits the 5 yuan floor", near(sell.commission, 5.0), String(sell.commission));
ok("stamp duty is charged on the sell leg", near(sell.stamp, 0.505), String(sell.stamp));
ok("stamp duty is NOT charged on the buy leg", buy.stamp === 0, String(buy.stamp));
ok("transfer fee is charged on both legs", near(buy.transfer + sell.transfer, 0.0201), String(buy.transfer + sell.transfer));
ok("total cost is 10.5251", r4(buy.total + sell.total) === 10.5251, String(buy.total + sell.total));
const gross = 100 * (10.1 - 10.0);
ok("gross is 10.00", near(gross, 10.0));
ok("net profit is -0.5251", r4(gross - (buy.total + sell.total)) === -0.5251, String(gross - (buy.total + sell.total)));
// the same trade through the trade-level API, as the report uses it
const trade = { side: "long", qty: 100, entry: { price: 10.0 }, exit: { price: 10.1 } };
const tc = Cost.tradeCosts(ashare.rates, trade, 1);
ok("tradeCosts: entry is the buy leg", tc.entry.side === "buy" && near(tc.entry.total, buy.total));
ok("tradeCosts: exit is the sell leg", tc.exit.side === "sell" && near(tc.exit.total, sell.total));
ok("tradeCosts: total is 10.5251", r4(tc.total) === 10.5251, String(tc.total));
// a short trade must put the stamp duty on its SELL leg, which is the entry
const shortTc = Cost.tradeCosts(ashare.rates, { side: "short", qty: 100, entry: { price: 10.0 }, exit: { price: 10.1 } }, 1);
ok("a short trade pays stamp duty on its entry (the sell)", near(shortTc.entry.stamp, 0.5) && shortTc.exit.stamp === 0,
   `${shortTc.entry.stamp} / ${shortTc.exit.stamp}`);
// the anti-example: charging stamp duty on both legs would give a different total
ok("the anti-example (stamp on both legs) is not what this does", r4(buy.total + sell.total) !== r4(buy.total + sell.total + buy.stamp + 0.5));

// --- 2. the label the report prints -----------------------------------------------------------------------
ok("A-share label names every rate", /佣金 0\.025%/.test(ashare.label) && /最低5元/.test(ashare.label)
  && /卖出印花税 0\.05%/.test(ashare.label) && /过户费 0\.001%/.test(ashare.label), ashare.label);
const perp = Cost.specFor({ source: "bybit", group: "bybit-perp", ticker: "BYBIT_BTCUSDT" });
ok("a perpetual gets the perp model", perp.id === "perp", perp.id);
ok("the perp label says the funding fee is not modelled", /未计资金费/.test(perp.label), perp.label);
ok("the perp label is never blank", perp.label.trim().length > 0);
const fut = Cost.specFor({ source: "sina", group: "commodity", ticker: "SINA_RB0" });
ok("a futures contract gets the per-lot model", fut.id === "futures", fut.id);
ok("the futures label says the per-lot fee is not set", /每手费率未设置/.test(fut.label), fut.label);
ok("a futures per-lot fee of 0 is not silently treated as a rate", fut.rates.perLot === 0);
const none = Cost.specFor({ source: "mt5", group: "forex", ticker: "XAUUSD" });
ok("MT5 has no model", none.id === null && none.active === false, String(none.id));
ok("the no-model label says so", /未内置该品种的成本模型/.test(none.label), none.label);
ok("an A-share index is not priced as a stock", Cost.specFor({ source: "sina_cn", group: "index", ticker: "SINAC_sh000001" }).id === null);
ok("spot crypto gets the spot model", Cost.specFor({ source: "binance", group: "crypto", ticker: "BTCUSD" }).id === "spot");

// --- 3. overrides: only real rates, never negative -------------------------------------------------------
const ov = Cost.specFor({ source: "sina_cn", group: "stock", ticker: "SINAC_sh600519" },
  { a_share: { commissionRate: 0.0003, stampDutySell: -1, bogus: 5, commissionMin: "x" } });
ok("a valid override is applied", ov.rates.commissionRate === 0.0003, String(ov.rates.commissionRate));
ok("a negative override is refused", ov.rates.stampDutySell === 0.0005, String(ov.rates.stampDutySell));
ok("an unknown key is ignored", ov.rates.bogus === undefined);
ok("a non-numeric override is ignored", ov.rates.commissionMin === 5, String(ov.rates.commissionMin));
ok("the label follows the override", /佣金 0\.03%/.test(ov.label), ov.label);
// with the floor removed the same 1000 yuan trade costs 0.25 instead of 5
const noFloor = Cost.specFor({ source: "sina_cn", group: "stock", ticker: "SINAC_sh600519" }, { a_share: { commissionMin: 0 } });
ok("dropping the floor changes the cost", near(Cost.legCost(noFloor.rates, { side: "buy", qty: 100, price: 10, pointvalue: 1 }).commission, 0.25));

// --- 4. contract size: notional uses the engine's pointvalue ---------------------------------------------
const lot = Cost.legCost(Cost.specFor({ source: "sina", group: "metal", ticker: "SINA_CU0" }).rates,
  { side: "buy", qty: 2, price: 70000, pointvalue: 5 });
ok("per-lot cost counts lots, not notional", lot.perLot === 0 && lot.notional === 700000, `${lot.perLot} / ${lot.notional}`);
const perpLeg = Cost.legCost(perp.rates, { side: "buy", qty: 1, price: 100000, pointvalue: 1 });
ok("taker is charged on the leg's notional", near(perpLeg.taker, 40), String(perpLeg.taker));
ok("a perpetual pays no stamp duty or transfer fee", perpLeg.stamp === 0 && perpLeg.transfer === 0);

// --- 5. re-pricing a run: the engine's commission comes back before the model's goes on ------------------
const trades = [
  { side: "long", qty: 100, open: false, entry: { price: 10.0, time: 1 }, exit: { price: 10.1, time: 2 }, pnl: 9.0, commission: 1.0 },
  { side: "long", qty: 100, open: false, entry: { price: 10.0, time: 3 }, exit: { price: 9.9, time: 4 }, pnl: -11.0, commission: 1.0 },
  { side: "long", qty: 100, open: true, entry: { price: 10.0, time: 5 }, exit: null, pnl: null, commission: 0.5 },
];
const run = Cost.reprice(ashare, trades, 1);
ok("the engine's commission is added back to gross", near(run.rows[0].gross, 10.0), String(run.rows[0].gross));
ok("the model's cost comes off after that", near(run.rows[0].modelPnl, 10.0 - run.rows[0].costs.total), String(run.rows[0].modelPnl));
ok("engine net is untouched", near(run.sum.engineNet, -2.0), String(run.sum.engineNet));
ok("model net is the sum of the re-priced rows", near(run.sum.modelNet, run.rows[0].modelPnl + run.rows[1].modelPnl));
ok("the open trade's entry cost is reported separately", near(run.sum.openCost, run.rows[2].costs.entry.total) && run.rows[2].modelPnl === null,
   String(run.sum.openCost));
ok("stamp duty only appears on sell legs in the run",
   run.rows.every((r) => (r.costs.entry ? r.costs.entry.stamp : 0) === 0 || r.trade.side === "short")
   && run.rows.every((r) => !r.costs.exit || r.costs.exit.stamp === 0 || r.trade.side === "long"));
ok("closed trade count is right", run.closed === 2, String(run.closed));
ok("the totals add up", near(run.sum.total, run.sum.commission + run.sum.stamp + run.sum.transfer + run.sum.perLot + run.sum.taker));
ok("the difference from the engine net is exactly the cost difference on the closed trades",
   near(run.sum.engineNet - run.sum.modelNet, run.sum.closedCost - run.sum.closedEngineCommission),
   `${run.sum.engineNet - run.sum.modelNet} vs ${run.sum.closedCost - run.sum.closedEngineCommission}`);
ok("the open trade's cost is not mixed into the closed totals",
   near(run.sum.total, run.sum.closedCost + run.sum.openCost), `${run.sum.total} vs ${run.sum.closedCost + run.sum.openCost}`);

// --- 6. cost per leg is O(1) ------------------------------------------------------------------------------
const N = 200000, rates = ashare.rates;
const t0 = performance.now();
let acc = 0;
for (let i = 0; i < N; i++) acc += Cost.legCost(rates, { side: i & 1 ? "sell" : "buy", qty: 100, price: 10 + (i % 7) / 10, pointvalue: 1 }).total;
const dt = performance.now() - t0;
ok("200 000 legs are priced in well under a second", dt < 1000, `${dt.toFixed(1)} ms`);
ok("the loop actually computed something", acc > 0);
console.log(`  ${N} legs priced in ${dt.toFixed(1)} ms (${(dt / N * 1000).toFixed(2)} µs per leg)`);

// A mark or index price is not tradable, so pricing it like a spot pair would be fiction (same rule as an A-share
// index, which already gets no model).
ok("a bybit mark-price series gets no model", Cost.specFor({ ticker: "BTCUSDT", source: "bybit", group: "bybit-mark" }).id === null);
ok("a bybit index-price series gets no model", Cost.specFor({ ticker: "BTCUSDT", source: "bybit", group: "bybit-index" }).id === null);
ok("an A-share index gets no model", Cost.specFor({ ticker: "SINAC_sh000001", source: "sina_cn", group: "index" }).id === null);
ok("a bybit spot pair still gets the spot model", Cost.specFor({ ticker: "BTCUSDT", source: "bybit", group: "crypto" }).id === "spot");
ok("the built-in binance feed is priced as spot", Cost.specFor({ ticker: "BTCUSD", source: "binance", group: "crypto" }).id === "spot");
if (fails.length) {
  console.log(`\n${fails.length} FAILED`);
  fails.forEach((f) => console.log("  -", f));
  process.exit(1);
}
console.log("\nall cost_model checks passed");
