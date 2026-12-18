"""Week/month bars folded from D1 must equal TradingView's own bars.

Fixture: MAF2027 (Zhengzhou methanol Jan 2027), 1D/1W/1M rows copied from TradingView's table view (2026-12-16).
The column rules were taken off TV itself:
  * a weekly bar starts on the first trading day of the calendar week (Monday, or Tuesday after a holiday)
  * a monthly bar starts on the first trading day of the calendar month
  * open = first day's open, high/low = extremes, close = last day's close
TradingView's daily close is the Exchange settlement price; its table rows were verified against Sina, whose daily
row carries "s" (settlement) next to "c" (last trade) — feeds/sina.py now uses "s" for a completed session.

The D1 export has a hole (2026-05-20 .. 2026-08-20); weeks/months touching it are excluded rather than faked.
    python hub/tests/timeframe_agg.py
"""
import csv, os, sys
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
from feeds.base import aggregate_daily, derived_days, derived_unit

TZ = timezone(timedelta(hours=8))


def read(name):
    rows = []
    with open(os.path.join(HERE, "fixtures", name), encoding="utf-8") as f:
        for r in csv.DictReader(f):
            d = datetime.strptime(r["date"], "%Y-%m-%d").replace(tzinfo=TZ)
            rows.append({"time": int(d.timestamp()), "open": float(r["open"]), "high": float(r["high"]),
                         "low": float(r["low"]), "close": float(r["close"]), "volume": 0.0})
    return rows


def iso(ts):
    return datetime.fromtimestamp(ts, TZ).date().isoformat()


fails = []
d1 = read("tv-maf2027-d1.csv")
for unit, fname, skip in (("W1", "tv-maf2027-w1.csv", None),
                          ("MO1", "tv-maf2027-1m.csv", ("2026-01",))):
    tv = read(fname)
    ours = {iso(b["time"]): b for b in aggregate_daily(d1, unit, "sina")}
    checked = 0
    for t in tv:
        key = iso(t["time"])
        # The D1 export now covers every trading day; only January is partial (TV has it from Jan 5, Sina's
        # history starts Jan 19).
        if unit == "MO1" and key[:7] == "2026-01":
            continue
        o = ours.get(key)
        checked += 1
        if o is None:
            fails.append(f"{unit} {key}: missing (TV has it)")
            continue
        for f in ("open", "high", "low", "close"):
            if abs(o[f] - t[f]) > 0.001:
                fails.append(f"{unit} {key} {f}: ours {o[f]} != TV {t[f]}")
    print(f"{unit}: checked {checked} of {len(tv)} TV bars")
    if checked == 0:
        fails.append(f"{unit}: nothing compared")

# the running week/month must stay a partial bar, not a dropped one
partial = aggregate_daily(d1, "W1", "sina")[-1]
if iso(partial["time"]) != "2026-12-14" or partial["close"] != d1[-1]["close"]:
    fails.append(f"W1 forming bar: {iso(partial['time'])} close {partial['close']}")
# a holiday week starts on its first trading day (TV: Thu 08 Oct '26 after National Day)
wk = aggregate_daily(d1, "W1", "sina")
starts = {iso(b["time"]) for b in wk}
if "2026-10-08" not in starts:
    fails.append("W1 holiday week should start 2026-10-08")

# N-day / N-week buckets folded from D1 for fxraptor (15D/45D/15W) and FM (2D/3D/2W/3W).
def mk(day, o, h, l, c, v=1.0):
    d = datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=TZ)
    return {"time": int(d.timestamp()), "open": o, "high": h, "low": l, "close": c, "volume": v}

syn = [
    mk("2026-01-01", 10, 12, 9, 11, 1), mk("2026-01-02", 11, 15, 10, 14, 2),
    mk("2026-01-03", 14, 16, 12, 13, 1), mk("2026-01-04", 13, 14, 8, 9, 2),
    mk("2026-01-05", 9, 11, 7, 10, 1), mk("2026-01-06", 10, 12, 9, 11, 2),
]
d2 = aggregate_daily(syn, "D2", "sina")
if [iso(b["time"]) for b in d2] != ["2026-01-01", "2026-01-03", "2026-01-05"]:
    fails.append("D2: bars should start on Jan 1 / 3 / 5, got " + str([iso(b["time"]) for b in d2]))
else:
    want = [(10, 15, 9, 14, 3), (14, 16, 8, 9, 3), (9, 12, 7, 11, 3)]
    for b, w in zip(d2, want):
        got = (b["open"], b["high"], b["low"], b["close"], b["volume"])
        if got != w:
            fails.append(f"D2 {iso(b['time'])} OHLCV {got} != {w}")
if derived_days("D15") != 15 or derived_days("W15") != 105:
    fails.append(f"derived_days wrong: D15={derived_days('D15')} W15={derived_days('W15')}")
for tf, want in (("15D", "D15"), ("D15", "D15"), ("2D", "D2"), ("3D", "D3"), ("4D", "D4"),
                 ("45D", "D45"), ("15W", "W15"), ("W15", "W15"), ("2W", "W2"), ("3W", "W3"),
                 ("W", "W1"), ("1M", "MO1"), ("D1", None), ("1D", None), ("7D", None), ("7W", None),
                 ("15M", None), ("30S", None)):
    if derived_unit(tf) != want:
        fails.append(f"derived_unit({tf!r}) = {derived_unit(tf)!r}, want {want!r}")

wk2 = aggregate_daily([
    mk(d, 20 + i, 21 + i, 19 + i, 20.5 + i, 1) for i, d in enumerate(
        ("2026-01-05", "2026-01-12", "2026-01-19", "2026-01-26", "2026-02-02"))
], "W2", "sina")
if [iso(b["time"]) for b in wk2] != ["2026-01-05", "2026-01-12", "2026-01-26"]:
    fails.append("W2: bars should start on Jan 5 / 12 / 26, got " + str([iso(b["time"]) for b in wk2]))
else:
    b = wk2[1]
    got = (b["open"], b["high"], b["low"], b["close"], b["volume"])
    if got != (21, 23, 20, 22.5, 2):
        fails.append(f"W2 Jan 12 OHLCV {got} != (21, 23, 20, 22.5, 2)")

print(f"{'FAIL ' + str(len(fails)) if fails else 'PASS'}  timeframe_agg")
for f in fails:
    print("  x " + f)
sys.exit(1 if fails else 0)
