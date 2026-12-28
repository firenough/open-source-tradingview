"""S6 forward log store, T+N evaluator and stats for the screening panel.

Stdlib only (no Node/Pine). Used by two callers:

  * hub/server.py  POST /api/screening/log  -> handle_post()  (validate + append, idempotent by runId)
  * the local T+N job / tests               -> evaluate_outcomes(), compute_stats(), CLI

Storage: <data>/screening_log.jsonl, one JSON object per line (docs/screening/forward-log.schema.json:
kind=run once per run, kind=trigger once per matched row, kind=outcome appended by the T+N evaluator).
A run is appended atomically under a lock file; a repeated POST of the same runId/records is a no-op
(200 duplicate), and the same runId with different content is refused (409). Outcome records are
append-only as well: the latest line for a (triggerId, horizon) pair wins, and a line is appended only
when the computed outcome differs from what is already recorded.

T+N semantics (docs/screening/S6_forward_api.md):
  * trigger bar = trigger.matchedBar (ms); trigger price = trigger.triggerPrice
  * future bars = bars of the same source/symbol and the run's timeframe, strictly after the trigger
    bar, that are proven CLOSED at the evaluation clock (same rules as S1 GET /api/bars?closed=1)
  * ready       = the N-th such bar exists (T+1 -> 1st, T+5 -> 5th, T+10 -> 10th);
                  bar = that bar (time ms, close), returnPct = (close - triggerPrice) / triggerPrice * 100
                  rounded to 9 decimals, evaluatedAt = bar.time, reason = null
  * pending     = fewer than N closed future bars and the contract is not provably expired
                  (reason = insufficient_future_closed_bars; never counted as 0 or as a completed sample)
  * unavailable = invalid trigger price (<= 0 / non-finite), or a month contract whose delivery month
                  has already ended in Beijing time before N future bars exist
                  (reason = contract_expired_before_horizon); never counted as 0
W1/MO1 runs are folded from stored D1 rows with the hub's SINA calendar (feeds/base.py
aggregate_daily), so derived timeframes mature from D1 data in the local bar store.
"""
import argparse
import contextlib
import hashlib
import importlib.util
import json
import math
import os
import re
import sqlite3
import sys
import time
from datetime import datetime, timedelta, timezone

SCHEMA_VERSION = "screen-forward-log-v1"
STATS_SCHEMA_VERSION = "screen-forward-stats-v1"

LOG_FILE_NAME = "screening_log.jsonl"
LOCK_FILE_NAME = "screening_log.lock"
BARS_DB_NAME = "bars.db"
MAX_BODY_BYTES = 1048576            # POST /api/screening/log body cap (1 MiB, server enforces 413)
MAX_RECORDS = 5000                  # envelope guard; a real run has 1 + <= 2 * targets trigger records

EXCHANGES = ("SHFE", "INE", "DCE", "CZCE", "CFFEX", "GFEX")
TIMEFRAMES = ("M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1", "MO1")
OPEN_TF = ("M1", "M5", "M15", "M30", "H1")
OPS = ("is_true", "eq", "neq", "gt", "gte", "lt", "lte", "between")
DIRECTIONS = ("bullish", "bearish", "neutral", "unknown")
CONTRACT_TYPES = ("listed_month", "main_continuous")
FALLBACK_REASONS = (None, "month_list_unavailable")
HORIZONS = (("T+1", 1), ("T+5", 5), ("T+10", 10))
HORIZON_IDS = tuple(h for h, _ in HORIZONS)
OUTCOME_STATUSES = ("pending", "ready", "unavailable")

REASON_INSUFFICIENT = "insufficient_future_closed_bars"
REASON_EXPIRED = "contract_expired_before_horizon"
REASON_BAD_PRICE = "invalid_trigger_price"

_ENVELOPE_KEYS = ("schemaVersion", "runId", "records")
_RUN_KEYS = ("schemaVersion", "kind", "runId", "loggedAt", "source", "contractType", "fallbackReason",
             "poolVersion", "exchanges", "poolActiveTotal", "timeframe", "lookback", "conditions",
             "scriptConfigs", "engineVersion", "dataCutoff", "startedAt", "endedAt", "counts",
             "targetBars", "denominator")
_TRIGGER_KEYS = ("schemaVersion", "kind", "triggerId", "runId", "loggedAt", "symbol", "code", "exchange",
                 "field", "condition", "matchedBar", "evaluatedBar", "triggerPrice", "direction",
                 "directionRule", "barsHash")
_OUTCOME_KEYS = ("schemaVersion", "kind", "triggerId", "runId", "horizon", "status", "evaluatedAt",
                 "bar", "returnPct", "reason")
_CONDITION_KEYS = ("field", "fields", "op", "value", "within")
_SCRIPT_CONFIG_KEYS = ("scriptId", "scriptHash", "parameters", "parametersHash")
_COUNTS_KEYS = ("total", "processed", "succeeded", "skipped", "failed")
_TARGET_BAR_KEYS = ("symbol", "barsCount", "firstBarTime", "lastBarTime", "barsHash")
_DENOMINATOR_KEYS = ("scanned", "passed", "pendingOutcomes")
_BAR_REF_KEYS = ("time", "close")
_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_FUTURE_ROWS_LIMIT = 64             # enough for T+10 plus any not-yet-closed tail bars
_D1_ROWS_LIMIT = 6000               # D1 rows loaded per (symbol) for W1/MO1 folding
_DERIVE_UNITS = ("W1", "MO1")

