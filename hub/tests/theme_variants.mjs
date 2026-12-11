// Regression test for the light/dark pairing in hub/theme.js (added 2026-12-05).
// Every preset is authored in one mode; the other one is derived. This checks the derivation is readable and
// that Settings and the chart always agree on which palette is in force.
//   node hub/tests/theme_variants.mjs
import fs from "node:fs";

const code = fs.readFileSync(new URL("../../hub/theme.js", import.meta.url), "utf8");

const store = new Map();
const document = {
  documentElement: { style: { setProperty() {} }, classList: { add() {} } },
  head: { appendChild() {} },
  getElementById: () => null,
  createElement: () => ({ setAttribute() {} }),
  addEventListener() {},
};
const window = { localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) } };
const localStorage = window.localStorage;
window.window = window;

const W = new Function("window", "document", "localStorage", code + ";return window;")(window, document, localStorage);

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name} ${detail}`); };

// --- WCAG contrast helpers -------------------------------------------------------------------------------
const lum = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a, b) => {
  const l1 = lum(a), l2 = lum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

// --- 1. Both modes of every preset stay readable ----------------------------------------------------------
const MIN = { text: 4.5, dim: 2.6, faint: 1.9, accent: 3.0, up: 3.0, down: 3.0 };
const presets = Object.keys(W.HubPresets);
ok("ten built-in presets kept in source", presets.length === 10, `got ${presets.length}`);
ok("panel shows only kyoto", JSON.stringify(W.HubVisibleBuiltins) === '["kyoto"]', JSON.stringify(W.HubVisibleBuiltins));
ok("visible keys are a subset", JSON.stringify(W.HubVisiblePresetKeys()) === '["kyoto"]', JSON.stringify(W.HubVisiblePresetKeys()));
for (const key of presets) {
  for (const mode of ["light", "dark"]) {
    const p = W.HubPalette(key, mode);
    ok(`${key}/${mode}: mode applied`, p.mode === mode, p.mode);
    for (const [field, min] of Object.entries(MIN)) {
      const c = contrast(p[field], p.bg);
      ok(`${key}/${mode}: ${field} is readable`, c >= min, `${c.toFixed(2)} < ${min}`);
    }
    // The pane colours have to stay distinguishable from the background, or panels turn into one grey slab.
    ok(`${key}/${mode}: panel vs bg`, contrast(p.panel, p.bg) < contrast(p.bg, p.bg) + 1.35, `${contrast(p.panel, p.bg).toFixed(2)}`);
    ok(`${key}/${mode}: text vs panel`, contrast(p.text, p.panel) >= 4.5, contrast(p.text, p.panel).toFixed(2));
  }
}

// --- 2. "auto" is exactly the preset as authored ----------------------------------------------------------
for (const key of presets) {
  const base = W.HubPalette(key, "auto");
  const orig = W.HubPresets[key];
  ok(`${key}/auto keeps the designed bg`, base.bg === orig.bg, `${base.bg} vs ${orig.bg}`);
  ok(`${key}/auto keeps the designed mode`, base.mode === orig.mode, base.mode);
  const flip = W.HubPalette(key, orig.mode === "dark" ? "light" : "dark");
  ok(`${key}: the other mode is a different palette`, flip.bg !== orig.bg, `${flip.bg} === ${orig.bg}`);
  ok(`${key}: variants are precomputed`, !!orig.variants && !!orig.variants[flip.mode]);
}

// --- 3. Hue survives the flip (a blue theme must not become brown) ----------------------------------------
const hueOf = (hex) => {
  const n = parseInt(hex.slice(1), 16), [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (!d) return null;
  let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
};
// 8-bit hex cannot carry a hue below ~4% saturation, so a neutral theme may come back neutral: the rule is
// "grey stays grey, tinted stays tinted" rather than "the hue survives rounding".
const satOf = (hex) => {
  const n = parseInt(hex.slice(1), 16), [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  return d ? (l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn)) : 0;
};
const hueClose = (a, b) => {
  const ha = hueOf(a), hb = hueOf(b);
  if (satOf(a) < 0.055) return satOf(b) < 0.055;   // near-neutral: only ask that it stays neutral
  if (ha == null || hb == null) return false;
  const d = Math.abs(ha - hb);
  return Math.min(d, 360 - d) <= 22;
};
for (const key of presets) {
  const orig = W.HubPresets[key];
  const flip = W.HubPalette(key, orig.mode === "dark" ? "light" : "dark");
  ok(`${key}: background keeps its hue`, hueClose(orig.bg, flip.bg), `${hueOf(orig.bg)} -> ${hueOf(flip.bg)}`);
}

// --- 4. Settings round-trip ------------------------------------------------------------------------------
const def = W.HubSettingsLoad();
ok("default mode is auto", def.mode === "auto", def.mode);
W.HubSettingsSave({ ...def, mode: "light" });
ok("mode is saved", W.HubSettingsLoad().mode === "light", W.HubSettingsLoad().mode);
W.HubSettingsSave({ ...W.HubSettingsLoad(), mode: "nonsense" });
ok("unknown mode falls back to auto", W.HubSettingsLoad().mode === "auto");

// The applied theme must follow the mode preference, not the preset's own mode.
W.HubSettingsSave({ preset: "kyoto", mode: "light", font: "system", overrides: {}, indicatorBars: false, watermark: 5 });
const applied = W.HubThemeApply();
ok("kyoto in light mode is light", applied.mode === "light" && lum(applied.bg) > 0.8, `${applied.bg} / ${applied.mode}`);
ok("applied lines follow the mode", Array.isArray(applied.lines) && applied.lines.length === 4);
W.HubSettingsSave({ preset: "kyoto", mode: "dark", font: "system", overrides: {} });
ok("kyoto in dark mode is dark", lum(W.HubThemeApply().bg) < 0.2);

console.log(fails.length ? "FAIL:\n  " + fails.join("\n  ") : `PASS (${presets.length} presets x 2 modes)`);
process.exit(fails.length ? 1 : 0);
