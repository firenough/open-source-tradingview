"""S6 forward log: POST /api/screening/log (hub/server.py + hub/screen/forward.py) and T+N evaluation.

Offline: no network, no Node. Uses a throwaway TRADEX_DATA folder and an in-process HTTP server on a spare
port. Covers:
  * sample records (S0 forward_log_sample.json, S4 runner payload sample) validate against
    forward-log.schema.json; the validator rejects the negative mutations;
  * POST /api/screening/log: append run+trigger records, runId idempotency (same body -> 200 duplicate,
    same runId + different content -> 409), concurrent duplicates and concurrent distinct runs, oversize
    413, bad JSON/NaN 400, wrong content type 415, bad Origin 403, GET 404, log file not served;
  * strict payload validation: every required key of runRecord/triggerRecord, unexpected keys, enum/type/
    range errors, cross-record consistency (counts, targetBars length, denominator, triggerId, condition
    and barsHash linkage), zero-target run and main_continuous fallback run accepted;
  * T+N evaluator: T+1/T+5/T+10 ready (returnPct rounded to 9 decimals, evaluatedAt = bar time), pending vs
    unavailable (expired month contract vs live/main-continuous), invalid trigger price, forming-bar
    exclusion (M15 close time, H4 bucket end, D1 16:00 settlement), monotonic ready outcome, duplicate
    evaluation is a no-op, W1/MO1 folding from stored D1 bars, bars.db absence is pending not an error;
  * closed_reason parity with S1 hub/server.py over all 34 frozen closed_cases fixtures;
  * stats: completed-sample denominator = ready only; pending/unavailable excluded; byContractType groups;
  * CLI: --json, --no-update, default text, corrupt log exit 1.

Run: .venv/Scripts/python.exe hub/tests/screening_forward.py
"""
import copy
import functools
import http.client
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
ROOT = os.path.dirname(HUB)
os.environ["TRADEX_DATA"] = tempfile.mkdtemp(prefix="tradex-screening-forward-")
sys.path.insert(0, HUB)

import server as SV          # noqa: E402  (import only: main() starts the threads, not the module)

FWD = SV.screen_forward
SCHEMA_VERSION = FWD.SCHEMA_VERSION
SCHEMA = json.load(open(os.path.join(ROOT, "docs", "screening", "forward-log.schema.json"), encoding="utf-8"))
SAMPLE = json.load(open(os.path.join(ROOT, "docs", "screening", "fixtures", "runner_forward_log_payload_sample.json"),
                        encoding="utf-8"))
S0_SAMPLE = json.load(open(os.path.join(ROOT, "docs", "screening", "fixtures", "forward_log_sample.json"), encoding="utf-8"))
CLOSED_CASES = json.load(open(os.path.join(ROOT, "docs", "screening", "fixtures", "closed_cases.json"), encoding="utf-8"))

ROOT_DIR = os.environ["TRADEX_DATA"]
T0 = 1797831900000                 # sample matchedBar time (ms), aligned to M15
TZ8 = timezone(timedelta(hours=8))
HASH_A = "a" * 64
HASH_B = "b" * 64
BASE_COND = {"field": "script:breaker-fvg#SIG_UNI_FORM", "op": "is_true", "within": 5}

fails = []
checks = [0]


def ok(name, cond, detail=""):
    checks[0] += 1
    if not cond:
        fails.append(f"{name}  [{detail}]")


# ---- minimal JSON Schema (draft 2020-12 subset) validator, enough for forward-log.schema.json ------------
def _is_type(v, t):
    if t == "object":
        return isinstance(v, dict)
    if t == "array":
        return isinstance(v, list)
    if t == "string":
        return isinstance(v, str)
    if t == "boolean":
        return isinstance(v, bool)
    if t == "null":
        return v is None
    if t == "integer":
        return isinstance(v, int) and not isinstance(v, bool)
    if t == "number":
        return isinstance(v, (int, float)) and not isinstance(v, bool)
    return False


def validate(schema, value, path="$"):
    errs = []
    if schema is True or schema == {}:
        return errs
    if schema is False:
        return [f"{path}: schema false"]
    if "$ref" in schema:
        node = SCHEMA
        for part in schema["$ref"][2:].split("/"):
            node = node[part]
        errs += validate(node, value, path)
    t = schema.get("type")
    if t is not None:
        ts = t if isinstance(t, list) else [t]
        if not any(_is_type(value, x) for x in ts):
            return errs + [f"{path}: type {type(value).__name__} not in {ts}"]
    if "const" in schema and value != schema["const"]:
        errs.append(f"{path}: const {schema['const']!r} != {value!r}")
    if "enum" in schema and value not in schema["enum"]:
        errs.append(f"{path}: {value!r} not in enum")
    if isinstance(value, str):
        if "minLength" in schema and len(value) < schema["minLength"]:
            errs.append(f"{path}: minLength")
        if "pattern" in schema and not re.search(schema["pattern"], value):
            errs.append(f"{path}: pattern")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]:
            errs.append(f"{path}: minimum")
        if "maximum" in schema and value > schema["maximum"]:
            errs.append(f"{path}: maximum")
    if isinstance(value, dict):
        for r in schema.get("required", []):
            if r not in value:
                errs.append(f"{path}: missing required {r}")
        props = schema.get("properties", {})
        for k, v in value.items():
            if k in props:
                errs += validate(props[k], v, f"{path}.{k}")
            else:
                ap = schema.get("additionalProperties", True)
                if ap is False:
                    errs.append(f"{path}: additional property {k}")
                elif isinstance(ap, dict):
                    errs += validate(ap, v, f"{path}.{k}")
    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            errs.append(f"{path}: minItems")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            errs.append(f"{path}: maxItems")
        if schema.get("uniqueItems") and len(value) != len({json.dumps(x, sort_keys=True) for x in value}):
            errs.append(f"{path}: uniqueItems")
        if "items" in schema:
            for i, v in enumerate(value):
                errs += validate(schema["items"], v, f"{path}[{i}]")
    for key in ("oneOf", "anyOf"):
        if key in schema:
            branches = [validate(sub, value, path) for sub in schema[key]]
            if key == "oneOf":
                good = sum(1 for b in branches if not b) == 1
            else:
                good = any(not b for b in branches)
            if not good:
                errs.append(f"{path}: {key} failed")
    return errs


# ---- HTTP / log helpers -----------------------------------------------------------------------------------
SRV = SV.HubHTTPServer(("127.0.0.1", 0), functools.partial(SV.LabHandler, directory=SV.HERE))
PORT = SRV.server_address[1]
threading.Thread(target=SRV.serve_forever, daemon=True).start()


def new_data(name):
    d = os.path.join(ROOT_DIR, name)
    os.makedirs(d, exist_ok=True)
    os.environ["TRADEX_DATA"] = d
    return d


def http_req(method, path, body=None, headers=None, host=None):
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=30)
    hdrs = {"Host": host or ("127.0.0.1:%d" % PORT)}
    if headers:
        hdrs.update(headers)
    if isinstance(body, (dict, list)):
        body = json.dumps(body, ensure_ascii=False).encode("utf-8")
    conn.request(method, path, body=body, headers=hdrs)
    r = conn.getresponse()
    data = r.read()
    status, ctype = r.status, r.getheader("Content-Type")
    conn.close()
    try:
        parsed = json.loads(data.decode("utf-8")) if data else None
    except Exception:
        parsed = data.decode("utf-8", "replace")
    return status, parsed, ctype


def post_log(doc):
    body = doc if isinstance(doc, (bytes, bytearray)) else json.dumps(doc, ensure_ascii=False).encode("utf-8")
    return http_req("POST", "/api/screening/log", body=body, headers={"Content-Type": "application/json"})


def log_lines(data_dir):
    p = os.path.join(data_dir, "screening_log.jsonl")
    if not os.path.exists(p):
        return []
    return [json.loads(x) for x in open(p, encoding="utf-8").read().splitlines() if x.strip()]


def log_line_count(data_dir):
    p = os.path.join(data_dir, "screening_log.jsonl")
    return len(open(p, encoding="utf-8").read().splitlines()) if os.path.exists(p) else 0