_TZ8 = timezone(timedelta(hours=8))
_DAY_MS = 86400 * 1000
_H4_MS = 4 * 3600 * 1000
_D1_CLOSE_MS = 16 * 3600 * 1000
_FB = None                          # cached hub/feeds/base.py module (aggregate_daily for W1/MO1)


# ---------------------------------------------------------------- errors
class LogValidationError(ValueError):
    """Payload does not match the forward-log contract (HTTP 400)."""


class LogConflict(Exception):
    """The same runId is already stored with different content (HTTP 409)."""


class LogStoreError(RuntimeError):
    """Local log file cannot be read/written/locked (HTTP 500)."""


# ---------------------------------------------------------------- paths
def data_dir(path=None):
    """Data folder: explicit argument, else TRADEX_DATA, else <repo>/data (same as bars_store)."""
    if path:
        return os.path.abspath(path)
    env = os.environ.get("TRADEX_DATA")
    if env:
        return os.path.abspath(env)
    here = os.path.dirname(os.path.abspath(__file__))          # hub/screen
    return os.path.normpath(os.path.join(here, "..", "..", "data"))


def log_file(path=None):
    return os.path.join(data_dir(path), LOG_FILE_NAME)


def lock_file(path=None):
    return os.path.join(data_dir(path), LOCK_FILE_NAME)


def bars_db_file(path=None):
    return os.path.join(data_dir(path), BARS_DB_NAME)


# ---------------------------------------------------------------- validation helpers
def _is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def _is_nonneg_int(v):
    return _is_int(v) and v >= 0


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _is_nonempty_str(v):
    return isinstance(v, str) and len(v) > 0


def _is_hash(v):
    return isinstance(v, str) and bool(_HEX64.match(v))


def _reject_constant(name):
    raise ValueError("non-finite JSON constant: %s" % name)


def _keys(where, obj, required, allowed=None):
    if not isinstance(obj, dict):
        raise LogValidationError("%s must be an object" % where)
    allowed = tuple(required) if allowed is None else tuple(allowed)
    missing = [k for k in required if k not in obj]
    if missing:
        raise LogValidationError("%s is missing required key(s): %s" % (where, ", ".join(missing)))
    extra = [k for k in obj.keys() if k not in allowed]
    if extra:
        raise LogValidationError("%s has unexpected key(s): %s" % (where, ", ".join(sorted(extra))))


def _validate_bar_ref(where, v):
    _keys(where, v, _BAR_REF_KEYS)
    if not _is_nonneg_int(v["time"]):
        raise LogValidationError("%s.time must be an integer >= 0" % where)
    if not _is_num(v["close"]):
        raise LogValidationError("%s.close must be a finite number" % where)


def _validate_condition(where, c):
    if not isinstance(c, dict):
        raise LogValidationError("%s must be an object" % where)
    grouped = "fields" in c
    if grouped:
        if "field" in c:
            raise LogValidationError("%s must use either field or fields, not both" % where)
        _keys(where, c, ("fields", "op", "within"), _CONDITION_KEYS)
        fs = c["fields"]
        if not isinstance(fs, list) or not (2 <= len(fs) <= 8) or any(not _is_nonempty_str(f) for f in fs) or len(set(fs)) != len(fs):
            raise LogValidationError("%s.fields must be 2-8 unique non-empty signal ids" % where)
        prefixes = {f.split("#", 1)[0] for f in fs}
        if len(prefixes) != 1 or not all(f.startswith("script:") and "#" in f for f in fs):
            raise LogValidationError("%s.fields must all come from one script source" % where)
        if c["op"] != "is_true":
            raise LogValidationError("%s.op must be is_true for a signal group" % where)
        if "value" in c:
            raise LogValidationError("%s.value is not allowed on a signal group" % where)
    else:
        _keys(where, c, ("field", "op"), _CONDITION_KEYS)
        if not _is_nonempty_str(c["field"]):
            raise LogValidationError("%s.field must be a non-empty string" % where)
    if c["op"] not in OPS:
        raise LogValidationError("%s.op must be one of %s" % (where, ", ".join(OPS)))
    if "within" in c and not (_is_int(c["within"]) and 1 <= c["within"] <= 1000):
        raise LogValidationError("%s.within must be an integer in 1..1000" % where)


def _validate_script_config(where, sc):
    _keys(where, sc, _SCRIPT_CONFIG_KEYS)
    if not _is_nonempty_str(sc["scriptId"]):
        raise LogValidationError("%s.scriptId must be a non-empty string" % where)
    if not _is_hash(sc["scriptHash"]):
        raise LogValidationError("%s.scriptHash must be 64 lowercase hex chars" % where)
    if not isinstance(sc["parameters"], dict):
        raise LogValidationError("%s.parameters must be an object" % where)
    if not _is_hash(sc["parametersHash"]):
        raise LogValidationError("%s.parametersHash must be 64 lowercase hex chars" % where)


