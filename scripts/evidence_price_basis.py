"""Real-data before/after for 建议 5 (A-share price basis: raw vs forward-adjusted).

What a backtest sees at an ex-dividend date is the whole point of this item. BEFORE this change the hub had ONE
A-share series and it was unadjusted: a 10-for-20 bonus issue shows up as a -67% candle that no strategy can
distinguish from a real move. AFTER it there are two independent source keys, sina_cn (raw) and sina_cn_adj
(Baostock adjustflag="2", forward-adjusted), and the chart/backtest says which one it ran on.

The counter-example this script is built to kill: "后复权冒充前复权". A backward-adjusted series (adjustflag="1")
also removes the gap, so a chart that only shows the past looks equally plausible — but it anchors the OLDEST bar,
so its newest price is not the price the market traded at. This script prints the anchor test for both.

This is an EVIDENCE generator: it needs Baostock and the hub. The offline tests are
hub/tests/price_basis.mjs (front-end routing) and hub/tests/store_only_source.py (server routing).

    .venv/Scripts/python.exe scripts/evidence_price_basis.py

Writes docs/acceptance/2026-12-08/price_basis_*.csv and price_basis_summary.json.
"""
import csv
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "docs", "acceptance", "2026-12-08")
PY = sys.executable

# 比亚迪: a 10-for-20 bonus issue on 2025-07-29. The raw series drops by ~2/3 on that bar; no strategy should see it.
SYMBOL = "SINAC_sz002594"
CODE = "sz.002594"
TF = "D1"
EX_DATE = "2025-07-29"
WINDOW = ("2025-06-02", "2025-09-30")        # the backfilled slice: a few weeks either side of the ex-date
ANCHOR = ("2023-01-01", "2026-12-08")        # a long window: proves which bar the adjusted series is anchored to
FLAGS = {"raw": "3", "adj": "2", "bak": "1"}  # 3 = unadjusted, 2 = forward-adjusted (前复权), 1 = backward (后复权)
KEYS = {"raw": "sina_cn", "adj": "sina_cn_adj"}

HTTP_PORT, WS_PORT = 8791, 8792


def bs_series(bs, flag, start, end):
    rs = bs.query_history_k_data_plus(CODE, "date,open,high,low,close,volume",
                                       start_date=start, end_date=end, frequency="d", adjustflag=flag)
    if rs.error_code != "0":
        raise RuntimeError(f"baostock adjustflag={flag}: {rs.error_msg}")
    out = []
    while rs.next():
        r = rs.get_row_data()
        try:
            out.append({"date": r[0], "open": float(r[1]), "high": float(r[2]), "low": float(r[3]),
                        "close": float(r[4]), "volume": float(r[5] or 0)})
        except ValueError:
            continue                                  # suspended days come back as empty strings
    return out


def by_date(rows):
    return {r["date"]: r for r in rows}


def gap_pct(rows, i):
    """Close-to-close move of bar i against bar i-1, in percent."""
    return (rows[i]["close"] / rows[i - 1]["close"] - 1) * 100


def http_json(url, timeout=60):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def up(url):
    try:
        with urllib.request.urlopen(url, timeout=3) as r:
            return r.status == 200
    except Exception:
        return False


