// TradeX theme: presets + the user's own overrides (Settings panel), shared by the wrapper and all engines.
// Saved in localStorage "chartHubTheme" (same origin, so every engine iframe reads the same settings).
const HubPresets = window.HubPresets = {
  tradex: { label: "TradeH brand (logo)", mode: "dark",   // Saifullah's brand CORE 2026-11-25: chrome silver on black, bull green / bear red
    bg: "#0a0a0b", panel: "#131416", raised: "#1c1e21", line: "#2a2d31", grid: "#1c1e21",
    text: "#e8ecee", dim: "#b4bcbf", faint: "#797e86", accent: "#e8ecee", accentInk: "#0a0a0b",
    up: "#46a76f", down: "#d65b4b", ok: "#46a76f", bad: "#d65b4b" },
  graphite: { label: "Graphite & amber", mode: "dark",   // chosen 2026-11-02 (_design/concepts/A_graphite_amber_1.jpg)
    bg: "#151412", panel: "#1b1a17", raised: "#24221e", line: "#2f2c27", grid: "#1f1d1a",
    text: "#e6dfd2", dim: "#958c7e", faint: "#5e584f", accent: "#e3a33a", accentInk: "#1a1407",
    up: "#e3a33a", down: "#b4472f", ok: "#8fb36a", bad: "#c9553c" },
  black: { label: "Pure black", mode: "dark",
    bg: "#000000", panel: "#0b0b0b", raised: "#181818", line: "#262626", grid: "#121212",
    text: "#ececec", dim: "#8a8a8a", faint: "#4a4a4a", accent: "#e3a33a", accentInk: "#141005",
    up: "#e3a33a", down: "#b4472f", ok: "#8fb36a", bad: "#c9553c" },
  light: { label: "Light (white)", mode: "light",
    bg: "#ffffff", panel: "#f6f4f0", raised: "#ebe7e0", line: "#dcd6cc", grid: "#f0ede8",
    text: "#1d1b18", dim: "#6f685e", faint: "#b3ab9f", accent: "#b8761a", accentInk: "#ffffff",
    up: "#1d1b18", down: "#c0442b", ok: "#4e7d2c", bad: "#c0442b" },
  // 2026-12-04: six mood presets derived from gradient palettes (5 stops, 0/25/50/75/100%).
  // The ramp is kept so a preset can also be shown as a gradient chip in Settings.
  harbor: { label: "Harbor dawn", mode: "dark", ramp: ["#0F1A30", "#253952", "#61687B", "#B18886", "#D9AB9E"],
    bg: "#0F1A30", panel: "#141F36", raised: "#1B2942", line: "#253952", grid: "#16233C",
    text: "#E6DEDA", dim: "#A9A6AE", faint: "#6E7383", accent: "#D9AB9E", accentInk: "#0F1A30",
    up: "#6FA98A", down: "#C9736A", ok: "#6FA98A", bad: "#C9736A" },
  moon: { label: "Moon haze", mode: "light", ramp: ["#3A404E", "#A19E99", "#E1D8C7", "#747883", "#222836"],
    bg: "#E1D8C7", panel: "#DCD3C2", raised: "#D2C9B8", line: "#B6B0A6", grid: "#D9D0BF",
    text: "#222836", dim: "#5A5F6B", faint: "#8E8B84", accent: "#3A404E", accentInk: "#E1D8C7",
    up: "#3F7A57", down: "#A8433A", ok: "#3F7A57", bad: "#A8433A" },
  cedar: { label: "Cedar smoke", mode: "dark", ramp: ["#1E1A17", "#3A312A", "#685C50", "#A09486", "#CEC6B9"],
    bg: "#1E1A17", panel: "#241F1B", raised: "#2E2823", line: "#3A312A", grid: "#221D19",
    text: "#DCD4C7", dim: "#A09486", faint: "#6B6259", accent: "#CEC6B9", accentInk: "#1E1A17",
    up: "#8FA97D", down: "#C0705C", ok: "#8FA97D", bad: "#C0705C" },
  tottori: { label: "Tottori dunes", mode: "dark", ramp: ["#1A2B49", "#486285", "#B2B4AF", "#CDA371", "#A8733F"],
    bg: "#1A2B49", panel: "#20304F", raised: "#283A5C", line: "#3A4E72", grid: "#1F2F4E",
    text: "#E6E1D8", dim: "#B2B4AF", faint: "#7C8189", accent: "#CDA371", accentInk: "#1A2B49",
    up: "#6E9E7C", down: "#C1705F", ok: "#6E9E7C", bad: "#C1705F" },
  kyoto: { label: "Kyoto dusk", mode: "dark", ramp: ["#0B1634", "#1E3C6E", "#8294A8", "#EBAE7F", "#E76C28"],
    bg: "#0B1634", panel: "#101D3E", raised: "#172748", line: "#1E3C6E", grid: "#121F40",
    text: "#E9E3DA", dim: "#8294A8", faint: "#54627B", accent: "#E76C28", accentInk: "#0B1634",
    up: "#5F9E82", down: "#C86B58", ok: "#5F9E82", bad: "#C86B58" },
  moss: { label: "Moss light", mode: "light", ramp: ["#DFE3D4", "#A7B79C", "#5E765E", "#223225", "#080D09"],
    bg: "#DFE3D4", panel: "#D8DDC9", raised: "#CDD4BE", line: "#A7B79C", grid: "#D9DECC",
    text: "#1E2A1F", dim: "#5E765E", faint: "#8B9A82", accent: "#5E765E", accentInk: "#DFE3D4",
    up: "#2F6B3C", down: "#A03E2F", ok: "#2F6B3C", bad: "#A03E2F" },
};
// ---- Light / dark pairing (2026-12-05) ----
// Each preset is authored in one mode. The opposite mode is derived from it instead of being a second hand-tuned
// palette, so every theme can be read in daylight without doubling the file: hue is kept, only lightness moves.
// Accents are clamped into a contrast band (not inverted) because an inverted orange comes out brown.
function txRgb(hex) { const n = parseInt(String(hex).slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function txHsl(hex) {
  const [r, g, b] = txRgb(hex).map((v) => v / 255), mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  let h = 0, s = 0;
  if (mx !== mn) {
    const d = mx - mn; s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h *= 60;
  }
  return [h, s, l];
}
function txHex(h, s, l) {
  s = Math.max(0, Math.min(1, s)); l = Math.max(0.02, Math.min(0.98, l));
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const i = Math.floor(h / 60) % 6, rgb = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][i];
  const f = (v) => Math.round((v + m) * 255).toString(16).padStart(2, "0");
  return "#" + f(rgb[0]) + f(rgb[1]) + f(rgb[2]);
}
// t = a preset, want = the mode we need. Returns the 13 colour keys for that mode (or null when it already is).
window.HubVariant = (t, want) => {
  if (!want || want === t.mode) return null;
  const toLight = want === "light";
  const [bh, bs] = txHsl(t.bg), [th, ts] = txHsl(t.text);
  const [ah, as, al] = txHsl(t.accent), [uh, us] = txHsl(t.up), [dh, ds] = txHsl(t.down);
  const [oh, os] = txHsl(t.ok), [xh, xs] = txHsl(t.bad);
  // How tinted the panes stay. A theme with no tint at all (pure black / pure white) stays untinted, so
  // "grey" does not turn faintly blue on the way through HSL and 8-bit rounding.
  const neutral = bs < 0.012;
  const base = neutral ? 0 : Math.min(Math.max(bs, 0.045), 0.42);
  // 8-bit hex cannot hold a hue below ~4% saturation, so the light background keeps the source tint instead of
  // scaling it down: a warm theme must still look warm on paper, just like a grey one stays grey.
  const tint = neutral ? 0 : Math.max(bs, 0.055);
  const lift = (v, floor) => (neutral ? 0 : Math.max(v, floor));
  const out = toLight ? {
    bg: txHex(bh, tint, 0.962), panel: txHex(bh, lift(bs * 0.85, 0.05), 0.941), raised: txHex(bh, lift(bs * 0.75, 0.045), 0.907),
    line: txHex(bh, lift(bs * 0.9, 0.062), 0.850), grid: txHex(bh, lift(bs * 0.8, 0.05), 0.925),
    text: txHex(th, Math.min(Math.max(ts, 0.05), 0.35), 0.155),
    dim: txHex(th, Math.min(Math.max(ts, 0.04), 0.30), 0.425),
    faint: txHex(th, Math.min(Math.max(ts, 0.03), 0.25), 0.655),
    accent: txHex(ah, Math.max(as, 0.45), Math.min(0.47, Math.max(0.355, al * 0.62))),
    accentInk: "#ffffff",
    up: txHex(uh, Math.max(us, 0.45), 0.345), down: txHex(dh, Math.max(ds, 0.45), 0.395),
    ok: txHex(oh, Math.max(os, 0.45), 0.345), bad: txHex(xh, Math.max(xs, 0.45), 0.395),
  } : {
    bg: txHex(bh, base * 1.05, 0.088), panel: txHex(bh, base * 1.05, 0.121), raised: txHex(bh, base * 0.95, 0.163),
    line: txHex(bh, lift(base * 0.8, 0.10), 0.258), grid: txHex(bh, base * 0.9, 0.108),
    text: txHex(th, Math.min(Math.max(ts, 0.04), 0.22), 0.905),
    dim: txHex(th, Math.min(Math.max(ts, 0.04), 0.18), 0.625),
    faint: txHex(th, Math.min(Math.max(ts, 0.03), 0.14), 0.435),
    accent: txHex(ah, Math.max(as, 0.42), Math.min(0.74, Math.max(0.60, al + 0.06))),
    accentInk: txHex(txHsl(t.bg)[0], base * 1.05, 0.088),
    up: txHex(uh, Math.max(us, 0.40), 0.565), down: txHex(dh, Math.max(ds, 0.40), 0.545),
    ok: txHex(oh, Math.max(os, 0.40), 0.565), bad: txHex(xh, Math.max(xs, 0.40), 0.545),
  };
  out.mode = want;
  return out;
};
// ---- User presets and per-preset overrides (2026-12-11) ----
// Built-ins stay in this file. Uploaded palettes and colour tweaks live in localStorage, so the source tree is
// never rewritten and every change can be undone by clearing the matching entry.
const STORE_THEME = "chartHubTheme", STORE_CUSTOM = "chartHubCustomPresets", STORE_OVERRIDE = "chartHubPresetOverrides";
function txRead(key) { try { const o = JSON.parse(localStorage.getItem(key) || "{}"); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; } catch (_) { return {}; } }
function txWrite(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) {} }
window.HubCustomPresets = () => txRead(STORE_CUSTOM);
window.HubPresetOverrides = () => txRead(STORE_OVERRIDE);
window.HubAllPresets = () => Object.assign({}, window.HubPresets, window.HubCustomPresets());
// Settings visibility (2026-12-11): all ten original built-ins stay defined above, untouched. This only filters
// which ones the Settings panel offers. Set HUB_VISIBLE_BUILTINS = null to show every built-in again.
// User-imported custom presets are never filtered — they are always listed so a new theme can be picked.
const HUB_VISIBLE_BUILTINS = window.HubVisibleBuiltins = ["kyoto"];
// A visible built-in can carry a display mode so its chip and the chart agree on the look. It applies only while
// the global mode preference is "auto"; an explicit Dark/Light choice from the user still wins.
const HUB_BUILTIN_VIEW_MODE = window.HubBuiltinViewMode = { kyoto: "light" };
window.HubVisiblePresetKeys = () => (HUB_VISIBLE_BUILTINS || Object.keys(window.HubPresets))
  .concat(Object.keys(window.HubCustomPresets()));