def _validate_run(rec):
    where = "run record"
    _keys(where, rec, _RUN_KEYS, _RUN_KEYS + ("logic",))
    if rec["schemaVersion"] != SCHEMA_VERSION:
        raise LogValidationError("%s.schemaVersion must be %r" % (where, SCHEMA_VERSION))
    if rec["kind"] != "run":
        raise LogValidationError("%s.kind must be 'run'" % where)
    if "logic" in rec and rec["logic"] not in ("and", "or"):
        raise LogValidationError("%s.logic must be 'and' or 'or'" % where)
    if not _is_nonempty_str(rec["runId"]):
        raise LogValidationError("%s.runId must be a non-empty string" % where)
    if not _is_nonneg_int(rec["loggedAt"]):
        raise LogValidationError("%s.loggedAt must be an integer >= 0" % where)
    if rec["source"] != "sina":
        raise LogValidationError("%s.source must be 'sina'" % where)
    if rec["contractType"] not in CONTRACT_TYPES:
        raise LogValidationError("%s.contractType must be one of %s" % (where, ", ".join(CONTRACT_TYPES)))
    if rec["fallbackReason"] not in FALLBACK_REASONS:
        raise LogValidationError("%s.fallbackReason must be null or 'month_list_unavailable'" % where)
    if not _is_nonempty_str(rec["poolVersion"]):
        raise LogValidationError("%s.poolVersion must be a non-empty string" % where)
    ex = rec["exchanges"]
    if not isinstance(ex, list) or not ex:
        raise LogValidationError("%s.exchanges must be a non-empty array" % where)
    if len(set(ex)) != len(ex):
        raise LogValidationError("%s.exchanges must not contain duplicates" % where)
    for e in ex:
        if e not in EXCHANGES:
            raise LogValidationError("%s.exchanges contains unknown exchange %r" % (where, e))
    if not _is_nonneg_int(rec["poolActiveTotal"]):
        raise LogValidationError("%s.poolActiveTotal must be an integer >= 0" % where)
    if rec["timeframe"] not in TIMEFRAMES:
        raise LogValidationError("%s.timeframe must be one of %s" % (where, ", ".join(TIMEFRAMES)))
    if not (_is_int(rec["lookback"]) and rec["lookback"] >= 1):
        raise LogValidationError("%s.lookback must be an integer >= 1" % where)
    conds = rec["conditions"]
    if not isinstance(conds, list) or not (1 <= len(conds) <= 2):
        raise LogValidationError("%s.conditions must contain 1 or 2 conditions" % where)
    for i, c in enumerate(conds):
        _validate_condition("%s.conditions[%d]" % (where, i), c)
    scs = rec["scriptConfigs"]
    if not isinstance(scs, list):
        raise LogValidationError("%s.scriptConfigs must be an array" % where)
    for i, sc in enumerate(scs):
        _validate_script_config("%s.scriptConfigs[%d]" % (where, i), sc)
    if not _is_nonempty_str(rec["engineVersion"]):
        raise LogValidationError("%s.engineVersion must be a non-empty string" % where)
    for k in ("dataCutoff", "startedAt", "endedAt"):
        if not _is_nonneg_int(rec[k]):
            raise LogValidationError("%s.%s must be an integer >= 0" % (where, k))
    counts = rec["counts"]
    _keys("%s.counts" % where, counts, _COUNTS_KEYS)
    for k in _COUNTS_KEYS:
        if not _is_nonneg_int(counts[k]):
            raise LogValidationError("%s.counts.%s must be an integer >= 0" % (where, k))
    tbs = rec["targetBars"]
    if not isinstance(tbs, list):
        raise LogValidationError("%s.targetBars must be an array" % where)
    for i, tb in enumerate(tbs):
        w = "%s.targetBars[%d]" % (where, i)
        _keys(w, tb, _TARGET_BAR_KEYS)
        if not _is_nonempty_str(tb["symbol"]):
            raise LogValidationError("%s.symbol must be a non-empty string" % w)
        if not _is_nonneg_int(tb["barsCount"]):
            raise LogValidationError("%s.barsCount must be an integer >= 0" % w)
        for k in ("firstBarTime", "lastBarTime"):
            if tb[k] is not None and not _is_nonneg_int(tb[k]):
                raise LogValidationError("%s.%s must be null or an integer >= 0" % (w, k))
        if tb["barsHash"] is not None and not _is_hash(tb["barsHash"]):
            raise LogValidationError("%s.barsHash must be null or 64 lowercase hex chars" % w)
    den = rec["denominator"]
    _keys("%s.denominator" % where, den, _DENOMINATOR_KEYS)
    for k in _DENOMINATOR_KEYS:
        if not _is_nonneg_int(den[k]):
            raise LogValidationError("%s.denominator.%s must be an integer >= 0" % (where, k))


def _validate_trigger(rec):
    where = "trigger record"
    _keys(where, rec, _TRIGGER_KEYS)
    if rec["schemaVersion"] != SCHEMA_VERSION:
        raise LogValidationError("%s.schemaVersion must be %r" % (where, SCHEMA_VERSION))
    if rec["kind"] != "trigger":
        raise LogValidationError("%s.kind must be 'trigger'" % where)
    for k in ("triggerId", "runId", "symbol", "code", "field", "directionRule"):
        if not _is_nonempty_str(rec[k]):
            raise LogValidationError("%s.%s must be a non-empty string" % (where, k))
    if not _is_nonneg_int(rec["loggedAt"]):
        raise LogValidationError("%s.loggedAt must be an integer >= 0" % where)
    if rec["exchange"] not in EXCHANGES:
        raise LogValidationError("%s.exchange must be one of %s" % (where, ", ".join(EXCHANGES)))
    _validate_condition("%s.condition" % where, rec["condition"])
    _validate_bar_ref("%s.matchedBar" % where, rec["matchedBar"])
    _validate_bar_ref("%s.evaluatedBar" % where, rec["evaluatedBar"])
    if not _is_num(rec["triggerPrice"]):
        raise LogValidationError("%s.triggerPrice must be a finite number" % where)
    if rec["direction"] not in DIRECTIONS:
        raise LogValidationError("%s.direction must be one of %s" % (where, ", ".join(DIRECTIONS)))
    if not _is_hash(rec["barsHash"]):
        raise LogValidationError("%s.barsHash must be 64 lowercase hex chars" % where)