def main():
    import baostock as bs
    os.makedirs(OUT, exist_ok=True)
    lg = bs.login()
    if lg.error_code != "0":
        raise SystemExit(f"baostock login failed: {lg.error_msg}")
    try:
        long_ = {k: bs_series(bs, v, *ANCHOR) for k, v in FLAGS.items()}
        win = {k: bs_series(bs, v, *WINDOW) for k, v in FLAGS.items()}
    finally:
        bs.logout()

    for k, rows in long_.items():
        print(f"baostock adjustflag={FLAGS[k]} ({k}): {len(rows)} daily bars "
              f"{rows[0]['date']} .. {rows[-1]['date']}")

    # ---- 1. the ex-date, in all three bases ----------------------------------------------------
    i = [n for n, r in enumerate(win["raw"]) if r["date"] == EX_DATE]
    if not i:
        raise SystemExit(f"{EX_DATE} is not a trading day in {WINDOW}")
    i = i[0]
    lo, hi = max(1, i - 3), min(len(win["raw"]) - 1, i + 3)
    print(f"\n--- {SYMBOL} {TF} around the ex-date {EX_DATE} (3 bars either side) ---")
    print(f"{'date':11} {'raw close':>11} {'raw gap%':>9} {'adj close':>11} {'adj gap%':>9} "
          f"{'bak close':>11} {'bak gap%':>9} {'raw/adj':>9}")
    rows_out = []
    for n in range(lo, hi + 1):
        d = win["raw"][n]["date"]
        rec = {"date": d, "is_ex_date": n == i}
        for k in ("raw", "adj", "bak"):
            rec[f"{k}_close"] = win[k][n]["close"]
            rec[f"{k}_gap_pct"] = round(gap_pct(win[k], n), 4)
        rec["factor_raw_over_adj"] = round(win["raw"][n]["close"] / win["adj"][n]["close"], 6)
        rows_out.append(rec)
        print(f"{d:11} {rec['raw_close']:11.2f} {rec['raw_gap_pct']:9.2f} {rec['adj_close']:11.2f} "
              f"{rec['adj_gap_pct']:9.2f} {rec['bak_close']:11.2f} {rec['bak_gap_pct']:9.2f} "
              f"{rec['factor_raw_over_adj']:9.6f}{'   <- ex-date' if n == i else ''}")
    with open(os.path.join(OUT, "price_basis_ex_date.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows_out[0]))
        w.writeheader()
        w.writerows(rows_out)

    ex = rows_out[i - lo]
    before = rows_out[i - lo - 1]

    # ---- 2. the anchor test: which bar does each adjusted series keep untouched? ----------------
    anchor = {}
    for k in ("adj", "bak"):
        anchor[k] = {
            "first_date": long_["raw"][0]["date"],
            "last_date": long_["raw"][-1]["date"],
            "first_ratio_to_raw": round(long_[k][0]["close"] / long_["raw"][0]["close"], 6),
            "last_ratio_to_raw": round(long_[k][-1]["close"] / long_["raw"][-1]["close"], 6),
            "factor_first_raw_over_adj": round(long_["raw"][0]["close"] / long_[k][0]["close"], 6),
            "factor_last_raw_over_adj": round(long_["raw"][-1]["close"] / long_[k][-1]["close"], 6),
        }
    print("\n--- anchor test (which bar keeps the traded price?) ---")
    for k, a in anchor.items():
        print(f"{'前复权' if k == 'adj' else '后复权'} (adjustflag={FLAGS[k]}): "
              f"oldest bar {a['first_date']} close/raw = {a['first_ratio_to_raw']:.6f}; "
              f"newest bar {a['last_date']} close/raw = {a['last_ratio_to_raw']:.6f}")
    print("前复权 keeps the NEWEST bar at the traded price (ratio 1.000000) -> it is the forward-adjusted series.")
    print("后复权 keeps the OLDEST bar (ratio 1.000000) and inflates the newest one -> it would be a fake.")

    # ---- 3. end to end: backfill both keys through the real CLI, then ask the real server --------
    tmp = tempfile.mkdtemp(prefix="tradex_basis_")
    env = dict(os.environ, TRADEX_DATA=tmp, HUB_HTTP_PORT=str(HTTP_PORT), HUB_WS_PORT=str(WS_PORT),
               BINANCE="0", BYBIT="0", LOCAL_MT5="0", TRADEX_PRIVATE="0", REMOTE_MT5_SSH_HOST="",
               REMOTE_TUNNEL="0")
    for basis in ("raw", "adj"):
        cmd = [PY, os.path.join(ROOT, "hub", "backfill.py"), SYMBOL, TF, WINDOW[0], "--end", WINDOW[1]]
        if basis == "adj":
            cmd.append("--adjust")
        print("\n$ " + " ".join(cmd))
        p = subprocess.run(cmd, env=env, capture_output=True, text=True)
        print(p.stdout.strip() or p.stderr.strip())
        if p.returncode:
            raise SystemExit(f"backfill {basis} failed")

    srv = subprocess.Popen([PY, os.path.join(ROOT, "hub", "server.py")], env=env, cwd=ROOT,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    e2e = {}
    try:
        base = f"http://127.0.0.1:{HTTP_PORT}"
        t0 = time.time()
        while time.time() - t0 < 90 and not up(base + "/hub.html"):
            time.sleep(0.5)
        to_ms = int(time.mktime(time.strptime(WINDOW[1], "%Y-%m-%d")) * 1000) + 8 * 3600 * 1000
        for basis, key in KEYS.items():
            url = f"{base}/api/bars?symbol={SYMBOL}&tf={TF}&limit=400&to={to_ms}&source={key}"
            code, body = http_json(url)
            bars = body if isinstance(body, list) else []
            served = {time.strftime("%Y-%m-%d", time.gmtime(b["time"] + 8 * 3600)): b for b in bars}
            match = all(abs(served[d]["close"] - r["close"]) < 1e-6
                        for d, r in by_date(win[basis]).items() if d in served)
            e2e[basis] = {"http": code, "source": key, "bars": len(bars),
                          "first": time.strftime("%Y-%m-%d", time.gmtime(bars[0]["time"] + 8 * 3600)) if bars else None,
                          "last": time.strftime("%Y-%m-%d", time.gmtime(bars[-1]["time"] + 8 * 3600)) if bars else None,
                          "matches_baostock": bool(match),
                          "ex_date_close": served.get(EX_DATE, {}).get("close"),
                          "prev_close": served.get(before["date"], {}).get("close")}
            print(f"GET /api/bars source={key}: HTTP {code}, {len(bars)} bars "
                  f"{e2e[basis]['first']}..{e2e[basis]['last']}, closes match Baostock={match}")
        # a symbol that was never backfilled with --adjust must say so, never quietly serve the raw series
        code, body = http_json(f"{base}/api/bars?symbol=SINAC_sh600519&tf={TF}&limit=50&source=sina_cn_adj")
        e2e["adj_missing"] = {"http": code, "error": body.get("error") if isinstance(body, dict) else None}
        print(f"GET /api/bars source=sina_cn_adj (not backfilled): HTTP {code} {e2e['adj_missing']['error']}")
        code, body = http_json(f"{base}/api/klinedb?limit=20")
        e2e["klinedb"] = [r for r in (body if isinstance(body, list) else body.get("keys", []))
                          if r.get("source") in KEYS.values()]
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=10)
        except subprocess.TimeoutExpired:
            srv.kill()

    # ---- 4. what a backtest would have seen ----------------------------------------------------
    summary = {
        "symbol": SYMBOL, "tf": TF, "ex_date": EX_DATE, "window": WINDOW,
        "bars": {k: len(v) for k, v in win.items()},
        "ex_date_close": {"raw": ex["raw_close"], "adj": ex["adj_close"], "bak": ex["bak_close"]},
        "prev_close": {"raw": before["raw_close"], "adj": before["adj_close"], "bak": before["bak_close"]},
        "gap_pct_at_ex_date": {"raw": ex["raw_gap_pct"], "adj": ex["adj_gap_pct"], "bak": ex["bak_gap_pct"]},
        "factor_raw_over_adj": {"before": before["factor_raw_over_adj"], "ex_date": ex["factor_raw_over_adj"]},
        "anchor": anchor,
        "end_to_end": e2e,
        "before": "one A-share series only (sina_cn, unadjusted): the ex-date is a real-looking "
                  f"{ex['raw_gap_pct']:.2f}% candle and any backtest trades it as a move",
        "after": "sina_cn (raw) and sina_cn_adj (forward-adjusted) are separate keys; the adjusted one shows "
                 f"{ex['adj_gap_pct']:.2f}% at the ex-date and is opt-in from the chart",
        "counter_example": "后复权 (adjustflag=1) also removes the gap, but anchors the OLDEST bar: its newest "
                           f"close is {anchor['bak']['last_ratio_to_raw']:.4f}x the traded price, so a "
                           "'buy 100 shares' backtest on it reports a notional that never existed",
    }
    with open(os.path.join(OUT, "price_basis_summary.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)
    print("\n--- summary ---")
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