window.HubCustomPresetSave = (preset) => {
  if (!preset || !preset.key || !/^custom_[a-z0-9_-]+$/i.test(preset.key)) return false;
  const all = window.HubCustomPresets(); all[preset.key] = preset; txWrite(STORE_CUSTOM, all); return true;
};
window.HubCustomPresetDelete = (key) => {
  const all = window.HubCustomPresets(); if (!all[key]) return false;
  delete all[key]; txWrite(STORE_CUSTOM, all);
  const ov = window.HubPresetOverrides();              // its colour pins go with it, or they would linger unseen
  if (ov[key]) { delete ov[key]; txWrite(STORE_OVERRIDE, ov); }
  const s = txRead(STORE_THEME);
  if (s.preset === key) { s.preset = (HUB_VISIBLE_BUILTINS || Object.keys(window.HubPresets))[0] || "graphite"; txWrite(STORE_THEME, s); }
  return true;
};
window.HubPresetOverrideSet = (preset, key, value) => {
  if (!preset || !window.HubThemeKeys.includes(key)) return false;
  const all = window.HubPresetOverrides(), one = all[preset] || {};
  one[key] = value; all[preset] = one; txWrite(STORE_OVERRIDE, all); return true;
};
window.HubPresetOverrideDelete = (preset, key) => {
  const all = window.HubPresetOverrides(), one = all[preset];
  if (!one || !(key in one)) return false;
  delete one[key];
  if (Object.keys(one).length) all[preset] = one; else delete all[preset];
  txWrite(STORE_OVERRIDE, all); return true;
};
window.HubPresetOverrideClear = (preset) => {
  const all = window.HubPresetOverrides(); if (!all[preset]) return false;
  delete all[preset]; txWrite(STORE_OVERRIDE, all); return true;
};

