// Guard: the versions listed in THIRD_PARTY_NOTICES.md must equal what actually ships.
// A stale table (Vela 0.9.3 while the bundle carries 0.10.19) and a missing row (vela-ui)
// must both fail. Components are matched by name, never by row number.
//   node hub/tests/third_party_versions.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = new URL("../../", import.meta.url);
const readText = (p) => fs.readFileSync(new URL(p, root), "utf8");
const readJson = (p) => JSON.parse(readText(p));
const exists = (p) => fs.existsSync(new URL(p, root));

const DOC = "THIRD_PARTY_NOTICES.md";
const NAMES = {
  vela: "Vela",
  "vela-ui": "Vela UI",
  "vela-pinets": "Vela-pinets",
  pinets: "PineTS",
  "lightweight-charts": "Lightweight Charts",
  "lightweight-charts-drawing": "lightweight-charts-drawing",
  klinecharts: "KLineChart",
  "klinecharts-pro": "KLineChart Pro",
};
// Same shape as the real table, so the self-proof exercises the real parser.
const LABELS = {
  vela: "Vela (`@luxalgo/vela`)",
  "vela-ui": "Vela UI (`@luxalgo/vela-ui`)",
  "vela-pinets": "Vela-pinets (`@luxalgo/vela-pinets`)",
  pinets: "PineTS (`pinets`)",
  "lightweight-charts": "Lightweight Charts",
  "lightweight-charts-drawing": "lightweight-charts-drawing",
  klinecharts: "KLineChart",
  "klinecharts-pro": "KLineChart Pro (`@klinecharts/pro`)",
};

// A component label may carry a package name in backticks, a prose name, or both.
const RULES = [
  [/@luxalgo\/vela-ui|vela ui/i, "vela-ui"],
  [/@luxalgo\/vela-pinets|vela-pinets/i, "vela-pinets"],
  [/@luxalgo\/vela\b/i, "vela"],
  [/@klinecharts\/pro|klinechart pro/i, "klinecharts-pro"],
  [/lightweight-charts-drawing/i, "lightweight-charts-drawing"],
  [/klinechart/i, "klinecharts"],
  [/pinets/i, "pinets"],
  [/lightweight charts|lightweight-charts/i, "lightweight-charts"],
];
const identify = (name) => (RULES.find(([re]) => re.test(name)) || [])[1] ?? null;

