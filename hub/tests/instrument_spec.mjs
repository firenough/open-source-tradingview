// Contract facts the Pine engine is given (hub/pine-host-extension.js): price precision and the metals' lot size.
// Before this, every symbol was mintick 0.01 / pointvalue 1, so gold P&L was 100x small and one FX tick of slippage
// cost 1 000x too much. The rules are a pure function, so they are tested without a browser.
//   node hub/tests/instrument_spec.mjs
import fs from "node:fs";

const js = fs.readFileSync(new URL("../../hub/pine-host-extension.js", import.meta.url), "utf8");
const a = js.indexOf("const METAL_CONTRACT"), b = js.indexOf("window.HubInstrumentSpec");
if (a < 0 || b < 0 || b <= a) throw new Error("instrumentSpec block not found in pine-host-extension.js");
const spec = new Function(js.slice(a, b) + "\nreturn instrumentSpec;")();

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };

// --- precision from the symbol table ---------------------------------------------------------------------
let s = spec({ ticker: "frxXAUUSD", source: "deriv", group: "commodity", digits: 3 });
ok("gold mintick comes from digits", s.mintick === 0.001, String(s.mintick));
ok("gold pricescale follows digits", s.pricescale === 1000, String(s.pricescale));
ok("gold keeps its lot size", s.pointvalue === 100, String(s.pointvalue));
ok("minmove stays 1", s.minmove === 1, String(s.minmove));

s = spec({ ticker: "frxXAGUSD", source: "deriv", group: "commodity", digits: 4 });
ok("silver lot size", s.pointvalue === 5000 && s.mintick === 0.0001, JSON.stringify(s));

s = spec({ ticker: "frxEURUSD", source: "deriv", group: "forex", digits: 5 });
ok("FX mintick is a pip fraction, not 0.01", s.mintick === 0.00001, String(s.mintick));
ok("FX keeps one unit (no invented lot)", s.pointvalue === 1, String(s.pointvalue));

// --- the symbols that are not metals must not be scaled ---------------------------------------------------
for (const t of ["BINF_XAUUSDT", "CB_BTC-USD", "SINAC_sh600519", "SINA_RB0", "OKX_BTC-USDT", "RMT_EURUSD"]) {
  const x = spec({ ticker: t, digits: 2 });
  ok(`${t} keeps pointvalue 1`, x.pointvalue === 1, JSON.stringify(x));
}

// --- defaults and clamps -----------------------------------------------------------------------------------
s = spec({ ticker: "SINA_RB0", group: "commodity" });
ok("no digits -> 2 (the price the app displays)", s.digits === 2 && s.mintick === 0.01, JSON.stringify(s));
s = spec({ ticker: "X", digits: "3" });
ok("a string digit is accepted", s.digits === 3, JSON.stringify(s));
s = spec({ ticker: "X", digits: 12 });
ok("digits clamp at 8", s.digits === 8, JSON.stringify(s));
s = spec({ ticker: "X", digits: -1 });
ok("negative digits clamp to 0", s.digits === 0 && s.mintick === 1, JSON.stringify(s));
ok("no symbol at all does not throw", spec(null).digits === 2, JSON.stringify(spec(null)));

// --- the metal match is exact, not a substring -------------------------------------------------------------
ok("XAUUSDx is not gold", spec({ ticker: "XAUUSDX" }).pointvalue === 1);
ok("a prefixed gold ticker still matches", spec({ ticker: "FRXXAUUSD" }).pointvalue === 100);

console.log(`${fails.length ? "FAIL " + fails.length : "PASS"}  instrument spec`);
if (fails.length) { fails.forEach((f) => console.log("  x " + f)); process.exit(1); }