// The colours a preset really has under a mode preference: "auto" = as designed. Used by Settings chips and by
// HubThemeApply, so the button and the chart can never disagree.
window.HubPalette = (key, modePref) => {
  const p = window.HubAllPresets()[key] || window.HubPresets.graphite;
  const want = !modePref || modePref === "auto" ? p.mode : modePref;
  const v = window.HubVariant(p, want);
  return Object.assign({}, p, v || {}, { mode: want, ramp: p.ramp });
};
Object.keys(HubPresets).forEach((k) => {
  const p = HubPresets[k];
  p.variants = {}; ["light", "dark"].forEach((m) => { const v = window.HubVariant(p, m); if (v) p.variants[m] = v; });
});

// Font choices: the default system font plus smoother, rounder faces (loaded from Google Fonts when picked).
// `local: true` faces are already installed on this machine: the browser uses them by family name and downloads
// nothing. A page cannot enumerate installed fonts by itself (that needs queryLocalFonts(), which asks the user),
// so the names are listed here; "Any installed font…" accepts any other family name typed by hand.
const HubFonts = window.HubFonts = {
  system: { label: "Segoe UI (default)", css: '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif' },
  nunito: { label: "Nunito (rounded)", css: '"Nunito", "Segoe UI", sans-serif', gf: "Nunito:wght@400;600;700" },
  manrope: { label: "Manrope (soft)", css: '"Manrope", "Segoe UI", sans-serif', gf: "Manrope:wght@400;600;700" },
  quicksand: { label: "Quicksand (very round)", css: '"Quicksand", "Segoe UI", sans-serif', gf: "Quicksand:wght@400;600;700" },
  inter: { label: "Inter (neutral)", css: '"Inter", "Segoe UI", sans-serif', gf: "Inter:wght@400;600;700" },
  openmono: { label: "OpenMono (local)", css: '"OpenMono", "Cascadia Mono", Consolas, monospace', local: true, mono: true },
  openmonoNerd: { label: "OpenMono Nerd (local)", css: '"OpenMono Nerd", "OpenMono", "Cascadia Mono", Consolas, monospace', local: true, mono: true },
  berkeley: { label: "Berkeley Mono Trial (local)", css: '"Berkeley Mono Trial", "Berkeley Mono", "Cascadia Mono", Consolas, monospace', local: true, mono: true },
  f3270: { label: "3270 Nerd Font Mono (local)", css: '"3270 Nerd Font Mono", "3270 Nerd Font", "Cascadia Mono", Consolas, monospace', local: true, mono: true },
  custom: { label: "Any installed font…", css: '"Cascadia Mono", Consolas, monospace', local: true },
};
// A family name goes straight into a CSS variable, so keep it to characters real font names use: no quotes,
// commas, braces or semicolons that could break out of the declaration.
window.HubFontSafeName = (raw) => String(raw == null ? "" : raw).replace(/[^\w \-.@]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
// The one place that turns a font key (+ the typed family name) into a CSS stack, so the preview in Settings and
// the chart can never disagree.
window.HubFontCss = (key, custom) => {
  const f = window.HubFonts[key] || window.HubFonts.system, n = window.HubFontSafeName(custom);
  return key === "custom" && n ? `"${n}", ${f.css}` : f.css;
};

// UI font size (2026-12-11). The old CSS has ~100 hard-coded px font sizes, including Vela's injected styles,
// so setting only the root font-size did nothing. Rewrite each px declaration once into calc(px *
// var(--tx-font-scale)); afterwards changing the variable resizes text live without touching zoom, padding or
// candle geometry. Idempotent: already-rewritten values no longer match the plain-px test.
window.HubFontScaleNormalise = (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.max(75, Math.min(200, Math.round(n))) : 100;
};
window.HubFontScaleRefresh = () => {
  let changed = 0;
  const walk = (rules) => {
    for (const r of rules) {
      if (r.style) {
        const v = r.style.getPropertyValue("font-size").trim();
        const m = /^(\d+(?:\.\d+)?)px$/.exec(v);
        if (m) {
          const priority = r.style.getPropertyPriority("font-size");
          r.style.setProperty("font-size", `calc(${m[1]}px * var(--tx-font-scale, 1))`, priority);
          changed++;
        }
      }
      if (r.cssRules && r.cssRules.length) walk(r.cssRules);   // @media / @supports / CSS nesting
    }
  };
  const sheets = document.styleSheets;   // Node-based tests use a minimal document stub with no styleSheets.
  if (!sheets || typeof sheets.length !== "number") return 0;
  for (let i = 0; i < sheets.length; i++) { try { walk(sheets[i].cssRules); } catch (_) {} }
  return changed;
};
let fontScaleTimersDone = false;
const scheduleFontScaleRefresh = () => {
  if (fontScaleTimersDone || typeof setTimeout !== "function") return;
  fontScaleTimersDone = true;
  [0, 150, 600, 1500, 3000].forEach((ms) => setTimeout(() => window.HubFontScaleRefresh(), ms));
};
scheduleFontScaleRefresh();   // Vela injects part of its CSS after this script runs

const HubThemeKeys = window.HubThemeKeys = ["bg", "panel", "raised", "line", "grid", "text", "dim", "faint", "accent", "accentInk", "up", "down", "ok", "bad"];

function hexA(hex, a) { // "#rrggbb" + alpha -> rgba()
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
window.HubSettingsLoad = () => {
  let s = {};
  try { s = JSON.parse(localStorage.getItem(STORE_THEME) || "{}"); } catch (_) {}
  const all = window.HubAllPresets();
  // A saved built-in that the panel no longer shows falls back to the first visible one, so the chart and the
  // theme buttons always agree. Custom presets are always visible, so a saved custom theme is kept.
  const shown = window.HubVisiblePresetKeys();
  const wanted = s.preset || window.TX_DEFAULT_PRESET || "graphite";
  const preset = shown.includes(wanted) ? wanted : (shown[0] || "graphite");
  // Migrate the old single `overrides` blob into a per-preset one. Kept as a one-time move so an existing
  // user's tweaks do not vanish; from now on each preset owns its own overrides and "Reset" clears only that one.
  const legacy = s.overrides && typeof s.overrides === "object" && !Array.isArray(s.overrides) ? s.overrides : null;
  if (legacy && Object.keys(legacy).length) {
    const ov = window.HubPresetOverrides();
    ov[preset] = Object.assign({}, ov[preset] || {}, legacy);   // legacy is the newer write: it must win
    txWrite(STORE_OVERRIDE, ov);
    delete s.overrides;
    txWrite(STORE_THEME, s);
  }
  // watermark = strength of the symbol name behind the candles, 0-40 (%); Vela's own default is 5.
  const wm = Number.isFinite(+s.watermark) && s.watermark !== null && s.watermark !== "" ? Math.max(0, Math.min(40, +s.watermark)) : 5;
  return { preset, font: window.HubFonts[s.font] ? s.font : "system", fontCustom: window.HubFontSafeName(s.fontCustom), fontNums: s.fontNums !== false, fontScale: window.HubFontScaleNormalise(s.fontScale), overrides: {}, indicatorBars: !!s.indicatorBars, watermark: wm, candleLook: ["flat", "lift", "matte", "matte_lift"].includes(s.candleLook) ? s.candleLook : "matte_lift", mode: ["auto", "light", "dark"].includes(s.mode) ? s.mode : "auto" };
};
window.HubSettingsSave = (s) => { try { localStorage.setItem("chartHubTheme", JSON.stringify(s)); } catch (_) {} if (window.layoutsDirty) window.layoutsDirty(); };  // layouts.js autosave

// Build window.HubTheme from the saved settings and push it into CSS variables. Returns the theme.
window.HubThemeApply = () => {
  const s = window.HubSettingsLoad(), base = window.HubAllPresets()[s.preset] || window.HubPresets.graphite, f = window.HubFonts[s.font];
  // A visible built-in may pin a display mode (Kyoto dusk -> light); only while the user has not picked a mode.
  const viewMode = s.mode === "auto" && HUB_BUILTIN_VIEW_MODE[s.preset];
  const want = viewMode || (s.mode === "auto" ? base.mode : s.mode);   // one preset, both modes: derived palette
  const variant = window.HubVariant(base, want);
  const t = Object.assign({}, base, variant || {}, window.HubPresetOverrides()[s.preset] || {});
  t.preset = s.preset; t.fontKey = s.font; t.fontCustom = s.fontCustom; t.font = window.HubFontCss(s.font, s.fontCustom); t.modePref = s.mode; t.mode = want;
  // A local face takes over the numbers too (ticker, OHLC, prices) unless the user turns that off; the bundled
  // Google faces are proportional, so they only cover the interface text and Cascadia keeps the numerals.
  t.mono = (f.mono || s.font === "custom") && s.fontNums ? t.font : '"Cascadia Mono", Consolas, "SFMono-Regular", monospace';
  t.upVol = hexA(t.up, 0.42); t.downVol = hexA(t.down, 0.42);
  t.lines = t.mode === "light" ? ["#1d1b18", t.accent, "#8a7f6e", "#c0442b"] : [t.text, t.accent, "#9c8f7a", "#c97a4a"];
  window.HubTheme = t;
  const st = document.documentElement.style;
  for (const k of window.HubThemeKeys) st.setProperty("--" + k, t[k]);
  st.setProperty("--font", t.font); st.setProperty("--mono", t.mono);
  st.setProperty("--tx-font-scale", String(s.fontScale / 100));   // CSSOM font-size rewrite above
  window.HubFontScaleRefresh();
  st.setProperty("--tx-wm", String(s.watermark / 100));   // vela.html: symbol watermark strength
  window.__txCandle = s.candleLook;   // web chart bundle: candle look (build_web.py patch_candles)
  document.documentElement.style.colorScheme = t.mode;
  if (f.gf && !document.getElementById("gf-" + s.font)) {
    const l = document.createElement("link"); l.id = "gf-" + s.font; l.rel = "stylesheet";
    l.href = `https://fonts.googleapis.com/css2?family=${f.gf}&display=swap`; document.head.appendChild(l);
  }
  return t;
};
window.HubThemeApply();
