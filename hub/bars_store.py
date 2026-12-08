"""Local bar store: the deep history the free feeds cannot serve.

Sina CN hands out at most 1023 bars per request and cannot page back; Eastmoney's minute feed only keeps
~500. Free intraday A-share history is capped at roughly three months everywhere, so depth has to be
accumulated locally instead of downloaded:

  * every /api/bars fetch writes what the feed returned into data/bars.db
  * every live tick from a chart stream is written too (one batched row per update)
  * a history request then answers from the union of "feed window" + "store", so the chart shows more bars
    the longer the hub has been running, and scroll-back reaches further back than the feed allows

SQLite on purpose: no dependency, one file, upsert by primary key so a re-sent bar just overwrites itself.
Writes go through a single connection behind a lock (plus a small queue for stream ticks, so the event loop
never waits on disk); reads use per-thread connections in WAL mode.
"""
import json
import math
import os
import queue
import sqlite3
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("TRADEX_DATA") or os.path.join(HERE, "..", "data")
DB = os.path.join(DATA, "bars.db")

KEEP_PER_KEY = 300_000        # rows kept per (source, symbol, tf) ≈ 15 years of M15
PRUNE_EVERY_S = 3600
BATCH_MAX = 4000              # queued items drained per write
QUEUE_MAX = 100_000
MAX_WINDOW = 500_000          # rows one read may return; a report never needs the whole table (1e7 could exhaust memory)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS bars (
    source TEXT NOT NULL,
    symbol TEXT NOT NULL,
    tf     TEXT NOT NULL,
    time   INTEGER NOT NULL,   -- bar open time, epoch seconds
    open   REAL, high REAL, low REAL, close REAL, volume REAL,
    PRIMARY KEY (source, symbol, tf, time)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
);
"""

_UPSERT = ("INSERT INTO bars(source,symbol,tf,time,open,high,low,close,volume) "
           "VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(source,symbol,tf,time) DO UPDATE SET "
           "open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close, "
           # A feed that omits volume (Deriv sends none) must not wipe the volume already stored for that bar: a live
           # "0" would make VWAP/OBV wrong from then on. A positive incoming value still wins, so a real correction
           # (or a later real trade) is written as usual.
           "volume=CASE WHEN excluded.volume > 0 THEN excluded.volume ELSE bars.volume END")

# A settled bar is history: the first writer wins. A fetch that arrives later (a scroll-back, a second feed, a
# re-run of backfill) used to rewrite it, so the series depended on the order of past requests: the same window
# returned different candles in different sessions (found 2026-12-08, 46 M15 bars of sh600519). Insert-only for
# settled bars makes the store append-only where it matters, and `force=True` is the explicit way to correct one.
_INSERT_ONLY = ("INSERT INTO bars(source,symbol,tf,time,open,high,low,close,volume) "
                "VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(source,symbol,tf,time) DO NOTHING")
SETTLE_GRACE_S = 120          # a bar younger than this may still change (the feed revises the forming bar)

_lock = threading.Lock()          # serialises writes (HTTP merge + writer thread)
_wconn = None
_local = threading.local()
_q = queue.Queue(maxsize=QUEUE_MAX)
_thread = None
_pruned_at = 0.0
_written = 0                      # rows written since start, for /api/klinedb


# ---------------------------------------------------------------- connections
def _ensure_dir():
    if DATA:
        os.makedirs(DATA, exist_ok=True)


def _write_conn():
    global _wconn
    if _wconn is None:
        _ensure_dir()
        c = sqlite3.connect(DB, timeout=15, check_same_thread=False)
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("PRAGMA synchronous=NORMAL")
        c.executescript(_SCHEMA)
        c.commit()
        _wconn = c
    return _wconn


def _read_conn():
    c = getattr(_local, "conn", None)
    if c is None:
        _ensure_dir()
        c = sqlite3.connect(DB, timeout=15, check_same_thread=False)
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("PRAGMA query_only=1")
        _local.conn = c
    return c


# ---------------------------------------------------------------- row helpers
def _tf_sec(tf):
    """Seconds in a timeframe code ("M15", "H4", "D1"); 0 when the code is unknown."""
    try:
        t = str(tf or "").upper()
        return int(t[1:]) * {"M": 60, "H": 3600, "D": 86400}[t[0]]
    except (KeyError, ValueError, IndexError):
        return 0


def _rows(source, symbol, tf, bars):
    """Dict bars -> upsert tuples, newest value wins for a repeated time in the same batch.

    Validation happens here because this is the only door into the table: a bar with a non-finite or non-positive
    price, or high < low, is dropped instead of overwriting a good row, and a negative volume becomes 0.
    """
    if not bars:
        return []
    seen = {}
    for b in bars:
        try:
            t = int(b["time"])
            o, h, l, c = float(b["open"]), float(b["high"]), float(b["low"]), float(b["close"])
        except (KeyError, TypeError, ValueError):
            continue
        if not all(math.isfinite(x) for x in (o, h, l, c)) or min(o, h, l, c) <= 0 or h < l:
            continue
        try:
            v = float(b.get("volume") or 0.0)
        except (TypeError, ValueError):
            v = 0.0
        seen[t] = (source, symbol, tf, t, o, h, l, c, v if math.isfinite(v) and v > 0 else 0.0)
    return list(seen.values())


def _write_groups(groups, force=False):
    """groups: iterable of (source, symbol, tf, bars). One commit for the whole batch.

    force=False: a bar that is already stored and closed is left alone (insert-only), so history cannot be rewritten
    by a later fetch. Bars younger than the settlement grace still update, which is what the forming candle needs.
    force=True: everything updates (an explicit correction, e.g. hub/backfill.py re-reading a range).
    """
    global _written
    rows_total = 0
    now = time.time()
    with _lock:
        c = _write_conn()
        try:
            for source, symbol, tf, bars in groups:
                rows = _rows(source, symbol, tf, bars)
                if not rows:
                    continue
                if force:
                    c.executemany(_UPSERT, rows)
                else:
                    cutoff = now - max(SETTLE_GRACE_S, 2 * _tf_sec(tf))
                    fresh = [r for r in rows if r[3] >= cutoff]
                    old = [r for r in rows if r[3] < cutoff]
                    if old:
                        c.executemany(_INSERT_ONLY, old)
                    if fresh:
                        c.executemany(_UPSERT, fresh)
                rows_total += len(rows)
            if rows_total:
                c.commit()
                _written += rows_total
        except Exception:
            c.rollback()
            raise
    return rows_total


# ---------------------------------------------------------------- write API
def merge(source, symbol, tf, bars, force=False):
    """Write bars now (used by the /api/bars path, which reads them back immediately).

    force=True rewrites bars that are already stored — only an explicit correction (backfill) should ask for that;
    an ordinary fetch must not, or the series stops being reproducible across sessions.
    """
    return _write_groups([(source or "binance", symbol, tf, bars)], force=force)


def submit(source, symbol, tf, bars):
    """Queue bars for the writer thread (used from live streams: never blocks the event loop)."""
    try:
        _q.put_nowait((source or "binance", symbol, tf, bars))
    except queue.Full:
        return False
    _start_writer()
    return True


def record_stream(source, symbol, tf, msg):
    """feedlog hook: a decoded stream message -> bar rows."""
    kind = msg.get("type")
    if kind == "bar":
        b = msg.get("bar")
        if b:
            submit(source, symbol, tf, [b])
    elif kind == "history":
        bars = msg.get("bars") or []
        if bars:
            submit(source, symbol, tf, bars)


def _writer_loop():
    last = time.time()
    while True:
        try:
            item = _q.get(timeout=5)
        except queue.Empty:
            _maybe_prune()
            continue
        batch = [item]
        while len(batch) < BATCH_MAX:
            try:
                batch.append(_q.get_nowait())
            except queue.Empty:
                break
        # whole batch -> one group per key, one commit
        groups = {}
        for source, symbol, tf, bars in batch:
            groups.setdefault((source, symbol, tf), []).extend(bars)
        try:
            _write_groups([(k[0], k[1], k[2], v) for k, v in groups.items()])
        except Exception as e:  # a broken disk must not kill the recorder
            print(f"bars_store: write failed: {e.__class__.__name__}: {e}", flush=True)
        if time.time() - last > PRUNE_EVERY_S:
            last = time.time()
            _maybe_prune()


def _start_writer():
    global _thread
    if _thread is not None and _thread.is_alive():
        return
    _thread = threading.Thread(target=_writer_loop, daemon=True, name="bars-writer")
    _thread.start()


def _maybe_prune():
    """Keep at most KEEP_PER_KEY rows per key, dropping the oldest (runs hourly)."""
    global _pruned_at
    if time.time() - _pruned_at < PRUNE_EVERY_S:
        return
    _pruned_at = time.time()
    try:
        with _lock:
            c = _write_conn()
            keys = c.execute("SELECT source, symbol, tf, COUNT(*) FROM bars GROUP BY source, symbol, tf").fetchall()
            cut = 0
            for source, symbol, tf, n in keys:
                if n <= KEEP_PER_KEY:
                    continue
                row = c.execute("SELECT time FROM bars WHERE source=? AND symbol=? AND tf=? "
                                "ORDER BY time DESC LIMIT 1 OFFSET ?",
                                (source, symbol, tf, KEEP_PER_KEY)).fetchone()
                if row:
                    cur = c.execute("DELETE FROM bars WHERE source=? AND symbol=? AND tf=? AND time<?",
                                    (source, symbol, tf, row[0]))
                    cut += cur.rowcount or 0
            if cut:
                c.commit()
                print(f"bars_store: pruned {cut} old rows", flush=True)
    except Exception as e:
        print(f"bars_store: prune failed: {e.__class__.__name__}: {e}", flush=True)


# ---------------------------------------------------------------- derived-key versions
def purge_derived(source, tf, version):
    """Drop the rows of a DERIVED key when the rule that produced them changed.

    Some keys are not downloaded but computed from another series (an A-share H4 candle is resampled from H1).
    When the rule changes, the rows already on disk are wrong in a way no later write can repair: the old
    08:00/12:00 candles and the new 09:30 candle would sit in the same key and the chart would show both.
    So the key remembers which rule version wrote it, and a newer version deletes the key once. Returns True
    when it purged, so the caller can say so in the log. Raw (downloaded) keys are never passed here.
    """
    key = f"derived:{source}:{tf}"
    with _lock:
        c = _write_conn()
        try:
            row = c.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
            if row and str(row[0]) == str(version):
                return False
            cur = c.execute("DELETE FROM bars WHERE source=? AND tf=?", (source, tf))
            c.execute("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                      (key, str(version)))
            c.commit()
            return bool(cur.rowcount)
        except Exception as e:
            c.rollback()
            print(f"bars_store: purge_derived failed ({e.__class__.__name__}: {e})", flush=True)
            return False


# ---------------------------------------------------------------- read API
def window(source, symbol, tf, limit, to_ms=None, before=None):
    """Newest `limit` bars (oldest first) for a key, optionally ending at to_ms / before a bar time."""
    try:
        limit = max(1, int(limit))
    except (TypeError, ValueError):
        limit = 1000
    limit = min(limit, MAX_WINDOW)     # a caller asking for 10**7 must not pull the table into memory
    sql = "SELECT time, open, high, low, close, volume FROM bars WHERE source=? AND symbol=? AND tf=?"
    args = [source or "binance", symbol, tf]
    if to_ms:
        try:
            sql += " AND time<=?"
            args.append(int(to_ms) // 1000)
        except (TypeError, ValueError):
            pass
    if before:
        sql += " AND time<?"
        args.append(int(before))
    sql += " ORDER BY time DESC LIMIT ?"
    args.append(limit)
    try:
        rows = _read_conn().execute(sql, args).fetchall()
    except Exception as e:
        print(f"bars_store: read failed: {e.__class__.__name__}: {e}", flush=True)
        return []
    return [{"time": r[0], "open": r[1], "high": r[2], "low": r[3], "close": r[4], "volume": r[5]}
            for r in reversed(rows)]


def count(source, symbol, tf):
    try:
        r = _read_conn().execute("SELECT COUNT(*) FROM bars WHERE source=? AND symbol=? AND tf=?",
                                 (source or "binance", symbol, tf)).fetchone()
        return r[0] if r else 0
    except Exception:
        return 0


def key_stats(source, symbol, tf):
    """(rows, first_time, last_time) for one key, without loading the rows (backfill's summary uses this)."""
    try:
        r = _read_conn().execute(
            "SELECT COUNT(*), MIN(time), MAX(time) FROM bars WHERE source=? AND symbol=? AND tf=?",
            (source or "binance", symbol, tf)).fetchone()
        return (int(r[0] or 0), r[1], r[2]) if r else (0, None, None)
    except Exception:
        return (0, None, None)


def stats(limit=40):
    """What is on disk: per-key bar count and span (for /api/klinedb)."""
    out = {"db": os.path.abspath(DB), "size_mb": 0.0, "rows": 0, "written_this_run": _written, "keys": []}
    try:
        out["size_mb"] = round(os.path.getsize(DB) / 1048576, 1) if os.path.exists(DB) else 0.0
    except OSError:
        pass
    try:
        c = _read_conn()
        out["rows"] = (c.execute("SELECT COUNT(*) FROM bars").fetchone() or [0])[0]
        rows = c.execute("SELECT source, symbol, tf, COUNT(*), MIN(time), MAX(time) FROM bars "
                         "GROUP BY source, symbol, tf ORDER BY COUNT(*) DESC LIMIT ?", (int(limit),)).fetchall()
        out["keys"] = [{"source": r[0], "symbol": r[1], "tf": r[2], "bars": r[3], "from": r[4], "to": r[5]}
                       for r in rows]
    except Exception as e:
        out["error"] = f"{e.__class__.__name__}: {e}"
    return out


def start():
    """Create the DB up front and start the writer thread."""
    try:
        with _lock:
            _write_conn()
        _start_writer()
    except Exception as e:
        print(f"bars_store: not available ({e.__class__.__name__}: {e})", flush=True)


if __name__ == "__main__":
    for k in stats()["keys"]:
        print(k)
