"""Shared helpers for chart-source plugins (see feeds/__init__.py for the plugin contract)."""
import asyncio, json, re, ssl, time, urllib.request

TF_SEC = {"M1": 60, "M5": 300, "M15": 900, "M30": 1800, "H1": 3600, "H4": 14400, "D1": 86400}
UA = {"User-Agent": "TradeX/1.0 (+https://github.com/saifullahshafin/open-source-tradingview)"}

def _ssl_context():
    """Use the operating system's certificate store when truststore is installed (fixes TLS errors on some PCs)."""
    try:
        import truststore
        return truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    except Exception:
        return ssl.create_default_context()

_CTX = _ssl_context()

def get_json(url, timeout=15, data=None, headers=None):
    h = dict(UA, **(headers or {}))
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=h)
    with urllib.request.urlopen(req, timeout=timeout, context=_CTX) as r:
        return json.loads(r.read())

def bar(t, o, h, l, c, v=0.0):
    return {"time": int(t), "open": float(o), "high": float(h), "low": float(l), "close": float(c), "volume": float(v)}

def resample(bars, src_tf, dst_tf, session=None):
    """Join bars of src_tf into dst_tf (for exchanges without 30m or 4h candles). Bars must be oldest first.

    session=None (the default, and what every 24-hour market uses) keeps the original behaviour: buckets on the
    UTC epoch grid, so H4 is 00/04/08/12/16/20 UTC. Pass a session (see A_SHARE_SESSION) to bucket on the
    market's own trading hours instead — on a market that trades four hours a day, a UTC grid cuts the day in
    two and an H4 candle means nothing.
    """
    span, out = TF_SEC[dst_tf], []
    if session is None:
        for b in bars:
            start = b["time"] - b["time"] % span
            if out and out[-1]["time"] == start:
                x = out[-1]
                x["high"] = max(x["high"], b["high"]); x["low"] = min(x["low"], b["low"])
                x["close"] = b["close"]; x["volume"] += b["volume"]
            else:
                out.append(dict(b, time=start))
        return out
    return _resample_session(bars, src_tf, span, session)


# ---- session-aware bucketing --------------------------------------------------------------------------------
# A session is {"tz": fixed UTC offset in hours, "segments": [(start_minute, end_minute), ...] in local wall
# clock, "label": "close"|"open"}. A-shares have no DST, so a fixed offset is exact; a market that does observe
# DST must not use this (its session would need a real zone).
#
# "label" says what a bar's timestamp means. Sina and Baostock stamp an A-share minute bar with the moment it
# CLOSED (the first M15 bar of the day is 09:45, the last is 15:00), so the bar covers (t - src_span, t]. Reading
# the stamp as an open time would push the 09:45 bar into the pre-open and leave the day's first hour outside
# the session.
A_SHARE_SESSION = {"tz": 8, "segments": [(9 * 60 + 30, 11 * 60 + 30), (13 * 60, 15 * 60)], "label": "close"}


