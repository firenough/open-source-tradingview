"""S1 pool API (hub/feeds/sina.py + GET /api/screening/pool in hub/server.py).

Offline: no network. Listing rows are stubbed, the pool cache lives in a throwaway TRADEX_DATA folder, and
the clock is fixed. Covers:
  * 36-product catalogue: exchange / multiplier / company margin rate tables, unique month codes, no *0 main
    contracts in the default pool, sorted by symbol, only the 9 v1 open periods;
  * company margin rule recomputable per instrument (3 lots <= 20,000 CNY), high-price / low-liquidity /
    missing-price / missing-spec instruments never enter the pool;
  * pool response validates against docs/screening/contract.schema.json "pool response";
  * poolVersion is a sha256 over contractType / asOf / mapping / periods / margin table / prices and changes
    when any of them changes, stable for identical inputs;
  * in-process cache (10 s), disk cache (24 h), corrupt / incomplete cache rejected;
  * main continuous fallback only when both the month listing and a valid cache are unavailable, never mixed,
    requested main_continuous rejected while months are available, total price failure rejected;
  * one symbol's bad quote only drops that symbol;
  * HTTP route status codes and schema-valid bodies; pure-memory snapshot < 200 ms.

Run: .venv/Scripts/python.exe hub/tests/screening_pool.py
"""
import functools
import hashlib
import http.client
import json
import os
import re
import sys
import tempfile
import threading
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
ROOT = os.path.dirname(HUB)
# A throwaway data folder, so this test never touches the user's symbols cache, pool cache or bars.db.
os.environ["TRADEX_DATA"] = tempfile.mkdtemp(prefix="tradex-screening-pool-")
sys.path.insert(0, HUB)

import feeds              # noqa: E402
from feeds import sina as S   # noqa: E402
import server as SV       # noqa: E402  (import only: main() starts the threads, not the module)

fails = []


def ok(name, cond, detail=""):
    if not cond:
        fails.append(f"{name}  [{detail}]")


T0 = 1797834397000          # 2026-12-21 14:26:37 Beijing, decoded 2026-12-21 14:25:58 snapshot
SCHEMA_PATH = os.path.join(ROOT, "docs", "screening", "contract.schema.json")
SCHEMA = json.load(open(SCHEMA_PATH, encoding="utf-8"))
POOL_SCHEMA = next(o for o in SCHEMA["oneOf"] if o.get("title") == "pool response")
INST_KEYS = list(SCHEMA["$defs"]["poolInstrument"]["required"])
VERSION_KEYS = ("symbol", "code", "exchange", "group", "assetClass", "status", "available", "liquidity",
                "minBars", "contractMultiplier", "marginRate", "marginPerLot", "margin3Lots",
                "marginSource", "marginVersion", "turnover")


# ---- minimal JSON Schema (2020-12 subset) validator, enough for the pool response ----------------------------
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
        if "exclusiveMinimum" in schema and value <= schema["exclusiveMinimum"]:
            errs.append(f"{path}: exclusiveMinimum")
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
    for sub in schema.get("allOf", []):
        errs += validate(sub, value, path)
    if "if" in schema and not validate(schema["if"], value, path):
        if "then" in schema:
            errs += validate(schema["then"], value, path)
        if "else" in schema:
            errs += validate(schema["else"], value, path)
    return errs


def pool_errors(pool):
    return validate(POOL_SCHEMA, pool)


# ---- fixtures ------------------------------------------------------------------------------------------------
def reset_cache(remove_file=True):
    S._POOL_MEM.update(at=0.0, key=None, data=None)
    if remove_file:
        for p in (S.POOL_CACHE, S.POOL_CACHE + ".tmp"):
            try:
                os.remove(p)
            except OSError:
                pass


def cap_price(product, idx, factor):
    mult, rate = S.SPECS[product][1], S.SPECS[product][2]
    cap = S.MARGIN_MAX_YUAN / (S.MARGIN_LOTS * mult * rate)
    return round(cap * factor, 2)


