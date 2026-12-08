"""Real-data before/after for 建议 9 (H4 bucketed on the trading session).

This is an EVIDENCE generator, not a test: it needs the network (Sina A-shares, Binance public mirror). The
offline test is hub/tests/resample_session.py. Run it from the repo root:

    python scripts/evidence_h4_session.py

It writes CSVs into docs/acceptance/2026-12-08/ and prints the comparison. The "before" side is not a copy of
the old code: it is loaded from the baseline commit itself (git show d6c54ee:hub/feeds/base.py).
"""
import csv
import json
import os
import subprocess
import sys
import urllib.request
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "hub"))
OUT = os.path.join(ROOT, "docs", "acceptance", "2026-12-08")
TZ8 = timezone(timedelta(hours=8))
BASE_COMMIT = "d6c54ee"


def baseline_resample():
    """The resample() of the baseline commit, executed as its own module."""
    src = subprocess.run(["git", "show", f"{BASE_COMMIT}:hub/feeds/base.py"], cwd=ROOT, capture_output=True,
                         text=True, check=True).stdout
    tf_line = src[src.index("TF_SEC = {"):src.index("\n", src.index("TF_SEC = {")) + 1]
    body = src[src.index("def resample("):src.index("async def poll_stream")]
    ns = {}
    exec(compile(tf_line + "\n" + body, f"{BASE_COMMIT}:hub/feeds/base.py", "exec"), ns)
    return ns["resample"]


