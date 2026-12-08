// Offline test for the volume-basis module (建议 8). No network, no browser: the module is pure, and the
// reporting path is exercised with a fake parent window.
//
//     node hub/tests/volume_basis.mjs
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const SRC = fs.readFileSync(path.join(HERE, "..", "volume_basis.js"), "utf8");

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log("  ok  " + name); };
const section = (t) => console.log("\n" + t);

// A sandbox that is its own `window`, like the pages that load this file.
function sandbox(extra = {}) {
  const msgs = [];
  const ctx = { console, Math, Number, Boolean, String, Array, Object, JSON, module: undefined };
  ctx.window = ctx;
  ctx.location = { origin: "http://127.0.0.1:8770" };
  ctx.LabSymbols = [
    { ticker: "RMT_XAUUSD", source: "arm", group: "arm-metal" },
    { ticker: "XAUUSD", source: "mt5", group: "mt5-metal" },
    { ticker: "frxXAUUSD", source: "deriv", group: "commodity" },
    { ticker: "BTCUSDT", source: "binance", group: "crypto" },
    { ticker: "BTCUSD", source: "bybit", group: "bybit-perp" },
    { ticker: "BTCUSDT.M", source: "bybit", group: "bybit-mark" },
    { ticker: "BTCUSDT.I", source: "bybit", group: "bybit-index" },
    { ticker: "SINAC_sh600519", source: "sina_cn", group: "cn-stock" },
    { ticker: "PLUG_X", source: "myplugin", group: "plugin" },
  ];
  ctx.srcOf = (t) => (ctx.LabSymbols.find((s) => s.ticker === t) || {}).source || "binance";
  ctx.parent = { postMessage: (m) => msgs.push(m) };
  ctx.LabEmbedded = true;
  Object.assign(ctx, extra);
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return { ctx, msgs, V: ctx.TradeXVolumeBasis };
}

const bars = (n, vol) => Array.from({ length: n }, (_, i) => ({ time: 1700000000 + i * 60, open: 1, high: 2, low: 0.5, close: 1.5, volume: vol }));
const zero = bars(20, 0);
const real = bars(20, 1234.5);

section("1. what each feed's volume column is (declared, not guessed)");
{
  const { V } = sandbox();
  ok("MT5 (local) volume is a tick count", () => assert.equal(V.resolve("XAUUSD", real).basis, "tick"));
  ok("remote MT5 volume is a tick count", () => assert.equal(V.resolve("RMT_XAUUSD", real).basis, "tick"));
  ok("Deriv has no volume", () => assert.equal(V.resolve("frxXAUUSD", zero).basis, "none"));
  ok("Binance volume is real", () => assert.equal(V.resolve("BTCUSDT", real).basis, "real"));
  ok("Bybit trade klines are real", () => assert.equal(V.resolve("BTCUSD", real).basis, "real"));
  ok("A-shares are real (shares traded)", () => assert.equal(V.resolve("SINAC_sh600519", real).basis, "real"));
  ok("Bybit mark-price klines have no volume field", () => {
    const i = V.resolve("BTCUSDT.M", zero);
    assert.equal(i.basis, "none");
    assert.match(i.why, /标记价/);
  });
  ok("Bybit index-price klines have no volume field", () => assert.equal(V.resolve("BTCUSDT.I", zero).basis, "none"));
  ok("the source key of the forward-adjusted A-share series is declared too", () => {
    assert.equal(V.resolve("SINAC_sh600519", real, "sina_cn_adj").basis, "real");
  });
}

section("2. the declaration wins over the data (counter-examples)");
{
  const { V } = sandbox();
  ok("a declared 'none' feed stays 'none' even if a bar carries a number", () => {
    // The bug this guards: "volume > 0 on some bar, so draw it" would put Deriv bars back on the chart the
    // moment any code path wrote a non-zero volume into one.
    assert.equal(V.resolve("frxXAUUSD", real).basis, "none");
  });
  ok("a declared 'real' feed stays 'real' when a window really is all zeros", () => {
    // An illiquid minute or a halt is not "this feed has no volume".
    const i = V.resolve("BTCUSDT", zero);
    assert.equal(i.basis, "real");
    assert.equal(i.hasVolume, false);
    assert.equal(V.shouldDraw(i), true);
  });
  ok("an undeclared plugin with numbers is labelled undeclared, not 'real'", () => {
    const i = V.resolve("PLUG_X", real);
    assert.equal(i.basis, "undeclared");
    assert.equal(i.declared, false);
    assert.match(V.describe(i).text, /口径未声明/);
  });
  ok("an undeclared plugin with an all-zero column is not drawn", () => {
    const i = V.resolve("PLUG_X", zero);
    assert.equal(i.basis, "none");
    assert.equal(V.shouldDraw(i), false);
  });
  ok("an explicit source argument wins over the symbol table", () => {
    assert.equal(V.resolve("BTCUSDT", real, "deriv").basis, "none");
    assert.equal(V.resolve("frxXAUUSD", real, "binance").basis, "real");
  });
  ok("resolve() does not touch the bars it is given", () => {
    const b = bars(3, 7);
    const snap = JSON.stringify(b);
    V.resolve("BTCUSDT", b);
    V.resolve("frxXAUUSD", b);
    assert.equal(JSON.stringify(b), snap);
  });
}