def _validate_outcome(rec):
    where = "outcome record"
    _keys(where, rec, _OUTCOME_KEYS)
    if rec["schemaVersion"] != SCHEMA_VERSION:
        raise LogValidationError("%s.schemaVersion must be %r" % (where, SCHEMA_VERSION))
    if rec["kind"] != "outcome":
        raise LogValidationError("%s.kind must be 'outcome'" % where)
    for k in ("triggerId", "runId"):
        if not _is_nonempty_str(rec[k]):
            raise LogValidationError("%s.%s must be a non-empty string" % (where, k))
    if rec["horizon"] not in HORIZON_IDS:
        raise LogValidationError("%s.horizon must be one of %s" % (where, ", ".join(HORIZON_IDS)))
    if rec["status"] not in OUTCOME_STATUSES:
        raise LogValidationError("%s.status must be one of %s" % (where, ", ".join(OUTCOME_STATUSES)))
    if rec["evaluatedAt"] is not None and not _is_nonneg_int(rec["evaluatedAt"]):
        raise LogValidationError("%s.evaluatedAt must be null or an integer >= 0" % where)
    if rec["bar"] is not None:
        _validate_bar_ref("%s.bar" % where, rec["bar"])
    if rec["returnPct"] is not None and not _is_num(rec["returnPct"]):
        raise LogValidationError("%s.returnPct must be null or a finite number" % where)
    if rec["reason"] is not None and not isinstance(rec["reason"], str):
        raise LogValidationError("%s.reason must be null or a string" % where)
    if rec["status"] == "ready":
        if rec["evaluatedAt"] is None or rec["bar"] is None or rec["returnPct"] is None:
            raise LogValidationError("%s: status 'ready' requires evaluatedAt, bar and returnPct" % where)
    else:
        if rec["bar"] is not None or rec["returnPct"] is not None:
            raise LogValidationError("%s: status %r must have bar=null and returnPct=null" % (where, rec["status"]))


def validate_record(rec):
    """Strict per-record validation against docs/screening/forward-log.schema.json (additionalProperties false)."""
    if not isinstance(rec, dict):
        raise LogValidationError("record must be an object")
    kind = rec.get("kind")
    if kind == "run":
        _validate_run(rec)
    elif kind == "trigger":
        _validate_trigger(rec)
    elif kind == "outcome":
        _validate_outcome(rec)
    else:
        raise LogValidationError("unknown record kind: %r" % (kind,))