def build_envelope(run_id, symbols, triggers=(), timeframe="M15", contract_type="listed_month", fallback=None,
                   conditions=None, counts=None, target_bars=None, denominator=None, exchanges=None,
                   script_configs=None, lookback=30, data_cutoff=None, started_at=None, ended_at=None):
    """Minimal valid envelope; symbols = [(symbol, barsHash|null)], triggers = [dict(...)]."""
    conditions = conditions if conditions is not None else [dict(BASE_COND)]
    symbols = list(symbols)
    hmap = {s: h for s, h in symbols}
    tbs = target_bars if target_bars is not None else [
        {"symbol": s, "barsCount": 30, "firstBarTime": T0 - 29 * 900000, "lastBarTime": T0, "barsHash": h}
        for s, h in symbols
    ]
    ct = counts if counts is not None else {"total": len(tbs), "processed": len(tbs), "succeeded": len(tbs),
                                             "skipped": 0, "failed": 0}
    trigs = []
    for t in triggers:
        field = t.get("field", conditions[0]["field"])
        cond = t.get("condition", dict(conditions[0]))
        mt = t["matched_time_ms"]
        et = t.get("eval_time_ms", mt + 900000)
        trigs.append({
            "schemaVersion": SCHEMA_VERSION, "kind": "trigger",
            "triggerId": "%s:%s:%s:%d" % (run_id, t["symbol"], field, mt),
            "runId": run_id, "loggedAt": t.get("loggedAt", T0),
            "symbol": t["symbol"], "code": t["code"], "exchange": t.get("exchange", "CZCE"),
            "field": field, "condition": cond,
            "matchedBar": {"time": mt, "close": t["matched_close"]},
            "evaluatedBar": {"time": et, "close": t.get("eval_close", t["matched_close"])},
            "triggerPrice": t.get("trigger_price", t["matched_close"]),
            "direction": t.get("direction", "unknown"),
            "directionRule": t.get("directionRule", "event_direction_not_exported_v1"),
            "barsHash": t.get("bars_hash", hmap.get(t["symbol"])),
        })
    den = denominator if denominator is not None else {
        "scanned": ct["processed"], "passed": min(len(trigs), ct["succeeded"]), "pendingOutcomes": len(trigs)}
    run = {
        "schemaVersion": SCHEMA_VERSION, "kind": "run", "runId": run_id, "loggedAt": T0,
        "source": "sina", "contractType": contract_type, "fallbackReason": fallback,
        "poolVersion": "screening-test-pool-1", "exchanges": exchanges or ["CZCE"],
        "poolActiveTotal": len(tbs), "timeframe": timeframe, "lookback": lookback,
        "conditions": conditions, "scriptConfigs": script_configs or [],
        "engineVersion": "test-engine", "dataCutoff": data_cutoff if data_cutoff is not None else T0,
        "startedAt": started_at if started_at is not None else T0 - 1000,
        "endedAt": ended_at if ended_at is not None else T0,
        "counts": ct, "targetBars": tbs, "denominator": den,
    }
    return {"schemaVersion": SCHEMA_VERSION, "runId": run_id, "records": [run] + trigs}


def add_bars(data_dir, rows):
    """rows = [(source, symbol, tf, time_sec, close)] into <data_dir>/bars.db (schema mirrors bars_store)."""
    db = os.path.join(data_dir, "bars.db")
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE IF NOT EXISTS bars (source TEXT NOT NULL, symbol TEXT NOT NULL, tf TEXT NOT NULL, "
                 "time INTEGER NOT NULL, open REAL, high REAL, low REAL, close REAL, volume REAL, "
                 "PRIMARY KEY (source, symbol, tf, time)) WITHOUT ROWID")
    conn.executemany("INSERT OR REPLACE INTO bars(source,symbol,tf,time,open,high,low,close,volume) "
                     "VALUES(?,?,?,?,?,?,?,?,?)",
                     [(src, sym, tf, int(t), c, c, c, c, 0.0) for src, sym, tf, t, c in rows])
    conn.commit()
    conn.close()


