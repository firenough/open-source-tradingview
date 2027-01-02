// TradeX indicators, part 1: state, chart messaging, add/remove, re-apply on engine load.
// Loaded by hub.html before its inline script; uses hub globals ($, st, openPanel) only at call time.
let INDS = []; try { INDS = JSON.parse(localStorage.getItem("chartHubIndicators") || "[]"); } catch (_) {}   // on the chart (any origin)
let FAVS = []; try { FAVS = JSON.parse(localStorage.getItem("chartHubFavs") || "[]"); } catch (_) {}         // starred rows
let MINE = []; try { MINE = JSON.parse(localStorage.getItem("chartHubScripts") || "[]"); } catch (_) {}      // own Pine scripts (last known copy)
const keep = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} };
// 2026-12-08: the scripts live in a folder on the server (hub/own_scripts.py), not in this browser. localStorage only
// holds the last answer so the dialog paints before the fetch returns. The folder wins, always.
window.OwnScripts = {
  dir: "", busy: null,
  load() {
    if (OwnScripts.busy) return OwnScripts.busy;
    const shape = (a) => a.map((m) => (m.id || m.name) + "@" + (m.mtime || 0)).join("|");
    const before = shape(MINE);
    OwnScripts.busy = (async () => {
      try {
        let j = await (await fetch("/api/own-scripts")).json();
        if (j.error) throw new Error(j.error);
        // One-time move of the scripts this browser kept in localStorage before the folder existed (once, and only
        // into an empty folder: an existing file always wins, so a half-migrated state cannot clobber anything).
        if (!localStorage.getItem("chartHubScriptsMoved") && !(j.scripts || []).length) {
          let legacy = []; try { legacy = JSON.parse(localStorage.getItem("chartHubScripts") || "[]"); } catch (_) {}
          legacy = legacy.filter((m) => m && m.source && m.name);
          if (legacy.length) {
            await fetch("/api/own-scripts/import", { method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ items: legacy }) });
            j = await (await fetch("/api/own-scripts")).json();
          }
          localStorage.setItem("chartHubScriptsMoved", "1");
        }
        OwnScripts.dir = j.dir || "";
        MINE = (j.scripts || []).map((s) => ({ id: s.id, name: s.name, group: s.group || "", source: s.source, pine: s.pine,
                                               mtime: s.mtime, updated: s.mtime, error: s.error }));
        keep("chartHubScripts", MINE);
      } catch (e) { console.warn("own scripts:", e); }
      if (shape(MINE) !== before) {          // only repaint when the folder really changed (a 10 s poll must not flicker)
        if (typeof refreshOwnInds === "function") refreshOwnInds();   // a file edited outside the browser re-runs
        if (typeof indChanged === "function") indChanged();
        if (typeof openPanel !== "undefined" && openPanel === "pine" && typeof renderPine === "function") renderPine();
      }
      return MINE;
    })().finally(() => { OwnScripts.busy = null; });
    return OwnScripts.busy;
  },
};
const _ownBoot = () => { try { OwnScripts.load(); } catch (e) { console.warn("own scripts:", e); } };
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", _ownBoot); else setTimeout(_ownBoot, 0);
// An own script on the chart remembers WHICH FILE it is (mineId) and when it was last read (srcMtime), never the text:
// the folder is the truth. A layout saved before this change still carries a copy, which stays as a fallback until the
// file exists in the folder; the file wins from then on.
function ownHydrate(ind) {
  if (ind.origin !== "own") return true;
  const m = ind.mineId && MINE.find((x) => x.id === ind.mineId);
  if (m && m.source) {
    if (m.error) { ind.err = m.error; return false; }
    ind.source = m.source; ind.srcMtime = m.mtime || 0; ind.err = null; return true;
  }
  if (ind.source && !ind.srcMtime) return true;   // legacy copy (layout saved before the folder existed): keep drawing
  ind.err = `"${ind.mineId || "script"}.pine" is not in the scripts folder`;
  ind.on = false;
  return false;
}
// A file changed on disk (VSCode, git, the editor in another tab): re-run the scripts that read an older version.
function refreshOwnInds() {
  INDS.filter((x) => x.origin === "own" && x.on && x.mineId)
      .filter((x) => { const m = MINE.find((y) => y.id === x.mineId); return m && (m.mtime || 0) !== (x.srcMtime || 0); })
      .forEach((x) => { pineRemove(x); x.err = null; pineAdd(x); });
}
// What gets written down: an own script is (file name, mtime read), not the text, or a layout would keep running the
// version it was saved with for ever.
const leanInds = () => INDS.map((x) => {
  if (!(x.origin === "own" && x.mineId)) return x;
  const { source, srcMtime, ...rest } = x; return rest;
});
const saveInds = () => { keep("chartHubIndicators", leanInds()); if (window.layoutsDirty) window.layoutsDirty(); };  // layouts.js autosave
// Order-flow views moved to the chart-type menu (Volume footprint, Session volume profile), 2026-11-12. The first version
// switched two indicators on by itself (Delta pane, SVP indicator); take those auto-added ones off once. Both stay
// available in Indicators > Vela native for anyone who wants them.
try {
  if (!localStorage.getItem("chartHubOrderflowV2")) {
    INDS = INDS.filter((x) => !/^native:orderflow_(delta|profile):seed$/.test(x.key || ""));
    localStorage.setItem("chartHubOrderflowV2", "1"); saveInds();
  }
} catch (_) {}
// Before 2026-11-15 a visit to the Lightweight or KLineChart engine switched every Pine indicator off with this error. Turn them back on.
INDS.forEach((x) => { if (x.err && /run on Vela for now|Vela only/i.test(x.err)) { x.err = null; x.on = true; } });
INDS.forEach((x) => { if (x.err && /Unsupported Pine Script version|version 4 not supported/i.test(x.err)) { x.err = null; x.on = true; } });  // old v4 failures: the converter handles them now
let liveIds = {}, busy = {}, reapply = false;
// Unique per instance even when two adds land in the same millisecond (Date.now alone repeats then,
// and two indicators sharing a key fight over one liveIds slot).
let _stampSeq = 0;
const indStamp = () => Date.now().toString(36) + (_stampSeq++).toString(36);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function frameWin() { return $("frame").contentWindow; }

