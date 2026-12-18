// Shared by every chart page: same feed, same lag meter, so the comparison is fair.
// Inside the TradeX wrapper (?embed=1) the shell owns symbol, broker, timeframe, layout, theme and the status bar;
// the page shows only its chart and its own drawing tools.
window.LabEmbedded = new URLSearchParams(location.search).get("embed") === "1" && window.parent !== window;
// TradingView habit: start typing a letter on the chart and the hub's Symbol Search opens with it.
// Not while typing in a field (also inside shadow roots), not with Ctrl/Alt/Meta, not while a Vela dialog is open.
// Window + capture phase: Vela stops key events on the chart canvas before they bubble to document.
if (window.LabEmbedded) window.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing || !/^[a-zA-Z]$/.test(e.key)) return;
  let a = document.activeElement; while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  if (a && (/INPUT|TEXTAREA|SELECT/.test(a.tagName) || a.isContentEditable)) return;
  if ([...document.querySelectorAll("dialog[open], [role=dialog]")].some((x) => x.checkVisibility ? x.checkVisibility() : x.offsetParent)) return;
  e.preventDefault(); window.parent.postMessage({ evt: "symsearch", key: e.key }, location.origin);
}, true);
if (LabEmbedded) {
  document.documentElement.classList.add("embed");
  const st = document.createElement("style");
  st.textContent = [
    "html.embed #top { display: none !important }",                 // Vela / KLineChart title bars
    "html.embed #top + #chart { top: 0 !important; bottom: 0 !important }",
    "html.embed #title, html.embed #sym, html.embed #tfs, html.embed #tfs + .sep, html.embed #auto { display: none !important }", // Lightweight: shell owns these
    "html.embed body { background: var(--bg) !important; color: var(--text) !important; font-family: var(--font) !important }",
    "html.embed #bar { background: var(--panel) !important; border-bottom: 1px solid var(--line) !important; padding: 4px 8px !important }",
    "html.embed #bar button, html.embed #bar select { background: var(--bg) !important; color: var(--text) !important; border: 1px solid var(--line) !important; border-radius: 3px }",
    "html.embed #bar button.on { border-color: var(--accent) !important; color: var(--accent) !important }",
    "html.embed #bar .sep { background: var(--line) !important }",
    "html.embed #bar input[type=checkbox] { accent-color: var(--accent) }",
  ].join(" ");
  document.head.appendChild(st);
}
window.LabFeed = (() => {
  // Leave a 20 px bar at the bottom for the status strip, so it never covers the chart (standalone pages only).
  const chartBox = document.getElementById("chart");
  if (chartBox && !LabEmbedded) chartBox.style.bottom = "20px";
  // 2026-11-24: the data port comes from the server (/api/symbols ws_port), so a second copy on other ports
  // (the merged / installed TradeX) never talks to this one.
  const wsUrl = () => `ws://${location.hostname || "localhost"}:${window.LabWSPort || 8765}`;
  const stats = { updates: 0, delays: [], exch: [], srcLag: [], lastAt: 0, firstBarAt: 0, errors: [], status: "", reconnects: 0, connected: false };
  window.labStats = stats;

  // Price basis (2026-12-08): A-shares can be shown unadjusted (what the feed sends) or forward-adjusted
  // (前复权, backfilled into the local store under the source key sina_cn_adj). The adjusted series has no live
  // tail, so it is a history-only source: the chart loads it and stays still, and says so in the status line.
  const basis = () => { try { return localStorage.getItem("chartHubBasis") === "adj" ? "adj" : "raw"; } catch (_) { return "raw"; } };
  const basisSource = (symbol, source) => (basis() === "adj" && source === "sina_cn" ? "sina_cn_adj" : source);
  window.labBasis = { get: basis, source: basisSource };

  async function history(symbol, tf, toMs, limit = 1000, source) {
    source = basisSource(symbol, source || window.srcOf(symbol));
    const u = `/api/bars?symbol=${encodeURIComponent(symbol)}&tf=${tf}&limit=${limit}&source=${source}` + (toMs ? `&to=${Math.floor(toMs)}` : "");
    const say = (extra) => { if (window.LabEmbedded) setTimeout(() => window.parent.postMessage({ evt: "loaded", symbol, tf, ...extra }, location.origin), 120); };
    try {
      const r = await fetch(u);
      const j = await r.json();
      if (!Array.isArray(j)) throw new Error(j.error || "history failed");
      say({ bars: j.length });  // TradeX lifts its "Loading" cover only after the new ticker's candles arrived
      return j; // time in epoch seconds
    } catch (e) { say({ error: String(e.message || e) }); throw e; }
  }

  // Live candle updates. onBar(bar) gets {time(sec),open,high,low,close,volume}.
  // A dropped socket is retried with a capped backoff: the server restarting (a code edit, a crash, a laptop
  // waking up) used to freeze the chart until the page was reloaded by hand, which looks exactly like a dead market.
  // The server answers a new connection with the full history first and then continues streaming, so reconnecting is
  // all that is needed; `stats.reconnects` counts the recoveries and the status line says when the next try is due.
  function live(symbol, tf, onBar, source) {
    source = basisSource(symbol, source || window.srcOf(symbol));
    if (source === "sina_cn_adj") {
      // The adjusted series is backfilled history only. Opening a socket for it would either fail or, worse, fall
      // through to another feed; say what is going on instead and leave the chart on the history it loaded.
      stats.status = "前复权序列没有实时行情（本地回补的历史）";
      hud(stats.status);
      return () => {};
    }
    let sock = null, closed = false, attempt = 0, timer = null;

    const open = () => {
      if (closed) return;
      sock = new WebSocket(wsUrl());
      sock.onopen = () => {
        attempt = 0;
        stats.connected = true;
        stats.status = "";   // a live socket is not an outage any more
        if (stats.reconnects) hud("Feed back online");
        sock.send(JSON.stringify({ source, symbol, tf }));
      };
      sock.onmessage = (e) => {
        let m;
        try { m = JSON.parse(e.data); } catch (_) { return; }
        if (m.type === "error") { stats.errors.push(m.msg); hud(`Feed error: ${m.msg}`); return; }
        if (m.type === "status") { stats.status = m.msg; return; }
        if (m.lag_ms != null) { stats.srcLag.push(m.lag_ms); if (stats.srcLag.length > 500) stats.srcLag.shift(); }
        if (m.type !== "bar") return;
        stats.status = "";  // data flows again: drop any old reconnect message
        const now = Date.now();
        stats.updates++; stats.lastAt = now;
        if (!stats.firstBarAt) stats.firstBarAt = now;
        stats.delays.push(now - m.sent);
        if (m.trade_ms) stats.exch.push(now - m.trade_ms);
        if (stats.delays.length > 500) { stats.delays.shift(); stats.exch.shift(); }
        onBar(m.bar);
      };
      sock.onerror = () => hud("Feed offline: reconnecting...");
      sock.onclose = () => {
        if (closed) return;
        stats.connected = false;
        attempt += 1;
        stats.reconnects += 1;
        const wait = window.labBackoff(attempt);
        stats.status = `feed offline, retry in ${Math.round(wait / 1000)} s`;
        timer = setTimeout(open, wait);
      };
    };
    open();
    // Diagnostics and tests: drop the data socket on purpose to watch the retry loop (nothing else changes).
    window.labDropFeed = () => { try { sock && sock.close(); } catch (_) {} };
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      try { sock && sock.close(); } catch (_) {}
    };
  }

  const med = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  let el;
  function hud(text) {
    if (LabEmbedded) { if (text) window.parent.postMessage({ evt: "hud", text }, location.origin); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = "lab-hud";
      // One-line status strip in its own 20 px bar under the chart (the chart is shrunk to make room).
      el.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:20px;box-sizing:border-box;z-index:99999;font:11px/19px Consolas,monospace;background:#0b1117;color:#7d8c99;padding:0 10px;border-top:1px solid #26333f;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none";
      document.body.appendChild(el);
    }
    if (text) el.textContent = text;
  }
  let lastCount = 0;
  setInterval(() => {
    const ups = stats.updates - lastCount; lastCount = stats.updates;
    const age = stats.lastAt ? Date.now() - stats.lastAt : -1;
    hud(`updates/s ${ups}   |   last update ${age < 0 ? "-" : age + " ms ago"}   |   source->server ${stats.srcLag.length ? Math.round(med(stats.srcLag)) + " ms" : "-"}   |   server->screen ${Math.round(med(stats.delays))} ms` + (stats.status ? `   |   ${stats.status}` : ""));
  }, 1000);

  return { history, live, stats };
})();