def _canon(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def validate_envelope(doc):
    """Validate a POST /api/screening/log envelope: {schemaVersion, runId, records:[run, ...triggers]}."""
    if not isinstance(doc, dict):
        raise LogValidationError("envelope must be a JSON object")
    _keys("envelope", doc, _ENVELOPE_KEYS)
    if doc["schemaVersion"] != SCHEMA_VERSION:
        raise LogValidationError("envelope.schemaVersion must be %r" % SCHEMA_VERSION)
    if not _is_nonempty_str(doc["runId"]):
        raise LogValidationError("envelope.runId must be a non-empty string")
    recs = doc["records"]
    if not isinstance(recs, list) or not recs:
        raise LogValidationError("envelope.records must be a non-empty array")
    if len(recs) > MAX_RECORDS:
        raise LogValidationError("envelope.records has more than %d records" % MAX_RECORDS)
    run = recs[0]
    if not isinstance(run, dict) or run.get("kind") != "run":
        raise LogValidationError("envelope.records[0] must be the kind='run' record")
    _validate_run(run)
    if run["runId"] != doc["runId"]:
        raise LogValidationError("envelope.runId does not match records[0].runId")
    triggers = []
    for i, rec in enumerate(recs[1:], 1):
        if not isinstance(rec, dict) or rec.get("kind") != "trigger":
            raise LogValidationError("envelope.records[%d] must be a kind='trigger' record" % i)
        _validate_trigger(rec)
        if rec["runId"] != doc["runId"]:
            raise LogValidationError("envelope.records[%d].runId does not match envelope.runId" % i)
        triggers.append(rec)
    counts = run["counts"]
    if counts["processed"] != counts["succeeded"] + counts["skipped"] + counts["failed"]:
        raise LogValidationError("run.counts.processed must equal succeeded + skipped + failed")
    if counts["processed"] > counts["total"]:
        raise LogValidationError("run.counts.processed must be <= counts.total")
    if len(run["targetBars"]) != counts["processed"]:
        raise LogValidationError("run.targetBars must have one entry per processed target (counts.processed)")
    den = run["denominator"]
    if den["scanned"] != counts["processed"]:
        raise LogValidationError("run.denominator.scanned must equal run.counts.processed")
    if den["passed"] > counts["succeeded"]:
        raise LogValidationError("run.denominator.passed must be <= run.counts.succeeded")
    if den["pendingOutcomes"] != len(triggers):
        raise LogValidationError("run.denominator.pendingOutcomes must equal the number of trigger records")
    cond_keys = {_canon(c) for c in run["conditions"]}
    bars_by_symbol = {}
    for tb in run["targetBars"]:
        bars_by_symbol.setdefault(tb["symbol"], tb)
    seen_ids = set()
    for i, t in enumerate(triggers):
        expect = "%s:%s:%s:%d" % (run["runId"], t["symbol"], t["field"], t["matchedBar"]["time"])
        if t["triggerId"] != expect:
            raise LogValidationError("trigger[%d].triggerId must be '%s'" % (i, expect))
        if t["triggerId"] in seen_ids:
            raise LogValidationError("duplicate triggerId in envelope: %s" % t["triggerId"])
        seen_ids.add(t["triggerId"])
        if _canon(t["condition"]) not in cond_keys:
            raise LogValidationError("trigger[%d].condition must match one of run.conditions" % i)
        tb = bars_by_symbol.get(t["symbol"])
        if tb is None:
            raise LogValidationError("trigger[%d].symbol %r is not listed in run.targetBars" % (i, t["symbol"]))
        if tb["barsHash"] != t["barsHash"]:
            raise LogValidationError("trigger[%d].barsHash must equal the targetBars entry for %s" % (i, t["symbol"]))
    return doc


# ---------------------------------------------------------------- file lock / read / append
@contextlib.contextmanager
def _file_lock(path, timeout=10.0, stale=30.0):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    deadline = time.monotonic() + timeout
    while True:
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                os.write(fd, ("%d %d\n" % (os.getpid(), int(time.time() * 1000))).encode("ascii"))
            finally:
                os.close(fd)
            break
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(path) > stale:
                    os.remove(path)
                    continue
            except OSError:
                pass
            if time.monotonic() >= deadline:
                raise LogStoreError("timed out waiting for the screening log lock")
            time.sleep(0.01)
    try:
        yield
    finally:
        try:
            os.remove(path)
        except OSError:
            pass


def _read_lines(path):
    if not os.path.exists(path):
        return []
    records = []
    with open(path, "r", encoding="utf-8", newline="") as f:
        for i, line in enumerate(f, 1):
            text = line.strip()
            if not text:
                continue
            try:
                rec = json.loads(text, parse_constant=_reject_constant)
            except ValueError as e:
                raise LogStoreError("corrupt screening log line %d: %s" % (i, e))
            try:
                validate_record(rec)
            except LogValidationError as e:
                raise LogStoreError("invalid screening log line %d: %s" % (i, e))
            records.append(rec)
    return records


def _append_lines(path, records):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    payload = "".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n" for r in records)
    with open(path, "a", encoding="utf-8", newline="\n") as f:
        f.write(payload)
        f.flush()
        try:
            os.fsync(f.fileno())
        except OSError:
            pass


def _fold(records):
    runs = {}
    triggers = []
    outcomes = {}
    for rec in records:
        kind = rec["kind"]
        if kind == "run":
            rid = rec["runId"]
            if rid in runs:
                raise LogStoreError("duplicate run record for runId %s" % rid)
            runs[rid] = rec
        elif kind == "trigger":
            triggers.append(rec)
        else:
            outcomes[(rec["triggerId"], rec["horizon"])] = rec
    trigger_ids = set()
    run_of_trigger = {}
    for t in triggers:
        tid = t["triggerId"]
        if tid in trigger_ids:
            raise LogStoreError("duplicate triggerId %s" % tid)
        if t["runId"] not in runs:
            raise LogStoreError("trigger %s has no run record" % tid)
        trigger_ids.add(tid)
        run_of_trigger[tid] = t["runId"]
    for (tid, _h), o in outcomes.items():
        if tid not in trigger_ids:
            raise LogStoreError("outcome for %s has no trigger record" % tid)
        if o["runId"] != run_of_trigger[tid]:
            raise LogStoreError("outcome %s runId does not match its trigger" % tid)
    return {"runs": runs, "triggers": triggers, "outcomes": outcomes}


def read_state(path=None):
    """Read and fold the local log: {runs: {runId: rec}, triggers: [rec], outcomes: {(triggerId,horizon): rec}}."""
    with _file_lock(lock_file(path)):
        return _fold(_read_lines(log_file(path)))


def _records_for_run(records, run_id):
    return [r for r in records if r.get("kind") in ("run", "trigger") and r.get("runId") == run_id]


def _fingerprint(records):
    return hashlib.sha256(_canon(records).encode("utf-8")).hexdigest()


# ---------------------------------------------------------------- append (idempotent by runId)
def append_run(envelope, path=None):
    """Store one validated run envelope. Returns a summary dict; raises LogConflict / LogStoreError."""
    validate_envelope(envelope)
    run_id = envelope["runId"]
    recs = envelope["records"]
    lp = log_file(path)
    with _file_lock(lock_file(path)):
        existing = _read_lines(lp)
        state = _fold(existing)
        if run_id in state["runs"]:
            old = _records_for_run(existing, run_id)
            if _fingerprint(old) == _fingerprint(recs):
                return {"ok": True, "runId": run_id, "duplicate": True, "appended": 0, "records": len(old)}
            raise LogConflict("runId %s is already recorded with different content" % run_id)
        taken = {t["triggerId"] for t in state["triggers"]}
        for t in recs[1:]:
            if t["triggerId"] in taken:
                raise LogConflict("triggerId %s is already recorded" % t["triggerId"])
        _append_lines(lp, recs)
        return {"ok": True, "runId": run_id, "duplicate": False, "appended": len(recs), "records": len(recs)}


def handle_post(body, path=None):
    """POST /api/screening/log body (bytes/str) -> (http_status, response_object)."""
    try:
        text = body.decode("utf-8") if isinstance(body, (bytes, bytearray)) else str(body)
        doc = json.loads(text, parse_constant=_reject_constant)
    except Exception:
        return 400, {"ok": False, "error": "invalid_json", "detail": "body must be valid UTF-8 JSON"}
    try:
        validate_envelope(doc)
    except LogValidationError as e:
        return 400, {"ok": False, "error": "invalid_payload", "detail": str(e)}
    try:
        return 200, append_run(doc, path=path)
    except LogConflict as e:
        return 409, {"ok": False, "error": "runid_conflict", "detail": str(e)}
    except LogStoreError as e:
        return 500, {"ok": False, "error": "log_store_error", "detail": str(e)}


# ---------------------------------------------------------------- closed-bar rules (same as S1 hub/server.py)
def _closed_bj_midnight_ms(t_ms):
    return (t_ms + 8 * 3600 * 1000) % _DAY_MS == 0


def _closed_bj_date(t_ms):
    return datetime.fromtimestamp(t_ms / 1000, _TZ8).date()


def _closed_next_monday_ms(t_ms):
    d = _closed_bj_date(t_ms)
    monday = d - timedelta(days=d.weekday())
    start = datetime(monday.year, monday.month, monday.day, tzinfo=_TZ8)
    return int((start + timedelta(days=7)).timestamp() * 1000)


def _closed_next_month_ms(t_ms):
    d = _closed_bj_date(t_ms)
    y, m = (d.year + 1, 1) if d.month == 12 else (d.year, d.month + 1)
    return int(datetime(y, m, 1, tzinfo=_TZ8).timestamp() * 1000)


def closed_reason(tf, t_ms, now_ms):
    """(closed, reason) for a bar timestamp (ms) at clock now_ms, identical to S1 closed_reason."""
    if tf in OPEN_TF:
        return (t_ms <= now_ms, "closed" if t_ms <= now_ms else "end_time_after_now")
    if tf == "H4":
        if t_ms % _H4_MS != 0:
            return (False, "unaligned_h4_bucket")
        return (t_ms + _H4_MS <= now_ms, "closed" if t_ms + _H4_MS <= now_ms else "bucket_end_after_now")
    if tf == "D1":
        if not _closed_bj_midnight_ms(t_ms):
            return (False, "unaligned_d1_midnight")
        ok = t_ms + _D1_CLOSE_MS <= now_ms
        return (ok, "closed" if ok else "day_settlement_after_now")
    if tf == "W1":
        if not _closed_bj_midnight_ms(t_ms):
            return (False, "unaligned_week_midnight")
        ok = _closed_next_monday_ms(t_ms) <= now_ms
        return (ok, "closed" if ok else "week_end_after_now")
    if tf == "MO1":
        if not _closed_bj_midnight_ms(t_ms):
            return (False, "unaligned_month_midnight")
        ok = _closed_next_month_ms(t_ms) <= now_ms
        return (ok, "closed" if ok else "month_end_after_now")
    raise ValueError("unsupported timeframe for closed filter: %s" % tf)


# ---------------------------------------------------------------- T+N evaluation
def _feeds_base():
    """Load hub/feeds/base.py by path (no plugin scan, no network): only aggregate_daily is needed."""
    global _FB
    if _FB is None:
        p = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "feeds", "base.py")
        spec = importlib.util.spec_from_file_location("_screen_feeds_base", p)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _FB = mod
    return _FB


