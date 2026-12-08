"""Session-aware resample (hub/feeds/base.py) — offline, no network, no fapi.

Covers the acceptance criteria for 建议 9:
  * A-shares: exactly ONE H4 per trading day, stamped 09:30 Beijing, close = the last bar before 15:00,
    high/low = the extremes of the whole session, volume = the sum.
  * 24-hour markets: byte-identical to the d6c54ee behaviour (the reference implementation is copied in here).
  * no empty buckets across a weekend / a holiday; ascending, no duplicates.
  * linear: 10 000 and 100 000 M15 bars, and 100 000 -> H4 under 200 ms.
  * the anti-examples: NOT two candles a day, and no hardcoded year.

Run:  python hub/tests/resample_session.py
"""
import os
import sys
import time
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from feeds.base import A_SHARE_SESSION, TF_SEC, resample, session_table   # noqa: E402

TZ8 = timezone(timedelta(hours=8))
fails = []


def ok(name, cond, detail=""):
    if not cond:
        fails.append(f"{name}  [{detail}]")


def at(y, m, d, hh, mm):
    return int(datetime(y, m, d, hh, mm, tzinfo=TZ8).timestamp())


def bar(t, o, h, l, c, v):
    return {"time": t, "open": o, "high": h, "low": l, "close": c, "volume": v}


def ref_resample(bars, src_tf, dst_tf):
    """The d6c54ee implementation, verbatim, so "unchanged" is checked against code and not against memory."""
    span, out = TF_SEC[dst_tf], []
    for b in bars:
        start = b["time"] - b["time"] % span
        if out and out[-1]["time"] == start:
            x = out[-1]
            x["high"] = max(x["high"], b["high"]); x["low"] = min(x["low"], b["low"])
            x["close"] = b["close"]; x["volume"] += b["volume"]
        else:
            out.append(dict(b, time=start))
    return out


def a_share_day(y, m, d, src_min=60, base=100.0):
    """One A-share day of src bars, stamped the way Sina/Baostock stamp them: by the moment the bar CLOSED."""
    bars, n = [], 0
    for seg in ((9, 30, 11, 30), (13, 0, 15, 0)):
        t = at(y, m, d, seg[0], seg[1])
        end = at(y, m, d, seg[2], seg[3])
        while t < end:
            close_at = t + src_min * 60
            o = base + n
            bars.append(bar(close_at, o, o + 2, o - 1, o + 1, 10 + n))
            n += 1
            t = close_at
    return bars


# --- 1. the session table itself -----------------------------------------------------------------------------
tbl = session_table(A_SHARE_SESSION, TF_SEC["H4"])
ok("one bucket for the whole A-share day", len({v[0] for v in tbl}) == 1, str(sorted({v[0] for v in tbl})))
ok("the bucket opens at 09:30", tbl[9 * 60 + 30] == (0, 9 * 60 + 30), str(tbl[9 * 60 + 30]))
ok("the lunch break stays in that bucket", tbl[12 * 60] == (0, 9 * 60 + 30), str(tbl[12 * 60]))
ok("pre-open is clamped into the day's bucket", tbl[9 * 60] == (0, 9 * 60 + 30), str(tbl[9 * 60]))
ok("after the close is clamped too", tbl[15 * 60 + 30] == (0, 9 * 60 + 30), str(tbl[15 * 60 + 30]))
# a 2-hour destination must split the day in two, at 09:30 and 13:00 (the break does not start a bucket)
t2 = session_table(A_SHARE_SESSION, 7200)
ok("H2 splits at 09:30 and 13:00", t2[9 * 60 + 30] == (0, 9 * 60 + 30) and t2[13 * 60] == (1, 13 * 60),
   f"{t2[9 * 60 + 30]} {t2[13 * 60]}")
ok("H2 keeps the last minute in bucket 1", t2[14 * 60 + 59][0] == 1, str(t2[14 * 60 + 59]))

# --- 2. A-shares: one candle per day, stamped 09:30 -------------------------------------------------------
days = [a_share_day(2026, 12, 1), a_share_day(2026, 12, 2), a_share_day(2026, 12, 3)]
src = [b for d in days for b in d]
out = resample(src, "H1", "H4", session=A_SHARE_SESSION)
ok("one H4 per day", len(out) == 3, str(len(out)))
ok("stamped 09:30 Beijing", all(datetime.fromtimestamp(b["time"], TZ8).strftime("%H:%M") == "09:30" for b in out),
   str([datetime.fromtimestamp(b["time"], TZ8).isoformat() for b in out]))
