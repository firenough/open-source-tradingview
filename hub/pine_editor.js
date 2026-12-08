// TradeX indicators, part 3: Pine Editor (right dock panel, like TradingView's).
// Script picker, name, New / Open file (.pine/.txt) / Save / Add to chart, line numbers, Line:Col + version footer,
// and a console with converter notes and engine errors. Own scripts are files in the server's folder (OwnScripts in
// ind_core.js): Save writes the file, so the script outlives the browser and any editor can change it.
let ED = { id: null, name: "Untitled script", source: "//@version=6\nindicator(\"My script\", overlay = true)\nplot(ta.sma(close, 50), color = color.orange)\n", key: null, log: [], mtime: null };
try { Object.assign(ED, JSON.parse(localStorage.getItem("chartHubDraft") || "{}"), { key: null, log: [], mtime: null }); } catch (_) {}
// A draft knows the script it belongs to but not the file's timestamp: take that from the folder, so the first Save
// after a page reload is checked like any other (and a file changed meanwhile is not silently overwritten).
if (ED.id) { const m = MINE.find((x) => x.id === ED.id); if (m) ED.mtime = m.mtime || null; }
const saveDraft = () => keep("chartHubDraft", { id: ED.id, name: ED.name, source: ED.source });

function renderPine() {
  const d = $("dock"); d.classList.add("wide");
  d.innerHTML = `<h3>Pine Editor</h3>
    <div class="pe-bar"><select class="pe-pick" title="Your scripts"></select>
      <button class="btn" data-a="new">New</button><button class="btn" data-a="open">Open file</button>
      <button class="btn" data-a="save">Save</button><button class="btn" data-a="del" title="Move this file out of the folder (kept as .bak)">Delete</button><button class="btn primary" data-a="add">Add to chart</button>
      <input type="file" accept=".pine,.txt,.pinescript,text/plain" hidden></div>
    <input class="pe-name" spellcheck="false" placeholder="Script name, or group/name">
    <div class="pe-ed"><pre class="pe-gut"></pre><textarea spellcheck="false" wrap="off"></textarea></div>
    <div class="pe-foot"><span class="pe-pos"></span><span class="pe-ver"></span></div>
    <div class="pe-log"></div>`;
  const pick = d.querySelector(".pe-pick"), name = d.querySelector(".pe-name"), ta = d.querySelector("textarea"), gut = d.querySelector(".pe-gut"), file = d.querySelector("input[type=file]");
  pick.add(new Option("Untitled script", "")); MINE.forEach((m) => pick.add(new Option(m.id, m.id))); pick.value = ED.id || "";
  name.value = ED.name; ta.value = ED.source;
  const lines = () => { const n = ta.value.split("\n").length; gut.textContent = Array.from({ length: n }, (_, i) => i + 1).join("\n"); gut.scrollTop = ta.scrollTop; };
  const pos = () => { const b = ta.value.slice(0, ta.selectionStart).split("\n"); d.querySelector(".pe-pos").textContent = `Line ${b.length}, Col ${b[b.length - 1].length + 1}`;
    const v = (ta.value.match(/\/\/\s*@version\s*=\s*(\d+)/) || [])[1]; d.querySelector(".pe-ver").textContent = v ? `Pine Script v${v}${+v < 5 ? " (converted to v5 when added)" : ""}` : "Pine Script v1 (no @version; converted when added)"; };
  ta.oninput = () => { ED.source = ta.value; saveDraft(); lines(); pos(); };
  ta.onscroll = () => { gut.scrollTop = ta.scrollTop; };
  ta.onkeyup = ta.onclick = pos;
  ta.onkeydown = (e) => { if (e.key === "Tab") { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText("    ", s, ta.selectionEnd, "end"); ta.oninput(); }
    if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); edSave(); } if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); edAdd(); } };
  name.oninput = () => { ED.name = name.value; saveDraft(); };
  pick.onchange = () => { const m = MINE.find((x) => x.id === pick.value); if (m) Object.assign(ED, { id: m.id, name: m.id, source: m.source, mtime: m.mtime || null }); else Object.assign(ED, { id: null, name: "Untitled script", mtime: null }); saveDraft(); renderPine(); };
  d.querySelector('[data-a="new"]').onclick = () => { Object.assign(ED, { id: null, name: "Untitled script", source: "//@version=6\nindicator(\"My script\")\nplot(close)\n", log: [], mtime: null }); saveDraft(); renderPine(); };
  d.querySelector('[data-a="open"]').onclick = () => file.click();
  file.onchange = async () => { const f = file.files[0]; if (!f) return; if (f.size > 1e6) return edLog("File is over 1 MB; not a Pine script?", true);
    editorOpenSource(f.name.replace(/\.(pine|txt|pinescript)$/i, ""), await f.text()); edLog(`Opened ${f.name}. Press Save to keep it in My scripts, or Add to chart.`); };
  d.querySelector('[data-a="save"]').onclick = edSave;
  d.querySelector('[data-a="del"]').onclick = edDelete;
  d.querySelector('[data-a="add"]').onclick = edAdd;
  lines(); pos(); edPaintLog();
}
function editorOpenSource(name, source) { Object.assign(ED, { id: null, name, source, log: [], mtime: null }); saveDraft(); openPanelByName("pine"); renderPine(); }
async function ownPost(action, body) {
  const r = await fetch("/api/own-scripts/" + action, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body) });
  let j = {}; try { j = await r.json(); } catch (_) {}
  return { ok: r.ok, status: r.status, ...j };
}