// request/reply with the engine page (lab.js answers {evt:"reply", rid})
let _rid = 0; const _waits = {};
function ask(cmd, extra = {}, ms = 8000) {
  return new Promise((done) => {
    const w = frameWin(); if (!w) return done({ ok: false, error: "no chart" });
    const id = ++_rid; _waits[id] = done;
    setTimeout(() => { if (_waits[id]) { delete _waits[id]; done({ ok: false, error: "chart did not answer" }); } }, ms);
    w.postMessage({ cmd, rid: id, ...extra }, location.origin);
  });
}
function onReply(m) { const f = _waits[m.rid]; if (f) { delete _waits[m.rid]; f(m); } }

// Source the engine runs: v1-v4 converted to v5, plus engine fixes. Original source is kept untouched.
function prepared(ind) {
  if (!window.PineConvert) return ind.source;
  const c = PineConvert.convert(ind.source);
  ind.convFrom = c.changed && !c.compatOnly ? c.from : null; ind.notes = c.warnings || [];
  // TradingView-style "Style" settings (colour, thickness, show) for every plot line: pine_style.js, 2026-11-13
  return window.PineStyle ? PineStyle.addStyleInputs(c.source) : c.source;
}
// Pine and Vela-native indicators draw only on the Vela engine. On another engine an indicator stays on and waits
// (auto = reload after an engine switch); a user who adds one there is taken to Vela, where it draws.
async function pineAdd(ind, auto) {
  if (typeof st !== "undefined" && st.engine !== "vela") {
    if (auto) { ind.wait = true; indChanged(); return; }
    ind.wait = false; ind.on = true; saveInds();
    st.engine = "vela"; save(); paint(); loadEngine();   // the fresh Vela page re-adds every indicator that is on
    return;
  }
  ind.wait = false;
  busy[ind.key] = true; indChanged();
  if (ind.origin === "own" && ind.mineId && !ownHydrate(ind)) {
    await OwnScripts.load();                     // the first paint can beat the folder fetch
    if (!ownHydrate(ind)) { delete busy[ind.key]; saveInds(); indChanged(); return; }
  }
  if (ind.kind === "native") { const r = await ask("native:add", { type: ind.type, inputs: ind.inputs }); onPineResult({ key: ind.key, ...r }); return; }
  const w = frameWin();
  if (!w) { delete busy[ind.key]; ind.err = "the chart is not ready"; ind.on = false; saveInds(); indChanged(); return; }
  w.postMessage({ cmd: "pine:add", key: ind.key, source: prepared(ind), inputs: ind.inputs, props: ind.props }, location.origin);
  // Never leave the row at "loading..." if the engine page was replaced and no reply arrives.
  const key = ind.key;
  setTimeout(() => { if (busy[key]) { delete busy[key]; indChanged(); } }, 20000);
}
function pineRemove(ind) {
  const id = liveIds[ind.key];
  if (id) { const w = frameWin(); if (w) w.postMessage({ cmd: "pine:remove", id }, location.origin); }
  delete liveIds[ind.key];
}
function onPineResult(m) {
  const ind = INDS.find((x) => x.key === m.key); delete busy[m.key]; if (!ind) return;
  if (m.ok) { liveIds[ind.key] = m.id; ind.err = null; ind.pending = !!m.pending; } else { ind.err = m.error || "failed"; ind.on = false; }
  saveInds(); indChanged();
  if (window.onEditorResult) onEditorResult(ind, m);
}
// Removed from Vela's own legend (trash icon): forget it here too, so it is not re-added on reload.
function onLegendRemoved(id) {
  const key = Object.keys(liveIds).find((k) => liveIds[k] === id); if (!key) return;
  delete liveIds[key]; INDS = INDS.filter((x) => x.key !== key); saveInds(); indChanged();
}
function onReady(m) {
  const key = Object.keys(liveIds).find((k) => liveIds[k] === m.id), ind = key && INDS.find((x) => x.key === key);
  if (ind && ind.pending) { ind.pending = false; saveInds(); indChanged(); }
}
function onInputs(m) {
  const key = Object.keys(liveIds).find((k) => liveIds[k] === m.id), ind = key && INDS.find((x) => x.key === key); if (!ind) return;
  ind.inputs = m.inputs; ind.props = m.props; ind.inputsAt = Date.now(); saveInds();
  // Screening parameter bridge: refresh the chart-instance parameter summary when the drawer is open.
  if (window.HubScreenHost && typeof window.HubScreenHost.onChartInputs === "function") { try { window.HubScreenHost.onChartInputs(); } catch (_) {} }
}
function reapplyAll() { liveIds = {}; INDS.filter((x) => x.on).forEach((x) => pineAdd(x, true)); }
function removeInd(ind) { pineRemove(ind); INDS = INDS.filter((y) => y !== ind); saveInds(); indChanged(); }
function toggleInd(ind, on) { ind.on = on; ind.err = null; if (on) pineAdd(ind); else pineRemove(ind); saveInds(); indChanged(); }
// One hook every view listens to (dialog list, Pine editor status).
function indChanged() {
  if (typeof rowResult === "function") INDS.forEach(rowResult);
  if (typeof renderIndList === "function" && $("indDlg") && !$("indDlg").hidden) renderIndDialog();
  if (typeof editorStatus === "function") editorStatus();
}
// Kept for the shell's old call sites.
function renderIndicators() { openIndDlg(); }