def m15(symbol, closes, source="sina", tf="M15", start_k=1, base_sec=T0 // 1000):
    return [(source, symbol, tf, base_sec + k * 900, c) for k, c in enumerate(closes, start_k)]


def outcomes_of(data_dir):
    return FWD.read_state(data_dir)["outcomes"]


def post_and_store(data_dir, envelope):
    os.environ["TRADEX_DATA"] = data_dir
    code, obj, _ct = post_log(envelope)
    ok("store fixture run %s" % envelope["runId"], code == 200 and obj.get("ok") is True, (code, obj))
    return obj


# ============================================================================================================
def section_schema_samples():
    print("[1] schema + samples")
    ok("S0 forward_log_sample has 5 records (run, trigger, 3 outcomes)", len(S0_SAMPLE) == 5)
    bad = []
    for i, rec in enumerate(S0_SAMPLE):
        errs = validate(SCHEMA, rec)
        if errs:
            bad.append((i, errs[:3]))
    ok("S0 sample records validate against forward-log.schema.json", not bad, bad)
    for i, rec in enumerate(SAMPLE["records"]):
        errs = validate(SCHEMA, rec)
        ok("runner payload sample record %d (%s) validates against the schema" % (i, rec["kind"]), not errs, errs[:3])

    run_req = SCHEMA["$defs"]["runRecord"]["required"]
    trig_req = SCHEMA["$defs"]["triggerRecord"]["required"]
    out_req = SCHEMA["$defs"]["outcomeRecord"]["required"]
    ok("schema runRecord requires 21 keys (incl. exchanges/poolActiveTotal/targetBars/denominator)",
       len(run_req) == 21 and {"exchanges", "poolActiveTotal", "targetBars", "denominator"} <= set(run_req), run_req)
    ok("schema triggerRecord requires 16 keys", len(trig_req) == 16, trig_req)
    ok("schema outcomeRecord requires 10 keys", len(out_req) == 10, out_req)
    # every schema-required run/trigger key is also enforced by forward.validate_record
    run0 = copy.deepcopy(SAMPLE["records"][0])
    trig0 = copy.deepcopy(SAMPLE["records"][1])
    for k in run_req:
        m = copy.deepcopy(run0)
        del m[k]
        errs = validate(SCHEMA, m)
        raised = False
        try:
            FWD.validate_record(m)
        except FWD.LogValidationError:
            raised = True
        ok("schema/validator both reject run without %s" % k, bool(errs) and raised, (errs[:1], raised))
    for k in trig_req:
        m = copy.deepcopy(trig0)
        del m[k]
        errs = validate(SCHEMA, m)
        raised = False
        try:
            FWD.validate_record(m)
        except FWD.LogValidationError:
            raised = True
        ok("schema/validator both reject trigger without %s" % k, bool(errs) and raised, (errs[:1], raised))
    # negative mutations caught by the schema itself
    negs = []
    m = copy.deepcopy(run0); m["schemaVersion"] = "v2"; negs.append(("wrong schemaVersion", m))
    m = copy.deepcopy(run0); m["exchanges"] = ["BAD"]; negs.append(("bad exchange", m))
    m = copy.deepcopy(run0); m["conditions"] = [dict(BASE_COND)] * 3; negs.append(("3 conditions", m))
    m = copy.deepcopy(run0); m["counts"]["total"] = -1; negs.append(("negative count", m))
    m = copy.deepcopy(trig0); del m["barsHash"]; negs.append(("trigger without barsHash", m))
    for name, bad_rec in negs:
        ok("schema rejects %s" % name, bool(validate(SCHEMA, bad_rec)), validate(SCHEMA, bad_rec)[:2])
    for name, mut in (
        ("unknown kind", lambda o: o.__setitem__("kind", "x")),
        ("bad horizon", lambda o: o.__setitem__("horizon", "T+2")),
        ("bad status", lambda o: o.__setitem__("status", "done")),
    ):
        m = copy.deepcopy(S0_SAMPLE[2]) if name != "unknown kind" else copy.deepcopy(S0_SAMPLE[0])
        mut(m)
        ok("schema rejects outcome/record %s" % name, bool(validate(SCHEMA, m)), validate(SCHEMA, m)[:2])


# ============================================================================================================
def section_http_basics():
    print("[2] POST /api/screening/log basics + HTTP guards")
    d = new_data("http-basics")
    st, obj, _ = post_log(SAMPLE)
    ok("POST sample payload -> 200 stored", st == 200 and obj == {"ok": True, "runId": "run-sample-1",
                                                                   "duplicate": False, "appended": 2, "records": 2}, (st, obj))
    ok("log file screening_log.jsonl created under TRADEX_DATA with 2 lines", log_line_count(d) == 2, log_line_count(d))
    lines = log_lines(d)
    ok("stored lines validate against the schema (run + trigger)", not any(validate(SCHEMA, r) for r in lines),
       [validate(SCHEMA, r)[:2] for r in lines])
    ok("stored lines preserve exchanges/poolActiveTotal/targetBars/denominator",
       lines[0]["exchanges"] == ["CZCE"] and lines[0]["poolActiveTotal"] == 2 and len(lines[0]["targetBars"]) == 2
       and lines[0]["denominator"] == {"scanned": 2, "passed": 1, "pendingOutcomes": 1}, lines[0].get("denominator"))
    st, obj, _ = post_log(SAMPLE)
    ok("re-POST identical payload -> 200 duplicate, nothing appended",
       st == 200 and obj == {"ok": True, "runId": "run-sample-1", "duplicate": True, "appended": 0, "records": 2}
       and log_line_count(d) == 2, (st, obj, log_line_count(d)))

    changed = copy.deepcopy(SAMPLE)
    changed["records"][1]["loggedAt"] = changed["records"][1]["loggedAt"] + 1
    st, obj, _ = post_log(changed)
    ok("same runId with different content -> 409 runid_conflict, log unchanged",
       st == 409 and obj.get("ok") is False and obj.get("error") == "runid_conflict" and log_line_count(d) == 2, (st, obj))
    ok("runId conflict leaves the original run record intact", log_lines(d)[0] == SAMPLE["records"][0])

    st, obj, _ = post_log(b"{not json")
    ok("invalid JSON body -> 400 invalid_json", st == 400 and obj.get("error") == "invalid_json", (st, obj))
    st, obj, _ = post_log(b'{"schemaVersion":"screen-forward-log-v1","runId":"x","records":[NaN]}')
    ok("NaN JSON constant -> 400 invalid_json", st == 400 and obj.get("error") == "invalid_json", (st, obj))
    st, obj, _ = http_req("POST", "/api/screening/log", body=json.dumps(make_run_only("ct-wrong")).encode(),
                          headers={"Content-Type": "text/plain"})
    ok("non-JSON content type -> 415", st == 415 and "JSON only" in str(obj.get("error", "")), (st, obj))
    st, obj, _ = http_req("POST", "/api/screening/log", body=json.dumps(make_run_only("bad-origin")).encode(),
                          headers={"Content-Type": "application/json", "Origin": "http://evil.example"})
    ok("foreign Origin -> 403 forbidden origin", st == 403 and "origin" in str(obj.get("error", "")), (st, obj))
    ok("rejected requests did not append", log_line_count(d) == 2, log_line_count(d))

    # same-origin browser (allowed) request works
    st, obj, _ = http_req("POST", "/api/screening/log", body=json.dumps(make_run_only("same-origin")).encode(),
                          headers={"Content-Type": "application/json", "Origin": "http://127.0.0.1:%d" % PORT})
    ok("same-origin browser POST -> 200", st == 200 and obj.get("duplicate") is False and log_line_count(d) == 3, (st, obj))

    # oversize body (> 1 MiB) -> 413, nothing appended
    big = b'{"schemaVersion":"x","pad":"' + b"a" * (FWD.MAX_BODY_BYTES + 10) + b'"}'
    st, obj, _ = post_log(big)
    ok("oversize body (> 1 MiB) -> 413 too large", st == 413 and obj.get("error") == "too large" and log_line_count(d) == 3,
       (st, obj, log_line_count(d)))
    ok("MAX_BODY_BYTES is 1 MiB (1048576)", FWD.MAX_BODY_BYTES == 1048576)

    # GET routes
    st, obj, _ = http_req("GET", "/api/screening/log")
    ok("GET /api/screening/log -> 404", st == 404, (st, obj))
    for path in ("/screening_log.jsonl", "/data/screening_log.jsonl"):
        st, obj, _ = http_req("GET", path)
        ok("log file is not served over HTTP (%s -> 404)" % path, st == 404, (st, obj))
    # S6 static allowlist: /screen/*.js|css are app assets, anything else in hub/screen stays private
    st, body, ctype = http_req("GET", "/screen/ui.js")
    ok("GET /screen/ui.js -> 200 javascript", st == 200 and "javascript" in str(ctype) and len(body) > 1000, (st, ctype))
    st, body, ctype = http_req("GET", "/screen/ui.css")
    ok("GET /screen/ui.css -> 200 css", st == 200 and "css" in str(ctype), (st, ctype))
    for path in ("/screen/forward.py", "/screen/../server.py", "/screen/..%2fserver.py", "/screen/sub/a.js", "/server.py"):
        st, obj, _ = http_req("GET", path)
        ok("non-asset path blocked (%s -> 404)" % path, st == 404, (st, obj))
    ok("static_allowed rejects traversal and python files",
       SV.static_allowed("/screen/ui.js") and SV.static_allowed("/screen/ui.css")
       and not SV.static_allowed("/screen/forward.py") and not SV.static_allowed("/screen/../server.py")
       and not SV.static_allowed("/screen/x/a.js") and not SV.static_allowed("/screen/a.txt"))
    # no other data file was created/modified: only the log (and transient lock, removed after the call)
    entries = sorted(os.listdir(d))
    ok("only screening_log.jsonl exists in the data dir after requests (no lock/bars/layouts left)",
       entries == ["screening_log.jsonl"], entries)


def make_run_only(run_id, **kw):
    return build_envelope(run_id, [], triggers=(), **kw)


# ============================================================================================================
def section_validation():
    print("[3] strict payload validation (400) and accepted edge payloads")
    d = new_data("validation")
    ok("fresh data dir empty", log_line_count(d) == 0)
    base = SAMPLE

    def expect_400(name, doc_or_bytes):
        before = log_line_count(d)
        st, obj, _ = post_log(doc_or_bytes)
        ok("400 %s" % name, st == 400 and isinstance(obj, dict) and obj.get("error") == "invalid_payload"
           and log_line_count(d) == before, (st, obj))

    # envelope shape
    for name, doc in (("array envelope", []), ("string envelope", "x"), ("empty object", {}),
                      ("missing schemaVersion", {"runId": "r", "records": []}),
                      ("missing runId", {"schemaVersion": SCHEMA_VERSION, "records": []}),
                      ("empty runId", {"schemaVersion": SCHEMA_VERSION, "runId": "", "records": []}),
                      ("wrong envelope schemaVersion", dict(SAMPLE, schemaVersion="v0")),
                      ("envelope extra key", dict(SAMPLE, extra=1)),
                      ("empty records", {"schemaVersion": SCHEMA_VERSION, "runId": "r", "records": []})):
        expect_400(name, doc)
    one = copy.deepcopy(base)
    one["records"] = [one["records"][1]]
    expect_400("records[0] is a trigger (run must be first)", one)
    two = copy.deepcopy(base)
    two["records"].append(copy.deepcopy(two["records"][0]))
    expect_400("second run record inrecords rejected", two)
    out = copy.deepcopy(base)
    out["runId"] = S0_SAMPLE[2]["runId"]
    out["records"] = [S0_SAMPLE[0], S0_SAMPLE[1], S0_SAMPLE[2]]
    expect_400("outcome record cannot be posted by a client", out)
    mism = copy.deepcopy(base)
    mism["runId"] = "other-run"
    expect_400("envelope.runId != run.runId", mism)
    mism = copy.deepcopy(base)
    mism["records"][1]["runId"] = "other-run"
    expect_400("trigger.runId != envelope.runId", mism)
    too_many = {"schemaVersion": SCHEMA_VERSION, "runId": "run-sample-1",
                "records": [copy.deepcopy(SAMPLE["records"][0])] + [copy.deepcopy(SAMPLE["records"][1])] * (FWD.MAX_RECORDS)}
    raised = False
    try:
        FWD.validate_envelope(too_many)
    except FWD.LogValidationError as e:
        raised = "more than" in str(e)
    ok("validate_envelope rejects more than MAX_RECORDS records", raised and FWD.MAX_RECORDS == 5000)

    # every required key of run/trigger (already covered by schema in section 1 via validate_record); here via HTTP
    run_req = SCHEMA["$defs"]["runRecord"]["required"]
    trig_req = SCHEMA["$defs"]["triggerRecord"]["required"]
    for k in run_req:
        m = copy.deepcopy(base); del m["records"][0][k]
        expect_400("run missing %s" % k, m)
    for k in trig_req:
        m = copy.deepcopy(base); del m["records"][1][k]
        expect_400("trigger missing %s" % k, m)

    # extra keys at every level
    muts = [
        ("run extra key", lambda m: m["records"][0].__setitem__("extra", 1)),
        ("trigger extra key", lambda m: m["records"][1].__setitem__("extra", 1)),
        ("condition extra key", lambda m: m["records"][0]["conditions"][0].__setitem__("extra", 1)),
        ("scriptConfig extra key", lambda m: m["records"][0].__setitem__("scriptConfigs", [
            {"scriptId": "breaker-fvg", "scriptHash": HASH_A, "parameters": {}, "parametersHash": HASH_B, "x": 1}])),
        ("counts extra key", lambda m: m["records"][0]["counts"].__setitem__("x", 1)),
        ("targetBar extra key", lambda m: m["records"][0]["targetBars"][0].__setitem__("x", 1)),
        ("denominator extra key", lambda m: m["records"][0]["denominator"].__setitem__("x", 1)),
        ("matchedBar extra key", lambda m: m["records"][1]["matchedBar"].__setitem__("x", 1)),
        ("evaluatedBar extra key", lambda m: m["records"][1]["evaluatedBar"].__setitem__("x", 1)),
        ("trigger condition extra key", lambda m: m["records"][1]["condition"].__setitem__("x", 1)),
    ]
    for name, mut in muts:
        m = copy.deepcopy(base); mut(m)
        expect_400(name, m)

    # field types / enums / ranges
    def run_mut(fn):
        m = copy.deepcopy(base); fn(m["records"][0]); return m

    def trig_mut(fn):
        m = copy.deepcopy(base); fn(m["records"][1]); return m

    cases = [
        ("source != sina", run_mut(lambda r: r.__setitem__("source", "binance"))),
        ("contractType invalid", run_mut(lambda r: r.__setitem__("contractType", "other"))),
        ("fallbackReason invalid", run_mut(lambda r: r.__setitem__("fallbackReason", "x"))),
        ("poolVersion empty", run_mut(lambda r: r.__setitem__("poolVersion", ""))),
        ("exchanges empty", run_mut(lambda r: r.__setitem__("exchanges", []))),
        ("exchanges duplicate", run_mut(lambda r: r.__setitem__("exchanges", ["CZCE", "CZCE"]))),
        ("exchanges unknown", run_mut(lambda r: r.__setitem__("exchanges", ["BAD"]))),
        ("poolActiveTotal negative", run_mut(lambda r: r.__setitem__("poolActiveTotal", -1))),
        ("poolActiveTotal float", run_mut(lambda r: r.__setitem__("poolActiveTotal", 1.5))),
        ("timeframe D2", run_mut(lambda r: r.__setitem__("timeframe", "D2"))),
        ("lookback 0", run_mut(lambda r: r.__setitem__("lookback", 0))),
        ("lookback string", run_mut(lambda r: r.__setitem__("lookback", "30"))),
        ("conditions empty", run_mut(lambda r: r.__setitem__("conditions", []))),
        ("conditions 3 items", run_mut(lambda r: r.__setitem__("conditions", [dict(BASE_COND)] * 3))),
        ("condition bad op", run_mut(lambda r: r["conditions"][0].__setitem__("op", "bad"))),
        ("condition empty field", run_mut(lambda r: r["conditions"][0].__setitem__("field", ""))),
        ("condition within 0", run_mut(lambda r: r["conditions"][0].__setitem__("within", 0))),
        ("condition within 1001", run_mut(lambda r: r["conditions"][0].__setitem__("within", 1001))),
        ("condition within float", run_mut(lambda r: r["conditions"][0].__setitem__("within", 1.5))),
        ("scriptHash short", run_mut(lambda r: r.__setitem__("scriptConfigs", [
            {"scriptId": "breaker-fvg", "scriptHash": "zz", "parameters": {}, "parametersHash": HASH_B}]))),
        ("script parameters not object", run_mut(lambda r: r.__setitem__("scriptConfigs", [
            {"scriptId": "breaker-fvg", "scriptHash": HASH_A, "parameters": [], "parametersHash": HASH_B}]))),
        ("engineVersion empty", run_mut(lambda r: r.__setitem__("engineVersion", ""))),
        ("dataCutoff negative", run_mut(lambda r: r.__setitem__("dataCutoff", -1))),
        ("loggedAt bool", run_mut(lambda r: r.__setitem__("loggedAt", True))),
        ("counts negative", run_mut(lambda r: r["counts"].__setitem__("failed", -1))),
        ("counts float", run_mut(lambda r: r["counts"].__setitem__("skipped", 0.5))),
        ("targetBars barsCount negative", run_mut(lambda r: r["targetBars"][0].__setitem__("barsCount", -1))),
        ("targetBars bad barsHash", run_mut(lambda r: r["targetBars"][0].__setitem__("barsHash", "xyz"))),
        ("targetBars negative firstBarTime", run_mut(lambda r: r["targetBars"][0].__setitem__("firstBarTime", -5))),
        ("targetBar empty symbol", run_mut(lambda r: r["targetBars"][0].__setitem__("symbol", ""))),
        ("denominator negative", run_mut(lambda r: r["denominator"].__setitem__("passed", -1))),
        ("trigger exchange invalid", trig_mut(lambda t: t.__setitem__("exchange", "BAD"))),
        ("trigger direction invalid", trig_mut(lambda t: t.__setitem__("direction", "up"))),
        ("triggerPrice string", trig_mut(lambda t: t.__setitem__("triggerPrice", "105.7"))),
        ("barsHash short", trig_mut(lambda t: t.__setitem__("barsHash", "abc"))),
        ("matchedBar time negative", trig_mut(lambda t: t["matchedBar"].__setitem__("time", -1))),
        ("matchedBar close string", trig_mut(lambda t: t["matchedBar"].__setitem__("close", "1"))),
        ("evaluatedBar missing close", trig_mut(lambda t: t["evaluatedBar"].pop("close"))),
        ("triggerId empty", trig_mut(lambda t: t.__setitem__("triggerId", ""))),
        ("loggedAt string", trig_mut(lambda t: t.__setitem__("loggedAt", "x"))),
    ]
    for name, doc in cases:
        expect_400(name, doc)

    # cross-record semantic checks
    expect_400("counts.processed != succeeded+skipped+failed",
               run_mut(lambda r: r["counts"].__setitem__("processed", 1)))
    expect_400("counts.processed > total",
               run_mut(lambda r: (r["counts"].__setitem__("total", 1), r["counts"].__setitem__("processed", 2))))
    expect_400("targetBars length != processed", run_mut(lambda r: r["targetBars"].pop()))
    expect_400("denominator.scanned != processed", run_mut(lambda r: r["denominator"].__setitem__("scanned", 1)))
    expect_400("denominator.passed > succeeded", run_mut(lambda r: r["denominator"].__setitem__("passed", 3)))
    expect_400("denominator.pendingOutcomes != trigger count",
               run_mut(lambda r: r["denominator"].__setitem__("pendingOutcomes", 0)))
    expect_400("triggerId formula mismatch",
               trig_mut(lambda t: t.__setitem__("triggerId", t["triggerId"] + "x")))
    expect_400("trigger condition not in run.conditions",
               trig_mut(lambda t: t["condition"].__setitem__("op", "eq") or t["condition"].__setitem__("value", 1)))
    expect_400("trigger field != condition.field",
               trig_mut(lambda t: t.__setitem__("field", "script:breaker-fvg#SIG_UNI_TAP")))
    expect_400("trigger symbol not in targetBars",
               trig_mut(lambda t: t.__setitem__("symbol", "SINA_ZZ9999")))
    expect_400("trigger barsHash != targetBars hash",
               trig_mut(lambda t: t.__setitem__("barsHash", HASH_B)))
    dup = copy.deepcopy(base)
    dup["records"].append(copy.deepcopy(dup["records"][1]))
    dup["records"][0]["denominator"]["pendingOutcomes"] = 2
    expect_400("duplicate triggerId in envelope", dup)
    multi = build_envelope("multi-trig", [("SINA_AP2704", HASH_A), ("SINA_MA2703", HASH_B)],
                           triggers=[
                               {"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0 - 900000, "matched_close": 105.0},
                               {"symbol": "SINA_MA2703", "code": "MA2703", "matched_time_ms": T0, "matched_close": 3000.0,
                                "exchange": "CZCE"},
                           ])
    bad = copy.deepcopy(multi)
    bad["records"][1]["condition"]["within"] = 6
    expect_400("trigger condition differs from run condition (within)", bad)
    ok("all rejected payloads left the log empty", log_line_count(d) == 0, log_line_count(d))

    # accepted edge payloads
    st, obj, _ = post_log(make_run_only("zero-target-1"))
    ok("zero-target run (counts 0, targetBars [], 1 exchange) accepted",
       st == 200 and obj.get("appended") == 1 and obj.get("records") == 1, (st, obj))
    z = log_lines(d)[-1]
    ok("zero-target run stored with exchanges kept, counts 0, denominator zeros",
       z["exchanges"] == ["CZCE"] and z["counts"] == {"total": 0, "processed": 0, "succeeded": 0, "skipped": 0, "failed": 0}
       and z["targetBars"] == [] and z["denominator"] == {"scanned": 0, "passed": 0, "pendingOutcomes": 0}
       and not validate(SCHEMA, z), (validate(SCHEMA, z)[:2], z["denominator"]))

    no_trig = build_envelope("base-passed-1", [("SINA_AP2704", HASH_A)], triggers=[],
                             conditions=[{"field": "bar.close", "op": "gt", "value": 100}],
                             counts={"total": 1, "processed": 1, "succeeded": 1, "skipped": 0, "failed": 0},
                             denominator={"scanned": 1, "passed": 1, "pendingOutcomes": 0})
    st, obj, _ = post_log(no_trig)
    ok("base-field run without triggers (passed=1, pendingOutcomes=0) accepted", st == 200 and obj.get("appended") == 1, (st, obj))
    main_run = build_envelope("main-fallback-1", [("SINA_AG0", HASH_A)],
                              triggers=[{"symbol": "SINA_AG0", "code": "AG0", "exchange": "SHFE",
                                         "matched_time_ms": T0, "matched_close": 9966.0, "bars_hash": HASH_A}],
                              contract_type="main_continuous", fallback="month_list_unavailable",
                              exchanges=["SHFE"])
    st, obj, _ = post_log(main_run)
    ok("main_continuous run with fallbackReason=month_list_unavailable accepted", st == 200, (st, obj))
    multi = build_envelope("multi-run-1", [("SINA_AP2704", HASH_A), ("SINA_MA2703", HASH_B)],
                           triggers=[
                               {"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0 - 900000, "matched_close": 105.0},
                               {"symbol": "SINA_MA2703", "code": "MA2703", "matched_time_ms": T0, "matched_close": 3000.0,
                                "exchange": "CZCE"},
                           ])
    st, obj, _ = post_log(multi)
    ok("2 triggers for 2 symbols (2 conditions boundary within=5) accepted", st == 200 and obj.get("appended") == 3, (st, obj))
    ok("all stored records validate against the schema",
       not any(validate(SCHEMA, r) for r in log_lines(d)),
       [validate(SCHEMA, r)[:2] for r in log_lines(d) if validate(SCHEMA, r)])


# ============================================================================================================
def section_idempotency_concurrency():
    print("[4] idempotency, concurrency and store errors")
    d = new_data("concurrency")
    payload = build_envelope("conc-dup", [("SINA_AP2704", HASH_A)],
                             triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0,
                                        "matched_close": 105.7}])
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    results = []
    barrier = threading.Barrier(8)

    def fire_dup():
        barrier.wait()
        results.append(post_log(body))

    threads = [threading.Thread(target=fire_dup) for _ in range(8)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    codes = [r[0] for r in results]
    nondup = [r[1] for r in results if r[0] == 200 and r[1].get("duplicate") is False]
    dups = [r[1] for r in results if r[0] == 200 and r[1].get("duplicate") is True]
    ok("8 concurrent identical POSTs: all 200, exactly 1 stored + 7 duplicates",
       codes == [200] * 8 and len(nondup) == 1 and len(dups) == 7 and log_line_count(d) == 2,
       (codes, len(nondup), len(dups), log_line_count(d)))
    ok("concurrent duplicate leaves a single valid run+trigger pair", len(FWD.read_state(d)["runs"]) == 1
       and len(FWD.read_state(d)["triggers"]) == 1 and log_line_count(d) == 2)

    d = new_data("concurrency-distinct")
    os.environ["TRADEX_DATA"] = d
    results = []
    barrier = threading.Barrier(6)

    def fire_distinct(i):
        p = build_envelope("conc-dist-%d" % i, [("SINA_AP2704", HASH_A)],
                           triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0,
                                      "matched_close": 100.0 + i}])
        b = json.dumps(p, ensure_ascii=False).encode("utf-8")
        barrier.wait()
        results.append((i, post_log(b)))

    threads = [threading.Thread(target=fire_distinct, args=(i,)) for i in range(6)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    ok("6 concurrent distinct runIds: all 200 non-duplicate, 12 lines, 6 runs",
       all(r[0] == 200 and r[1].get("duplicate") is False for _i, r in results) and log_line_count(d) == 12
       and len(FWD.read_state(d)["runs"]) == 6 and len(FWD.read_state(d)["triggers"]) == 6,
       ([r[0] for _i, r in results], log_line_count(d)))
    stored = log_lines(d)
    ok("every concurrently appended line parses and validates (no interleaving)",
       len(stored) == 12 and not any(validate(SCHEMA, r) for r in stored)
       and sorted(r["runId"] for r in stored if r["kind"] == "run") == ["conc-dist-%d" % i for i in range(6)])
    ok("lock file removed after concurrent writers", not os.path.exists(os.path.join(d, "screening_log.lock")))

    # mixed: 4 same + 3 distinct (fresh dir)
    d = new_data("concurrency-mixed")
    os.environ["TRADEX_DATA"] = d
    results = []
    barrier = threading.Barrier(7)
    same = json.dumps(build_envelope("conc-mix-same", [("SINA_AP2704", HASH_A)]), ensure_ascii=False).encode()

    def fire_mix(i):
        b = same if i < 4 else json.dumps(build_envelope("conc-mix-%d" % i, [("SINA_AP2704", HASH_A)]),
                                            ensure_ascii=False).encode()
        barrier.wait()
        results.append(post_log(b))

    threads = [threading.Thread(target=fire_mix, args=(i,)) for i in range(7)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    ok("mixed concurrent same/distinct runIds: all 200, 1 + 3 stored runs, 4 lines",
       all(r[0] == 200 for r in results) and log_line_count(d) == 4 and len(FWD.read_state(d)["runs"]) == 4
       and len(FWD.read_state(d)["triggers"]) == 0, ([r[0] for r in results], log_line_count(d)))

    # corrupt store: POST -> 500, file untouched; read raises LogStoreError
    d = new_data("corrupt")
    os.environ["TRADEX_DATA"] = d
    lp = os.path.join(d, "screening_log.jsonl")
    with open(lp, "w", encoding="utf-8", newline="\n") as f:
        f.write("{not-json}\n")
    st, obj, _ = post_log(build_envelope("after-corrupt", [("SINA_AP2704", HASH_A)]))
    ok("corrupt log -> 500 log_store_error and file untouched",
       st == 500 and obj.get("ok") is False and obj.get("error") == "log_store_error"
       and open(lp, encoding="utf-8").read() == "{not-json}\n", (st, obj))
    raised = False
    try:
        FWD.read_state(d)
    except FWD.LogStoreError:
        raised = True
    ok("read_state raises LogStoreError on a corrupt line", raised)


# ============================================================================================================
def section_tn_basics():
    print("[5] T+N ready / pending / maturity / duplicate evaluation")
    # Case A: 12 future bars -> T+1/T+5/T+10 ready
    d = new_data("tn-ready")
    os.environ["TRADEX_DATA"] = d
    closes = [100.0 + i for i in range(1, 13)]          # 101..112
    add_bars(d, m15("SINA_AP2704", [50.0], start_k=-1) + m15("SINA_AP2704", closes))
    trig = {"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0, "matched_close": 100.0}
    post_and_store(d, build_envelope("tn-ready-1", [("SINA_AP2704", HASH_A)], triggers=[trig]))
    now = T0 + 12 * 900000 + 1000
    upd = FWD.evaluate_outcomes(now_ms=now, path=d, write=True)
    ok("first evaluation appends 3 outcomes", upd["appended"] == 3 and upd["changes"] == 3 and log_line_count(d) == 5,
       (upd, log_line_count(d)))
    st = FWD.read_state(d)
    t1 = st["outcomes"][(st["triggers"][0]["triggerId"], "T+1")]
    t5 = st["outcomes"][(st["triggers"][0]["triggerId"], "T+5")]
    t10 = st["outcomes"][(st["triggers"][0]["triggerId"], "T+10")]
    ok("T+1 ready at the 1st subsequent bar with returnPct 1.0 and evaluatedAt = bar time",
       t1["status"] == "ready" and t1["bar"] == {"time": T0 + 900000, "close": 101.0} and t1["returnPct"] == 1.0
       and t1["evaluatedAt"] == T0 + 900000 and t1["reason"] is None, t1)
    ok("T+5 ready at the 5th bar (105 -> 5.0)", t5["status"] == "ready" and t5["bar"]["time"] == T0 + 5 * 900000
       and t5["bar"]["close"] == 105.0 and t5["returnPct"] == 5.0, t5)
    ok("T+10 ready at the 10th bar (110 -> 10.0)", t10["status"] == "ready" and t10["bar"]["time"] == T0 + 10 * 900000
       and t10["bar"]["close"] == 110.0 and t10["returnPct"] == 10.0, t10)
    bad = [r for r in log_lines(d) if validate(SCHEMA, r)]
    ok("all appended outcome records validate against the schema", not bad, [validate(SCHEMA, r)[:2] for r in bad])
    before = log_line_count(d)
    upd2 = FWD.evaluate_outcomes(now_ms=now, path=d, write=True)
    ok("duplicate evaluation at the same clock is a no-op", upd2["appended"] == 0 and upd2["changes"] == 0
       and log_line_count(d) == before, (upd2, log_line_count(d)))
    # an earlier clock must not downgrade an already-ready outcome
    upd3 = FWD.evaluate_outcomes(now_ms=T0 + 1000, path=d, write=True)
    st = FWD.read_state(d)
    ok("ready outcomes are final: an earlier clock does not downgrade them",
       upd3["appended"] == 0 and st["outcomes"][(st["triggers"][0]["triggerId"], "T+1")]["status"] == "ready", upd3)
    # exact rounding: (103.0001 - 100)/100*100 = 3.0001 ; repeating decimal rounds to 9 dp
    d2 = new_data("tn-rounding")
    os.environ["TRADEX_DATA"] = d2
    add_bars(d2, m15("SINA_AP2704", [106.3]))
    post_and_store(d2, build_envelope("tn-round-1", [("SINA_AP2704", HASH_A)],
                                      triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0,
                                                 "matched_close": 105.7}]))
    FWD.evaluate_outcomes(now_ms=T0 + 2 * 900000, path=d2, write=True)
    o = outcomes_of(d2)
    rec = next(iter(o.values()))
    expect = round((106.3 - 105.7) / 105.7 * 100.0, 9)
    ok("returnPct rounded to 9 decimals", rec["status"] == "ready" and rec["returnPct"] == expect
       and str(rec["returnPct"]).startswith("0.567"), (rec, expect))

    # Case B: maturity progression 3 -> 10 future bars
    d = new_data("tn-progress")
    os.environ["TRADEX_DATA"] = d
    add_bars(d, m15("SINA_AP2704", [101.0, 102.0, 103.0]))
    post_and_store(d, build_envelope("tn-prog-1", [("SINA_AP2704", HASH_A)],
                                     triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0,
                                                "matched_close": 100.0}]))
    now = T0 + 3 * 900000 + 1000
    FWD.evaluate_outcomes(now_ms=now, path=d, write=True)
    st = FWD.read_state(d)
    tid = st["triggers"][0]["triggerId"]
    ok("with 3 future bars: T+1 ready, T+5 pending, T+10 pending",
       st["outcomes"][(tid, "T+1")]["status"] == "ready" and st["outcomes"][(tid, "T+5")]["status"] == "pending"
       and st["outcomes"][(tid, "T+10")]["status"] == "pending", {k[1]: v["status"] for k, v in st["outcomes"].items()})
    pt5 = st["outcomes"][(tid, "T+5")]
    ok("pending outcome: evaluatedAt/bar/returnPct null, reason insufficient_future_closed_bars",
       pt5["evaluatedAt"] is None and pt5["bar"] is None and pt5["returnPct"] is None
       and pt5["reason"] == "insufficient_future_closed_bars", pt5)
    stats = FWD.compute_stats(now_ms=now, path=d)
    ok("stats with 3 bars: T+1 ready avg 1.0 win 1.0; T+5/T+10 pending excluded from averages (None)",
       stats["byHorizon"]["T+1"]["ready"] == 1 and stats["byHorizon"]["T+1"]["avgReturnPct"] == 1.0
       and stats["byHorizon"]["T+1"]["winRate"] == 1.0 and stats["byHorizon"]["T+5"]["pending"] == 1
       and stats["byHorizon"]["T+5"]["ready"] == 0 and stats["byHorizon"]["T+5"]["avgReturnPct"] is None
       and stats["byHorizon"]["T+5"]["winRate"] is None and stats["byHorizon"]["T+10"]["avgReturnPct"] is None,
       stats["byHorizon"])
    add_bars(d, m15("SINA_AP2704", [104.0, 105.0, 106.0, 107.0, 108.0, 109.0, 110.0], start_k=4))
    now2 = T0 + 10 * 900000 + 1000
    upd = FWD.evaluate_outcomes(now_ms=now2, path=d, write=True)
    st = FWD.read_state(d)
    ok("after 7 more bars: only T+5 and T+10 appended (T+1 untouched)",
       upd["appended"] == 2 and st["outcomes"][(tid, "T+5")]["status"] == "ready"
       and st["outcomes"][(tid, "T+5")]["returnPct"] == 5.0 and st["outcomes"][(tid, "T+10")]["returnPct"] == 10.0
       and log_line_count(d) == 2 + 3 + 2, (upd, log_line_count(d)))
    stats = FWD.compute_stats(now_ms=now2, path=d)
    ok("stats after maturity: all horizons ready, avg 1/5/10",
       stats["byHorizon"]["T+5"]["avgReturnPct"] == 5.0 and stats["byHorizon"]["T+10"]["avgReturnPct"] == 10.0
       and stats["byHorizon"]["T+10"]["completed"] == 1, stats["byHorizon"])


