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

  // Shared with the palette-file importer (color_parse.js), loaded before this file on both pages.
  const parse = window.TradeXColorParse;
  if (typeof parse !== "function") return;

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
    box.placeholder = "#hex / rgb(...)";
    box.spellcheck = false;
    box.autocomplete = "off";
    box.setAttribute("aria-label", "Colour value");
    box.title = "Type a colour — #46a76f, rgb(70,167,111), hsl(150 40% 45%) or a name. Click + to edit here.";
    box.style.cssText =
      "width:118px;box-sizing:border-box;font:11px ui-monospace,Consolas,monospace;" +
      "color:var(--vela-fg);background:transparent;border:1px solid var(--vela-border);" +
      "border-radius:5px;padding:3px 5px;outline:none;";

    // The "+" tile is a native <input type=color>. On Windows its RGB spin fields re-format and commit on
    // every keystroke, so typing 152 closes the chooser before the second digit lands (the bug reported
    // after the hub moved from localhost to 127.0.0.1). Keep Vela's input/change commit path, but stop
    // that native dialog from opening: "+" now focuses the text box instead. The swatches still give a
    // visual picker, so no colour choice is lost.
    const openBox = (e) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      box.focus();
      box.select();
    };
    label.title = "Type a colour in the box below (the OS picker closes while typing RGB)";
    label.setAttribute("aria-label", "Type a colour");
    label.tabIndex = 0;
    colorInput.tabIndex = -1;
    colorInput.style.pointerEvents = "none";
    ["pointerdown", "mousedown", "click"].forEach((type) => {
      label.addEventListener(type, openBox, true);
      colorInput.addEventListener(type, openBox, true);
    });
    label.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); openBox(); }
    });
    if (typeof colorInput.showPicker === "function") colorInput.showPicker = () => openBox();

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
    // The value mirrors Vela's native hex field, so a user who only looks at the box assumes hex-only input.
    // Put the accepted formats right under it instead of relying on a hover tooltip.
    if (!popover.querySelector("[data-tx-hex-hint]")) {
      const hint = document.createElement("div");
      hint.setAttribute("data-tx-hex-hint", "1");
      hint.textContent = "rgb(...), hsl(...), #hex or name";
      hint.style.cssText = "margin:3px 0 1px;color:var(--vela-fg);opacity:.72;font:10px/1.3 ui-monospace,Consolas,monospace";
      row.after(hint);
    }
  }

  function scan() {
    document.querySelectorAll('input[type="color"]').forEach(attach);
  }

  let queued = false;
  const kick = () => {
    if (queued) return;
    queued = true;
    // setTimeout, not requestAnimationFrame: a background/headless tab does not paint frames, so a rAF-only
    // scan could leave a newly opened popover with no text box until the next click.
    setTimeout(() => { queued = false; scan(); }, 0);
  };
  new MutationObserver(kick).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener("click", () => setTimeout(scan, 0), true);   // popovers mount on click
  window.TradeXColorHex = { parse, scan, apply };                        // test hook
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scan);
  else scan();
})();
