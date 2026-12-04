"""Per-feed facts for the hub log, without editing each stream loop.

A chart stream sends everything through its WebSocket, so a thin wrapper on that WebSocket sees bars, reconnect
messages and errors for every provider. It only counts; a ~25 char prefix check per send, nothing that can block.
"""
import asyncio, json, socket, threading, time
import logbus

SUMMARY_S = 60
STREAM_SILENT_S = 120
STATUS_S = 30
FEEDS = {}  # provider -> counters since the last summary
ACTIVE = {}  # id -> Stream
RECORDER = None  # optional callable(src, symbol, tf, decoded_msg): server wires bars_store.record_stream here,
                 # so every bar a chart receives also lands in the local bar DB (deep history accumulation).


# ---- Trading sessions -------------------------------------------------------
# A shut market is not a broken feed. Domestic futures, A-shares and US stocks stop sending bars outside
# their session, so the 120 s silence check fired every weekend and painted the status light red. Judge the
# session first. Windows are deliberately generous: when unsure we answer "open", so a real outage is never
# hidden behind a closed-market excuse. Feeds with no session (crypto) are always judged.
def _hm(t):
    return t.tm_hour * 60 + t.tm_min


def _sina_futures_open(t):
    """Day 09:00-10:15 / 10:30-11:30 / 13:30-15:00, night 21:00-02:30 next day; Sat tail only."""
    m, wd = _hm(t), t.tm_wday  # Mon=0 ... Sun=6
    if wd == 6:
        return False            # Sunday: nothing trades
    if wd == 5:
        return m < 160          # Saturday: only the tail of Friday's night session (to 02:40)
    if 530 <= m < 910:          # 08:50-15:10 covers both day sessions and their breaks
        return True
    return m >= 1250 or m < 160  # 20:50-midnight, plus the 00:00-02:40 tail


def _sina_cn_open(t):
    """A-shares/ETFs: 09:30-11:30 and 13:00-15:00, Mon-Fri (auction from 09:15)."""
    if t.tm_wday >= 5:
        return False
    m = _hm(t)
    return 550 <= m < 695 or 775 <= m < 905   # 09:10-11:35, 12:55-15:05


def _sina_us_open(t):
    """US cash session in Beijing time: roughly 21:30-04:00 (summer) to 22:30-05:00 (winter)."""
    m, wd = _hm(t), t.tm_wday
    if m >= 1260:               # 21:00-23:59, Mon-Fri evening; Friday's runs into Saturday
        return wd <= 4
    if m < 310:                 # 00:00-05:10 tail, Tue-Sat
        return 1 <= wd <= 5
    return False


_SESSIONS = {"sina": _sina_futures_open, "sina_cn": _sina_cn_open, "sina_us": _sina_us_open}


def _session_open(src, t=None):
    """False only when this feed's market is certainly shut."""
    fn = _SESSIONS.get(src)
    return True if fn is None else fn(t or time.localtime())


def _feed(src):
    return FEEDS.setdefault(src, {"updates": 0, "history_bars": 0, "http_bars": 0, "reconnects": 0, "errors": 0})


class CountingWS:
    def __init__(self, ws, stream):
        self._ws, self._s = ws, stream

    async def send(self, text):
        await self._ws.send(text)
        self._s.seen(text)

    def __getattr__(self, name):
        return getattr(self._ws, name)


class Stream:
    def __init__(self, src, symbol, tf):
        self.src, self.symbol, self.tf = src, symbol, tf
        self.label = f"{symbol} {tf}"
        self.tag = "feed." + src
        self.started = self.last_data = time.time()
        self.silent = False
        self.closed = False   # silence already explained by a shut market
        self.warned = False   # a real "no data" warning is standing

    def seen(self, text):
        f = _feed(self.src)
        if text.startswith('{"type": "bar"'):
            f["updates"] += 1
            self.last_data = time.time()
            self.closed = False
            if self.silent:
                self.silent = False
                if self.warned:   # only after a real warning; a shut market's quiet exit needs no "back" line
                    self.warned = False
                    logbus.problem(f"{self.tag}:{self.label}")
                    logbus.ev(self.tag, "info", f"{self.label}: data flowing again")
            if RECORDER is not None:   # local bar DB: one queued row per tick, never blocks the loop
                try:
                    RECORDER(self.src, self.symbol, self.tf, json.loads(text))
                except Exception:
                    pass
            return
        try:
            m = json.loads(text)
        except ValueError:
            return
        kind = m.get("type")
        if kind == "history":
            n = len(m.get("bars") or [])
            f["history_bars"] += n
            self.last_data = time.time()
            self.closed = False
            if RECORDER is not None and n:
                try:
                    RECORDER(self.src, self.symbol, self.tf, m)
                except Exception:
                    pass
            # debug: every timeframe switch re-sends history; the minute summary already reports the totals
            logbus.ev(self.tag, "debug", f"{self.label}: history served, {n} bars")
        elif kind == "status":
            f["reconnects"] += 1
            logbus.ev(self.tag, "warn", f"{self.label}: {m.get('msg')}", every=30)
        elif kind == "error":
            f["errors"] += 1
            logbus.ev(self.tag, "error", f"{self.label}: {m.get('msg')}", every=30)