def session_table(session, span):
    """minute of the local day -> (bucket index, that bucket's own open minute). Built once per resample call.

    `span` is the destination timeframe in SECONDS (TF_SEC); the table works in minutes, so it is converted here.
    A bucket holds `span` minutes of TRADING time: a break between segments does not start a new bucket, and a
    segment that follows a break continues the same bucket when the elapsed trading minutes have not reached the
    span yet (A-shares: 09:30-11:30 plus 13:00-15:00 is exactly 240 minutes = one H4).

    Minutes that are not inside a segment are clamped to the neighbouring bucket of the SAME day: before the
    open -> the day's first bucket, the lunch break -> the bucket that just ended, after the close -> the day's
    last bucket. That is what keeps "exactly one H4 per A-share day" true for a stray auction bar, and it never
    invents a price: the bar's own OHLCV still goes into the bucket, only its position is clamped.
    """
    segs = [(int(a), int(b)) for a, b in session["segments"]]
    if not segs or any(b <= a for a, b in segs):
        raise ValueError("session needs at least one non-empty segment")
    span = max(1, int(span) // 60)
    table = [None] * 1440
    elapsed, idx, opened = 0, 0, segs[0][0]
    for a, b in segs:
        for m in range(a, b):
            if elapsed and elapsed % span == 0:
                idx += 1
                opened = m                   # a new bucket starts inside this segment
            table[m] = (idx, opened)
            elapsed += 1
    # clamp the gaps: before the first segment, the breaks between segments, after the last one
    first = table[segs[0][0]]
    for m in range(segs[0][0] - 1, -1, -1):
        table[m] = first
    for (_, b1), (a2, _) in zip(segs, segs[1:]):
        for m in range(b1, a2):
            table[m] = table[b1 - 1]
    last = table[segs[-1][1] - 1]
    for m in range(segs[-1][1], 1440):
        table[m] = last
    if any(x is None for x in table):
        raise ValueError("session table is incomplete")
    return table


def _resample_session(bars, src_tf, span, session):
    """One pass, O(1) per bar: bucket by the trading session instead of the UTC grid."""
    table = session_table(session, span)
    tz = int(session.get("tz", 0)) * 3600
    src = TF_SEC[src_tf]
    label = session.get("label", "open")
    out, index, last_key, ordered = [], {}, None, True
    for b in bars:
        t = int(b["time"])
        cover = t - src if label == "close" else t      # the moment this bar's coverage starts
        local = cover + tz
        day = local // 86400
        idx, opened = table[(local % 86400) // 60]
        k = (day, idx)
        x = index.get(k)
        if x is None:
            x = dict(b, time=day * 86400 + opened * 60 - tz)
            index[k] = x
            out.append(x)
        else:
            x["high"] = max(x["high"], b["high"]); x["low"] = min(x["low"], b["low"])
            x["close"] = b["close"]; x["volume"] += b["volume"]
        if last_key is not None and k < last_key:
            ordered = False
        last_key = k
    if not ordered:
        # Bars must arrive oldest first (the same contract the UTC path has). A caller that breaks it still gets
        # ascending output instead of a silently scrambled series; the normal path never sorts.
        out.sort(key=lambda r: r["time"])
    return out

async def poll_stream(ws, history_fn, symbol, tf, source, history=1000, every=2.0):
    """Send history, then poll the newest bars every `every` seconds and send each change as a live bar.
    Works for any REST-only source; plugins with a websocket can provide their own stream()."""
    try:
        bars = await asyncio.to_thread(history_fn, symbol, tf, history, None)
    except Exception as e:
        await ws.send(json.dumps({"type": "error", "msg": f"{source} history failed: {e}"}))
        return
    if not bars:
        await ws.send(json.dumps({"type": "error", "msg": f"{source}: no candles for {symbol} {tf}"}))
        return
    await ws.send(json.dumps({"type": "history", "bars": bars, "source": source, "symbol": symbol, "tf": tf}))
    last = dict(bars[-1])
    fails = 0
    while True:
        await asyncio.sleep(every)
        try:
            new = await asyncio.to_thread(history_fn, symbol, tf, 3, None)
            fails = 0
        except Exception as e:
            fails += 1
            if fails in (3, 30):
                await ws.send(json.dumps({"type": "status", "msg": f"{source} not answering ({e.__class__.__name__}); retrying"}))
            await asyncio.sleep(min(30, every * fails))
            continue
        for b in new:
            if b["time"] < last["time"] or b == last:
                continue
            last = dict(b)
            now = int(time.time() * 1000)
            await ws.send(json.dumps({"type": "bar", "bar": b, "sent": now, "trade_ms": now, "lag_ms": None}))

# ---------------------------------------------------------------- week / month bars built from D1 ---------------
# 2026-12-16: Pine `request.security(sym, "1M", ...)` on a daily chart needs monthly candles. The feeds only serve
# intraday and daily bars, so week and month are DERIVED from D1 here. The rules below were checked against
# TradingView's own MAF2027 1W/1M table exports: a bar starts on the first trading day of its calendar week
# (Monday, or the next trading day after a holiday) / calendar month, open = first day's open, high/low = extremes,
# close = last day's close. 33 of 33 weeks and 7 of 7 months matched exactly wherever both sides had the days.
from datetime import datetime, timedelta, timezone

try:
    from zoneinfo import ZoneInfo
except Exception:                     # very old Python without tzdata: fixed offsets below still work for our feeds
    ZoneInfo = None

DERIVED_TF = {"W": "W1", "1W": "W1", "W1": "W1", "M": "MO1", "1M": "MO1", "MO1": "MO1"}
# N-day / N-week bars (2026-12-18): fxraptor's automatic HTF on D1 asks for W, 15D, 45D and 15W; FM's
# autoHTF asks for 2D/3D/2W/3W on 2H/3H/8H/12H charts. Accept Pine's `15D` / `2W` and our own `D15` / `W2`.
_DERIVED_RE = re.compile(r"^(?:(\d+)([DW])|([DW])(\d+))$", re.I)


def derived_unit(tf):
    """Resolve a Pine or TradeX timeframe string to a D1-derived unit (`W1`, `MO1`, `D15`, `W15`, ...).

    Only the folded series exist here: `D1` is a native series, not derived, and other timeframes return None.
    """
    tf = str(tf or "").strip()
    if tf in DERIVED_TF:
        return DERIVED_TF[tf]
    m = _DERIVED_RE.fullmatch(tf)
    if not m:
        return None
    n = int(m.group(1) or m.group(4))
    unit = (m.group(2) or m.group(3)).upper()
    if (unit == "D" and n not in (2, 3, 4, 15, 45)) or (unit == "W" and n not in (1, 2, 3, 15)):
        return None
    return f"{unit}{n}"


def derived_days(unit):
    """Approximate D1 calendar days needed for one derived bar (for history depth)."""
    if unit == "W1":
        return 10
    if unit == "MO1":
        return 35
    if unit[:1] == "D" and unit[1:].isdigit():
        return int(unit[1:])
    if unit[:1] == "W" and unit[1:].isdigit():
        return 7 * int(unit[1:])
    return 35

# The timezone whose local calendar date a daily bar is stamped with. A D1 bar here is at local midnight, so the
# session date (not the UTC date) decides its week and month. 24-hour markets (crypto, FX) bucket in UTC, which is
# also what TradingView does for them.
DAY_TZ = {
    "sina": 8, "sina_cn": 8, "sina_cn_adj": 8,           # Chinese futures / A-shares: Asia/Shanghai (no DST)
    "binance": 0, "bybit": 0, "okx": 0, "coinbase": 0, "kraken": 0, "deriv": 0, "oanda": 0,
}
DAY_ZONE = {"sina_us": "America/New_York"}               # US equities: wall-clock midnight with DST


def day_tz(src, bars=None):
    """tzinfo for the local session date of `src`'s daily bars."""
    src = (src or "binance").lower()
    if src in DAY_ZONE and ZoneInfo is not None:
        return ZoneInfo(DAY_ZONE[src])
    if src in DAY_TZ:
        return timezone(timedelta(hours=DAY_TZ[src]))
    # Unknown feed (e.g. the remote MT5 bridge): its D1 bars sit at the broker's local midnight. Read the most
    # common time-of-day off the bars and turn it into the offset. A broker with DST needs revisiting in the other
    # half of the year; a fixed offset is still the right calendar date on every non-boundary day.
    if bars:
        counts = {}
        for b in bars:
            h = int(b["time"]) % 86400
            counts[h] = counts.get(h, 0) + 1
        if counts:
            h = max(counts, key=counts.get) / 3600.0
            return timezone(timedelta(hours=round(24 - h if h > 12 else -h)))
    return timezone.utc


_EPOCH_DAY = datetime(1970, 1, 1).date().toordinal()
_EPOCH_MONDAY = datetime(1969, 12, 29).date().toordinal()   # Monday of the week containing 1970-01-01


def aggregate_daily(bars, unit, src=None):
    """Fold D1 bars into week/month or N-day/N-week bars, in the source's local calendar.

    Calendar weeks/months mirror TradingView's own bars: a bar starts on the first trading day of its week/month.
    N-day/N-week buckets are aligned to fixed local-calendar epochs (1970-01-01 and its Monday) so paging with
    `to` keeps the same bucket boundaries. The bar's `time` is its first trading day's D1 time (what TradingView
    shows as the bar's date), volume is the sum. The current (forming) bucket keeps the D1 bars fetched so far,
    so it is a partial bar, as on TV.
    """
    unit = str(unit or "")
    weeks = unit.startswith("W") and unit[1:].isdigit()
    days = unit.startswith("D") and unit[1:].isdigit()
    if unit not in ("W1", "MO1") and not weeks and not days:
        return bars
    tz = day_tz(src, bars)
    out, key = [], None
    for b in sorted(bars, key=lambda x: int(x["time"])):
        d = datetime.fromtimestamp(int(b["time"]), tz)
        if unit == "W1":
            k = d.isocalendar()[:2]
        elif unit == "MO1":
            k = (d.year, d.month)
        elif days:
            k = (d.date().toordinal() - _EPOCH_DAY) // int(unit[1:])
        else:
            k = (d.date().toordinal() - _EPOCH_MONDAY) // (7 * int(unit[1:]))
        if k != key:
            key = k
            out.append({**b, "volume": float(b.get("volume") or 0)})
        else:
            g = out[-1]
            g["high"] = max(g["high"], b["high"])
            g["low"] = min(g["low"], b["low"])
            g["close"] = b["close"]
            g["volume"] += float(b.get("volume") or 0)
    return out