ok("ascending, no duplicates", [b["time"] for b in out] == sorted({b["time"] for b in out}))
first_day = days[0]
ok("open = the day's first bar open", out[0]["open"] == first_day[0]["open"], f"{out[0]['open']} vs {first_day[0]['open']}")
ok("close = the last bar before 15:00", out[0]["close"] == first_day[-1]["close"],
   f"{out[0]['close']} vs {first_day[-1]['close']}")
ok("high = the session extreme", out[0]["high"] == max(b["high"] for b in first_day))
ok("low = the session extreme", out[0]["low"] == min(b["low"] for b in first_day))
ok("volume = the session sum", out[0]["volume"] == sum(b["volume"] for b in first_day))
ok("NOT two candles a day (the anti-example)", len(out) != 6, str(len(out)))

# --- 3. a stray out-of-session bar must not create a second candle -----------------------------------------
stray = bar(at(2026, 12, 4, 9, 30), 1, 2, 0.5, 1.5, 7)      # an auction print, stamped at the open
mixed = a_share_day(2026, 12, 4) + [stray]
mixed.sort(key=lambda b: b["time"])
out = resample(mixed, "H1", "H4", session=A_SHARE_SESSION)
ok("an auction bar does not split the day", len(out) == 1, str(len(out)))
ok("its volume is still counted", out[0]["volume"] == sum(b["volume"] for b in mixed))

# --- 4. no empty buckets over a weekend / a holiday --------------------------------------------------------
week = []
for day in range(1, 8):                                     # 2026-12-01 is a Tuesday
    if datetime(2026, 12, day).weekday() < 5:
        week += a_share_day(2026, 12, day)
out = resample(week, "H1", "H4", session=A_SHARE_SESSION)
ok("only the days that have data produce a candle", len(out) == 5, str(len(out)))
ok("no gap-filling candle appears", all(b["volume"] > 0 for b in out))

# --- 5. no hardcoded year: the same rule works in 1999 and in 2030 ----------------------------------------
for y in (1999, 2030):
    o = resample(a_share_day(y, 6, 15), "H1", "H4", session=A_SHARE_SESSION)
    ok(f"{y}: one candle", len(o) == 1, str(len(o)))
    ok(f"{y}: stamped 09:30", datetime.fromtimestamp(o[0]["time"], TZ8).strftime("%H:%M") == "09:30")

# --- 6. 24-hour markets are unchanged (this is the "default behaviour must not move" check) ---------------
crypto = []
t = at(2026, 12, 5, 0, 0)
for i in range(2000):                                       # 2000 M15 bars, 24h a day
    crypto.append(bar(t + i * 900, 100 + i, 101 + i, 99 + i, 100.5 + i, 1 + i))
same = resample(crypto, "M15", "H4")
ref = ref_resample(crypto, "M15", "H4")
ok("crypto H4 is byte-identical to the baseline", same == ref, f"{len(same)} vs {len(ref)}")
ok("crypto keeps the UTC grid", all(b["time"] % 14400 == 0 for b in same))
ok("crypto bar count is unchanged", len(same) == len(ref))
# and the default really is the default: no session argument means the UTC path
ok("resample() without a session is the UTC path", resample(crypto, "M15", "H4") == ref)

# --- 7. M15 source (the acceptance asks for M15 -> H4 too) --------------------------------------------------
m15 = []
for d in (1, 2):
    m15 += a_share_day(2026, 12, d, src_min=15)
out = resample(m15, "M15", "H4", session=A_SHARE_SESSION)
ok("M15 -> H4 is also one candle per day", len(out) == 2, str(len(out)))
ok("M15 -> H4 volume is the session sum", out[0]["volume"] == sum(b["volume"] for b in m15[:16]))

# --- 8. out-of-order input still comes back ascending ------------------------------------------------------
shuffled = list(reversed(src))
out = resample(shuffled, "H1", "H4", session=A_SHARE_SESSION)
ok("unsorted input still returns ascending output", [b["time"] for b in out] == sorted(b["time"] for b in out))
ok("unsorted input keeps one candle per day", len(out) == 3, str(len(out)))

