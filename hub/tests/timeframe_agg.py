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
from feeds.base import aggregate_daily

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
for unit, fname, skip in (("W1", "tv-maf2027-w1.csv", ("2026-05-18", "2026-08-17")),
                          ("MO1", "tv-maf2027-1m.csv", ("2026-05", "2026-08"))):
    tv = read(fname)
    ours = {iso(b["time"]): b for b in aggregate_daily(d1, unit, "sina")}
    checked = 0
    for t in tv:
        key = iso(t["time"])
        if unit == "W1":
            if "2026-05-18" <= key <= "2026-08-17":
                continue
        else:
            # January starts before the D1 export does; May..August is the hole.
            if key[:7] == "2026-01" or "2026-05" <= key[:7] <= "2026-08":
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

print(f"{'FAIL ' + str(len(fails)) if fails else 'PASS'}  timeframe_agg")
for f in fails:
    print("  x " + f)
sys.exit(1 if fails else 0)
