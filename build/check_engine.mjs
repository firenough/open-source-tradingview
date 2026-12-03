import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const build = path.join(root, "build");
const hub = path.join(root, "hub");
const read = (p) => fs.readFileSync(p, "utf8");

function pkgVersion(name) {
  try { return JSON.parse(read(path.join(build, "node_modules", name, "package.json"))).version; }
  catch { return null; }
}

async function prepare(file, importResolver) {
  const src = read(file);
  const started = Date.now();
  const engine = new PineEngine({ importResolver });
  try {
    const r = await engine.prepare(src, `baseline:${path.basename(file)}`);
    return {
      ok: true,
      ms: Date.now() - started,
      title: r.meta?.title ?? null,
      overlay: r.meta?.overlay ?? null,
      inputs: (r.inputs || []).length,
      props: (r.props || []).length,
      codeLength: (r.code || "").length,
      token: !!r.token,
    };
  } catch (e) {
    return { ok: false, ms: Date.now() - started, error: String(e?.message || e).slice(0, 300) };
  }
}

const { PineEngine } = require(path.join(build, "node_modules/@luxalgo/vela-pinets/dist/index.cjs"));

const bundleHash = (() => {
  const p = path.join(hub, "vela.bundle.js");
  if (!fs.existsSync(p)) return null;
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
})();

const fixtureDir = path.join(build, "fixtures");
const librarySource = read(path.join(hub, "pine-libraries/fstarcapital/AssetCorrelationUtils/13.pine"));
const resolver = async (importPath) => importPath === "fstarcapital/AssetCorrelationUtils/13" ? librarySource : null;
const importFixture = path.join(fixtureDir, "baseline-import.pine");
fs.writeFileSync(importFixture, [
  "//@version=6",
  "import fstarcapital/AssetCorrelationUtils/13 as ACL",
  'indicator("P0 import baseline")',
  "plot(close)",
  "",
].join("\n"));

const snapshot = {
  at: new Date().toISOString(),
  node: process.version,
  versions: {
    vela: pkgVersion("@luxalgo/vela"),
    velaPinets: pkgVersion("@luxalgo/vela-pinets"),
    pinets: pkgVersion("pinets"),
  },
  bundleSha256: bundleHash,
  checks: {
    indicator: await prepare(path.join(fixtureDir, "baseline-indicator.pine")),
    strategy: await prepare(path.join(fixtureDir, "baseline-strategy.pine")),
    libraryImport: await prepare(importFixture, resolver),
  },
};

const baselinePath = path.join(build, "engine-baseline.json");
const args = process.argv.slice(2);
const previous = fs.existsSync(baselinePath) ? JSON.parse(read(baselinePath)) : null;
// The P0 rebuild switches npm versions to local `file:` forks; esbuild then embeds different module paths,
// so the bundle hash changes even when behaviour is identical. Keep the pre-fork hash for traceability.
if (previous?.bundleSha256BeforeFork) snapshot.bundleSha256BeforeFork = previous.bundleSha256BeforeFork;
else if (previous?.bundleSha256 && previous.bundleSha256 !== bundleHash) snapshot.bundleSha256BeforeFork = previous.bundleSha256;
if (args.includes("--write")) {
  fs.writeFileSync(baselinePath, JSON.stringify(snapshot, null, 2) + "\n");
  console.log(`baseline written: ${baselinePath}`);
  console.log(JSON.stringify(snapshot, null, 2));
} else if (args.includes("--compare")) {
  if (!fs.existsSync(baselinePath)) { console.error("no baseline; run with --write first"); process.exit(2); }
  const base = JSON.parse(read(baselinePath));
  const diffs = [];
  for (const k of ["indicator", "strategy", "libraryImport"]) {
    const a = { ...(base.checks[k] || {}) }, b = { ...(snapshot.checks[k] || {}) };
    delete a.ms; delete b.ms;
    if (JSON.stringify(a) !== JSON.stringify(b)) diffs.push({ check: k, baseline: a, current: b });
  }
  for (const k of Object.keys(snapshot.versions)) {
    if (snapshot.versions[k] !== base.versions?.[k]) diffs.push({ version: k, baseline: base.versions?.[k], current: snapshot.versions[k] });
  }
  console.log(JSON.stringify({ ok: diffs.length === 0, bundleSha256: { baseline: base.bundleSha256, current: snapshot.bundleSha256 }, diffs }, null, 2));
  process.exit(diffs.length ? 1 : 0);
} else {
  console.log(JSON.stringify(snapshot, null, 2));
}
