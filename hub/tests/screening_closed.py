"""S1 closed-bar filter (closed_reason / closed_tf / closed_filter_clock / filter_closed_bars in hub/server.py
and GET /api/bars?...&closed=1).

Offline: no network. Uses the 34 fixed-clock cases frozen in docs/screening/fixtures/closed_cases.json plus
synthetic reason / alias / HTTP checks. The rule itself is frozen in docs/screening/contract.md section 6.
Covers:
  * all 34 fixture cases: filter_closed_bars keeps exactly expectedClosedTimes (and never mutates input);
  * every exclusion reason and the canonical-timeframe / clock parsing errors;
  * timeframe aliases W/1W -> W1 and M/1M -> MO1; D2 / N-week / unknown timeframes rejected;
  * /api/bars without `closed` is byte-for-byte the old path (forming bar included, no tf restriction);
  * /api/bars?closed=1 drops forming bars for native and derived (W/M) timeframes; bad tf / bad now -> 400
    before any feed call; closed=true accepted; default now = server clock; now=dataCutoff (G5-3) wins even
    when the server clock has crossed the H4/D1 boundary.

Run: .venv/Scripts/python.exe hub/tests/screening_closed.py
"""
import copy
import functools
import http.client
import json
import os
import sys
import tempfile
import threading
import time
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
ROOT = os.path.dirname(HUB)
os.environ["TRADEX_DATA"] = tempfile.mkdtemp(prefix="tradex-screening-closed-")
sys.path.insert(0, HUB)

import feeds              # noqa: E402
import server as SV       # noqa: E402  (import only: main() starts the threads, not the module)

fails = []


def ok(name, cond, detail=""):
    if not cond:
        fails.append(f"{name}  [{detail}]")


FIXTURE = os.path.join(ROOT, "docs", "screening", "fixtures", "closed_cases.json")
DOC = json.load(open(FIXTURE, encoding="utf-8"))
CASES = {c["id"]: c for c in DOC["cases"]}


def http_req(port, path, timeout=15):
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


