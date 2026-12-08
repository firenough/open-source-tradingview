"""Backfill data/bars.db with deep A-share history from Baostock (free, no key).

Why: the chart feeds cannot go back in time. Sina CN returns at most 1023 bars per request and cannot page
back; Eastmoney's minute feed keeps only ~500 bars. So a /api/bars request can never see more than the last
few weeks of M15 — which is far too little for a backtest.

Baostock serves the same raw (unadjusted) prices as Sina, minute bars back to 2015, and pages by date range.
This script pulls a date range once and writes it into the same store the server reads (the folder .env points at), so afterwards
/api/bars answers from "Baostock history + Sina live tail" without the chart knowing the difference.

Adjusted prices (2026-12-08): --adjust stores Baostock's FORWARD-adjusted series (adjustflag="2") under its own
source key, sina_cn_adj, next to the unadjusted one. The two never overwrite each other: a split or a dividend is
a real gap in the raw series and a fake one in the adjusted series, and a backtest has to be able to say which it
ran on. The chart still opens on the unadjusted series; the adjusted one is opt-in.

Usage:
    python hub/backfill.py SINAC_sh600519 M15 2022-01-01
    python hub/backfill.py SINAC_sh600519 D1 2010-01-01
    python hub/backfill.py SINAC_sh600519 M15 2022-01-01 --dry-run
    python hub/backfill.py SINAC_sh600519 D1 2010-01-01 --adjust        # -> source key sina_cn_adj

Symbols follow the feed's ticker format (SINAC_sh600519, SINAC_sz000001, SINAC_sh000001 for indices).
Requires: pip install baostock
"""
import argparse
import os
import sys
import time
from datetime import datetime, timedelta, timezone

# The server reads its data folder from .env (TRADEX_DATA); without this the backfill wrote to the repository's
# data/bars.db while the server read runtime-data/bars.db, and the bars never showed up. Same reader as server.py,
# applied before bars_store is imported (it resolves the path at import time).
HERE = os.path.dirname(os.path.abspath(__file__))


def _load_env(path):
    """.env reader (KEY=VALUE). Real environment variables win, so TRADEX_DATA=... on the command line still wins."""
    try:
        for line in open(path, encoding="utf-8"):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    except OSError:
        pass


_load_env(os.path.join(HERE, "..", ".env"))
_load_env(os.path.join(HERE, ".env"))

TZ8 = timezone(timedelta(hours=8))
FREQ = {"M5": "5", "M15": "15", "M30": "30", "H1": "60", "D1": "d"}
CHUNK_DAYS = 730          # two-year slices: keeps each Baostock query short and shows progress
# Baostock's own codes: "3" = unadjusted (what the live feed shows), "2" = forward-adjusted (前复权).
# "1" (backward-adjusted) is deliberately not offered: it keeps the gap AFTER the ex-date, which is exactly the
# gap a backtest must not see, and would look like a working adjustment on a chart that only shows the past.
ADJUST_FLAG = {"raw": "3", "adj": "2"}
SOURCE_KEY = {"raw": "sina_cn", "adj": "sina_cn_adj"}


def to_baostock(symbol):
    """SINAC_sh600519 -> sh.600519 (Baostock's own code format)."""
    code = symbol[6:] if symbol.startswith("SINAC_") else symbol
    if "." in code:
        return code
    if len(code) < 8 or not code[:2] in ("sh", "sz", "bj"):
        raise SystemExit(f"not an A-share ticker: {symbol} (expected SINAC_sh600519 / SINAC_sz000001)")
    return f"{code[:2]}.{code[2:]}"


def bar_time(date_str, time_str, daily):
    """Baostock 'time' is YYYYMMDDHHMMSSsss; bar open time in Beijing time."""
    if daily:
        dt = datetime.strptime(date_str, "%Y-%m-%d")
    else:
        dt = datetime.strptime(date_str + time_str[8:12], "%Y-%m-%d%H%M")
    return int(dt.replace(tzinfo=TZ8).timestamp())


