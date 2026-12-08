// Offline smoke test for the volume-basis WIRING (建议 8). The behaviour itself is covered by
// hub/tests/volume_basis.mjs; this one only checks that every chart page still asks the module, still refuses to
// draw a zero-volume histogram, and that the shell still repaints the badge from an event instead of a loop.
//
//     node hub/tests/volume_wiring.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(HUB, f), "utf8");
let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log("  ok  " + name); };

const vela = read("vela.html"), lw = read("lightweight.html"), kl = read("klinechart.html"), hub = read("hub.html");

console.log("\nvela.html (the default engine)");
ok("loads the module", () => assert.match(vela, /<script src="volume_basis\.js"><\/script>/));
ok("reports the basis for the chart's own series", () => assert.match(vela, /TradeXVolumeBasis\.report\(sym, seriesBars\(\), srcOf\(sym\)\)/));
ok("drops a native volume indicator when the feed has none", () => assert.match(vela, /if \(!TradeXVolumeBasis\.shouldDraw\(volInfo\)\) dropNativeVolume\(\); else restoreNativeVolume\(\);/));
ok("only native volume handles are touched (a Pine script called Volume is the user's own)", () => assert.match(vela, /h\.nativeType === "volume"/));
ok("remembers the indicator's inputs before dropping it", () => assert.match(vela, /droppedVolume = \{ inputs: h\.inputValues \? h\.inputValues\(\) : null \}/));
ok("never restores a second copy", () => assert.match(vela, /if \(!droppedVolume \|\| cellsList\(\)\.some\(\(c\) => nativeVolumeHandles\(c\)\.length\)\) return;/));
ok("re-reads the basis before refusing addNative('volume')", () => {
  const i = vela.indexOf('addNative: (type, inputs)');
  const body = vela.slice(i, i + 700);
  assert.match(body, /if \(type === "volume"\) \{\s*syncVolume\(\);/);
  assert.match(body, /不添加成交量指标/);
});
ok("a late-mounted volume indicator is re-checked", () => assert.match(vela, /on\("indicator:added", \(\) => setTimeout\(syncVolume, 0\)\)/));
ok("every cell of a layout gets the same guard", () => {
  const i = vela.indexOf("function hookCells()");
  assert.match(vela.slice(i, i + 1400), /c\.chart\.on\("indicator:added"/);
});

console.log("\nlightweight.html");
ok("loads the module", () => assert.match(lw, /<script src="volume_basis\.js"><\/script>/));
ok("no histogram series when the feed has no volume", () => assert.match(lw, /document\.getElementById\("vol"\)\.checked && syncVolume\(\)/));
ok("the Volume checkbox is disabled with the reason, once per change", () => {
  assert.match(lw, /box\.disabled = !draw;/);
  assert.match(lw, /box\.title = draw \? "" : `无成交量数据：\$\{volInfo\.why\}`/);
  assert.match(lw, /if \(draw !== volBoxState\)/);
});
ok("live bars do not repaint the badge", () => assert.match(lw, /TradeXVolumeBasis\.report\(sym, bars, srcOf\(sym\)\);   \/\/ repaints the badge only when the basis changes/));

console.log("\nklinechart.html");
ok("loads the module", () => assert.match(kl, /<script src="volume_basis\.js"><\/script>/));
ok("adds / removes the VOL pane on the underlying chart", () => {
  assert.match(kl, /api\.createIndicator\("VOL", false, \{ id: "vol_pane" \}\)/);
  assert.match(kl, /api\.removeIndicator\(pane\.getId\(\), "VOL"\)/);
});
ok("only when the basis class changes", () => assert.match(kl, /if \(draw !== volDraw\) \{ volDraw = draw; setVolPane\(draw\); \}/));

console.log("\nhub.html (the shell)");
ok("has the badge slot in the status bar", () => assert.match(hub, /<span id="volBasis" hidden><\/span>/));
ok("the badge is styled as its own slot, never over the chart", () => {
  assert.match(hub, /#volBasis \{ flex:none; border:1px solid var\(--line\)/);
  assert.match(hub, /#volBasis\[hidden\] \{ display:none \}/);
});
ok("repaints from the event, and only when a field changed", () => {
  const i = hub.indexOf('e.data.evt === "volbasis"');
  const body = hub.slice(i, i + 600);
  assert.match(body, /if \(b\.textContent !== e\.data\.text\) b\.textContent = e\.data\.text;/);
  assert.match(body, /if \(b\.title !== e\.data\.title\) b\.title = e\.data\.title \|\| "";/);
  assert.match(body, /if \(b\.dataset\.tone !== e\.data\.tone\) b\.dataset\.tone = e\.data\.tone \|\| "off";/);
});
ok("no requestAnimationFrame / interval touches the badge", () => {
  const i = hub.indexOf('e.data.evt === "volbasis"');
  const before = hub.slice(Math.max(0, i - 400), i);
  assert.ok(!/requestAnimationFrame|setInterval/.test(before), "the badge handler must not be driven by a loop");
});
ok("a fresh engine page hides the old badge until it reports", () => {
  const i = hub.indexOf("function loadEngine()");
  assert.match(hub.slice(i, i + 900), /const vb = \$\("volBasis"\); if \(vb\) vb\.hidden = true;/);
});

console.log(`\nall volume_wiring checks passed (${pass})`);