section("3. what the badge says");
{
  const { V } = sandbox();
  ok("tick", () => {
    const d = V.describe(V.resolve("RMT_XAUUSD", real));
    assert.equal(d.text, "成交量：tick 数");
    assert.match(d.title, /不是真实成交量/);
    assert.match(d.title, /不能与其它市场/);
    assert.equal(d.tone, "warn");
  });
  ok("real", () => {
    const d = V.describe(V.resolve("BTCUSDT", real));
    assert.equal(d.text, "成交量：真实成交量");
    assert.equal(d.tone, "ok");
  });
  ok("none says there is no data AND that nothing is drawn", () => {
    const d = V.describe(V.resolve("frxXAUUSD", zero));
    assert.equal(d.text, "无成交量数据");
    assert.match(d.title, /不画量柱/);
    assert.equal(d.tone, "off");
  });
  ok("shouldDraw is false only for a feed with no volume", () => {
    assert.equal(V.shouldDraw(V.resolve("frxXAUUSD", zero)), false);
    assert.equal(V.shouldDraw(V.resolve("BTCUSDT.M", zero)), false);
    assert.equal(V.shouldDraw(V.resolve("RMT_XAUUSD", real)), true);
    assert.equal(V.shouldDraw(V.resolve("BTCUSDT", real)), true);
    assert.equal(V.shouldDraw(V.resolve("PLUG_X", real)), true);
    assert.equal(V.shouldDraw(null), false);
  });
}

section("4. the badge is repainted only when the basis changes");
{
  const { V, msgs } = sandbox();
  ok("first report posts once", () => {
    V.report("BTCUSDT", real);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].evt, "volbasis");
    assert.equal(msgs[0].text, "成交量：真实成交量");
    assert.equal(msgs[0].basis, "real");
  });
  ok("the same basis again posts nothing (no per-frame DOM)", () => {
    for (let i = 0; i < 50; i++) V.report("BTCUSDT", real);
    assert.equal(msgs.length, 1);
  });
  ok("a different symbol with the same basis posts nothing", () => {
    V.report("SINAC_sh600519", real);
    assert.equal(msgs.length, 1);
  });
  ok("switching to a tick feed posts exactly once", () => {
    V.report("RMT_XAUUSD", real);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].basis, "tick");
  });
  ok("switching to a feed with no volume posts exactly once", () => {
    V.report("frxXAUUSD", zero);
    assert.equal(msgs.length, 3);
    assert.equal(msgs[2].text, "无成交量数据");
  });
  ok("live bars keep arriving without repainting", () => {
    for (let i = 0; i < 200; i++) V.report("frxXAUUSD", zero);
    assert.equal(msgs.length, 3);
  });
  ok("reset() makes the next report repaint (a fresh page, a rebuilt chart)", () => {
    V.reset();
    V.report("frxXAUUSD", zero);
    assert.equal(msgs.length, 4);
  });
}

section("5. standalone pages (no shell): the strip is created once and updated in place");
{
  const created = [];
  const body = { appendChild: (el) => created.push(el) };
  const { V, msgs } = sandbox({
    LabEmbedded: false,
    parent: undefined,
    document: { createElement: (tag) => ({ tag, style: { cssText: "" }, textContent: "", title: "", hidden: false }), body },
  });
  ok("one element, created on the first report", () => {
    V.report("frxXAUUSD", zero);
    assert.equal(created.length, 1);
    assert.equal(created[0].textContent, "无成交量数据");
    assert.match(created[0].title, /不画量柱/);
  });
  ok("a changed basis updates the same element", () => {
    V.report("BTCUSDT", real);
    assert.equal(created.length, 1);
    assert.equal(created[0].textContent, "成交量：真实成交量");
  });
  ok("no postMessage on a standalone page", () => assert.equal(msgs.length, 0));
}

section("6. module export shape");
{
  const mod = require(path.join(HERE, "..", "volume_basis.js"));
  ok("node require() works", () => {
    assert.equal(typeof mod.resolve, "function");
    assert.equal(mod.BASIS.TICK, "tick");
  });
}

console.log(`\nall volume_basis checks passed (${pass})`);