def fetch(url, headers=None):
    req = urllib.request.Request(url, headers=headers or {"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=25) as r:
        return r.read().decode("utf-8", "replace")


def sina_cn_h1(code="sh600519", datalen=1023):
    url = ("https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData"
           f"?symbol={code}&scale=60&ma=no&datalen={datalen}")
    rows = json.loads(fetch(url, {"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"}))
    out = []
    for r in rows:
        t = int(datetime.strptime(r["day"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=TZ8).timestamp())
        out.append({"time": t, "open": float(r["open"]), "high": float(r["high"]), "low": float(r["low"]),
                    "close": float(r["close"]), "volume": float(r.get("volume", 0))})
    out.sort(key=lambda b: b["time"])
    return out


def binance_m15(symbol="BTCUSDT", limit=1000):
    url = f"https://data-api.binance.vision/api/v3/klines?symbol={symbol}&interval=15m&limit={limit}"
    rows = json.loads(fetch(url))
    return [{"time": k[0] // 1000, "open": float(k[1]), "high": float(k[2]), "low": float(k[3]),
             "close": float(k[4]), "volume": float(k[5])} for k in rows]


def write_csv(path, bars, title):
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow([f"# {title}"])
        w.writerow(["local_time", "epoch", "open", "high", "low", "close", "volume"])
        for b in bars:
            w.writerow([datetime.fromtimestamp(b["time"], TZ8).strftime("%Y-%m-%d %H:%M"), b["time"],
                        b["open"], b["high"], b["low"], b["close"], b["volume"]])
    return path


def main():
    os.makedirs(OUT, exist_ok=True)
    from feeds.base import A_SHARE_SESSION, resample
    before = baseline_resample()

    # ---- A-shares: the whole point of the change -------------------------------------------------------
    h1 = sina_cn_h1()
    old = before(h1, "H1", "H4")
    new = resample(h1, "H1", "H4", session=A_SHARE_SESSION)
    write_csv(os.path.join(OUT, "h4_sh600519_before.csv"), old, f"SINAC_sh600519 H4 BEFORE ({BASE_COMMIT}, UTC grid)")
    write_csv(os.path.join(OUT, "h4_sh600519_after.csv"), new, "SINAC_sh600519 H4 AFTER (session 09:30-11:30 + 13:00-15:00)")
    days = len({datetime.fromtimestamp(b["time"], TZ8).date() for b in h1})
    print(f"sh600519 H1 source bars : {len(h1)} over {days} trading days "
          f"({datetime.fromtimestamp(h1[0]['time'], TZ8):%Y-%m-%d} .. {datetime.fromtimestamp(h1[-1]['time'], TZ8):%Y-%m-%d})")
    print(f"  BEFORE  {len(old):>4} H4 candles, {len(old) / days:.2f} per day, "
          f"stamps {sorted({datetime.fromtimestamp(b['time'], TZ8).strftime('%H:%M') for b in old})}")
    print(f"  AFTER   {len(new):>4} H4 candles, {len(new) / days:.2f} per day, "
          f"stamps {sorted({datetime.fromtimestamp(b['time'], TZ8).strftime('%H:%M') for b in new})}")
    print(f"  volume kept: before {sum(b['volume'] for b in old):,.0f}  after {sum(b['volume'] for b in new):,.0f}  "
          f"(source {sum(b['volume'] for b in h1):,.0f})")
    # every AFTER candle must equal the whole day's H1 extremes
    bad = 0
    for c in new:
        d = datetime.fromtimestamp(c["time"], TZ8).date()
        day_bars = [b for b in h1 if datetime.fromtimestamp(b["time"], TZ8).date() == d]
        if not day_bars:
            bad += 1
            continue
        if (c["open"] != day_bars[0]["open"] or c["close"] != day_bars[-1]["close"]
                or c["high"] != max(b["high"] for b in day_bars) or c["low"] != min(b["low"] for b in day_bars)
                or abs(c["volume"] - sum(b["volume"] for b in day_bars)) > 1e-6):
            bad += 1
    print(f"  AFTER candles that do NOT equal their day's H1 open/close/high/low/volume: {bad} of {len(new)}")
    print("  last 3 AFTER candles:")
    for c in new[-3:]:
        print("   ", datetime.fromtimestamp(c["time"], TZ8).strftime("%Y-%m-%d %H:%M"), c["open"], c["high"], c["low"], c["close"], f"{c['volume']:,.0f}")

    # ---- 24-hour market: must not move at all ----------------------------------------------------------
    m15 = binance_m15()
    old_c = before(m15, "M15", "H4")
    new_c = resample(m15, "M15", "H4")
    write_csv(os.path.join(OUT, "h4_btcusdt_before.csv"), old_c, f"BTCUSDT H4 BEFORE ({BASE_COMMIT})")
    write_csv(os.path.join(OUT, "h4_btcusdt_after.csv"), new_c, "BTCUSDT H4 AFTER (unchanged: no session passed)")
    print(f"\nBTCUSDT M15 source bars: {len(m15)}")
    print(f"  BEFORE {len(old_c)} H4 candles, AFTER {len(new_c)} H4 candles, identical: {old_c == new_c}")
    print(f"  stamps: {sorted({datetime.fromtimestamp(b['time'], timezone.utc).strftime('%H:%M') for b in new_c})} UTC")
    # ---- the same comparison on the local store's M15 (offline, five years deep) ----------------------
    try:
        import sqlite3
        db = os.environ.get("TRADEX_DATA") or os.path.join(ROOT, "data")
        conn = sqlite3.connect(os.path.join(db, "bars.db"))
        rows = conn.execute("SELECT time,open,high,low,close,volume FROM bars WHERE source='sina_cn' "
                            "AND symbol='SINAC_sh600519' AND tf='M15' ORDER BY time").fetchall()
        conn.close()
        if rows:
            m15cn = [{"time": r[0], "open": r[1], "high": r[2], "low": r[3], "close": r[4], "volume": r[5]} for r in rows]
            old_m = before(m15cn, "M15", "H4")
            new_m = resample(m15cn, "M15", "H4", session=A_SHARE_SESSION)
            write_csv(os.path.join(OUT, "h4_sh600519_m15_before.csv"), old_m, f"SINAC_sh600519 M15->H4 BEFORE ({BASE_COMMIT})")
            write_csv(os.path.join(OUT, "h4_sh600519_m15_after.csv"), new_m, "SINAC_sh600519 M15->H4 AFTER (session)")
            dcount = len({datetime.fromtimestamp(b["time"], TZ8).date() for b in m15cn})
            print(f"\nlocal store SINAC_sh600519 M15: {len(m15cn)} bars over {dcount} trading days")
            print(f"  BEFORE {len(old_m)} H4 candles ({len(old_m) / dcount:.2f}/day), AFTER {len(new_m)} ({len(new_m) / dcount:.2f}/day)")
            print(f"  volume kept: before {sum(b['volume'] for b in old_m):,.0f} after {sum(b['volume'] for b in new_m):,.0f} "
                  f"source {sum(b['volume'] for b in m15cn):,.0f}")
            print(f"  AFTER stamps: {sorted({datetime.fromtimestamp(b['time'], TZ8).strftime('%H:%M') for b in new_m})}")
    except Exception as e:
        print(f"\n(local store M15 comparison skipped: {e.__class__.__name__}: {e})")

    print(f"\nCSV written to {OUT}")


if __name__ == "__main__":
    main()