# ============================================================================================================
def section_tn_edges():
    print("[6] T+N edge cases: forming bars, H4/D1 boundaries, expiry, invalid price, derived W1/MO1, isolation")
    # ---- forming bar excluded at the close boundary (M15) ----
    d = new_data("tn-forming")
    os.environ["TRADEX_DATA"] = d
    add_bars(d, m15("SINA_AP2704", [101.0, 102.0, 103.0, 104.0, 105.0]))
    post_and_store(d, build_envelope("tn-forming-1", [("SINA_AP2704", HASH_A)],
                                     triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0,
                                                "matched_close": 100.0}]))
    tid = FWD.read_state(d)["triggers"][0]["triggerId"]
    FWD.evaluate_outcomes(now_ms=T0 + 5 * 900000 - 1, path=d, write=True)
    st = FWD.read_state(d)
    ok("M15 forming bar (close time after now) excluded: T+5 still pending at now=close-1ms",
       st["outcomes"][(tid, "T+1")]["status"] == "ready" and st["outcomes"][(tid, "T+5")]["status"] == "pending", 
       {k[1]: v["status"] for k, v in st["outcomes"].items()})
    FWD.evaluate_outcomes(now_ms=T0 + 5 * 900000, path=d, write=True)
    st = FWD.read_state(d)
    ok("at the exact close time the 5th bar counts: T+5 ready",
       st["outcomes"][(tid, "T+5")]["status"] == "ready" and st["outcomes"][(tid, "T+5")]["bar"]["close"] == 105.0,
       st["outcomes"][(tid, "T+5")])

    # ---- H4 bucket boundary: bar at bucket start closes 4h later ----
    d = new_data("tn-h4")
    os.environ["TRADEX_DATA"] = d
    h4_t = (1797840000000 // (4 * 3600 * 1000)) * (4 * 3600 * 1000)       # aligned H4 bucket start (ms)
    trig_t = h4_t - 4 * 3600 * 1000
    add_bars(d, [("sina", "SINA_AP2704", "H4", h4_t // 1000, 210.0)])
    post_and_store(d, build_envelope("tn-h4-1", [("SINA_AP2704", HASH_A)],
                                     triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": trig_t,
                                                "matched_close": 200.0}], timeframe="H4"))
    tid = FWD.read_state(d)["triggers"][0]["triggerId"]
    FWD.evaluate_outcomes(now_ms=h4_t + 4 * 3600 * 1000 - 1, path=d, write=True)
    ok("H4 bucket not closed 1 ms before its end: T+1 pending",
       outcomes_of(d)[(tid, "T+1")]["status"] == "pending", outcomes_of(d)[(tid, "T+1")])
    FWD.evaluate_outcomes(now_ms=h4_t + 4 * 3600 * 1000, path=d, write=True)
    ok("H4 bucket closed at bucket_start+4h: T+1 ready (210 -> 5.0%)",
       outcomes_of(d)[(tid, "T+1")]["status"] == "ready" and outcomes_of(d)[(tid, "T+1")]["returnPct"] == 5.0,
       outcomes_of(d)[(tid, "T+1")])

    # ---- D1 settlement boundary: day bar (Beijing midnight stamp) closed only at 16:00 Beijing ----
    d = new_data("tn-d1")
    os.environ["TRADEX_DATA"] = d
    day1 = int(datetime(2026, 12, 21, 0, 0, tzinfo=TZ8).timestamp() * 1000)
    day2 = int(datetime(2026, 12, 22, 0, 0, tzinfo=TZ8).timestamp() * 1000)
    add_bars(d, [("sina", "SINA_AP2704", "D1", day2 // 1000, 210.0)])
    post_and_store(d, build_envelope("tn-d1-1", [("SINA_AP2704", HASH_A)],
                                     triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": day1,
                                                "matched_close": 200.0}], timeframe="D1"))
    tid = FWD.read_state(d)["triggers"][0]["triggerId"]
    before_close = int(datetime(2026, 12, 22, 15, 59, 59, 999000, tzinfo=TZ8).timestamp() * 1000)
    at_close = int(datetime(2026, 12, 22, 16, 0, 0, tzinfo=TZ8).timestamp() * 1000)
    FWD.evaluate_outcomes(now_ms=before_close, path=d, write=True)
    ok("D1 bar is pending at 15:59:59.999 Beijing (settlement is 16:00)",
       outcomes_of(d)[(tid, "T+1")]["status"] == "pending", outcomes_of(d)[(tid, "T+1")])
    FWD.evaluate_outcomes(now_ms=at_close, path=d, write=True)
    ok("D1 bar becomes ready at 16:00:00 Beijing (T+1 = 5.0%)",
       outcomes_of(d)[(tid, "T+1")]["status"] == "ready" and outcomes_of(d)[(tid, "T+1")]["returnPct"] == 5.0
       and outcomes_of(d)[(tid, "T+1")]["bar"]["time"] == day2, outcomes_of(d)[(tid, "T+1")])

    # ---- closed_reason parity with S1 over the 34 frozen fixture cases ----
    mism = []
    for c in CLOSED_CASES["cases"]:
        for b in c["bars"]:
            t_ms = int(b["time"]) * 1000
            if FWD.closed_reason(c["tf"], t_ms, c["nowMs"]) != SV.closed_reason(c["tf"], t_ms, c["nowMs"]):
                mism.append((c["id"], b["time"]))
    ok("forward.closed_reason == server.closed_reason for every bar of all 34 frozen closed cases",
       len(CLOSED_CASES["cases"]) == 34 and not mism, mism[:5])

    # ---- expiry: month contract before/after end of delivery month ----
    d = new_data("tn-expiry")
    os.environ["TRADEX_DATA"] = d
    trig = {"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0, "matched_close": 100.0}
    post_and_store(d, build_envelope("tn-exp-1", [("SINA_AP2704", HASH_A)], triggers=[trig]))
    tid = FWD.read_state(d)["triggers"][0]["triggerId"]
    apr_end = int(datetime(2027, 5, 1, 0, 0, tzinfo=TZ8).timestamp() * 1000)      # AP2704 delivery month ends 2027-04
    FWD.evaluate_outcomes(now_ms=apr_end - 1, path=d, write=True)
    st = FWD.read_state(d)
    ok("month contract before delivery-month end with no future bars: all pending",
       all(st["outcomes"][(tid, h)]["status"] == "pending" for h in FWD.HORIZON_IDS),
       {h: st["outcomes"][(tid, h)]["status"] for h in FWD.HORIZON_IDS})
    FWD.evaluate_outcomes(now_ms=apr_end, path=d, write=True)
    st = FWD.read_state(d)
    ok("month contract after delivery-month end with no future bars: all unavailable contract_expired_before_horizon",
       all(st["outcomes"][(tid, h)]["status"] == "unavailable"
           and st["outcomes"][(tid, h)]["reason"] == "contract_expired_before_horizon"
           and st["outcomes"][(tid, h)]["returnPct"] is None and st["outcomes"][(tid, h)]["evaluatedAt"] is None
           for h in FWD.HORIZON_IDS), {h: st["outcomes"][(tid, h)] for h in FWD.HORIZON_IDS})
    stats = FWD.compute_stats(now_ms=apr_end, path=d)
    g = stats["byHorizon"]["T+1"]
    ok("expired samples are unavailable: completed=0, avg None, winRate None, never 0",
       g["unavailable"] == 1 and g["ready"] == 0 and g["completed"] == 0 and g["avgReturnPct"] is None
       and g["winRate"] is None and g["unavailableReasons"].get("contract_expired_before_horizon") == 1, g)

    # partial: T+1 has its bar (ready) even after expiry; longer horizons unavailable
    d = new_data("tn-expiry-partial")
    os.environ["TRADEX_DATA"] = d
    add_bars(d, m15("SINA_AP2704", [110.0]))
    post_and_store(d, build_envelope("tn-exp-part-1", [("SINA_AP2704", HASH_A)], triggers=[trig]))
    tid = FWD.read_state(d)["triggers"][0]["triggerId"]
    FWD.evaluate_outcomes(now_ms=apr_end + 1000, path=d, write=True)
    st = FWD.read_state(d)
    ok("expired contract with 1 closed future bar: T+1 ready (10.0%), T+5/T+10 unavailable",
       st["outcomes"][(tid, "T+1")]["status"] == "ready" and st["outcomes"][(tid, "T+1")]["returnPct"] == 10.0
       and st["outcomes"][(tid, "T+5")]["status"] == "unavailable" and st["outcomes"][(tid, "T+10")]["status"] == "unavailable",
       {h: st["outcomes"][(tid, h)]["status"] for h in FWD.HORIZON_IDS})

    # main continuous symbol has no delivery month: never unavailable by expiry
    d = new_data("tn-maincont")
    os.environ["TRADEX_DATA"] = d
    post_and_store(d, build_envelope("tn-mc-1", [("SINA_AG0", HASH_A)],
                                     triggers=[{"symbol": "SINA_AG0", "code": "AG0", "exchange": "SHFE",
                                                "matched_time_ms": T0, "matched_close": 9000.0}],
                                     contract_type="main_continuous", fallback="month_list_unavailable"))
    tid = FWD.read_state(d)["triggers"][0]["triggerId"]
    FWD.evaluate_outcomes(now_ms=int(datetime(2030, 1, 1, tzinfo=TZ8).timestamp() * 1000), path=d, write=True)
    ok("main-continuous code AG0 is never expiry-unavailable (stays pending without bars)",
       all(outcomes_of(d)[(tid, h)]["status"] == "pending" and outcomes_of(d)[(tid, h)]["reason"] == "insufficient_future_closed_bars"
           for h in FWD.HORIZON_IDS), {h: outcomes_of(d)[(tid, h)] for h in FWD.HORIZON_IDS})

    # invalid trigger price -> unavailable even when bars exist
    d = new_data("tn-badprice")
    os.environ["TRADEX_DATA"] = d
    add_bars(d, m15("SINA_AP2704", [101.0] * 12))
    post_and_store(d, build_envelope("tn-badp-1", [("SINA_AP2704", HASH_A)],
                                     triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0,
                                                "matched_close": 100.0, "trigger_price": 0}]))
    tid = FWD.read_state(d)["triggers"][0]["triggerId"]
    FWD.evaluate_outcomes(now_ms=T0 + 13 * 900000, path=d, write=True)
    ok("triggerPrice 0 -> unavailable invalid_trigger_price (never divided by zero / never 0%)",
       all(outcomes_of(d)[(tid, h)]["status"] == "unavailable"
           and outcomes_of(d)[(tid, h)]["reason"] == "invalid_trigger_price" for h in FWD.HORIZON_IDS),
       {h: outcomes_of(d)[(tid, h)] for h in FWD.HORIZON_IDS})

    # ---- W1/MO1 folded from stored D1 bars ----
    d = new_data("tn-derived")
    os.environ["TRADEX_DATA"] = d
    # D1 rows from Mon 2026-11-02 through Fri 2026-12-18 (7 trading weeks, 34 weekdays), then 2026-12-21..25
    day = datetime(2026, 11, 2, 0, 0, tzinfo=TZ8)
    rows = []
    price = 100.0
    while day <= datetime(2026, 12, 25, 0, 0, tzinfo=TZ8):
        if day.weekday() < 5:
            rows.append(("sina", "SINA_AP2704", "D1", int(day.timestamp()), price))
            price += 1.0
        day += timedelta(days=1)
    add_bars(d, rows)
    # trigger at the first week's Monday (W1 bar time 2026-11-02) with 7 completed weeks after it
    trig_w = int(datetime(2026, 11, 2, 0, 0, tzinfo=TZ8).timestamp() * 1000)
    post_and_store(d, build_envelope("tn-w1-1", [("SINA_AP2704", HASH_A)],
                                     triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": trig_w,
                                                "matched_close": 100.0}], timeframe="W1"))
    # after 2026-12-25 (Fri) close, the week of 2026-12-21 is not closed until Mon 2026-12-28 00:00 Beijing
    after_close = int(datetime(2026, 12, 26, 12, 0, tzinfo=TZ8).timestamp() * 1000)
    before_next = int(datetime(2026, 12, 27, 23, 59, tzinfo=TZ8).timestamp() * 1000)
    FWD.evaluate_outcomes(now_ms=before_next, path=d, write=True)
    st = FWD.read_state(d)
    tid = st["triggers"][0]["triggerId"]
    # weeks starting 11-09, 11-16, 11-23, 11-30, 12-07, 12-14 are closed (6); 12-21 week closes 12-28
    ok("W1: 6 closed weekly bars from D1 -> T+5 ready, T+10 pending (current week not closed)",
       st["outcomes"][(tid, "T+5")]["status"] == "ready" and st["outcomes"][(tid, "T+10")]["status"] == "pending"
       and st["outcomes"][(tid, "T+1")]["status"] == "ready", {h: st["outcomes"][(tid, h)] for h in FWD.HORIZON_IDS})
    next_mon = int(datetime(2026, 12, 28, 0, 0, tzinfo=TZ8).timestamp() * 1000)
    FWD.evaluate_outcomes(now_ms=next_mon, path=d, write=True)
    st = FWD.read_state(d)
    ok("W1: once the week closes (Mon 00:00) the 7th weekly bar exists but T+10 still pending",
       st["outcomes"][(tid, "T+10")]["status"] == "pending" and st["outcomes"][(tid, "T+5")]["status"] == "ready",
       st["outcomes"][(tid, "T+10")])
    # MO1: month bars from 2026-08..2026-12 -> bar at 2026-08-03 (first trading day of Aug) closes 2026-09-01
    d = new_data("tn-month")
    os.environ["TRADEX_DATA"] = d
    day = datetime(2026, 8, 3, 0, 0, tzinfo=TZ8)
    rows = []
    price = 200.0
    while day <= datetime(2026, 12, 24, 0, 0, tzinfo=TZ8):
        if day.weekday() < 5:
            rows.append(("sina", "SINA_AP2704", "D1", int(day.timestamp()), price))
            price += 1.0
        day += timedelta(days=1)
    add_bars(d, rows)
    trig_m = int(datetime(2026, 8, 1, 0, 0, tzinfo=TZ8).timestamp() * 1000)     # before the first Aug D1 bar
    post_and_store(d, build_envelope("tn-mo1-1", [("SINA_AP2704", HASH_A)],
                                     triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": trig_m,
                                                "matched_close": 200.0}], timeframe="MO1"))
    tid = FWD.read_state(d)["triggers"][0]["triggerId"]
    mid_sep = int(datetime(2026, 9, 15, 0, 0, tzinfo=TZ8).timestamp() * 1000)
    FWD.evaluate_outcomes(now_ms=mid_sep, path=d, write=True)
    ok("MO1: one closed monthly bar after the Aug-1 trigger -> T+1 ready at the Aug bar (2026-08-03), Sep pending",
       outcomes_of(d)[(tid, "T+1")]["status"] == "ready" and outcomes_of(d)[(tid, "T+1")]["bar"]["time"] == int(datetime(2026, 8, 3, 0, 0, tzinfo=TZ8).timestamp() * 1000)
       and outcomes_of(d)[(tid, "T+5")]["status"] == "pending",
       {h: outcomes_of(d)[(tid, h)] for h in FWD.HORIZON_IDS})

    # ---- isolation: wrong tf / wrong source / time <= matched bar is ignored ----
    d = new_data("tn-isolation")
    os.environ["TRADEX_DATA"] = d
    add_bars(d, m15("SINA_AP2704", [999.0], tf="M5")
             + m15("SINA_AP2704", [888.0], source="binance")
             + m15("SINA_AP2704", [777.0], start_k=0)                 # exactly at the trigger bar time
             + m15("SINA_AP2704", [666.0], start_k=-1))               # before the trigger bar
    post_and_store(d, build_envelope("tn-iso-1", [("SINA_AP2704", HASH_A)],
                                     triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0,
                                                "matched_close": 100.0}]))
    FWD.evaluate_outcomes(now_ms=T0 + 5 * 900000, path=d, write=True)
    ok("bars with another tf/source or time <= matchedBar are ignored (T+1 pending)",
       all(o["status"] == "pending" for o in outcomes_of(d).values()), outcomes_of(d))
    add_bars(d, m15("SINA_AP2704", [101.0]))
    FWD.evaluate_outcomes(now_ms=T0 + 5 * 900000, path=d, write=True)
    st = FWD.read_state(d)
    tid = st["triggers"][0]["triggerId"]
    ok("only the matching sina/M15/future bar counts: T+1 ready with 101.0 (1.0%), not the decoys",
       st["outcomes"][(tid, "T+1")]["status"] == "ready" and st["outcomes"][(tid, "T+1")]["bar"]["close"] == 101.0,
       st["outcomes"][(tid, "T+1")])

    # ---- no bars.db: pending, no error, no file created ----
    d = new_data("tn-nodb")
    os.environ["TRADEX_DATA"] = d
    post_and_store(d, build_envelope("tn-nodb-1", [("SINA_AP2704", HASH_A)],
                                     triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0,
                                                "matched_close": 100.0}]))
    upd = FWD.evaluate_outcomes(now_ms=T0 + 5 * 900000, path=d, write=True)
    ok("missing bars.db -> all pending, evaluator does not create bars.db",
       upd["appended"] == 3 and all(o["status"] == "pending" for o in outcomes_of(d).values())
       and not os.path.exists(os.path.join(d, "bars.db")), (upd, os.listdir(d)))


