// The retry delay for a dropped data socket (hub/lab.js): 0.5 s, 1, 2, 4, 8, 16, then every 30 s, never 0 or NaN.
// A zero/NaN delay would turn a dead server into a reconnect storm.
//   node hub/tests/reconnect.mjs
import fs from "node:fs";

const js = fs.readFileSync(new URL("../../hub/lab.js", import.meta.url), "utf8");
const m = js.match(/window\.labBackoff = [^\n]+/);
if (!m) throw new Error("labBackoff not found in lab.js");
const backoff = new Function("const window = {};\n" + m[0] + "\nreturn window.labBackoff;")();

const fails = [];
const ok = (name, cond, detail = "") => { if (!cond) fails.push(`${name}${detail ? "  [" + detail + "]" : ""}`); };

const seq = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(backoff);
ok("first retry is half a second", seq[0] === 500, String(seq[0]));
ok("then it doubles", seq[1] === 1000 && seq[2] === 2000 && seq[3] === 4000, seq.slice(0, 4).join(","));
ok("it caps at 30 s", seq.every((v) => v <= 30000) && seq[7] === 30000 && seq[8] === 30000, seq.join(","));
ok("never zero or NaN", seq.every((v) => Number.isFinite(v) && v > 0), seq.join(","));
ok("a missing attempt counts as the first", backoff(0) === 500 && backoff() === 500 && backoff(null) === 500,
  `${backoff(0)},${backoff()},${backoff(null)}`);
ok("it is monotonic", seq.every((v, i) => i === 0 || v >= seq[i - 1]), seq.join(","));

console.log(`${fails.length ? "FAIL " + fails.length : "PASS"}  reconnect backoff`);
if (fails.length) { fails.forEach((f) => console.log("  x " + f)); process.exit(1); }
