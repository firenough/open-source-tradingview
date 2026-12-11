// Offline checks for uploaded palettes and reversible localStorage themes.
//   node hub/tests/palette_import.mjs
import fs from "node:fs";
import vm from "node:vm";

const read = (f) => fs.readFileSync(new URL("../../hub/" + f, import.meta.url), "utf8");
const store = new Map();
const localStorage = {
  getItem: (k) => store.has(k) ? store.get(k) : null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const style = { setProperty() {}, colorScheme: "" };
const document = {
  documentElement: { style, classList: { add() {} } }, head: { appendChild() {} },
  getElementById: () => null, addEventListener() {},
  createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, remove() {} }),
};
const window = { localStorage };
const ctx = { window, document, localStorage, console, getComputedStyle: () => ({ color: "rgb(0, 0, 0)" }), Math, JSON };
window.window = window;
for (const f of ["theme.js", "color_parse.js", "palette_import.js"]) vm.runInNewContext(read(f), ctx, { filename: f });

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name} ${detail}`); };
const throws = (fn) => { try { fn(); return false; } catch (_) { return true; } };

// --- 1. JSON / CSS parsing --------------------------------------------------------------------------------
const json = JSON.stringify({
  name: "Imported", url: "https://example.invalid/palette",
  colors: ["#101010", "#202020", "#303030", "#D97706", "#E5E7EB", "#F9FAFB"],
  roles: { bg: "#101010", surface: "#202020", text: "#F9FAFB", primary: "#D97706", accent: "#777777", muted: "#E5E7EB" },
  hub: { up: "#FB4934", down: "#5E8C31" },
});
const a = window.TradeXPaletteImport.parse(json, "imported.json", window.HubPalette("graphite", "dark"));
ok("json label", a.label === "Imported", a.label);
ok("json mode inferred dark", a.mode === "dark", a.mode);
ok("json ramp", a.ramp.length === 6 && a.ramp[0] === "#101010", JSON.stringify(a.ramp));
ok("json roles", a.theme.bg === "#101010" && a.theme.panel === "#202020" && a.theme.text === "#f9fafb", JSON.stringify(a.theme));
ok("json hub wins", a.theme.up === "#fb4934" && a.theme.down === "#5e8c31", `${a.theme.up}/${a.theme.down}`);
ok("json key safe", /^custom_[a-z0-9_-]+$/.test(a.key), a.key);
ok("unspecified semantics inherit", a.theme.ok === window.HubPalette("graphite", "dark").ok, a.theme.ok);
// `keys` is what the file itself named: the settings panel pins only these as overrides, so the rest keep following
// the preset (otherwise Dark/Light stops working for that theme).
ok("json keys = the colours the file set", a.keys.length === 11, JSON.stringify(a.keys));
ok("json keys include the hub colours", a.keys.includes("up") && a.keys.includes("down"), JSON.stringify(a.keys));
ok("json keys leave inherited colours out",
  !a.keys.includes("ok") && !a.keys.includes("bad") && !a.keys.includes("accentInk"), JSON.stringify(a.keys));

const css = `:root {
  --bg: #282828; --panel: #3C3836; --text: #EBDBB2; --accent: #FABD2F;
  --role-muted: #B8BB26; --ramp: #282828, #3C3836, #FABD2F, #B8BB26, #EBDBB2;
}`;
const b = window.TradeXPaletteImport.parse(css, "imported.css", window.HubPalette("graphite", "dark"));
ok("css parsed", b.theme.bg === "#282828" && b.theme.accent === "#fabd2f" && b.theme.dim === "#b8bb26", JSON.stringify(b.theme));
ok("css ramp", b.ramp.length === 5, JSON.stringify(b.ramp));
ok("css mode inferred", b.mode === "dark", b.mode);
ok("css keys = the variables it set", b.keys.length === 5 && b.keys.includes("dim") && !b.keys.includes("up"),
  JSON.stringify(b.keys));

ok("rejects broken json", throws(() => window.TradeXPaletteImport.parse("{", "x.json", {})));
ok("rejects css url()", throws(() => window.TradeXPaletteImport.parse(":root{--bg:url(evil)}", "x.css", {})));
ok("rejects oversized file", throws(() => window.TradeXPaletteImport.parse("x".repeat(129 * 1024), "x.json", {})));

// --- 2. Reversible local storage ---------------------------------------------------------------------------
store.clear();
window.HubCustomPresetSave({ key: a.key, label: a.label, mode: a.mode, ramp: a.ramp, ...a.theme });
ok("custom preset listed", !!window.HubAllPresets()[a.key], a.key);
ok("custom preset palette", window.HubPalette(a.key, "auto").bg === "#101010", window.HubPalette(a.key, "auto").bg);
window.HubPresetOverrideSet("kyoto", "up", "#123456");
ok("override applied in theme", (() => { store.set("chartHubTheme", JSON.stringify({ preset: "kyoto", mode: "dark", font: "system" })); return window.HubThemeApply().up === "#123456"; })());
ok("other preset untouched", window.HubPalette("tradex", "auto").up !== "#123456");
window.HubPresetOverrideClear("kyoto");
store.set("chartHubTheme", JSON.stringify({ preset: "kyoto", mode: "dark", font: "system" }));
ok("override cleared", window.HubThemeApply().up === window.HubPresets.kyoto.up, window.HubTheme.up);
// Deleting a custom preset also drops its colour pins: they are invisible once the preset is gone.
store.clear();
window.HubCustomPresetSave({ key: a.key, label: a.label, mode: a.mode, ramp: a.ramp, ...a.theme });
window.HubPresetOverrideSet(a.key, "up", "#abcdef");
ok("custom preset override recorded", window.HubPresetOverrides()[a.key].up === "#abcdef");
window.HubCustomPresetDelete(a.key);
ok("deleting the preset drops its overrides", !window.HubPresetOverrides()[a.key], JSON.stringify(window.HubPresetOverrides()));

// Legacy single-blob overrides migrate once and keep their colours.
store.clear();
store.set("chartHubTheme", JSON.stringify({ preset: "kyoto", mode: "dark", font: "system", overrides: { bg: "#010203" } }));
const loaded = window.HubSettingsLoad();
ok("legacy migrated", window.HubPresetOverrides().kyoto.bg === "#010203" && loaded.overrides && !Object.keys(loaded.overrides).length, JSON.stringify(window.HubPresetOverrides()));
ok("legacy removed from settings", !("overrides" in JSON.parse(store.get("chartHubTheme"))), store.get("chartHubTheme"));
// A colour picked in Chart settings arrives through the same legacy field. It must WIN over an older per-preset
// value, otherwise setting a colour there does nothing once the preset already has one (2026-12-11 bug report).
store.clear();
window.HubPresetOverrideSet("kyoto", "up", "#111111");
store.set("chartHubTheme", JSON.stringify({ preset: "kyoto", mode: "dark", overrides: { up: "#222222" } }));
const migrated = window.HubSettingsLoad();
ok("legacy colour wins over the older override", window.HubPresetOverrides().kyoto.up === "#222222",
  JSON.stringify(window.HubPresetOverrides().kyoto));
window.HubThemeApply();
ok("...and reaches the theme", window.HubTheme.up === "#222222", window.HubTheme.up);
ok("migration emptied the legacy field", !Object.keys(migrated.overrides).length);

// Per-key delete: "Reset defaults" clears the candle colours only, not the rest of the preset.
window.HubPresetOverrideSet("kyoto", "bg", "#010203");
ok("per-key delete removes one colour", window.HubPresetOverrideDelete("kyoto", "up") && !("up" in window.HubPresetOverrides().kyoto));
ok("per-key delete keeps the others", window.HubPresetOverrides().kyoto.bg === "#010203");
ok("deleting a key that is not pinned is a no-op", window.HubPresetOverrideDelete("kyoto", "up") === false);
window.HubPresetOverrideDelete("kyoto", "bg");
ok("the last key drops the empty preset entry", !window.HubPresetOverrides().kyoto, JSON.stringify(window.HubPresetOverrides()));

// Deleting the selected custom preset falls back instead of leaving a blank theme.
store.clear();
store.set("chartHubTheme", JSON.stringify({ preset: a.key, font: "system" }));
window.HubCustomPresetSave({ key: a.key, label: a.label, mode: a.mode, ramp: a.ramp, ...a.theme });
ok("delete custom preset", window.HubCustomPresetDelete(a.key) && !window.HubAllPresets()[a.key]);
ok("fallback after delete", window.HubSettingsLoad().preset === "kyoto", window.HubSettingsLoad().preset);

console.log(fails.length ? "FAIL:\n  " + fails.join("\n  ") : "PASS (palette import + reversible storage)");
process.exit(fails.length ? 1 : 0);