# ============================================================================================================
def section_stats():
    print("[7] stats: completed-sample denominator, grouping, not-yet-evaluated triggers")
    d = new_data("stats")
    os.environ["TRADEX_DATA"] = d
    # run L (listed_month): trigger loses (-1%), run M (main_continuous): trigger wins (+2%)
    add_bars(d, m15("SINA_AP2704", [99.0] * 10) + m15("SINA_AG0", [102.0] * 10))
    post_and_store(d, build_envelope("stats-L", [("SINA_AP2704", HASH_A)],
                                     triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0,
                                                "matched_close": 100.0}]))
    post_and_store(d, build_envelope("stats-M", [("SINA_AG0", HASH_B)],
                                     triggers=[{"symbol": "SINA_AG0", "code": "AG0", "exchange": "SHFE",
                                                "matched_time_ms": T0, "matched_close": 100.0}],
                                     contract_type="main_continuous", fallback="month_list_unavailable",
                                     exchanges=["SHFE"]))
    # zero-trigger run does not change trigger stats
    post_and_store(d, make_run_only("stats-Z"))
    now = T0 + 11 * 900000
    # before evaluation: every trigger counts as pending, not in completed samples
    pre = FWD.compute_stats(now_ms=now, path=d)
    ok("before evaluation: runs=3, triggers=2, all pending, no averages/win rates",
       pre["runs"] == 3 and pre["triggers"] == 2 and pre["byHorizon"]["T+1"]["pending"] == 2
       and pre["byHorizon"]["T+1"]["ready"] == 0 and pre["byHorizon"]["T+1"]["avgReturnPct"] is None
       and pre["byHorizon"]["T+1"]["winRate"] is None, pre["byHorizon"]["T+1"])
    FWD.evaluate_outcomes(now_ms=now, path=d, write=True)
    st = FWD.compute_stats(now_ms=now, path=d)
    for h, val in (("T+1", 1.0), ("T+5", 5.0), ("T+10", 10.0)):
        g = st["byHorizon"][h]
        # L: -1 .. L closes 99 -> (99-100)/100*100=-1% ; M: +2%
        ok("stats %s: 2 ready, avg 0.5%%, winRate 0.5 (1 win of 2)" % h,
           g["total"] == 2 and g["ready"] == 2 and g["completed"] == 2 and g["pending"] == 0
           and g["unavailable"] == 0 and g["wins"] == 1 and g["avgReturnPct"] == 0.5 and g["winRate"] == 0.5, g)
    ok("byContractType separates listed_month and main_continuous (runs, triggers, horizon groups)",
       st["byContractType"]["listed_month"]["runs"] == 2 and st["byContractType"]["listed_month"]["triggers"] == 1
       and st["byContractType"]["main_continuous"]["runs"] == 1 and st["byContractType"]["main_continuous"]["triggers"] == 1
       and st["byContractType"]["listed_month"]["byHorizon"]["T+1"]["avgReturnPct"] == -1.0
       and st["byContractType"]["main_continuous"]["byHorizon"]["T+1"]["avgReturnPct"] == 2.0,
       st["byContractType"])
    ok("stats carries denominator rule and disclosure notes",
       "ready" in st["denominatorRule"] and any("pending" in n for n in st["notes"])
       and any("main_continuous" in n for n in st["notes"]) and st["schemaVersion"] == FWD.STATS_SCHEMA_VERSION)
    json.dumps(st)