def fetch(bs, code, freq, start, end, adjust="3"):
    # A daily row has no intraday time column, and asking for "time" with frequency="d" is rejected by Baostock
    # (error 10004012) — which is why the daily backfill used to fail outright.
    daily = freq == "d"
    fields = "date,open,high,low,close,volume" if daily else "date,time,open,high,low,close,volume"
    rs = bs.query_history_k_data_plus(code, fields, start_date=start, end_date=end, frequency=freq,
                                      adjustflag=adjust)
    if rs.error_code != "0":
        raise RuntimeError(f"baostock: {rs.error_msg}")
    out = []
    while rs.next():
        r = rs.get_row_data()
        try:
            if daily:
                out.append({"time": bar_time(r[0], "", True), "open": float(r[1]), "high": float(r[2]),
                            "low": float(r[3]), "close": float(r[4]), "volume": float(r[5] or 0)})
            else:
                out.append({"time": bar_time(r[0], r[1], False), "open": float(r[2]), "high": float(r[3]),
                            "low": float(r[4]), "close": float(r[5]), "volume": float(r[6] or 0)})
        except (ValueError, IndexError):
            continue    # suspended days come back as empty strings
    return out


def main():
    ap = argparse.ArgumentParser(description="Backfill data/bars.db with Baostock history")
    ap.add_argument("symbol", help="feed ticker, e.g. SINAC_sh600519")
    ap.add_argument("tf", choices=sorted(FREQ), help="timeframe")
    ap.add_argument("start", help="YYYY-MM-DD")
    ap.add_argument("--end", default=datetime.now(TZ8).strftime("%Y-%m-%d"))
    ap.add_argument("--dry-run", action="store_true", help="fetch and report, write nothing")
    ap.add_argument("--adjust", action="store_true",
                    help="store the FORWARD-adjusted (前复权) series under source key sina_cn_adj instead of the raw one")
    a = ap.parse_args()

    code, freq = to_baostock(a.symbol), FREQ[a.tf]
    basis = "adj" if a.adjust else "raw"
    source_key, adjust = SOURCE_KEY[basis], ADJUST_FLAG[basis]
    try:
        import baostock as bs
    except ImportError:
        raise SystemExit("baostock is not installed: .venv/Scripts/python.exe -m pip install baostock")
    sys.path.insert(0, __file__.rsplit("\\", 1)[0].rsplit("/", 1)[0])
    import bars_store
    # Say which store this run writes to: the one the server reads is decided by .env, and a silent mismatch is
    # exactly what made a backfill invisible to the chart.
    print(f"bars.db: {bars_store.DB}   (TRADEX_DATA={os.environ.get('TRADEX_DATA') or 'not set, default'})", flush=True)
    lg = bs.login()
    if lg.error_code != "0":
        raise SystemExit(f"baostock login failed: {lg.error_msg}")

    t0 = time.time()
    total = 0
    try:
        day = datetime.strptime(a.start, "%Y-%m-%d")
        last = datetime.strptime(a.end, "%Y-%m-%d")
        while day <= last:
            chunk_end = min(day + timedelta(days=CHUNK_DAYS - 1), last)
            bars = fetch(bs, code, freq, day.strftime("%Y-%m-%d"), chunk_end.strftime("%Y-%m-%d"), adjust)
            if bars:
                if a.dry_run:
                    print(f"{day:%Y-%m-%d}..{chunk_end:%Y-%m-%d}: {len(bars)} bars "
                          f"({datetime.fromtimestamp(bars[0]['time'], TZ8):%Y-%m-%d %H:%M} .. "
                          f"{datetime.fromtimestamp(bars[-1]['time'], TZ8):%Y-%m-%d %H:%M})")
                else:
                    # force: a backfill is the deliberate way to correct stored bars (the store is insert-only otherwise).
                    bars_store.merge(source_key, a.symbol, a.tf, bars, force=True)
                    print(f"{day:%Y-%m-%d}..{chunk_end:%Y-%m-%d}: +{len(bars)} bars (total {total + len(bars)})",
                          flush=True)
                total += len(bars)
            day = chunk_end + timedelta(days=1)
    finally:
        bs.logout()

    span = ""
    if not a.dry_run:
        # Count and span from SQL: loading the whole key (10**7 rows) just to print a summary could exhaust memory.
        n, first, last = bars_store.key_stats(source_key, a.symbol, a.tf)
        if n:
            span = (f"; {source_key} now holds {n} bars "
                    f"({datetime.fromtimestamp(first, TZ8):%Y-%m-%d} .. "
                    f"{datetime.fromtimestamp(last, TZ8):%Y-%m-%d %H:%M})")
    print(f"done: {total} bars in {time.time() - t0:.1f}s "
          f"[{'前复权' if a.adjust else '不复权'} -> {source_key}]{span}")


if __name__ == "__main__":
    main()