def main():
    # ---- contract-level constants ---------------------------------------------------------------------------
    ok("34 frozen cases", len(DOC["cases"]) == 34 and DOC["version"] == "s0-closed-v1")
    ok("SCREEN_OPEN_PERIODS match the contract",
       tuple(SV.SCREEN_OPEN_PERIODS) == ("M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1", "MO1"))

    # ---- 34 fixture cases -----------------------------------------------------------------------------------
    bad = []
    for c in DOC["cases"]:
        before = copy.deepcopy(c["bars"])
        kept = SV.filter_closed_bars(c["tf"], c["bars"], c["nowMs"])
        if [b["time"] for b in kept] != c["expectedClosedTimes"]:
            bad.append((c["id"], [b["time"] for b in kept], c["expectedClosedTimes"]))
        if c["bars"] != before:
            bad.append((c["id"], "input mutated"))
        if any(id(b) not in {id(x) for x in c["bars"]} for b in kept):
            bad.append((c["id"], "kept bar is not an input dict"))
    ok("all 34 closed_cases.json cases match filter_closed_bars", not bad, str(bad[:3]))
    ok("every open period has at least one fixture case",
       {c["tf"] for c in DOC["cases"]} == {"M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1", "MO1"})

    # ---- closed_reason: each reason reachable ---------------------------------------------------------------
    def reason_of(cid, t_sec):
        c = CASES[cid]
        return SV.closed_reason(c["tf"], t_sec * 1000, c["nowMs"])

    reasons_seen = set()
    for c in DOC["cases"]:
        for b in c["bars"]:
            ok_closed, why = SV.closed_reason(c["tf"], int(b["time"]) * 1000, c["nowMs"])
            reasons_seen.add(why)
            ok(f"reason consistency {c['id']}", (b["time"] in c["expectedClosedTimes"]) == ok_closed, why)
    expect_reasons = {
        "closed": reason_of("m1_boundary_exact", CASES["m1_boundary_exact"]["bars"][0]["time"]) == (True, "closed"),
        "end_time_after_now": reason_of("m1_intraday_forming", CASES["m1_intraday_forming"]["bars"][-1]["time"])
        == (False, "end_time_after_now"),
        "bucket_end_after_now": reason_of("h4_bucket_forming", CASES["h4_bucket_forming"]["bars"][-1]["time"])
        == (False, "bucket_end_after_now"),
        "day_settlement_after_now": reason_of("d1_settlement_window", CASES["d1_settlement_window"]["bars"][-1]["time"])
        == (False, "day_settlement_after_now"),
        "week_end_after_now": reason_of("w1_week_boundary", CASES["w1_week_boundary"]["bars"][-1]["time"])
        == (False, "week_end_after_now"),
        "month_end_after_now": reason_of("mo1_month_boundary", CASES["mo1_month_boundary"]["bars"][-1]["time"])
        == (False, "month_end_after_now"),
        "unaligned_h4_bucket": reason_of("unaligned_h4_excluded", CASES["unaligned_h4_excluded"]["bars"][0]["time"])
        == (False, "unaligned_h4_bucket"),
        "unaligned_d1_midnight": reason_of("unaligned_d1_excluded", CASES["unaligned_d1_excluded"]["bars"][0]["time"])
        == (False, "unaligned_d1_midnight"),
        "unaligned_month_midnight": reason_of("unaligned_mo1_excluded",
                                              CASES["unaligned_mo1_excluded"]["bars"][0]["time"])
        == (False, "unaligned_month_midnight"),
    }
    ok("all fixture reasons resolved", all(expect_reasons.values()), str(expect_reasons))
    # synthetic: W1 unaligned (not covered by the frozen fixture)
    now_ms = CASES["w1_week_closed_monday"]["nowMs"]
    unaligned_week = int(time.mktime((2026, 12, 7, 1, 0, 0, 0, 0, -1))) * 1000  # 01:00 local, never Beijing midnight
    ok("W1 off-midnight bar is unaligned_week_midnight",
       SV.closed_reason("W1", unaligned_week, now_ms) == (False, "unaligned_week_midnight"))
    ok("all ten reasons are produced",
       reasons_seen | {"unaligned_week_midnight"} == {
           "closed", "end_time_after_now", "unaligned_h4_bucket", "bucket_end_after_now",
           "unaligned_d1_midnight", "day_settlement_after_now", "unaligned_week_midnight", "week_end_after_now",
           "unaligned_month_midnight", "month_end_after_now"},
       str(sorted(reasons_seen)))

    # ---- invalid timeframes ---------------------------------------------------------------------------------
    for tf in ("D2", "D15", "W2", "M2", "N2W", "H2", "S1", "", None, "MO2"):
        raised = False
        try:
            SV.filter_closed_bars(tf, [{"time": now_ms // 1000}], now_ms)
        except ValueError:
            raised = True
        ok(f"filter rejects unsupported tf {tf!r}", raised)
    raised = False
    try:
        SV.closed_reason("D2", now_ms, now_ms)
    except ValueError:
        raised = True
    ok("closed_reason rejects unsupported tf", raised)

    # ---- timeframe aliases ----------------------------------------------------------------------------------
    for raw, canon in (("W", "W1"), ("1W", "W1"), ("W1", "W1"), ("M", "MO1"), ("1M", "MO1"), ("MO1", "MO1"),
                       ("M1", "M1"), ("H4", "H4")):
        ok(f"closed_tf({raw}) -> {canon}", SV.closed_tf(raw) == canon)
    for raw in ("D2", "D15", "W2", "W15", "M2", "H2", "BOGUS", ""):
        raised = False
        try:
            SV.closed_tf(raw)
        except ValueError:
            raised = True
        ok(f"closed_tf rejects {raw!r}", raised)

    # alias filtering equals canonical filtering
    c = CASES["w1_week_boundary"]
    ok("tf alias W filters like W1", [b["time"] for b in SV.filter_closed_bars("W", c["bars"], c["nowMs"])]
       == c["expectedClosedTimes"])
    c = CASES["mo1_month_boundary"]
    ok("tf alias 1M filters like MO1", [b["time"] for b in SV.filter_closed_bars("1M", c["bars"], c["nowMs"])]
       == c["expectedClosedTimes"])

    # ---- clock parsing --------------------------------------------------------------------------------------
    canon, now_ms = SV.closed_filter_clock("M5")
    ok("default clock is server time in ms", canon == "M5" and abs(now_ms - time.time() * 1000) < 5000)
    ok("explicit now accepted", SV.closed_filter_clock("1W", str(1797834397000)) == ("W1", 1797834397000))
    ok("empty now = server clock", SV.closed_filter_clock("M1", "")[0] == "M1"
       and abs(SV.closed_filter_clock("M1", "")[1] - time.time() * 1000) < 5000)
    for bad_now in ("abc", "-1", "1.5", "1e3", "NaN"):
        raised = False
        try:
            SV.closed_filter_clock("M1", bad_now)
        except ValueError:
            raised = True
        ok(f"invalid now {bad_now!r} rejected", raised)
    raised = False
    try:
        SV.closed_filter_clock("D2", "not-a-number")
    except ValueError as e:
        raised = "timeframe" in str(e)
    ok("unsupported tf is rejected before now parsing", raised)

    # ---- malformed bars -------------------------------------------------------------------------------------
    good = {"time": now_ms // 1000, "open": 1, "high": 2, "low": 0.5, "close": 1.5, "volume": 3}
    mixed = [good, None, {"close": 1}, {"time": "1700000000"}, {"time": True}, {"time": float("nan")}, []]
    kept = SV.filter_closed_bars("M1", mixed, now_ms + 1000)
    ok("malformed bars dropped, good bar kept", len(kept) == 1 and kept[0] is good)
    ok("empty / None bars -> []", SV.filter_closed_bars("M1", [], now_ms) == []
       and SV.filter_closed_bars("M1", None, now_ms) == [])

    # ---- HTTP /api/bars -------------------------------------------------------------------------------------
    srv = SV.HubHTTPServer(("127.0.0.1", 0), functools.partial(SV.LabHandler, directory=SV.HERE))
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    feed_calls = {"n": 0}
    state = {"hist": [], "derived": []}

    def fake_hist(src, symbol, tf, limit, to_ms=None):
        feed_calls["n"] += 1
        return [dict(b) for b in state["hist"]]

    def fake_derived(src, symbol, tf, limit, to_ms=None):
        feed_calls["n"] += 1
        return [dict(b) for b in state["derived"]]

    orig_hist, orig_derived, orig_fn = SV.history_with_store, SV.derived_history, SV.history_fn
    SV.history_with_store = fake_hist
    SV.derived_history = fake_derived
    SV.history_fn = lambda src: (lambda *a, **k: [])
    try:
        case = CASES["m5_forming"]
        state["hist"] = case["bars"]
        now_raw = str(case["nowMs"])
        base = "/api/bars?source=sina&symbol=SINA_MA2701&tf=M5"

        st, body = http_req(port, base)
        ok("no closed param: old path returns all bars incl. forming",
           st == 200 and isinstance(body, list) and [b["time"] for b in body] == [b["time"] for b in case["bars"]])

        st, body = http_req(port, base + f"&closed=1&now={now_raw}")
        ok("closed=1 drops the forming bar", st == 200 and isinstance(body, list)
           and [b["time"] for b in body] == case["expectedClosedTimes"], f"{st} {body}")

        st, body = http_req(port, base + f"&closed=true&now={now_raw}")
        ok("closed=true is accepted like closed=1", st == 200
           and [b["time"] for b in body] == case["expectedClosedTimes"])

        st, body = http_req(port, base + f"&closed=0&now={now_raw}")
        ok("closed=0 keeps the old path", st == 200 and len(body) == len(case["bars"]))

        # default now = server clock: a past bar stays, a future bar is dropped
        now_sec = int(time.time())
        state["hist"] = [{"time": now_sec - 120, "open": 1, "high": 2, "low": 0.5, "close": 1.5, "volume": 3},
                         {"time": now_sec + 120, "open": 1, "high": 2, "low": 0.5, "close": 1.5, "volume": 3}]
        st, body = http_req(port, base + "&closed=1")
        ok("closed=1 without now uses the server clock", st == 200 and len(body) == 1
           and body[0]["time"] == now_sec - 120, f"{st} {body}")

        # rejected requests never touch a feed
        before = feed_calls["n"]
        for label, path in (
            ("bad now", base + "&closed=1&now=abc"),
            ("negative now", base + "&closed=1&now=-5"),
            ("unsupported tf D2", "/api/bars?source=sina&symbol=SINA_MA2701&tf=D2&closed=1&now=" + now_raw),
            ("unsupported tf M2", "/api/bars?source=sina&symbol=SINA_MA2701&tf=M2&closed=1&now=" + now_raw),
            ("derived but unopened tf D3", "/api/bars?source=sina&symbol=SINA_MA2701&tf=D3&closed=1&now=" + now_raw),
        ):
            st, body = http_req(port, path)
            ok(f"{label} -> 400 without feed call", st == 400 and isinstance(body, dict) and "error" in body,
               f"{st} {body}")
        ok("rejected closed requests made no feed call", feed_calls["n"] == before,
           f"{feed_calls['n'] - before} calls")

        # derived timeframes: alias W -> W1 closed month/week rules
        case = CASES["w1_week_boundary"]
        state["derived"] = case["bars"]
        st, body = http_req(port, f"/api/bars?source=sina&symbol=SINA_MA2701&tf=W&closed=1&now={case['nowMs']}")
        ok("tf=W&closed=1 uses W1 closed rule", st == 200
           and [b["time"] for b in body] == case["expectedClosedTimes"], f"{st} {body}")
        case = CASES["mo1_month_closed"]
        state["derived"] = case["bars"]
        st, body = http_req(port, f"/api/bars?source=sina&symbol=SINA_MA2701&tf=1M&closed=1&now={case['nowMs']}")
        ok("tf=1M&closed=1 uses MO1 closed rule", st == 200
           and [b["time"] for b in body] == case["expectedClosedTimes"], f"{st} {body}")

        # D1 and H4 through the route
        case = CASES["d1_settlement_window"]
        state["hist"] = case["bars"]
        st, body = http_req(port, "/api/bars?source=sina&symbol=SINA_MA2701&tf=D1&closed=1&now=" + str(case["nowMs"]))
        ok("tf=D1&closed=1 excludes today before 16:00", st == 200
           and [b["time"] for b in body] == case["expectedClosedTimes"])
        case = CASES["h4_bucket_boundary_exact"]
        state["hist"] = case["bars"]
        st, body = http_req(port, "/api/bars?source=sina&symbol=SINA_MA2701&tf=H4&closed=1&now=" + str(case["nowMs"]))
        ok("tf=H4&closed=1 keeps only finished 4h buckets", st == 200
           and [b["time"] for b in body] == case["expectedClosedTimes"])

        # G5-3 cross-boundary: screening sends now=dataCutoff (the run's closed-judgment clock). At dataCutoff
        # 11:59:59.900 the H4 08:00 bucket (closes 12:00) is not closed even if the server handles the request
        # after 12:00:00.100; omitting now still falls back to the server clock (ad-hoc reads only).
        case = CASES["h4_bucket_forming"]
        state["hist"] = case["bars"]
        cutoff_ms = 1797839999900            # 11:59:59.900
        server_ms = 1797840000100            # 12:00:00.100
        with mock.patch.object(SV.time, "time", return_value=server_ms / 1000.0):
            st_dc, body_dc = http_req(port, "/api/bars?source=sina&symbol=SINA_MA2701&tf=H4&closed=1&to=%d&now=%d" % (cutoff_ms, cutoff_ms))
            st_sv, body_sv = http_req(port, "/api/bars?source=sina&symbol=SINA_MA2701&tf=H4&closed=1")
        ok("H4 boundary: now=dataCutoff=11:59:59.900 excludes the 08:00 bucket even when the server clock is 12:00:00.100; omitting now uses the server clock and includes it",
           st_dc == 200 and [b["time"] for b in body_dc] == case["expectedClosedTimes"]
           and st_sv == 200 and [b["time"] for b in body_sv] == [b["time"] for b in case["bars"]],
           (st_dc, body_dc, st_sv, body_sv))

        # same boundary for D1: the settlement day becomes closed at +16h; dataCutoff just before it must exclude it
        case = CASES["d1_settlement_window"]
        state["hist"] = case["bars"]
        with mock.patch.object(SV.time, "time", return_value=server_ms / 1000.0):
            st_dc, body_dc = http_req(port, "/api/bars?source=sina&symbol=SINA_MA2701&tf=D1&closed=1&to=%d&now=%d" % (cutoff_ms, cutoff_ms))
            st_sv, body_sv = http_req(port, "/api/bars?source=sina&symbol=SINA_MA2701&tf=D1&closed=1")
        ok("D1 boundary: now=dataCutoff=11:59:59.900 excludes the day bar that closes at 12:00 even when the server clock is 12:00:00.100; omitting now includes it",
           st_dc == 200 and [b["time"] for b in body_dc] == case["expectedClosedTimes"]
           and st_sv == 200 and [b["time"] for b in body_sv] == [b["time"] for b in case["bars"]],
           (st_dc, body_dc, st_sv, body_sv))
    finally:
        SV.history_with_store, SV.derived_history, SV.history_fn = orig_hist, orig_derived, orig_fn
        srv.shutdown()
        srv.server_close()

    if fails:
        print(f"\n{len(fails)} screening_closed check(s) FAILED:")
        for f in fails:
            print("  -", f)
        sys.exit(1)
    print("all screening_closed checks passed")


if __name__ == "__main__":
    main()
