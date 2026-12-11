// TradeX: one colour parser for the chart's colour box and for uploaded palette files.
// Accepts #rgb / #rrggbb / #rrggbbaa / rgb() / rgba() / hsl() and CSS colour names. Returns
// { hex: "#rrggbb", a: number|null }; a null alpha means "the source did not say anything about alpha".
(function () {
  if (window.TradeXColorParse) return;
  window.TradeXColorParse = function parse(raw) {
    const s = String(raw == null ? "" : raw).trim();
    if (!s) return null;
    const m = /^#?([0-9a-f]{3,8})$/i.exec(s);
    if (m) {
      let h = m[1];
      if (h.length === 3 || h.length === 4) h = h.split("").map((c) => c + c).join("");
      if (h.length === 6) return { hex: "#" + h.toLowerCase(), a: null };
      if (h.length === 8) return { hex: "#" + h.slice(0, 6).toLowerCase(), a: parseInt(h.slice(6), 16) / 255 };
    }
    // Everything else (rgb(), hsl(), named colours): let the browser resolve it, then read it back.
    // No eval, no style injection: a detached span is the safest CSS colour resolver available.
    const probe = document.createElement("span");
    probe.style.color = s;
    if (!probe.style.color) return null;
    probe.style.cssText += ";position:fixed;left:-9px;top:-9px;opacity:0;pointer-events:none";
    document.documentElement.appendChild(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();
    const n = /rgba?\(([^)]+)\)/.exec(computed);
    if (!n) return null;
    const v = n[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    if (v.length < 3 || v.slice(0, 3).some((x) => !Number.isFinite(x))) return null;
    const hex = "#" + v.slice(0, 3).map((x) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, "0")).join("");
    return { hex, a: v.length > 3 && Number.isFinite(v[3]) ? v[3] : null };
  };
})();