# ============================================================================================================
def section_cli():
    print("[8] CLI forward.py")
    py = sys.executable
    script = os.path.join(HUB, "screen", "forward.py")
    d = new_data("cli")
    os.environ["TRADEX_DATA"] = d
    add_bars(d, m15("SINA_AP2704", [101.0, 102.0, 103.0]))
    post_and_store(d, build_envelope("cli-1", [("SINA_AP2704", HASH_A)],
                                     triggers=[{"symbol": "SINA_AP2704", "code": "AP2704", "matched_time_ms": T0,
                                                "matched_close": 100.0}]))
    now = T0 + 4 * 900000
    p = subprocess.run([py, script, "--data", d, "--now", str(now), "--no-update", "--json"],
                       capture_output=True, text=True, encoding="utf-8", timeout=60)
    ok("--no-update --json: exit 0, valid JSON, changes=3 appended=0, log unchanged",
       p.returncode == 0 and log_line_count(d) == 2, (p.returncode, p.stderr[:200], log_line_count(d)))
    try:
        doc = json.loads(p.stdout)
    except Exception:
        doc = None
    ok("CLI JSON shape {update, stats}: update.changes=3 appended=0 written=false; stats sees no recorded outcome yet (pending)",
       isinstance(doc, dict) and doc["update"]["changes"] == 3 and doc["update"]["appended"] == 0
       and doc["update"]["written"] is False and doc["stats"]["byHorizon"]["T+1"]["ready"] == 0
       and doc["stats"]["byHorizon"]["T+1"]["pending"] == 1, doc and {k: doc["update"][k] for k in ("changes", "appended", "written")})
    p = subprocess.run([py, script, "--data", d, "--now", str(now), "--json"],
                       capture_output=True, text=True, encoding="utf-8", timeout=60)
    try:
        doc2 = json.loads(p.stdout)
    except Exception:
        doc2 = None
    ok("--json default writes outcomes (appended 3) and stats now report T+1 ready / T+5 pending",
       p.returncode == 0 and doc2 and doc2["update"]["appended"] == 3 and log_line_count(d) == 5
       and doc2["stats"]["byHorizon"]["T+1"]["ready"] == 1 and doc2["stats"]["byHorizon"]["T+5"]["pending"] == 1,
       (p.returncode, p.stderr[:200], doc2 and doc2["stats"]["byHorizon"]["T+1"]))
    p = subprocess.run([py, script, "--data", d, "--now", str(now)],
                       capture_output=True, text=True, encoding="utf-8", timeout=60)
    ok("text output has forward update/stats lines and denominator note, second run appends 0",
       p.returncode == 0 and "forward update:" in p.stdout and "forward stats:" in p.stdout
       and "denominator:" in p.stdout and "T+1 " in p.stdout and log_line_count(d) == 5, p.stdout[:300])
    # env TRADEX_DATA fallback works when --data is omitted
    env = dict(os.environ, TRADEX_DATA=d)
    p = subprocess.run([py, script, "--now", str(now), "--json"], capture_output=True, text=True,
                       encoding="utf-8", timeout=60, env=env)
    ok("CLI without --data uses TRADEX_DATA", p.returncode == 0 and json.loads(p.stdout)["update"]["appended"] == 0, p.stderr[:200])
    # corrupt log -> exit 1 with message on stderr
    d_bad = new_data("cli-corrupt")
    with open(os.path.join(d_bad, "screening_log.jsonl"), "w", encoding="utf-8") as f:
        f.write("{garbage}\n")
    p = subprocess.run([py, script, "--data", d_bad, "--json"], capture_output=True, text=True,
                       encoding="utf-8", timeout=60)
    ok("corrupt log: exit 1, stderr names the problem, no traceback",
       p.returncode == 1 and "forward:" in p.stderr and "Traceback" not in p.stderr, (p.returncode, p.stderr[:200]))