def make_rows(price_shift=0.0):
    rows = {}
    for idx, p in enumerate(S.NODES):
        price = cap_price(p, idx, 0.45 + 0.03 * (idx % 10))
        ex = S.SPECS[p][0].lower()
        months = [p + "2701", p + "2705"] + (["MA2710"] if p == "MA" else [])
        lst = [{"symbol": p + "0", "exchange": ex, "trade": price, "preclose": price, "volume": 1000 + idx,
                "position": 2000 + idx, "ticktime": "14:25:58", "tradedate": "2026-12-21"}]
        for k, m in enumerate(months):
            row = {"symbol": m, "exchange": ex, "trade": round(price + k + price_shift, 2), "preclose": price,
                   "volume": 500 + idx + k, "position": 800 + idx + k, "ticktime": "14:25:58",
                   "tradedate": "2026-12-21"}
            if p == "AP":       # 3 lots above 20,000 CNY -> excluded
                row["trade"] = cap_price(p, idx, 1.2)
            if p == "PF":       # no trade price -> excluded
                row["trade"] = None
            if p == "UR":       # no volume -> low liquidity, excluded
                row["volume"] = 0
            if p == "JD":       # no open interest -> low liquidity, excluded
                row.pop("position")
            lst.append(row)
        rows[p] = lst
    rows["RB"].append({"symbol": "XX2701", "exchange": "shfe", "trade": 100.0, "preclose": 100.0,
                       "volume": 10, "position": 10})   # wrong product prefix -> ignored
    return rows


DROP_PRODUCTS = {"AP", "PF", "UR", "JD"}


def price_of_inst(pool, symbol):
    """Recover the trade price the pool used from marginPerLot (test-side recomputation check)."""
    inst = next(i for i in pool["instruments"] if i["symbol"] == symbol)
    return inst["marginPerLot"] / (inst["contractMultiplier"] * inst["marginRate"])