def _open_bars_ro(path):
    db = bars_db_file(path)
    if not os.path.isfile(db):
        return None
    try:
        uri = "file:" + db.replace("\\", "/") + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=5)
        conn.execute("SELECT 1 FROM bars LIMIT 1")
        return conn
    except sqlite3.Error:
        return None


class _BarsView:
    """Read-only access to the local bar store for one evaluation clock."""

    def __init__(self, conn, now_ms):
        self.conn = conn
        self.now_ms = now_ms
        self._derived = {}

    def close(self):
        if self.conn is not None:
            try:
                self.conn.close()
            except sqlite3.Error:
                pass

    def _query(self, symbol, tf, after_ms, limit=_FUTURE_ROWS_LIMIT):
        if self.conn is None:
            return []
        try:
            sql = ("SELECT time, close FROM bars WHERE source=? AND symbol=? AND tf=? ")
            args = ["sina", symbol, tf]
            if after_ms is not None:
                sql += "AND time * 1000 > ? "
                args.append(int(after_ms))
            sql += "ORDER BY time ASC LIMIT ?"
            args.append(int(limit))
            return [(int(r[0]), r[1]) for r in self.conn.execute(sql, args).fetchall()]
        except sqlite3.Error:
            return []

    def _derived_series(self, symbol, tf):
        key = (symbol, tf)
        if key in self._derived:
            return self._derived[key]
        rows = []
        d1 = self._query(symbol, "D1", None, _D1_ROWS_LIMIT)
        closed_d1 = []
        for t, c in d1:
            ok, _why = closed_reason("D1", t * 1000, self.now_ms)
            if ok and _is_num(c):
                closed_d1.append({"time": t, "open": c, "high": c, "low": c, "close": c, "volume": 0.0})
        if closed_d1:
            try:
                agg = _feeds_base().aggregate_daily(closed_d1, tf, "sina")
            except Exception:
                agg = []
            for b in agg:
                t = int(b["time"])
                ok, _why = closed_reason(tf, t * 1000, self.now_ms)
                if ok and _is_num(b.get("close")):
                    rows.append((t, b["close"]))
        self._derived[key] = rows
        return rows

    def future(self, symbol, tf, matched_ms):
        """Closed bars strictly after matched_ms, oldest first, as [(time_sec, close)]."""
        if tf in _DERIVE_UNITS:
            rows = self._derived_series(symbol, tf)
            return [(t, c) for (t, c) in rows if t * 1000 > matched_ms]
        out = []
        for t, c in self._query(symbol, tf, matched_ms):
            ok, _why = closed_reason(tf, t * 1000, self.now_ms)
            if ok and _is_num(c):
                out.append((t, c))
        return out


