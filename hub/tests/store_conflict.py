"""History must not be rewritten by a later fetch (2026-12-08: the same window returned different candles).

The store used to upsert every fetched bar, so a scroll-back replaced backfilled history with whatever the feed
served, and `history_with_store` then picked one whole window by length. The result depended on the order of past
requests: 46 M15 bars of sh600519 changed value between two sessions, and a backtest on "the same" 10,000 bars
differed by 71.04.

This test pins the new rule down with a throwaway database and a stubbed feed (no network):

  * a settled bar is written once — a later fetch cannot change it;
  * a new bar still inserts, and the forming bar still updates;
  * force=True is the explicit correction path (backfill);
  * the merged series is per bar: the store wins where it has the bar, the feed fills the rest;
  * the same request twice returns identical JSON.

Run: .venv/Scripts/python.exe hub/tests/store_conflict.py
"""
import json
import os
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
os.environ["TRADEX_DATA"] = tempfile.mkdtemp(prefix="tradex-store-conflict-")
sys.path.insert(0, HUB)

import server as SV      # noqa: E402  (import only; main() is what starts the threads)
import bars_store        # noqa: E402

fails, n = [], 0


def ok(name, cond, detail=""):
    global n
    n += 1
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name}   {detail}")
        fails.append(name)


def bar(t, close, volume=10.0, open_=None):
    # Prices stay above 0: bars_store drops a row whose low is <= 0 (a bad tick), which would silently turn this
    # test's first write into "no row" and make the next assertion pass for the wrong reason.
    o = close if open_ is None else open_
    return {"time": int(t), "open": o, "high": max(o, close) + 1, "low": max(0.01, min(o, close) - 1),
            "close": close, "volume": volume}


def stored(key, sym, tf):
    return {r["time"]: r for r in bars_store.window(key, sym, tf, 100000)}


now = int(time.time())
SETTLED = now - 3600          # an hour old: closed, settled
FRESH = now - 60              # inside the settlement grace: still forming
SRC, SYM, TF = "stub", "TEST_X", "M15"

# ---- 1. a settled bar is written once --------------------------------------------------------------
bars_store.merge(SRC, SYM, TF, [bar(SETTLED, 1.0)])
bars_store.merge(SRC, SYM, TF, [bar(SETTLED, 2.0)])          # a later fetch, different values
got = stored(SRC, SYM, TF).get(SETTLED)
ok("the first write of a settled bar wins", got and abs(got["close"] - 1.0) < 1e-9, got)

# ---- 2. a bar the store does not have is still inserted --------------------------------------------
bars_store.merge(SRC, SYM, TF, [bar(SETTLED + 900, 3.0)])
got = stored(SRC, SYM, TF)
ok("a new bar is inserted", SETTLED + 900 in got and abs(got[SETTLED + 900]["close"] - 3.0) < 1e-9, got.get(SETTLED + 900))

# ---- 3. the forming bar still updates ---------------------------------------------------------------
bars_store.merge(SRC, SYM, TF, [bar(FRESH, 10.0)])
bars_store.merge(SRC, SYM, TF, [bar(FRESH, 11.0)])
ok("a forming bar keeps updating", abs(stored(SRC, SYM, TF)[FRESH]["close"] - 11.0) < 1e-9,
   stored(SRC, SYM, TF).get(FRESH))

# ---- 4. force=True is the deliberate correction path ------------------------------------------------
bars_store.merge(SRC, SYM, TF, [bar(SETTLED, 42.0)], force=True)
ok("force rewrites a settled bar", abs(stored(SRC, SYM, TF)[SETTLED]["close"] - 42.0) < 1e-9,
   stored(SRC, SYM, TF).get(SETTLED))
bars_store.merge(SRC, SYM, TF, [bar(SETTLED, 1.0)], force=True)   # back to the test value

# ---- 5. the merged series is per bar: store wins, feed fills ----------------------------------------
FEED = [
    bar(SETTLED, 999.0),            # disagrees with the store (1.0) -> the store must win
    bar(SETTLED + 900, 999.0),      # also stored
    bar(SETTLED + 1800, 7.0),       # the store does not have this one -> the feed fills it
]


def fake_history(symbol, tf, limit, to_ms=None):
    return FEED


SV.history_fn = lambda src: fake_history
merged = SV.history_with_store(SRC, SYM, TF, 1000)
by_t = {b["time"]: b for b in merged}
ok("the store's value is what a chart gets", abs(by_t[SETTLED]["close"] - 1.0) < 1e-9, by_t.get(SETTLED))
ok("the feed fills a bar the store lacks", SETTLED + 1800 in by_t and abs(by_t[SETTLED + 1800]["close"] - 7.0) < 1e-9,
   by_t.get(SETTLED + 1800))
ok("result is sorted by time", [b["time"] for b in merged] == sorted(b["time"] for b in merged))
ok("limit is honoured", len(SV.history_with_store(SRC, SYM, TF, 2)) == 2, len(SV.history_with_store(SRC, SYM, TF, 2)))

# ---- 6. the same request twice is byte-identical ----------------------------------------------------
a = json.dumps(SV.history_with_store(SRC, SYM, TF, 1000), sort_keys=True)
b = json.dumps(SV.history_with_store(SRC, SYM, TF, 1000), sort_keys=True)
ok("two identical requests return identical bytes", a == b, f"{len(a)} vs {len(b)}")

# ---- 7. and the regression itself: a sentinel survives a fetch --------------------------------------
S2 = "TEST_SENTINEL"
bars_store.merge(SRC, S2, TF, [bar(SETTLED, 1.0), bar(SETTLED + 900, 1.0)])
bars_store.merge(SRC, S2, TF, [bar(t, 999999.0) for t in (SETTLED, SETTLED + 900)])
after = stored(SRC, S2, TF)
ok("a fetch cannot overwrite settled history (the 71.04 bug)", all(abs(after[t]["close"] - 1.0) < 1e-9
   for t in (SETTLED, SETTLED + 900)), after)

# ---- 8. a store-only series answers an empty window with [], not a gateway error ----------------------
# Scrolling past the first bar of 前复权 used to make /api/bars return 502 and the engine logged a failure.
S3 = "TEST_ONLY"
bars_store.merge(SRC, S3, TF, [bar(SETTLED, 5.0)])


def _no_feed(symbol, tf, limit=1000, to_ms=None):
    raise RuntimeError("store only")


SV.STORE_ONLY_SOURCES[SRC] = _no_feed
_prev_history_fn = SV.history_fn
SV.history_fn = lambda src: _no_feed if src == SRC else fake_history   # this source has no feed at all
try:
    empty = SV.history_with_store(SRC, S3, TF, 100, (SETTLED - 3600) * 1000)   # before the first bar
    ok("an empty window of an existing store-only series is []", empty == [], empty)
    some = SV.history_with_store(SRC, S3, TF, 100, None)
    ok("the same series still answers when the window has data", len(some) == 1, some)
    try:
        SV.history_with_store(SRC, "TEST_MISSING", TF, 100, None)
        ok("a store-only key with no rows still says to backfill", False, "no exception")
    except RuntimeError as e:
        ok("a store-only key with no rows still says to backfill", "store only" in str(e), str(e))
finally:
    SV.STORE_ONLY_SOURCES.pop(SRC, None)
    SV.history_fn = _prev_history_fn
print(f"\n{'-' * 60}\n{n - len(fails)}/{n} passed" + (f", failed: {', '.join(fails)}" if fails else ""))
sys.exit(1 if fails else 0)