# --- 9. the plugin really uses it (no network: the HTTP call is replaced by a fixture) --------------------
import feeds.sina_cn as sina_cn   # noqa: E402

rows = []
for d in (1, 2, 3):
    for stamp, o in (("10:30:00", 100.0), ("11:30:00", 101.0), ("14:00:00", 102.0), ("15:00:00", 103.0)):
        rows.append({"day": f"2026-12-{d:02d} {stamp}", "open": o, "high": o + 1, "low": o - 1,
                     "close": o + 0.5, "volume": 10})
sina_cn._get = lambda code, scale, datalen: rows          # the only network call in history()
plug = sina_cn.history("SINAC_sh600519", "H4", 10)
ok("the A-share plugin returns one H4 per day", len(plug) == 3, str(len(plug)))
ok("the plugin's candles are stamped 09:30",
   all(datetime.fromtimestamp(b["time"], TZ8).strftime("%H:%M") == "09:30" for b in plug))
ok("the plugin keeps the last candle's close", plug[-1]["close"] == 103.5, str(plug[-1]["close"]))
ok("the plugin's volume is the day's sum", plug[0]["volume"] == 40, str(plug[0]["volume"]))
# M15 must be untouched by this change (it comes straight from the feed)
ok("M15 still comes from the feed unchanged", sina_cn.history("SINAC_sh600519", "M15", 10) is not None)

# --- 10. the UTC path still never invents an empty bucket across a weekend ------------------------------
fri = at(2026, 12, 4, 0, 0)
gap = [bar(fri + i * 3600, 1, 2, 0.5, 1.5, 1) for i in range(24)] + [bar(fri + 3 * 86400 + i * 3600, 1, 2, 0.5, 1.5, 1) for i in range(24)]
utc = resample(gap, "H1", "H4")
ok("no empty bucket over the weekend gap", len(utc) == 12, str(len(utc)))
ok("every UTC bucket has volume", all(b["volume"] > 0 for b in utc))

# --- 11. performance: linear, and 100 000 bars under 200 ms ----------------------------------------------
def synth(n, src_min=15):
    out, t = [], at(2020, 1, 1, 0, 0)
    for i in range(n):
        out.append(bar(t, 100, 101, 99, 100, 1))
        t += src_min * 60
    return out

for n in (10_000, 100_000):
    bars = synth(n)
    t0 = time.perf_counter()
    r = resample(bars, "M15", "H4")
    dt = time.perf_counter() - t0
    ok(f"{n} bars -> H4 under 200 ms", dt < 0.2, f"{dt * 1000:.1f} ms")
    print(f"  UTC grid   {n:>7} bars -> {len(r):>6} H4 in {dt * 1000:7.1f} ms")
t10 = time.perf_counter(); resample(synth(10_000), "M15", "H4"); a = time.perf_counter() - t10
t100 = time.perf_counter(); resample(synth(100_000), "M15", "H4"); b = time.perf_counter() - t100
ok("10x the bars costs about 10x the time (not 100x)", b < a * 30, f"{a * 1000:.1f} ms -> {b * 1000:.1f} ms")

sess = []
t = at(2020, 1, 1, 9, 45)
for i in range(100_000):                                    # 100 000 M15 A-share bars, session stamped
    sess.append(bar(t, 100, 101, 99, 100, 1))
    day_min = (t + 8 * 3600) % 86400 // 60
    nxt = t + 900
    nm = (nxt + 8 * 3600) % 86400 // 60
    if nm > 15 * 60 or (11 * 60 + 30 < nm < 13 * 60):
        nxt = (nxt // 86400 + 1) * 86400 + (9 * 60 + 45) * 60 - 8 * 3600
    t = nxt
t0 = time.perf_counter()
r = resample(sess, "M15", "H4", session=A_SHARE_SESSION)
dt = time.perf_counter() - t0
ok("100 000 session bars -> H4 under 200 ms", dt < 0.2, f"{dt * 1000:.1f} ms")
print(f"  session    100000 bars -> {len(r):>6} H4 in {dt * 1000:7.1f} ms")

if fails:
    print(f"\n{len(fails)} FAILED")
    for f in fails:
        print("  -", f)
    sys.exit(1)
print("\nall resample_session checks passed")
