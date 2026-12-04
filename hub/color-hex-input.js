// TradeX: type a colour instead of only picking one.
// Vela's colour popover offers preset swatches, a native <input type=color> behind the "+" tile and an
// opacity field — but no text entry. The OS picker is the only way in, and its spin fields are unusable
// for typing a code (each keystroke re-formats and commits, so the dialog behaves as if Enter fired).
// This adds a small text box next to the "+" that accepts #rgb, #rrggbb, #rrggbbaa, rgb()/rgba()/hsl()
// and CSS colour names, and feeds the result through Vela's own commit path (input+change on the native
// input) so preview, recent swatches and the stored setting behave exactly as if the colour was picked.
(function () {
  if (window.__txColorHex) return;
  window.__txColorHex = true;

  const MARK = "data-tx-hex";
  const POPOVER = '[data-slot~="color-picker-content"]';

  // "#46a76f" / "46a76f" / "#4a7" / "#46a76f80" / "rgb(70 167 111)" / "hsl(150 40% 45%)" / "tomato" -> {hex, a}
  function parse(raw) {
    const s = String(raw || "").trim();
    if (!s) return null;
    const m = /^#?([0-9a-f]{3,8})$/i.exec(s);
    if (m) {
      let h = m[1];
      if (h.length === 3 || h.length === 4) h = h.split("").map((c) => c + c).join("");
      if (h.length === 6) return { hex: "#" + h.toLowerCase(), a: null };
      if (h.length === 8) return { hex: "#" + h.slice(0, 6).toLowerCase(), a: parseInt(h.slice(6), 16) / 255 };
    }
    // Everything else (rgb(), hsl(), named colours): let the browser resolve it, then read it back.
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
  }

  // Write the colour through Vela's own handlers: "input" previews, "change" commits and stores it.
  function apply(colorInput, popover, raw) {
    const c = parse(raw);
    if (!c) return false;
    colorInput.value = c.hex;                       // input[type=color] normalises/validates the value
    if (String(colorInput.value).toLowerCase() !== c.hex) return false;
    colorInput.dispatchEvent(new Event("input", { bubbles: false }));
    colorInput.dispatchEvent(new Event("change", { bubbles: false }));
    if (c.a != null) {                              // alpha travels in the popover's own opacity field
      const pct = popover.querySelector('input[inputmode="numeric"]');
      if (pct) {
        pct.value = Math.round(c.a * 100) + "%";
        pct.dispatchEvent(new Event("change", { bubbles: false }));
      }
    }
    return true;
  }

  function attach(colorInput) {
    const label = colorInput.closest("label");
    const popover = colorInput.closest(POPOVER);
    if (!label || !popover || label.textContent.trim() !== "+") return;
    const row = label.parentElement;
    if (!row || row.querySelector("[" + MARK + "]")) return;

    const box = document.createElement("input");
    box.type = "text";
    box.setAttribute(MARK, "1");
    box.placeholder = "#RRGGBB";
    box.spellcheck = false;
    box.autocomplete = "off";
    box.setAttribute("aria-label", "Colour value");
    box.title = "Type a colour — #46a76f, rgb(70,167,111), hsl(150 40% 45%) or a name";
    box.style.cssText =
      "width:86px;box-sizing:border-box;font:12px ui-monospace,Consolas,monospace;" +
      "color:var(--vela-fg);background:transparent;border:1px solid var(--vela-border);" +
      "border-radius:5px;padding:3px 5px;outline:none;";
    const current = () => colorInput.value || "";
    const paint = (bad) => { box.style.borderColor = bad ? "#c0442b" : "var(--vela-border)"; };
    const sync = () => { if (document.activeElement !== box) { box.value = current(); paint(false); } };
    function commit(quiet) {
      const raw = box.value.trim();
      if (!raw) { box.value = current(); paint(false); return; }
      if (apply(colorInput, popover, raw)) { box.value = current(); paint(false); }
      else if (!quiet) { paint(true); box.select(); }
      else { box.value = current(); paint(false); }
    }

    box.addEventListener("focus", () => { box.select(); box.style.borderColor = "var(--vela-border-strong)"; });
    // The chart's hotkeys listen on the document: a digit typed here must not change the timeframe
    // or close the dialog (that is what made the native picker feel like it auto-submitted).
    box.addEventListener("keydown", (e) => {
      if (e.key === "Escape") return;                 // let Vela close the popover
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); commit(false); box.blur(); }
    });
    box.addEventListener("blur", () => { paint(false); commit(true); });
    // Swatch / native-picker changes come from Vela: mirror them while the field is idle.
    popover.addEventListener("click", () => setTimeout(sync, 0), true);
    popover.addEventListener("change", () => setTimeout(sync, 0), true);

    sync();
    row.appendChild(box);
  }

  function scan() {
    document.querySelectorAll('input[type="color"]').forEach(attach);
  }

  let queued = false;
  const kick = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; scan(); });
  };
  new MutationObserver(kick).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener("click", () => setTimeout(scan, 0), true);   // popovers mount on click
  window.TradeXColorHex = { parse, scan, apply };                        // test hook
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scan);
  else scan();
})();