def start_stream(fn, ws, src, symbol, tf):
    """Used by server.handler in place of create_task(fn(ws, symbol, tf))."""
    st = Stream(src, symbol, tf)
    ACTIVE[id(st)] = st
    # debug: a switch of timeframe or symbol reopens a stream, so this fired on every click
    logbus.ev(st.tag, "debug", f"{st.label}: chart stream opened")

    def done(task):
        ACTIVE.pop(id(st), None)
        logbus.problem(f"{st.tag}:{st.label}")
        if task.cancelled():
            logbus.ev(st.tag, "debug", f"{st.label}: chart stream closed")
            return
        e = task.exception()
        if e and e.__class__.__name__ not in ("ConnectionClosedOK", "ConnectionClosedError", "ConnectionClosed"):
            _feed(src)["errors"] += 1
            logbus.ev(st.tag, "error", f"{st.label}: stream died: {e.__class__.__name__}: {e}")
        else:
            logbus.ev(st.tag, "debug", f"{st.label}: chart stream ended")

    task = asyncio.create_task(fn(CountingWS(ws, st), symbol, tf))
    task.add_done_callback(done)
    return task


def http_bars(src, symbol, tf, n=None, err=None):
    src = src or "binance"
    if err is None:
        _feed(src)["http_bars"] += n or 0
    else:
        _feed(src)["errors"] += 1
        logbus.ev("feed." + src, "error", f"{symbol} {tf}: bars request failed: {err}", every=30)


def _check_silent():
    now = time.time()
    for st in list(ACTIVE.values()):
        age = now - st.last_data
        if age <= STREAM_SILENT_S:
            st.closed = False
            continue
        if not _session_open(st.src, time.localtime(now)):
            # Market shut: say it once, and keep the status light clear instead of red.
            if not st.closed:
                st.closed = st.silent = True
                logbus.ev(st.tag, "info", f"{st.label}: quiet for {int(age)} s (market closed, no new bars)")
                logbus.problem(f"{st.tag}:{st.label}")
            continue
        if st.closed:   # session reopened: judge the silence again
            st.closed = st.silent = False
        if not st.silent:
            st.silent = st.warned = True
            logbus.ev(st.tag, "warn", f"{st.label}: no data for {int(age)} s (market closed, or the feed is dead)")
            logbus.problem(f"{st.tag}:{st.label}", f"no data for over {STREAM_SILENT_S} s")


def _summary(health, seconds):
    """One line per feed that did anything. health = server.FEED_HEALTH; ticks come from record_tick."""
    streams = {}
    for st in list(ACTIVE.values()):
        streams.setdefault(st.src, []).append(st)
    for src in sorted(set(FEEDS) | set(streams)):
        f, sts = _feed(src), streams.get(src, [])
        if not sts and not any(f.values()):
            continue
        ticks, lags = 0, []
        for k, h in list(health.items()):
            if k.startswith(src + ":"):
                ticks += h["ticks"] - h.get("_logged", 0)
                h["_logged"] = h["ticks"]
                lags += h["lags"][-300:]
        lags.sort()
        lag = f"lag_med={round(lags[len(lags) // 2])}ms lag_p95={round(lags[int(len(lags) * .95)])}ms" if lags else "lag=n/a"
        last = f"last_data={int(time.time() - max(s.last_data for s in sts))}s" if sts else "last_data=n/a"
        if sts and not _session_open(src):
            last += " (market closed)"
        names = ",".join(s.label.replace(" ", ":") for s in sts) or "none"
        logbus.ev("feed." + src, "info", f"{int(seconds)} s: streams={len(sts)} [{names}] updates={f['updates']} ticks/s={ticks / seconds:.1f} {lag} "
                                         f"bars_served={f['history_bars'] + f['http_bars']} reconnects={f['reconnects']} errors={f['errors']} {last}")
        f.update(updates=0, history_bars=0, http_bars=0, reconnects=0, errors=0)


def _port_open(port):
    try:
        socket.create_connection(("127.0.0.1", port), timeout=1).close()
        return True
    except OSError:
        return False


def loop(health, link_port, status_fn):
    """Link state, silent streams, and the once-a-minute summary. Runs in its own thread."""
    last_summary = last_status = time.time()
    while True:
        try:
            up = _port_open(link_port) if link_port else None
            if link_port and logbus.state("link", "port", up, "info" if up else "error",
                            f"SSH link UP: tunnel answers on 127.0.0.1:{link_port}" if up else f"SSH link DOWN: nothing listening on 127.0.0.1:{link_port}"):
                logbus.problem("link", None if up else "SSH link to the remote MT5 bridge is down")
            _check_silent()
            if time.time() - last_status >= STATUS_S:  # so status light changes are logged with no hub tab open
                last_status = time.time()
                threading.Thread(target=status_fn, daemon=True, name="feed-status").start()
            if time.time() - last_summary >= SUMMARY_S:
                _summary(health, time.time() - last_summary)
                last_summary = time.time()
        except Exception as e:
            logbus.ev("hub.log", "error", f"feed log: {e.__class__.__name__}: {e}", every=60)
        time.sleep(2)


def start(health, link_port, status_fn):
    threading.Thread(target=loop, args=(health, link_port, status_fn), daemon=True, name="feed-log").start()