// Markets available without a login (Binance public feed). Forex and broker gold arrive with MT5.
// The list comes from the server: every forex pair and commodity at your MT5 broker (when logged in),
// plus crypto from Binance. Loaded synchronously so every page can build its menus at once.
window.LabSymbols = (() => {
  try {
    const x = new XMLHttpRequest(); x.open("GET", "/api/symbols", false); x.send();
    const j = JSON.parse(x.responseText); window.LabMT5Status = j.mt5; window.LabARMStatus = j.arm; if (j.ws_port) window.LabWSPort = j.ws_port;
    if (j.arm !== "ok" && j.arm !== "off") console.warn("Remote MT5 unavailable:", j.arm);   // "off" = not set up: fine
    if (j.mt5 !== "ok" && j.mt5 !== "off") console.warn("Local MT5 unavailable:", j.mt5);
    return j.symbols;
  } catch (e) {
    return [{ ticker: "BTCUSD", name: "Bitcoin", source: "binance", group: "crypto" }];
  }
})();
window.srcOf = (t) => {
  let s = LabSymbols.find((x) => x.ticker === t);
  if (!s) {  // iframe may predate a newly enabled feed: refresh the list once on a miss
    try {
      const x = new XMLHttpRequest(); x.open("GET", "/api/symbols", false); x.send();
      const j = JSON.parse(x.responseText);
      if (j.symbols) {
        window.LabSymbols = j.symbols; window.LabMT5Status = j.mt5; window.LabARMStatus = j.arm;
        if (j.ws_port) window.LabWSPort = j.ws_port;
        s = window.LabSymbols.find((x) => x.ticker === t);
      }
    } catch (_) { /* keep the old list and fall back */ }
  }
  if (s) return s.source;
  // A ticker that dropped out of the list (an expired month contract in a saved layout) still belongs to its feed:
  // resolve it by its prefix (SINA_MA2612 -> sina via any other SINA_ symbol) instead of guessing the first source.
  const us = t.indexOf("_");
  if (us > 0) {
    const pre = t.slice(0, us + 1);
    const same = window.LabSymbols.find((x) => x.ticker.startsWith(pre));
    if (same) return same.source;
  }
  return window.LabSymbols[0] ? window.LabSymbols[0].source : "sina";
};
window.LabDefaultSymbol = (LabSymbols.find((s) => s.source === "arm" && /_XAUUSD$/.test(s.ticker)) || LabSymbols.find((s) => s.ticker === "frxXAUUSD") || LabSymbols.find((s) => /^XAUUSD/.test(s.ticker) && s.source === "mt5") || LabSymbols.find((s) => s.ticker === "BTCUSD") || LabSymbols[0] || { ticker: "BTCUSD" }).ticker;

