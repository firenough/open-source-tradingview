// Price basis routing (hub/lab.js): which source key the candles are fetched from, and what happens to the live
// socket when the series has no live tail.
//   node hub/tests/price_basis.mjs
//
// lab.js is loaded into a sandbox with stubbed browser globals, so no server, no browser and no network are needed.
import fs from "node:fs";
import vm from "node:vm";

const src = fs.readFileSync(new URL("../../hub/lab.js", import.meta.url), "utf8");

// lab.js is a browser script: it assigns to window and then reads the same names bare, so the sandbox has to BE
// the window (vm context), not a parameter.
function load(basis) {
  const store = { chartHubBasis: basis };
  const calls = { fetch: [], sockets: [] };
  const symbols = [{ ticker: "SINAC_sh600519", source: "sina_cn" }, { ticker: "BTCUSD", source: "binance" }];
  const ctx = {
    LabSymbols: symbols,
    addEventListener() {},
    postMessage() {},
    document: {
      getElementById: () => null,
      createElement: () => ({ style: {}, appendChild() {} }),
      body: { appendChild() {} },
    },
    location: { search: "", hostname: "127.0.0.1", origin: "http://127.0.0.1:8770" },
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
    fetch: async (u) => { calls.fetch.push(u); return { json: async () => [] }; },
    WebSocket: class { constructor(url) { calls.sockets.push(url); this.url = url; } send() {} close() {} },
    XMLHttpRequest: function () {
      this.open = () => {}; this.send = () => {};
      this.responseText = JSON.stringify({ symbols, ws_port: 8765, mt5: "off", arm: "off" });
    },
    setInterval: () => 0, setTimeout: () => 0,
    URLSearchParams, console,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: "lab.js" });
  return { lab: ctx.LabFeed, calls, stats: ctx.labStats, store, basis: ctx.labBasis };
}

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };

// --- default: nothing changes ---------------------------------------------------------------------------
const raw = load("raw");
await raw.lab.history("SINAC_sh600519", "M15", undefined, 100);
ok("raw basis asks the A-share feed", /source=sina_cn(&|$)/.test(raw.calls.fetch[0]), raw.calls.fetch[0]);
await raw.lab.history("BTCUSD", "M5", undefined, 100);
ok("raw basis leaves other sources alone", /source=binance(&|$)/.test(raw.calls.fetch[1]), raw.calls.fetch[1]);
const stopRaw = raw.lab.live("SINAC_sh600519", "M15", () => {});
ok("raw basis still opens a data socket", raw.calls.sockets.length === 1, String(raw.calls.sockets.length));
stopRaw();

// --- forward-adjusted: only A-shares move, and only to their own key ------------------------------------
const adj = load("adj");
await adj.lab.history("SINAC_sh600519", "M15", undefined, 100);
ok("adj basis asks the adjusted key", /source=sina_cn_adj(&|$)/.test(adj.calls.fetch[0]), adj.calls.fetch[0]);
await adj.lab.history("BTCUSD", "M5", undefined, 100);
ok("adj basis does not touch other sources", /source=binance(&|$)/.test(adj.calls.fetch[1]), adj.calls.fetch[1]);
const stopAdj = adj.lab.live("SINAC_sh600519", "M15", () => {});
ok("adj basis opens no socket for a series with no live tail", adj.calls.sockets.length === 0, String(adj.calls.sockets.length));
ok("...and says why in the status line", /前复权/.test(adj.stats.status), adj.stats.status);
stopAdj();

// --- an explicit source argument does not opt out of the basis -------------------------------------------
// lightweight.html passes srcOf(sym) explicitly; if that skipped the basis, the Lightweight engine would show raw
// candles under a title that says 前复权. An explicit source for anything else is still honoured as given.
await adj.lab.history("SINAC_sh600519", "M15", undefined, 100, "sina_cn");
ok("an explicit A-share source is still adjusted", /source=sina_cn_adj(&|$)/.test(adj.calls.fetch[2]), adj.calls.fetch[2]);
await adj.lab.history("BTCUSD", "M5", undefined, 100, "coinbase");
ok("an explicit source for another market is honoured", /source=coinbase(&|$)/.test(adj.calls.fetch[3]), adj.calls.fetch[3]);

// --- the helper is exported so a page can ask what it is looking at --------------------------------------
ok("the basis helper is exported", adj.basis && adj.basis.get() === "adj" && raw.basis.get() === "raw");
ok("...and maps a source the same way the fetch does", adj.basis.source("SINAC_sh600519", "sina_cn") === "sina_cn_adj"
   && raw.basis.source("SINAC_sh600519", "sina_cn") === "sina_cn"
   && adj.basis.source("BTCUSD", "binance") === "binance");

if (fails.length) {
  console.log(`\n${fails.length} FAILED`);
  fails.forEach((f) => console.log("  -", f));
  process.exit(1);
}
console.log("\nall price_basis checks passed");