// "gold-session" -> "gold-session (2)" when that file is already taken (also " (3)", " (4)"...).
function freeName(base) {
  const taken = new Set(MINE.map((m) => String(m.id).toLowerCase()));
  for (let n = 2; n <= 99; n++) {
    const cand = `${base} (${n})`;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
  return `${base} ${Date.now().toString(36)}`;
}

async function edSave() {
  const name = (ED.name || "").trim() || "Untitled script";
  let r = await ownPost("save", { name, source: ED.source, mtime: ED.mtime });
  if (r.status === 409) {
    // The file changed under us (VSCode, git, another tab). Nobody has to lose an edit: the disk version is the
    // other person's text, so this one goes into the next free name instead of arguing about who wins.
    const at = r.mtime ? new Date(r.mtime).toLocaleTimeString() : "just now";
    await OwnScripts.load();                       // the folder may have gained files since we last looked
    const copy = freeName(name);
    r = await ownPost("save", { name: copy, source: ED.source, mtime: null });
    if (!r.ok) { edLog("Save failed: " + (r.error || r.status), true); return null; }
    Object.assign(ED, { id: r.id, name: r.id, mtime: r.mtime });
    saveDraft(); await OwnScripts.load();          // picker + Personal list read the folder, so reread it
    edLog(`"${name}.pine" was changed on disk at ${at}, so your version was saved as "${r.id}.pine" instead.`);
    if (openPanel === "pine") renderPine();
    return MINE.find((x) => x.id === r.id) || { id: r.id, name: r.name, source: ED.source, mtime: r.mtime };
  }
  if (!r.ok) { edLog("Save failed: " + (r.error || r.status), true); return null; }
  Object.assign(ED, { id: r.id, name: r.id, mtime: r.mtime });
  saveDraft();
  await OwnScripts.load();                       // picker + Personal list read the folder, so reread it
  edLog(`Saved "${r.id}.pine" in ${OwnScripts.dir || "the scripts folder"}.`);
  if (openPanel === "pine") renderPine();
  return MINE.find((x) => x.id === r.id) || { id: r.id, name: r.name, source: ED.source, mtime: r.mtime };
}

async function edAdd() {
  const m = await edSave(); if (!m) return;
  if (st.engine !== "vela") return edLog("Pine draws on the Vela engine for now. Switch the engine to Vela, then Add to chart.", true);
  // the editor's script replaces its previous instance on the chart (like TradingView's "Update on chart")
  INDS.filter((x) => x.mineId === m.id).forEach((x) => removeInd(x));
  const ind = { key: `own:${m.id}:${indStamp()}`, mineId: m.id, name: m.name, origin: "own", source: m.source, on: true };
  INDS.push(ind); saveInds(); ED.key = ind.key; edLog("Adding to the chart..."); pineAdd(ind);
}

async function edDelete() {
  if (!ED.id) return edLog("This script is not in the folder yet.", true);
  const name = ED.name;
  if (!confirm(`Move "${name}.pine" out of the folder? It stays on disk as "${name}.pine.bak", so this is reversible.`)) return;
  const r = await ownPost("delete", { name });
  if (!r.ok) return edLog("Delete failed: " + (r.error || r.status), true);
  Object.assign(ED, { id: null, name: "Untitled script", mtime: null });
  saveDraft(); await OwnScripts.load();
  edLog(`"${name}.pine" moved to .bak.`);
  if (openPanel === "pine") renderPine();
}
function onEditorResult(ind, m) {
  if (ind.key !== ED.key) return;
  if (ind.notes && ind.notes.length) edLog("Converter: " + ind.notes.join("; "));
  edLog(m.ok && m.pending ? "Placed on the chart but not drawn yet: waiting for chart data." : m.ok ? `On the chart${ind.convFrom ? ` (converted from Pine v${ind.convFrom} to v5)` : ""}.` : "Error: " + (m.error || "failed"), !m.ok);
}
function editorStatus() {}
function edLog(text, bad) { ED.log.push({ t: new Date().toISOString().slice(11, 19), text, bad }); ED.log = ED.log.slice(-30); edPaintLog(); }
function edPaintLog() { const L = document.querySelector("#dock .pe-log"); if (!L) return; L.innerHTML = ED.log.map((x) => `<div class="${x.bad ? "bad" : ""}"><span>${x.t}</span> ${esc(x.text)}</div>`).join("") || '<div><span>console</span> Ctrl+S save, Ctrl+Enter add to chart.</div>'; L.scrollTop = L.scrollHeight; }