// TradeX: the shell opens a page as hub-frame with ?symbol=&tf=&embed=1, sends {cmd:"set"} to switch,
// and the page reports user changes back with LabNotify (only when embedded).
window.LabParams = new URLSearchParams(location.search);
if (LabParams.get("symbol") && LabSymbols.some((s) => s.ticker === LabParams.get("symbol"))) window.LabDefaultSymbol = LabParams.get("symbol");
window.LabDefaultTF = ["M1", "M5", "M15", "M30", "H1", "H4", "D1"].includes(LabParams.get("tf")) ? LabParams.get("tf") : "M1";
window.LabNotify = (symbol, tf) => { if (LabEmbedded) window.parent.postMessage({ evt: "market", symbol, tf }, location.origin); };
window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || !e.data || !window.labChart) return;
  if (e.data.cmd === "set" && labChart.setMarket) labChart.setMarket(e.data.symbol, e.data.tf);
  if (e.data.cmd === "layout" && labChart.setLayout) labChart.setLayout(e.data.layout);
  if (e.data.cmd === "syncCrosshair" && labChart.setSyncCrosshair) labChart.setSyncCrosshair(!!e.data.on);
  if (e.data.cmd === "pine:add") {
    const reply = (r) => window.parent.postMessage({ evt: "pine", key: e.data.key, ...r }, location.origin);
    if (!labChart.addPine) reply({ ok: false, error: "Pine indicators run on Vela for now (the other engines get them in step 4)." });
    else labChart.addPine(e.data.source, e.data.inputs, e.data.props).then(reply);
  }
  if (e.data.cmd === "pine:remove" && labChart.removePine) labChart.removePine(e.data.id);
  // Indicators dialog: Vela natives catalog / add, and the live list of what is on the chart.
  const answer = (r) => window.parent.postMessage({ evt: "reply", rid: e.data.rid, ...r }, location.origin);
  if (e.data.cmd === "native:list") { if (!labChart.natives) answer({ ok: false, list: [] }); else labChart.natives().then((list) => answer({ ok: true, list }), (err) => answer({ ok: false, list: [], error: String(err) })); }
  if (e.data.cmd === "native:add") answer(labChart.addNative ? labChart.addNative(e.data.type, e.data.inputs) : { ok: false, error: "Vela only" });
  if (e.data.cmd === "chart:list") answer({ ok: true, list: labChart.onChart ? labChart.onChart() : [] });
  // TradeX layouts (layouts.js): read / restore the chart's layout document (Vela only).
  if (e.data.cmd === "doc:get") { try { answer(labChart.getDoc ? { ok: true, doc: labChart.getDoc() } : { ok: false, error: "layouts need the Vela engine" }); } catch (err) { answer({ ok: false, error: String(err) }); } }
  if (e.data.cmd === "drawings:now") answer({ ok: true, list: labChart.drawingsNow ? labChart.drawingsNow() : [] });
  if (e.data.cmd === "doc:apply") answer(labChart.applyDoc ? labChart.applyDoc(e.data.doc) : { ok: false, error: "layouts need the Vela engine" });
  // Strategy Tester (2026-12-05): one-shot backtest / validate / data range. The run is thrown away inside
  // vela.html (labChart.backtest removes the script), so nothing stays on the chart after a report.
  if (e.data.cmd === "bt:run" || e.data.cmd === "bt:validate") {
    const fn = e.data.cmd === "bt:run" ? labChart.backtest : labChart.validate;
    if (!fn) answer({ ok: false, error: "Backtests need the Vela engine (switch the engine above)" });
    else fn(e.data.source, e.data.opts).then(answer, (err) => answer({ ok: false, error: String((err && err.message) || err) }));
  }
  // Deep-history backtest: ask the chart to page in up to N bars (local store ∪ feed) before the run.
  if (e.data.cmd === "bt:depth") {
    if (!labChart.setDepth) answer({ ok: false, error: "Data depth needs the Vela engine (switch the engine above)" });
    else labChart.setDepth(e.data.bars).then(answer, (err) => answer({ ok: false, error: String((err && err.message) || err) }));
  }
  if (e.data.cmd === "bt:range") answer({ ok: true, range: labChart.dataRange ? labChart.dataRange() : null });
  // Bar Replay (2026-12-05): Vela's own reveal queue (chart.replay) is the engine for this panel. One command per
  // control, because the panel is driven by hand and every step has to be acknowledged with the new cursor.
  if (e.data.cmd === "replay:bounds") answer(labChart.replayBounds ? { ok: true, bounds: labChart.replayBounds() }
    : { ok: false, error: "Bar Replay needs the Vela engine (switch the engine above)" });
  // Bar times, so the panel can turn "last 200 bars" into a real bar instead of 200 x the timeframe of wall clock.
  if (e.data.cmd === "replay:times") answer(labChart.replayTimes ? { ok: true, times: labChart.replayTimes() }
    : { ok: false, error: "Bar Replay needs the Vela engine (switch the engine above)" });
  if (e.data.cmd === "replay:state") answer(labChart.replayState ? labChart.replayState() : { ok: false, error: "Replay needs the Vela engine (switch the engine above)" });
  if (e.data.cmd === "replay:load") {
    if (!labChart.replayLoad) answer({ ok: false, error: "Replay needs the Vela engine (switch the engine above)" });
    else labChart.replayLoad(e.data.source, e.data.opts).then(answer, (err) => answer({ ok: false, error: String((err && err.message) || err) }));
  }
  if (e.data.cmd === "replay:start") {
    if (!labChart.replayStart) answer({ ok: false, error: "Replay needs the Vela engine" });
    else labChart.replayStart(e.data.from).then(answer, (err) => answer({ ok: false, error: String((err && err.message) || err) }));
  }
  if (e.data.cmd === "replay:step" && labChart.replayStep) answer(labChart.replayStep(e.data.n));
  if (e.data.cmd === "replay:play") answer(labChart.replayPlay ? labChart.replayPlay(e.data.ms) : { ok: false, error: "Replay needs the Vela engine" });
  if (e.data.cmd === "replay:pause") answer(labChart.replayPause ? labChart.replayPause() : { ok: false, error: "Replay needs the Vela engine" });
  if (e.data.cmd === "replay:stop") answer(labChart.replayStop ? labChart.replayStop() : { ok: false, error: "Replay needs the Vela engine" });
  if (e.data.cmd === "replay:unload") answer(labChart.replayUnload ? labChart.replayUnload() : { ok: true });
  if (e.data.cmd === "theme") { if (window.HubThemeApply) HubThemeApply(); if (labChart.applyTheme) labChart.applyTheme(); }
});