def expected_version(pool):
    material = {
        "schema": "screen-pool-v1", "contractType": pool["contractType"], "asOf": int(pool["asOf"]),
        "mapping": [[p, S.SPECS[p][0]] for p in S.NODES],
        "periods": list(S.OPEN_PERIODS), "periodDepth": S.PERIOD_DEPTH,
        "marginPolicy": pool["marginPolicy"],
        "instruments": [[i[k] for k in VERSION_KEYS] for i in pool["instruments"]],
    }
    raw = json.dumps(material, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def http_json(port, path, timeout=15):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    c.putrequest("GET", path, skip_host=True, skip_accept_encoding=True)
    c.putheader("Host", f"127.0.0.1:{port}")
    c.endheaders()
    r = c.getresponse()
    data = r.read().decode("utf-8", "replace")
    c.close()
    try:
        body = json.loads(data)
    except ValueError:
        body = data
    return r.status, body


def start_http():
    srv = SV.HubHTTPServer(("127.0.0.1", 0), functools.partial(SV.LabHandler, directory=SV.HERE))
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, port


def main():
    # ---- static tables ---------------------------------------------------------------------------------------
    ok("36 products in SPECS and NODES", len(S.SPECS) == 36 and set(S.SPECS) == set(S.NODES) and len(S.NODES) == 36)
    ok("open periods are the 9 v1 periods",
       tuple(S.OPEN_PERIODS) == ("M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1", "MO1"))
    ok("periodDepth covers open periods", set(S.PERIOD_DEPTH) == set(S.OPEN_PERIODS))
    ok("margin policy constants", (S.MARGIN_LOTS, S.MARGIN_MAX_YUAN, S.MARGIN_BASIS) == (3, 20000, "company"))
    ok("margin table metadata", (S.MARGIN_TABLE_DATE, S.MARGIN_VERSION, S.MARGIN_SOURCE) ==
       ("2026-12-18", "2026-12-18-v1", "国金期货《客户保证金基数表20261218》"))
    bad_specs = [p for p, v in S.SPECS.items()
                 if v[0] not in ("SHFE", "INE", "DCE", "CZCE", "CFFEX", "GFEX")
                 or not (v[1] > 0) or not (0 < v[2] <= 1)]
    ok("every SPECS row has a valid exchange / multiplier / rate", not bad_specs, str(bad_specs))
    ok("SPECS covers SHFE INE DCE CZCE", {"SHFE", "INE", "DCE", "CZCE"} <= {v[0] for v in S.SPECS.values()})

    # ---- default listed-month snapshot -----------------------------------------------------------------------
    reset_cache()
    rows = make_rows()
    calls = {"n": 0}

    def fetcher():
        calls["n"] += 1
        return rows

    pool = S.pool_snapshot(now_ms=T0, rows_fetcher=fetcher)
    ok("HTTP-less pool response is schema valid", not pool_errors(pool), "; ".join(pool_errors(pool))[:400])
    ok("contractType listed_month, no fallback", pool["contractType"] == "listed_month" and pool["fallbackReason"] is None)
    ok("asOf is the listing fetch clock", pool["asOf"] == T0)
    ok("marginPolicy complete", pool["marginPolicy"] == {
        "lots": 3, "maxMarginYuan": 20000, "rateBasis": "company", "marginSource": S.MARGIN_SOURCE,
        "marginVersion": S.MARGIN_VERSION, "marginTableDate": "2026-12-18", "priceField": "trade"})

    insts = pool["instruments"]
    codes = [i["code"] for i in insts]
    expected_codes = sorted(
        m for p in S.NODES if p not in DROP_PRODUCTS
        for m in ([p + "2701", p + "2705"] + (["MA2710"] if p == "MA" else [])))
    ok("listed pool has exactly the eligible month contracts", codes == expected_codes,
       f"{len(codes)} vs {len(expected_codes)}")
    ok("code unique", len(codes) == len(set(codes)))
    ok("sorted by symbol", [i["symbol"] for i in insts] == sorted(i["symbol"] for i in insts))
    ok("no main continuous *0 in default pool",
       not any(i["code"] == p + "0" for i in insts for p in S.NODES) and all(re.fullmatch(r"[A-Z]+\d{4}", c) for c in codes))
    ok("symbol is SINA_<code>", all(i["symbol"] == "SINA_" + i["code"] for i in insts))
    ok("MA2710 (month code ending in 0) is kept",
       "MA2710" in codes and next(i["name"] for i in insts if i["code"] == "MA2710") == "甲醇2710")
    ok("dropped products absent",
       not any(re.match(r"([A-Z]+)\d{4}$", c).group(1) in DROP_PRODUCTS for c in codes))
    ok("wrong-prefix row ignored", "XX2701" not in codes and not any(c == "RB0" for c in codes))
    ok("one instrument per product dropped only its own symbols",
       any(c.startswith("RB") for c in codes) and any(c.startswith("AU") for c in codes))
    ok("exchange mapping matches SPECS",
       all(i["exchange"] == S.SPECS[re.match(r"([A-Z]+)\d{4}$", i["code"]).group(1)][0] for i in insts))
    ok("exchange in six-enum", {i["exchange"] for i in insts} <= {"SHFE", "INE", "DCE", "CZCE", "CFFEX", "GFEX"})
    ok("assetClass/status/available/liquidity/minBars",
       all(i["assetClass"] == "futures" and i["status"] == "active" and i["available"] is True
           and i["liquidity"] == "normal" and i["minBars"] == 1 for i in insts))
    ok("periods are exactly the open periods",
       all(i["periods"] == list(S.OPEN_PERIODS) for i in insts))
    ok("periodDepth is the source depth map",
       all(i["periodDepth"] == S.PERIOD_DEPTH for i in insts))
    ok("group from sina labels",
       next(i["group"] for i in insts if i["code"] == "RB2701") == "commodity"
       and next(i["group"] for i in insts if i["code"] == "AU2701") == "metal"
       and next(i["group"] for i in insts if i["code"] == "SC2701") == "energy")
    ok("name is product label + month",
       next(i["name"] for i in insts if i["code"] == "RB2701") == "螺纹钢2701"
       and next(i["name"] for i in insts if i["code"] == "MA2705") == "甲醇2705")

    # recompute margin + turnover from the raw rows
    raw = {r["symbol"]: r for p in rows for r in rows[p]}
    bad_margin = []
    for i in insts:
        r = raw[i["code"]]
        mult, rate = i["contractMultiplier"], i["marginRate"]
        ok_mult = (mult, rate) == (S.SPECS[re.match(r"([A-Z]+)\d{4}$", i["code"]).group(1)][1],
                                   S.SPECS[re.match(r"([A-Z]+)\d{4}$", i["code"]).group(1)][2])
        per_lot = r["trade"] * mult * rate
        three = per_lot * 3
        if not ok_mult or abs(i["marginPerLot"] - round(per_lot, 2)) > 0.005 \
                or abs(i["margin3Lots"] - round(three, 2)) > 0.005 or three > 20000 \
                or i["margin3Lots"] > 20000 or abs(i["turnover"] - round(r["trade"] * mult * r["volume"], 2)) > 0.005 \
                or i["marginSource"] != S.MARGIN_SOURCE or i["marginVersion"] != S.MARGIN_VERSION:
            bad_margin.append(i["code"])
    ok("margin and turnover recompute for every instrument", not bad_margin, str(bad_margin[:5]))
    ap_price = cap_price("AP", 0, 1.2)
    ok("high-price AP really exceeds the rule", 3 * ap_price * 10 * 0.13 > 20000)
    ok("poolVersion is a 64-hex sha256 of the documented material",
       re.fullmatch(r"[0-9a-f]{64}", pool["poolVersion"]) is not None
       and pool["poolVersion"] == expected_version(pool))

    # ---- cache ------------------------------------------------------------------------------------------------
    same = S.pool_snapshot(now_ms=T0 + 5000, rows_fetcher=fetcher)
    ok("in-process cache hit inside 10 s (no second fetch)", calls["n"] == 1 and same is pool)
    S.pool_snapshot(now_ms=T0 + 5000, requested_type="listed_month", rows_fetcher=fetcher)
    ok("requested_type has its own cache key", calls["n"] == 2)
    S.pool_snapshot(now_ms=T0 + 20000, rows_fetcher=fetcher)
    ok("in-process cache expires after 10 s", calls["n"] == 3)
    S.pool_snapshot(now_ms=T0 + 20000, force=True, rows_fetcher=fetcher)
    ok("force bypasses the in-process cache", calls["n"] == 4)
    ok("pool cache file written", os.path.isfile(S.POOL_CACHE))
    doc = json.load(open(S.POOL_CACHE, encoding="utf-8"))
    ok("pool cache holds fetchedAt and all 36 products",
       doc["fetchedAt"] == T0 + 20000 and doc["rows"] == rows)

    # drive the real fetch wrapper offline
    orig_listing_rows = S._listing_rows
    try:
        def good(code):
            return rows[code]
        S._listing_rows = good
        fetched = S._fetch_pool_rows()
        ok("_fetch_pool_rows slims rows for all 36 products",
           set(fetched) == set(S.NODES) and all(set(r) == {"symbol", "exchange", "trade", "preclose", "volume",
                                                           "position", "ticktime", "tradedate"}
                                                for v in fetched.values() for r in v))

        def boom(code):
            raise OSError("offline")
        S._listing_rows = boom
        ok("_fetch_pool_rows returns None on listing failure", S._fetch_pool_rows() is None)

        def no_months(code):
            return [rows[code][0]]   # main continuous only, no month contract
        S._listing_rows = no_months
        ok("_fetch_pool_rows treats a product without months as unavailable", S._fetch_pool_rows() is None)
    finally:
        S._listing_rows = orig_listing_rows

    # ---- disk cache use / expiry / rejection ------------------------------------------------------------------
    reset_cache(remove_file=False)
    good_pool = S.pool_snapshot(now_ms=T0 + 20000, rows_fetcher=fetcher)
    reset_cache(remove_file=False)   # memory cleared, disk cache (fetchedAt T0+20000) kept

    def fail_rows():
        return None

    disk = S.pool_snapshot(now_ms=T0 + 20000 + 3600_000, rows_fetcher=fail_rows)
    ok("valid 24 h disk cache serves listed_month after a listing failure",
       disk["contractType"] == "listed_month" and disk["fallbackReason"] is None
       and disk["asOf"] == T0 + 20000 and disk["instruments"] == good_pool["instruments"]
       and disk["poolVersion"] == good_pool["poolVersion"] and not pool_errors(disk))

    main_prices = {"RB": 3000.0, "AU": 20.0, "CU": 9999.0, "MA": 2500.0}

    def main_price(product):
        return main_prices.get(product)

    reset_cache(remove_file=False)
    expired = S.pool_snapshot(now_ms=T0 + 20000 + 86400_000 + 1, rows_fetcher=fail_rows,
                              price_fetcher=main_price)
    ok("expired disk cache -> main_continuous fallback with reason",
       expired["contractType"] == "main_continuous" and expired["fallbackReason"] == "month_list_unavailable"
       and expired["asOf"] == T0 + 20000 + 86400_000 + 1 and not pool_errors(expired),
       "; ".join(pool_errors(expired))[:200])
    mcodes = [i["code"] for i in expired["instruments"]]
    ok("fallback pool uses only *0 main contracts (no month mixing)",
       bool(mcodes) and all(c.endswith("0") and c[:-1] in S.NODES for c in mcodes)
       and len(mcodes) == len(set(mcodes)))
    ok("fallback margin rule still applied and prices from price_fetcher",
       set(mcodes) == {"RB0", "AU0", "MA0"}
       and next(i for i in expired["instruments"] if i["code"] == "RB0")["margin3Lots"]
       == round(3 * 3000.0 * 10 * 0.12, 2)
       and next(i for i in expired["instruments"] if i["code"] == "AU0")["margin3Lots"]
       == round(3 * 20.0 * 1000 * 0.23, 2))
    ok("fallback names are main continuous names and periods stay open-only",
       next(i["name"] for i in expired["instruments"] if i["code"] == "RB0") == "螺纹钢连续"
       and all(i["periods"] == list(S.OPEN_PERIODS) for i in expired["instruments"]))
    ok("fallback poolVersion differs from listed poolVersion", expired["poolVersion"] != good_pool["poolVersion"])
    ok("fallback poolVersion recomputes", expired["poolVersion"] == expected_version(expired))

    # corrupt and incomplete disk caches are rejected
    def write_cache(payload):
        with open(S.POOL_CACHE, "w", encoding="utf-8") as f:
            f.write(payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False))

    partial = {p: rows[p] for p in list(S.NODES)[:-1]}
    for label, payload in (("corrupt JSON", "{not json"), ("incomplete 35 products", {"fetchedAt": T0, "rows": partial}),
                           ("empty rows", {"fetchedAt": T0, "rows": {}})):
        reset_cache(remove_file=False)
        write_cache(payload)
        got = S.pool_snapshot(now_ms=T0 + 1000, rows_fetcher=fail_rows, price_fetcher=main_price)
        ok(f"{label} cache rejected -> fallback", got["contractType"] == "main_continuous"
           and got["fallbackReason"] == "month_list_unavailable")

    # ---- no fallback when months are fine; main_continuous request rejected ------------------------------------
    reset_cache()
    try:
        S.pool_snapshot(now_ms=T0, requested_type="main_continuous", rows_fetcher=fetcher)
        ok("explicit main_continuous rejected while months are listed", False)
    except S.PoolUnavailable as e:
        ok("explicit main_continuous rejected while months are listed", str(e) == "month_list_available")
    try:
        S.pool_snapshot(now_ms=T0, requested_type="bogus", rows_fetcher=fetcher)
        ok("invalid contractType raises ValueError", False)
    except ValueError:
        ok("invalid contractType raises ValueError", True)

    # single bad symbol never causes a whole-pool fallback (already in default pool: PF/UR/JD/AP dropped)
    ok("bad quotes dropped one symbol at a time", pool["contractType"] == "listed_month"
       and len(insts) == len(expected_codes) == 65)

    reset_cache()
    try:
        S.pool_snapshot(now_ms=T0, rows_fetcher=fail_rows, price_fetcher=lambda p: None)
        ok("no main price at all -> PoolUnavailable", False)
    except S.PoolUnavailable as e:
        ok("no main price at all -> PoolUnavailable", str(e) == "main_continuous_unavailable")
    ok("empty fallback is not cached", S._POOL_MEM["data"] is None)

    # ---- poolVersion sensitivity ------------------------------------------------------------------------------
    base = S.pool_snapshot(now_ms=T0, force=True, rows_fetcher=fetcher)
    same_again = S.pool_snapshot(now_ms=T0, force=True, rows_fetcher=fetcher)
    ok("same inputs and clock -> same poolVersion", base["poolVersion"] == same_again["poolVersion"])
    moved_clock = S.pool_snapshot(now_ms=T0 + 1, force=True, rows_fetcher=fetcher)
    ok("clock / asOf change -> new poolVersion", moved_clock["poolVersion"] != base["poolVersion"])
    moved_price = S.pool_snapshot(now_ms=T0, force=True, rows_fetcher=lambda: make_rows(price_shift=0.5))
    ok("price change -> new poolVersion", moved_price["poolVersion"] != base["poolVersion"])
    old_ver = S.MARGIN_VERSION
    try:
        S.MARGIN_VERSION = old_ver + "-test"
        moved_table = S.pool_snapshot(now_ms=T0, force=True, rows_fetcher=fetcher)
        ok("margin table version change -> new poolVersion", moved_table["poolVersion"] != base["poolVersion"])
    finally:
        S.MARGIN_VERSION = old_ver
    ex = S.SPECS["RB"][0]
    other_ex = "INE" if ex != "INE" else "SHFE"
    try:
        S.SPECS["RB"] = (other_ex,) + S.SPECS["RB"][1:]
        moved_map = S.pool_snapshot(now_ms=T0, force=True, rows_fetcher=fetcher)
        ok("exchange mapping change -> new poolVersion",
           moved_map["poolVersion"] != base["poolVersion"]
           and next(i for i in moved_map["instruments"] if i["code"] == "RB2701")["exchange"] == other_ex)
    finally:
        S.SPECS["RB"] = (ex,) + S.SPECS["RB"][1:]
    ok("main vs listed poolVersion differ", expired["poolVersion"] != base["poolVersion"])

    # ---- pure memory performance, no network ---------------------------------------------------------------
    reset_cache()
    orig_urlopen = urllib.request.urlopen

    def no_network(*a, **k):
        raise AssertionError("network access during pure-memory pool snapshot")
    urllib.request.urlopen = no_network
    try:
        t0 = time.perf_counter()
        S.pool_snapshot(now_ms=T0, force=True, rows_fetcher=fetcher)
        dt = time.perf_counter() - t0
    finally:
        urllib.request.urlopen = orig_urlopen
    ok("pure-memory snapshot < 200 ms", dt < 0.2, f"{dt * 1000:.1f} ms")

    # ---- HTTP route -------------------------------------------------------------------------------------------
    srv, port = start_http()
    orig_fetch, orig_main_price = S._fetch_pool_rows, S._main_price
    try:
        reset_cache()
        S._fetch_pool_rows = fetcher
        st, body = http_json(port, "/api/screening/pool")
        ok("GET /api/screening/pool 200 and schema valid", st == 200 and isinstance(body, dict)
           and not pool_errors(body), f"{st} {pool_errors(body) if isinstance(body, dict) else body}"[:300])
        ok("route default is listed_month without fallback",
           st == 200 and body.get("contractType") == "listed_month" and body.get("fallbackReason") is None)
        ok("route asOf is server clock in ms", st == 200 and abs(body["asOf"] - time.time() * 1000) < 60000)
        st, body2 = http_json(port, "/api/screening/pool?contractType=listed_month")
        ok("route accepts contractType=listed_month", st == 200 and body2.get("contractType") == "listed_month")
        st, body3 = http_json(port, "/api/screening/pool?contractType=main_continuous")
        ok("route refuses main_continuous while months exist (409)", st == 409
           and body3.get("reason") == "month_list_available", f"{st} {body3}")
        st, body4 = http_json(port, "/api/screening/pool?contractType=weekly")
        ok("route rejects unknown contractType (400)", st == 400 and "error" in body4)

        reset_cache()
        S._fetch_pool_rows = lambda: None
        S._main_price = main_price
        st, body5 = http_json(port, "/api/screening/pool")
        ok("route fallback returns main_continuous schema valid", st == 200 and body5.get("contractType") == "main_continuous"
           and body5.get("fallbackReason") == "month_list_unavailable" and not pool_errors(body5),
           f"{st} {pool_errors(body5) if isinstance(body5, dict) else body5}"[:300])

        reset_cache()
        S._main_price = lambda product: None
        st, body6 = http_json(port, "/api/screening/pool")
        ok("route returns 503 when even the fallback has no prices", st == 503
           and body6.get("reason") == "main_continuous_unavailable", f"{st} {body6}")
    finally:
        S._fetch_pool_rows, S._main_price = orig_fetch, orig_main_price
        srv.shutdown()
        srv.server_close()
        reset_cache()

    if fails:
        print(f"\n{len(fails)} screening_pool check(s) FAILED:")
        for f in fails:
            print("  -", f)
        sys.exit(1)
    print("all screening_pool checks passed")


if __name__ == "__main__":
    main()