def _contract_expiry_ms(code):
    """(first ms after the delivery month, Beijing) for a month-contract code like AP2704; None otherwise."""
    m = re.fullmatch(r"[A-Za-z]+(\d{2})(\d{2})", str(code or "").strip())
    if not m:
        return None
    yy, mm = int(m.group(1)), int(m.group(2))
    if not (1 <= mm <= 12):
        return None
    year = 2000 + yy
    ny, nm = (year + 1, 1) if mm == 12 else (year, mm + 1)
    return int(datetime(ny, nm, 1, tzinfo=_TZ8).timestamp() * 1000)


def compute_outcome(trigger, run, horizon, n, now_ms, view):
    """One outcome record for (trigger, horizon) at clock now_ms (deterministic; no clock in the output)."""
    base = {"schemaVersion": SCHEMA_VERSION, "kind": "outcome", "triggerId": trigger["triggerId"],
            "runId": trigger["runId"], "horizon": horizon}

    def unavailable(reason):
        return dict(base, status="unavailable", evaluatedAt=None, bar=None, returnPct=None, reason=reason)

    price = trigger["triggerPrice"]
    if not (_is_num(price) and price > 0):
        return unavailable(REASON_BAD_PRICE)
    future = view.future(trigger["symbol"], run["timeframe"], trigger["matchedBar"]["time"])
    if len(future) >= n:
        t_sec, close = future[n - 1]
        ret = round((close - price) / price * 100.0, 9)
        if not math.isfinite(ret):
            return unavailable(REASON_BAD_PRICE)
        return dict(base, status="ready", evaluatedAt=t_sec * 1000, bar={"time": t_sec * 1000, "close": close},
                    returnPct=ret, reason=None)
    expiry = _contract_expiry_ms(trigger.get("code"))
    if expiry is not None and now_ms >= expiry:
        return unavailable(REASON_EXPIRED)
    return dict(base, status="pending", evaluatedAt=None, bar=None, returnPct=None, reason=REASON_INSUFFICIENT)


def evaluate_outcomes(now_ms=None, path=None, write=True):
    """Compute T+N outcomes for every stored trigger; append only missing/changed outcome records."""
    now = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    lp = log_file(path)
    with _file_lock(lock_file(path)):
        records = _read_lines(lp)
        state = _fold(records)
        per_h = {h: {s: 0 for s in OUTCOME_STATUSES} for h in HORIZON_IDS}
        changes = []
        view = _BarsView(_open_bars_ro(path), now)
        try:
            for trig in state["triggers"]:
                run = state["runs"][trig["runId"]]
                for horizon, n in HORIZONS:
                    rec = compute_outcome(trig, run, horizon, n, now, view)
                    per_h[horizon][rec["status"]] += 1
                    key = (trig["triggerId"], horizon)
                    existing = state["outcomes"].get(key)
                    if existing == rec:
                        continue
                    if existing is not None and existing["status"] == "ready":
                        continue            # a completed sample is final; later clocks never rewrite it
                    changes.append(rec)
        finally:
            view.close()
        if write and changes and state["triggers"]:
            _append_lines(lp, changes)
        return {
            "ok": True,
            "evaluatedAt": now,
            "runs": len(state["runs"]),
            "triggers": len(state["triggers"]),
            "byHorizon": per_h,
            "changes": len(changes),
            "appended": len(changes) if write else 0,
            "written": bool(write),
        }


# ---------------------------------------------------------------- stats (completed-sample denominator)
def _empty_group():
    return {
        "total": 0,
        "ready": 0,
        "pending": 0,
        "unavailable": 0,
        "completed": 0,
        "wins": 0,
        "avgReturnPct": None,
        "winRate": None,
        "unavailableReasons": {},
    }


def _finish_group(g, returns):
    g["completed"] = g["ready"]
    g["wins"] = sum(1 for r in returns if r > 0)
    if g["ready"] > 0:
        g["avgReturnPct"] = round(sum(returns) / g["ready"], 9)
        g["winRate"] = round(g["wins"] / g["ready"], 6)