function parseTable(text) {
  const rows = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line.split("|");
    if (cells.length < 3) continue;
    const name = cells[1].trim();
    const version = cells[2].trim().replace(/`/g, "").replace(/^v/i, "");
    if (!/^\d+\.\d+\.\d+$/.test(version)) continue; // header and |---| rows
    const key = identify(name);
    if (key) rows.set(key, version);
  }
  return rows;
}

// Same comparison the test itself uses, so the self-proof exercises real logic.
function audit(text, expected) {
  const rows = parseTable(text);
  const problems = [];
  for (const [key, [want]] of expected) {
    if (!rows.has(key)) problems.push(`${NAMES[key]}: row missing (want ${want})`);
    else if (rows.get(key) !== want) problems.push(`${NAMES[key]}: want ${want}, doc says ${rows.get(key)}`);
  }
  return problems;
}

function withCell(text, key, cell) {
  const lines = text.split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim().startsWith("|") && identify((l.split("|")[1] || "").trim()) === key);
  if (i < 0) return null;
  const cells = lines[i].split("|");
  cells[2] = ` ${cell} `;
  lines[i] = cells.join("|");
  return lines.join("\n");
}

function withoutRow(text, key) {
  const lines = text.split(/\r?\n/);
  const kept = lines.filter((l) => !(l.trim().startsWith("|") && identify((l.split("|")[1] || "").trim()) === key));
  return kept.length === lines.length ? null : kept.join("\n");
}

function fixture(versions) {
  const row = (key) => `| ${LABELS[key]} | ${versions[key] ?? "0.0.1"} | X | x | x |`;
  return ["| Component | Version | Licence | Where | Project |", "|---|---|---|---|---|",
    ...Object.keys(NAMES).map(row)].join("\n");
}

const bannerVersion = (file) => (readText(file).slice(0, 2048).match(/\bv(\d+\.\d+\.\d+)\b/) || [])[1] ?? null;

const docText = fs.readFileSync(process.argv[2] ? pathToFileURL(path.resolve(process.argv[2])) : new URL(DOC, root), "utf8");
const baseline = readJson("build/engine-baseline.json").versions;
const lock = readJson("build/package-lock.json").packages;
const lockVersion = (p) => lock[p]?.version ?? null;
const velaPinetsPkg = readJson("engine/vela-pinets/package.json").version;
const pinetsPkg = readJson("engine/pinets/package.json").version;
const klineBanner = bannerVersion("hub/vendor/klinecharts.min.js");
const lwcBanner = bannerVersion("hub/vendor/lightweight-charts.standalone.production.js");
const rows = parseTable(docText);

const expected = new Map([
  ["vela", [baseline.vela, "build/engine-baseline.json"]],
  ["vela-pinets", [velaPinetsPkg, "engine/vela-pinets/package.json"]],
  ["pinets", [pinetsPkg, "engine/pinets/package.json"]],
  ["lightweight-charts", [lwcBanner, "hub/vendor/lightweight-charts banner"]],
  ["lightweight-charts-drawing", [lockVersion("node_modules/lightweight-charts-drawing"), "build/package-lock.json"]],
  ["klinecharts", [klineBanner, "hub/vendor/klinecharts.min.js banner"]],
  ["klinecharts-pro", [lockVersion("node_modules/@klinecharts/pro"), "build/package-lock.json"]],
]);

let checks = 0;
const fails = [];
const okLine = (msg) => { checks++; console.log("  ok   " + msg); };
const badLine = (msg) => { checks++; console.log("  FAIL " + msg); fails.push(msg); };
const eq = (label, want, got) => {
  if (want && got === want) okLine(`${label} ${got}`);
  else badLine(`${label}  [want ${want ?? "missing"}, got ${got ?? "missing"}]`);
};

const velaUiPkg = "build/node_modules/@luxalgo/vela-ui/package.json";
if (exists(velaUiPkg)) expected.set("vela-ui", [readJson(velaUiPkg).version, velaUiPkg]);
else console.log(`  SKIP vela-ui version (${velaUiPkg} not installed)`);

console.log(`third-party versions: ${process.argv[2] ?? DOC} vs the shipped packages`);

// (a) every documented version equals its authoritative source.
for (const [key, [want, source]] of expected) eq(`${NAMES[key]} version (${source})`, want, rows.get(key));

// (b) all eight components are listed, even when a package is not installed here.
for (const key of Object.keys(NAMES)) {
  if (rows.has(key)) okLine(`listed ${NAMES[key]}`);
  else badLine(`listed ${NAMES[key]}  [row missing]`);
}

// Sources that overlap must agree with each other.
eq("sources agree: package-lock vela == engine-baseline vela", baseline.vela, lockVersion("node_modules/@luxalgo/vela"));
eq("sources agree: engine-baseline velaPinets == engine/vela-pinets", baseline.velaPinets, velaPinetsPkg);
eq("sources agree: engine-baseline pinets == engine/pinets", baseline.pinets, pinetsPkg);
eq("sources agree: package-lock lightweight-charts == vendor banner", lockVersion("node_modules/lightweight-charts"), lwcBanner);
eq("sources agree: package-lock klinecharts == vendor banner", lockVersion("node_modules/klinecharts"), klineBanner);

// Self-proof on a synthetic table, independent of the real doc's state.
const shipped = Object.fromEntries([...expected].map(([key, [version]]) => [key, version]));
const good = fixture(shipped);
const clean = audit(good, expected);
if (clean.length === 0) okLine("guard fixture: a correct table passes the audit");
else badLine(`guard fixture: a correct table was rejected  [${clean.join("; ")}]`);

const tampered = withCell(good, "vela", "0.0.0");
const caught = tampered && audit(tampered, expected).some((p) => p.startsWith("Vela:") && p.includes("0.0.0"));
if (caught) okLine("guard bites: a wrong Vela 0.0.0 is detected");
else badLine("guard bites: a wrong Vela 0.0.0 went unnoticed");

const dropped = withoutRow(good, "vela");
const caughtMissing = dropped && audit(dropped, expected).some((p) => p.startsWith("Vela:") && p.includes("missing"));
if (caughtMissing) okLine("guard bites: a dropped Vela row is detected");
else badLine("guard bites: a dropped Vela row went unnoticed");

console.log(fails.length ? `FAIL ${fails.length} of ${checks} checks` : `PASS ${checks} checks`);
if (fails.length) process.exit(1);
