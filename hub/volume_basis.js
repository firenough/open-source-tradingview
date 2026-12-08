// Volume basis (建议 8, 2026-12-08) — one place that answers "what does the volume column mean here?".
//
// The same histogram means three different things depending on the feed: MT5 sends TICK counts (how many ticks
// arrived, not contracts traded), Deriv sends no volume at all (its candle API has none, so server.py writes 0.0),
// and Binance / Bybit trade klines / A-shares send real traded volume. Drawn identically, a tick count invites
// comparison with a share count, and a feed with no volume at all shows a row of zero bars that reads as
// "nobody traded".
//
// resolve() is pure and offline-testable: hub/tests/volume_basis.mjs.
(function (root) {
  // What each feed's `volume` field actually is. DECLARED, not guessed: a real market can legitimately print a
  // zero-volume bar (an illiquid minute, a halt), so "every bar is 0" is not evidence that a feed has no volume.
  const DECLARED = {
    mt5: "tick",          // copy_rates_* -> tick_volume
    arm: "tick",          // the same MT5 bridge, remote
    deriv: "none",        // Deriv candles have no volume field; server.py writes 0.0
    binance: "real",
    bybit: "real",        // trade klines; mark / index klines are handled below
    sina: "real", sina_cn: "real", sina_cn_adj: "real", sina_us: "real",
    coinbase: "real", kraken: "real", okx: "real",
  };
  // Bybit's mark-price and index-price klines omit the volume field entirely.
  const BYBIT_NO_VOLUME_GROUPS = { "bybit-mark": 1, "bybit-index": 1 };
  const BASIS = { TICK: "tick", REAL: "real", NONE: "none", UNDECLARED: "undeclared" };

  function entryOf(symbol) {
    if (symbol && typeof symbol === "object") return symbol;
    const list = root.LabSymbols || [];
    return list.find((s) => s && s.ticker === symbol) || null;
  }

  function hasVolume(bars) {
    return Array.isArray(bars) && bars.some((b) => b && Number(b.volume) > 0);
  }

  /** basis of one symbol's volume column. `bars` only matters for sources that never declared one. */
  function resolve(symbol, bars, source) {
    const entry = entryOf(symbol);
    const ticker = entry ? entry.ticker : String(symbol || "");
    const src = source || (entry && entry.source) || (typeof root.srcOf === "function" ? root.srcOf(ticker) : "");
    const group = (entry && entry.group) || "";
    const volume = hasVolume(bars);
    let basis = DECLARED[src] || null;
    let why = "";
    if (src === "bybit" && BYBIT_NO_VOLUME_GROUPS[group]) {
      basis = BASIS.NONE;
      why = "Bybit 的标记价 / 指数价 K 线没有成交量字段";
    } else if (basis === BASIS.NONE) {
      why = "Deriv 的 K 线接口不提供成交量";
    } else if (basis === BASIS.TICK) {
      why = "MT5 只给 tick 数（报价跳动次数），不是真实成交量";
    } else if (basis === BASIS.REAL) {
      why = "该来源提供真实成交数量";
    }
    if (!basis) {
      // A plugin that never declared a basis: the only thing that can be said for sure is whether numbers
      // arrived at all. An all-zero column is not drawn (it would read as "nobody traded"); anything else is
      // shown but labelled as undeclared, because tick-vs-real cannot be told apart from the outside.
      basis = volume ? BASIS.UNDECLARED : BASIS.NONE;
      why = volume ? "插件来源没有声明成交量口径（tick 数还是真实成交量无法从外部判断）"
                   : "插件来源没有声明成交量口径，且所有 K 线的成交量都是 0";
    }
    return { basis, source: src, group, ticker, declared: Boolean(DECLARED[src]) || Boolean(BYBIT_NO_VOLUME_GROUPS[group] && src === "bybit"), why, hasVolume: volume };
  }

  /** Should the chart draw a volume histogram for this series at all? */
  function shouldDraw(info) { return !!info && info.basis !== BASIS.NONE; }

  /** Status-bar text + tooltip for a resolved basis. */
  function describe(info) {
    const b = info && info.basis;
    if (b === BASIS.TICK) return { text: "成交量：tick 数", title: info.why + "。不能与其它市场的成交量直接比较。", tone: "warn" };
    if (b === BASIS.REAL) return { text: "成交量：真实成交量", title: info.why + "。", tone: "ok" };
    if (b === BASIS.NONE) return { text: "无成交量数据", title: (info && info.why ? info.why + "。图上不画量柱。" : "该来源不提供成交量，图上不画量柱。"), tone: "off" };
    if (b === BASIS.UNDECLARED) return { text: "成交量：口径未声明", title: info.why + "。", tone: "warn" };
    return { text: "", title: "", tone: "off" };
  }

  // ---- reporting: DOM is touched only when the answer changes (never per frame) ----
  let lastText = null, lastTone = null, strip = null;
  function report(symbol, bars, source) {
    const info = resolve(symbol, bars, source);
    const d = describe(info);
    if (d.text === lastText && d.tone === lastTone) return info;   // nothing changed: no DOM, no postMessage
    lastText = d.text; lastTone = d.tone;
    if (root.LabEmbedded && root.parent && root.parent !== root) {
      root.parent.postMessage({ evt: "volbasis", text: d.text, title: d.title, tone: d.tone, basis: info.basis, source: info.source }, root.location.origin);
    } else if (root.document && root.document.body) {
      if (!strip) {
        strip = root.document.createElement("div");
        strip.id = "vol-basis";
        // Its own line under the chart (the chart is shrunk by lab.js to leave the 20 px strip free).
        strip.style.cssText = "position:fixed;left:0;bottom:20px;z-index:99998;font:11px/18px Consolas,monospace;background:#0b1117;color:#7d8c99;padding:0 10px;border-top:1px solid #26333f;border-right:1px solid #26333f;pointer-events:none";
        root.document.body.appendChild(strip);
      }
      strip.textContent = d.text;
      strip.title = d.title;
      strip.hidden = !d.text;
    }
    return info;
  }
  function reset() { lastText = null; lastTone = null; }

  const api = { DECLARED, BASIS, resolve, describe, shouldDraw, hasVolume, report, reset };
  root.TradeXVolumeBasis = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