def compute_stats(now_ms=None, path=None):
    """Forward stats from the folded log; pending/unavailable samples never enter the denominator."""
    state = read_state(path)
    by_h = {h: _empty_group() for h in HORIZON_IDS}
    returns = {h: [] for h in HORIZON_IDS}
    by_ct = {}
    for trig in state["triggers"]:
        run = state["runs"][trig["runId"]]
        ct = run["contractType"]
        grp = by_ct.setdefault(ct, {"runs": 0, "triggers": 0, "byHorizon": {h: _empty_group() for h in HORIZON_IDS}})
        grp["triggers"] += 1
        for h in HORIZON_IDS:
            out = state["outcomes"].get((trig["triggerId"], h))
            status = out["status"] if out else "pending"
            for bucket in (by_h[h], grp["byHorizon"][h]):
                bucket["total"] += 1
                bucket[status] += 1
                if status == "ready":
                    bucket.setdefault("_returns", []).append(out["returnPct"])
                elif status == "unavailable":
                    reason = out.get("reason") or "unknown"
                    bucket["unavailableReasons"][reason] = bucket["unavailableReasons"].get(reason, 0) + 1
    for ct, grp in by_ct.items():
        grp["runs"] = sum(1 for r in state["runs"].values() if r["contractType"] == ct)
        for h in HORIZON_IDS:
            g = grp["byHorizon"][h]
            _finish_group(g, g.pop("_returns", []))
    for h in HORIZON_IDS:
        g = by_h[h]
        _finish_group(g, g.pop("_returns", []))
    return {
        "schemaVersion": STATS_SCHEMA_VERSION,
        "generatedAt": int(now_ms) if now_ms is not None else int(time.time() * 1000),
        "log": os.path.abspath(log_file(path)),
        "runs": len(state["runs"]),
        "triggers": len(state["triggers"]),
        "outcomesRecorded": len(state["outcomes"]),
        "byHorizon": by_h,
        "byContractType": by_ct,
        "denominatorRule": "completed samples = status 'ready' only; pending and unavailable outcomes are reported "
                           "separately and never enter averages or win rates (never treated as 0)",
        "notes": [
            "ready = N-th closed bar after matchedBar in the same snapshot symbol/timeframe; returnPct = "
            "(close - triggerPrice) / triggerPrice * 100 rounded to 9 decimals; evaluatedAt = that bar's time",
            "pending = fewer than N verified closed future bars and the contract is not provably expired "
            "(insufficient_future_closed_bars)",
            "unavailable = invalid trigger price, or a month contract whose delivery month ended before N future "
            "bars existed (contract_expired_before_horizon; judge uses the end of the delivery month, Beijing)",
            "month contracts are never spliced across delivery months; main_continuous fallback runs are grouped "
            "separately under byContractType and keep their continuous-series rollover gaps",
            "W1/MO1 outcomes fold stored D1 rows with the hub's SINA calendar (same rule as derived hub bars)",
        ],
    }


# ---------------------------------------------------------------- CLI
def _summary_text(update, stats):
    lines = []
    if update is not None:
        lines.append("forward update: clock=%d triggers=%d changes=%d appended=%d written=%s"
                     % (update["evaluatedAt"], update["triggers"], update["changes"], update["appended"],
                        "yes" if update["written"] else "no (--no-update)"))
        for h in HORIZON_IDS:
            c = update["byHorizon"][h]
            lines.append("  %-4s ready=%d pending=%d unavailable=%d" % (h, c["ready"], c["pending"], c["unavailable"]))
    lines.append("forward stats: runs=%d triggers=%d outcomes=%d" % (stats["runs"], stats["triggers"],
                                                                     stats["outcomesRecorded"]))
    for h in HORIZON_IDS:
        g = stats["byHorizon"][h]
        lines.append("  %-4s total=%d ready=%d pending=%d unavailable=%d avg=%s win=%s"
                     % (h, g["total"], g["ready"], g["pending"], g["unavailable"],
                        "n/a" if g["avgReturnPct"] is None else "%.6f%%" % g["avgReturnPct"],
                        "n/a" if g["winRate"] is None else "%.4f" % g["winRate"]))
    for ct in sorted(stats["byContractType"]):
        grp = stats["byContractType"][ct]
        lines.append("  contractType=%s runs=%d triggers=%d" % (ct, grp["runs"], grp["triggers"]))
    lines.append("denominator: %s" % stats["denominatorRule"])
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Screening forward log: T+1/T+5/T+10 evaluator and stats (S6).")
    ap.add_argument("--data", default=None, help="data folder (default: TRADEX_DATA env or <repo>/data)")
    ap.add_argument("--now", type=int, default=None, help="evaluation clock in epoch ms (default: current time)")
    ap.add_argument("--no-update", action="store_true", help="compute outcomes/stats without appending records")
    ap.add_argument("--json", action="store_true", help="print one JSON object {update, stats}")
    args = ap.parse_args(argv)
    try:
        update = evaluate_outcomes(now_ms=args.now, path=args.data, write=not args.no_update)
        stats = compute_stats(now_ms=args.now, path=args.data)
    except (LogStoreError, LogValidationError) as e:
        print("forward: %s" % e, file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps({"update": update, "stats": stats}, ensure_ascii=False))
    else:
        print(_summary_text(update, stats))
    return 0


if __name__ == "__main__":
    sys.exit(main())
