// TradeX: turn an uploaded JSON/CSS palette into the hub's own theme keys.
// No eval, no style injection: JSON.parse for JSON, a :root/custom-property whitelist for CSS, and the shared
// TradeXColorParse for every colour value. Anything else is rejected with a message the Settings panel can show.
(function () {
  if (window.TradeXPaletteImport) return;
  const KEYS = window.HubThemeKeys || ["bg", "panel", "raised", "line", "grid", "text", "dim", "faint", "accent", "accentInk", "up", "down", "ok", "bad"];
  const ROLE_KEYS = {
    bg: ["bg"], surface: ["panel", "raised", "line", "grid"], text: ["text"],
    primary: ["accent"], accent: ["faint"], muted: ["dim"],
  };
  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

  function colour(value, field) {
    const c = window.TradeXColorParse(value);
    if (!c) throw new Error(`无法识别 ${field} 的颜色：${String(value).slice(0, 40)}`);
    return c.hex;                       // alpha does not belong in a theme preset
  }
  function rampOf(value, field) {
    const list = Array.isArray(value) ? value : String(value).split(/[\s,]+/).filter(Boolean);
    if (!list.length) return null;
    if (list.length > 8) throw new Error(`${field} 最多 8 档颜色`);
    return list.map((v, i) => colour(v, `${field}[${i}]`));
  }
  function lum(hex) {
    const n = parseInt(hex.slice(1), 16);
    const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  const modeOf = (bg, asked) => (asked === "dark" || asked === "light" ? asked : (lum(bg) < 0.5 ? "dark" : "light"));
  function labelOf(raw, filename) {
    const fallback = String(filename || "palette").replace(/\.(json|css)$/i, "").replace(/[_-]+/g, " ").trim() || "Palette";
    return String(raw == null ? "" : raw).replace(/[<>]/g, "").trim().slice(0, 48) || fallback;
  }
  function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "palette"; }
  function hash(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36).slice(0, 6);
  }
  const keyFor = (label, text) => "custom_" + slug(label) + "_" + hash(text);

  // Start from the current theme so unspecified roles (notably up/down/ok/bad) keep familiar semantics.
  function baseTheme(base) {
    const out = {};
    KEYS.forEach((k) => { if (base && base[k]) out[k] = base[k]; });
    return out;
  }
  // `hit` collects the keys the FILE actually set. Everything else in `out` came from the current theme, and the
  // caller must not pin those as overrides: a pinned key stops following the preset (a Dark/Light switch would then
  // look broken for that theme).
  function fromRoles(out, roles, hit) {
    if (!isObj(roles)) return;
    Object.keys(roles).forEach((role) => {
      const keys = ROLE_KEYS[role];
      if (!keys) return;
      const hex = colour(roles[role], `roles.${role}`);
      keys.forEach((k) => { out[k] = hex; hit.add(k); });
    });
  }
  function fromHub(out, hub, hit) {
    if (!isObj(hub)) return;
    Object.keys(hub).forEach((k) => {
      if (k !== "ramp" && k !== "mode" && k !== "label" && KEYS.indexOf(k) >= 0) { out[k] = colour(hub[k], `hub.${k}`); hit.add(k); }
    });
  }
  function finish(out, label, mode, ramp, text, source, hit) {
    const key = keyFor(label, text);
    return { key, label, mode, ramp: ramp || [out.bg, out.panel, out.accent, out.text], theme: out, source,
             keys: [...(hit || [])] };
  }

  function parseJson(text, filename, base) {
    let raw;
    try { raw = JSON.parse(text); } catch (_) { throw new Error("JSON 格式无效"); }
    if (!isObj(raw)) throw new Error("配色文件根节点必须是 JSON 对象");
    const out = baseTheme(base), hit = new Set();
    fromRoles(out, raw.roles, hit);
    fromHub(out, raw.hub || raw.theme, hit);
    const label = labelOf(raw.label || raw.name, filename);
    let ramp = null;
    if (Array.isArray(raw.colors)) ramp = rampOf(raw.colors, "colors");
    else if (raw.ramp) ramp = rampOf(raw.ramp, "ramp");
    const mode = modeOf(out.bg, raw.mode || (isObj(raw.hub) ? raw.hub.mode : null));
    return finish(out, label, mode, ramp, text, raw.url || filename || "JSON", hit);
  }

  function parseCss(text, filename, base) {
    const clean = String(text).replace(/\/\*[\s\S]*?\*\//g, "");
    const roots = [...clean.matchAll(/:root\s*\{([\s\S]*?)\}/gi)].map((m) => m[1]).join("\n");
    if (!roots) throw new Error("CSS 里没有 :root 块");
    const vars = {};
    const re = /--([\w-]+)\s*:\s*([^;]+)/g;
    let m;
    while ((m = re.exec(roots))) vars[m[1]] = m[2].trim();
    if (!Object.keys(vars).some((k) => KEYS.indexOf(k) >= 0 || ROLE_KEYS[k.slice(5)])) throw new Error("CSS 里没有可识别的 --颜色变量");
    const out = baseTheme(base), hit = new Set();
    const roles = {};
    Object.keys(vars).forEach((k) => {
      const value = vars[k];
      if (/url\s*\(|expression\s*\(|@import|var\s*\(|[<>]/.test(value)) throw new Error(`--${k} 含有不允许的 CSS 内容`);
      if (k === "ramp" || k === "mode" || k === "label") return;
      if (k.slice(0, 5) === "role-") {
        const role = k.slice(5);
        if (ROLE_KEYS[role]) roles[role] = value;
      } else if (KEYS.indexOf(k) >= 0) { out[k] = colour(value, `--${k}`); hit.add(k); }
    });
    fromRoles(out, roles, hit);
    const label = labelOf(vars.label, filename);
    const ramp = vars.ramp ? rampOf(vars.ramp, "--ramp") : null;
    const mode = modeOf(out.bg, vars.mode);
    return finish(out, label, mode, ramp, text, filename || "CSS", hit);
  }

  function parse(text, filename, base) {
    const name = String(filename || "").toLowerCase();
    const raw = String(text == null ? "" : text);
    if (raw.length > 128 * 1024) throw new Error("配色文件太大（上限 128 KB）");
    if (name.endsWith(".css") || (!name.endsWith(".json") && /^\s*(?:\/\*[\s\S]*?\*\/\s*)*:root\s*\{/.test(raw))) return parseCss(raw, filename, base);
    return parseJson(raw, filename, base);
  }

  window.TradeXPaletteImport = { parse, parseJson, parseCss, keyFor };
})();