# ============================================================================================================
def section_paths():
    print("[9] data_dir resolution")
    d = new_data("paths")
    ok("TRADEX_DATA env is used by data_dir/log_file/lock_file",
       FWD.data_dir() == os.path.abspath(d) and FWD.log_file() == os.path.join(os.path.abspath(d), "screening_log.jsonl")
       and FWD.lock_file().endswith("screening_log.lock"))
    ok("explicit path overrides TRADEX_DATA",
       FWD.log_file("/tmp/xyz") == os.path.join(os.path.abspath("/tmp/xyz"), "screening_log.jsonl"))
    old = os.environ.pop("TRADEX_DATA", None)
    try:
        default = FWD.data_dir()
        ok("default data dir is <repo>/data", default == os.path.normpath(os.path.join(ROOT, "data")), default)
    finally:
        os.environ["TRADEX_DATA"] = old


def main():
    try:
        section_schema_samples()
        section_http_basics()
        section_validation()
        section_idempotency_concurrency()
        section_tn_basics()
        section_tn_edges()
        section_stats()
        section_cli()
        section_paths()
    finally:
        SRV.shutdown()
        SRV.server_close()
    if fails:
        print(f"\n{len(fails)} screening_forward check(s) FAILED ({checks[0]} checks):")
        for f in fails:
            print("  -", f)
        return 1
    print(f"all screening_forward checks passed ({checks[0]} checks)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
