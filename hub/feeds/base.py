"""Shared helpers for chart-source plugins (see feeds/__init__.py for the plugin contract)."""
import asyncio, json, ssl, time, urllib.request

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
