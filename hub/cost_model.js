// Per-instrument cost model for the Strategy Tester (建议 4, 2026-12-08).
//
// The engine's broker emulator only knows TradingView's three commission shapes (percent / cash per contract /
// cash per order). Real A-share costs are not one of them: commission has a 5 yuan floor, stamp duty is charged on
// the SELL leg only, and the transfer fee is charged on both legs. So the model is applied here, on the fills the
// engine already produced, instead of being approximated inside the engine.
//
// What this file does NOT do: it does not touch the engine run. Fills, position sizes and the engine's own
// commission stay exactly what they were; the model re-prices the same trades. That is deliberate — a run whose
// fills changed would no longer be comparable with the baseline, and a cost model that changed position sizing
// would be answering a different question than "what did this strategy earn after costs".
//
// Pure functions, O(1) per leg, no I/O: hub/tests/cost_model.mjs runs it without a browser or a network.
(function (root) {
  "use strict";

  // ---- rates -------------------------------------------------------------------------------------------
  // A-share rates are the ones the acceptance table uses (a typical retail account). Change a constant here and
  // hub/tests/cost_model.mjs must change with it: the test asserts the hand-calculated numbers, not just the formula.
  const MODELS = {
    a_share: {
      id: "a_share", name: "A股",
      commissionRate: 0.00025,   // 0.025% of the leg's notional, both legs
      commissionMin: 5,          // ... but never less than 5 yuan per leg
      stampDutySell: 0.0005,     // 0.05%, SELL leg only
      transferFee: 0.00001,      // 0.001%, both legs
      perLot: 0, taker: 0,
      funding: null,
    },
    futures: {
      id: "futures", name: "期货",
      commissionRate: 0, commissionMin: 0, stampDutySell: 0, transferFee: 0,
      perLot: 0,                 // yuan per lot. Deliberately 0: an exchange's per-lot fee differs per contract and
                                // per account, and inventing one would be a number nobody can check. The panel says
                                // "not set" and the field is editable.
      taker: 0,
      funding: null,
    },
    perp: {
      id: "perp", name: "永续合约",
      commissionRate: 0, commissionMin: 0, stampDutySell: 0, transferFee: 0, perLot: 0,
      taker: 0.0004,             // 0.04% of the leg's notional (the usual taker fee), editable
      funding: "not modelled",   // the report must say so; it is never left blank
    },
    spot: {
      id: "spot", name: "现货",
      commissionRate: 0, commissionMin: 0, stampDutySell: 0, transferFee: 0, perLot: 0,
      taker: 0.0004,
      funding: null,             // spot has no funding rate
    },
  };

  // Which model a symbol gets. Anything not listed here has NO model: the report then says so and the engine's own
  // commission stands, rather than a made-up rate being applied to a broker nobody can price.
  function classify(sym) {
    const s = sym || {};
    const src = String(s.source || "").toLowerCase();
    const grp = String(s.group || "").toLowerCase();
    const ticker = String(s.ticker || "").toUpperCase();
    if (src === "sina_cn" || /^SINAC_/.test(ticker)) {
      // An index is not tradable, so an A-share cost model on it would be fiction.
      return grp === "index" ? null : "a_share";
    }
    if (src === "sina" || /^SINA_/.test(ticker)) return "futures";
    // A mark or index price is not something anyone trades, so pricing it like a spot pair would be fiction (the
    // same reason an A-share index gets no model above).
    if (/^(bybit-)?(mark|index)$/.test(grp)) return null;
    if (/perp|futures|inverse/.test(grp) || /^BINF_/.test(ticker)) return "perp";
    if (/crypto|spot|bybit|coinbase|kraken|okx/.test(grp + " " + src)) return "spot";
    return null;   // MT5 / remote MT5 / Deriv / US stocks: no defensible model
  }

  function pct(x) {
    const v = +(x * 100).toFixed(4);
    return String(v) + "%";
  }

  // The one-line description the report prints. Every part is derived from the rates actually used, so an override
  // cannot leave a stale sentence behind.
  function describe(model) {
    if (!model) return "未内置该品种的成本模型：仍按引擎的佣金与滑点计（未按品种校准）";
    const r = model.rates, parts = [];
    if (r.commissionRate || r.commissionMin) {
      parts.push(`佣金 ${pct(r.commissionRate)}${r.commissionMin ? `(最低${r.commissionMin}元)` : ""}`);
    }
    if (r.stampDutySell) parts.push(`卖出印花税 ${pct(r.stampDutySell)}`);
    if (r.transferFee) parts.push(`过户费 ${pct(r.transferFee)}`);
    if (model.id === "futures") {
      parts.push(r.perLot ? `按手 · 每手 ${r.perLot} 元` : "按手 · 每手费率未设置（按 0 计）");
    }
    if (r.taker) parts.push(`taker ${pct(r.taker)}`);
    if (r.perLot && model.id !== "futures") parts.push(`每手 ${r.perLot} 元`);
    if (model.funding === "not modelled") parts.push("未计资金费");
    return `${model.name}：${parts.join(" · ")}`;
  }

  // specFor(symbol, overrides) -> { id, name, rates, label, funding, active }
  // `overrides` is { modelId: { rateName: value } } (what the panel stores); an override only replaces a rate the
  // model actually has, so a stale key can never switch a model into a different shape.
  function specFor(sym, overrides) {
    const id = classify(sym);
    if (!id) return { id: null, name: null, rates: null, label: describe(null), funding: null, active: false };
    const base = MODELS[id];
    const rates = Object.assign({}, base);
    const ov = (overrides || {})[id] || {};
    Object.keys(ov).forEach((k) => {
      if (k in base && typeof base[k] === "number" && isFinite(+ov[k]) && +ov[k] >= 0) rates[k] = +ov[k];
    });
    const model = { id, name: base.name, rates, funding: base.funding, active: true };
    model.label = describe(model);
    return model;
  }

  // ---- one leg ----------------------------------------------------------------------------------------
  // leg = { side: "buy"|"sell", qty, price, pointvalue }. qty is in the instrument's own unit (shares for A-shares,
  // lots for futures); pointvalue is the contract size the engine used, so notional is the same number the engine
  // commissions on.
  function legCost(rates, leg) {
    const qty = Math.abs(+leg.qty || 0);
    const price = +leg.price || 0;
    const pv = leg.pointvalue > 0 ? +leg.pointvalue : 1;
    const notional = qty * price * pv;
    const commission = rates.commissionRate || rates.commissionMin
      ? Math.max(rates.commissionMin || 0, notional * (rates.commissionRate || 0))
      : 0;
    const stamp = leg.side === "sell" ? notional * (rates.stampDutySell || 0) : 0;
    const transfer = notional * (rates.transferFee || 0);
    const perLot = qty * (rates.perLot || 0);
    const taker = notional * (rates.taker || 0);
    return { side: leg.side, notional, commission, stamp, transfer, perLot, taker,
             total: commission + stamp + transfer + perLot + taker };
  }

  // ---- one trade --------------------------------------------------------------------------------------
  // A long trade buys to open and sells to close; a short trade does the opposite. That is what decides which leg
  // pays stamp duty.
  function tradeCosts(rates, trade, pointvalue) {
    const t = trade || {};
    const long = String(t.side || "long").toLowerCase() !== "short";
    const entrySide = long ? "buy" : "sell";
    const exitSide = long ? "sell" : "buy";
    const entry = t.entry && t.entry.price != null
      ? legCost(rates, { side: entrySide, qty: t.qty, price: t.entry.price, pointvalue })
      : null;
    const exit = t.exit && t.exit.price != null
      ? legCost(rates, { side: exitSide, qty: t.qty, price: t.exit.price, pointvalue })
      : null;
    const total = (entry ? entry.total : 0) + (exit ? exit.total : 0);
    return { entry, exit, total };
  }

  // ---- a whole run ------------------------------------------------------------------------------------
  // trades: what the Tester already has (normTrade rows: side, qty, entry/exit fills, pnl, commission, open).
  // The engine's pnl is net of the ENGINE's commission, so the model's gross adds it back before the model's own
  // costs come off. For an open trade there is no pnl to re-price: its entry-leg cost is reported separately.
  function reprice(model, trades, pointvalue) {
    const rows = [], sum = { commission: 0, stamp: 0, transfer: 0, perLot: 0, taker: 0, total: 0,
                             engineCommission: 0, engineNet: 0, gross: 0, modelNet: 0, openCost: 0,
                             closedCost: 0, closedEngineCommission: 0 };
    let closed = 0;
    (trades || []).forEach((t) => {
      const costs = tradeCosts(model.rates, t, pointvalue);
      const engineComm = +t.commission || 0;
      sum.engineCommission += engineComm;
      const row = { trade: t, costs, engineCommission: engineComm, enginePnl: t.pnl == null ? null : +t.pnl,
                    gross: null, modelPnl: null };
      if (t.open || t.pnl == null) {
        sum.openCost += costs.entry ? costs.entry.total : 0;
      } else {
        row.gross = +t.pnl + engineComm;      // price P&L after slippage, before any commission
        row.modelPnl = row.gross - costs.total;
        sum.gross += row.gross;
        sum.modelNet += row.modelPnl;
        sum.engineNet += +t.pnl;
        sum.closedCost += costs.total;
        sum.closedEngineCommission += engineComm;
        closed++;
      }
      ["commission", "stamp", "transfer", "perLot", "taker"].forEach((k) => {
        sum[k] += (costs.entry ? costs.entry[k] : 0) + (costs.exit ? costs.exit[k] : 0);
      });
      sum.total += costs.total;
      rows.push(row);
    });
    return { rows, sum, closed, model };
  }

  const api = { MODELS, classify, describe, specFor, legCost, tradeCosts, reprice };
  root.TradeXCost = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