// Retry delay for a dropped data socket: 0.5 s, 1, 2, 4, 8, 16, then every 30 s. Pure, so it is unit-tested.
window.labBackoff = (n) => Math.min(30000, 500 * Math.pow(2, Math.max(0, (Number(n) || 1) - 1)));

// Timeframe helpers shared by the pages.
window.LabTF = {
  list: ["M1", "M5", "M15", "M30", "H1", "H4", "D1"],
  sec: { M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400, D2: 172800, D3: 259200, D4: 345600, D15: 1296000, D45: 3888000, W1: 604800, W2: 1209600, W3: 1814400, W15: 9072000, MO1: 2592000 },
  // Turn anything like "1", "60", "240", "1D", "1h", "15m" into our code.
  // strict=true (the data path) returns null for a timeframe this app has no series for, instead of silently
  // answering M1: `request.security(sym, "W", close)` used to be handed 1-minute candles and the chart looked fine.
  //
  // Case matters and must NOT be normalised: our own codes use an upper M for minutes (M15 = 15 minutes), while
  // TradingView/Pine use a lower m for minutes and an upper M for months (1M = 1 month, 15M = 15 months). The old
  // toUpperCase() collapsed the two: `request.security(sym, "1M", ...)` on a daily chart fetched a ONE-MINUTE series
  // for months, and the indicator drew a "monthly" candle that closed every minute (2026-12-16 diagnostic).
  fromAny(v, strict) {
    const raw = String(v == null ? "" : v).trim();
    const direct = { M1: "M1", M5: "M5", M15: "M15", M30: "M30", H1: "H1", H4: "H4", D1: "D1", D2: "D2", D3: "D3", D4: "D4", D15: "D15", D45: "D45", W1: "W1", W2: "W2", W3: "W3", W15: "W15", MO1: "MO1" };
    if (direct[raw]) return direct[raw];                // our own codes, exact case ("M15" = 15 minutes)
    if (!raw) return strict ? null : "M1";              // nothing asked for
    const m = /^(\d+)?\s*([A-Za-z])?$/.exec(raw);
    if (!m) return strict ? null : "M1";
    const n = parseInt(m[1] || "1", 10);
    const u = m[2] || "m";                              // a bare number is minutes (TV): "60" -> 1 hour
    const map = { 1: "M1", 5: "M5", 15: "M15", 30: "M30", 60: "H1", 240: "H4", 1440: "D1" };
    let minutes;
    if (u === "m") minutes = n;                         // m = minutes
    else if (u === "h" || u === "H") minutes = n * 60;
    else if (u === "d" || u === "D") {                  // days; N>1 folded from D1
      if (n === 1) return "D1";
      return [2, 3, 4, 15, 45].includes(n) ? `D${n}` : (strict ? null : "M1");
    }
    else if (u === "W" || u === "w") {                  // weeks; N>=1 folded from D1
      return [1, 2, 3, 15].includes(n) ? `W${n}` : (strict ? null : "M1");
    }
    else if (u === "M") return n === 1 ? "MO1" : (strict ? null : "M1");               // month (M = months, m = minutes)
    else minutes = NaN;                                 // S/s = seconds: no series for these
    return map[minutes] || (strict ? null : "M1");
  },
};
