"""A3: real order flow without fapi — symbols and trades from the public daily archive (data.binance.vision).

fapi.binance.com is unreachable on this network, so `real_symbol()` used to return None for everything and every
order-flow number silently became the candle-direction estimate. The fix has two halves, both tested here with a fake
archive so the test never needs the network:

  * `real_symbol()` falls back to "does the daily aggTrades file exist for this symbol";
  * `_rows("real")` aggregates the archive's trades (through the same loader the footprint uses) into M1/M5 buckets
    with the buy/sell split taken from the taker side.

Run: .venv/Scripts/python.exe hub/tests/orderflow_vision.py
"""
import os
import sys
import types

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import orderflow_api as ofa  # noqa: E402

fails, n = [], 0


def check(name, ok, detail=""):
    global n
    n += 1
    if ok:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name}   {detail}")
        fails.append(name)


# ---------------------------------------------------------------- a fake archive
# 12:00:00.100 buy 2 @2000, 12:00:20 sell 1 @1999, 12:00:59 buy 3 @2001, 12:01:05 buy 1 @2005
BASE = 1_000_000_200                      # aligned to 60 s and 300 s, so M5 folds the test rows into one
ROWS = [
    (BASE * 1000 + 100, 2000.0, 2.0, 1),   # first minute: buy
    (BASE * 1000 + 20_000, 1999.0, 1.0, -1),  # first minute: sell
    (BASE * 1000 + 59_000, 2001.0, 3.0, 1),   # first minute: buy
    (BASE * 1000 + 65_000, 2005.0, 1.0, 1),   # second minute: buy
]


class FakeStore:
    def __init__(self, rows):
        self.rows = rows

    def trades(self, t0, t1):
        keep = [r for r in self.rows if t0 <= r[0] <= t1]
        if not keep:
            return (np.array([], "int64"), np.array([]), np.array([]), np.array([], "int8")), [], False
        t = np.array([r[0] for r in keep], "int64")
        p = np.array([r[1] for r in keep], "float64")
        q = np.array([r[2] for r in keep], "float64")
        s = np.array([r[3] for r in keep], "int8")
        return (t, p, q, s), [], False


fake = types.ModuleType("orderflow_trades")
fake.store = lambda sym: FakeStore(ROWS)
sys.modules["orderflow_trades"] = fake

base = BASE  # only relative times matter here

# ---------------------------------------------------------------- M1 aggregation
m1 = ofa._vision_rows("XAUUSDT", "M1", base, base + 120)
check("both minutes are present", sorted(m1) == [base, base + 60], sorted(m1))
check("taker buys add up, sells add up", abs(m1[base][0] - 5.0) < 1e-9 and abs(m1[base][1] - 1.0) < 1e-9, m1.get(base))
check("high / low / close come from the trades", m1[base][3] == 2001.0 and m1[base][4] == 1999.0 and m1[base][5] == 2001.0,
      m1.get(base))
check("the second minute is alone", abs(m1[base + 60][0] - 1.0) < 1e-9 and m1[base + 60][1] == 0.0, m1.get(base + 60))
check("sign column is neutral for real data", all(v[2] == 0 for v in m1.values()))

# ---------------------------------------------------------------- M5 bucketing
m5 = ofa._vision_rows("XAUUSDT", "M5", base, base + 300)
check("M5 folds both minutes into one bucket", len(m5) == 1 and abs(m5[base][0] - 6.0) < 1e-9, m5)
check("M5 keeps the extremes", m5[base][3] == 2005.0 and m5[base][4] == 1999.0, m5.get(base))

# ---------------------------------------------------------------- symbol fallback
ofa._vision.clear()
ofa.futures_symbols = lambda: set()                  # fapi is down
ofa._vision_available = lambda s: s == "XAUUSDT"
check("fapi down + archive has it -> real", ofa.real_symbol("RMT_XAUUSD") == "XAUUSDT", ofa.real_symbol("RMT_XAUUSD"))
check("fapi down + archive lacks it -> none", ofa.real_symbol("RMT_ZZZUSD") is None, ofa.real_symbol("RMT_ZZZUSD"))
check("deriv ticker maps the same way", ofa.real_symbol("frxXAUUSD") == "XAUUSDT", ofa.real_symbol("frxXAUUSD"))

ofa.futures_symbols = lambda: {"BTCUSDT"}            # fapi answers again: its list is the authority
check("fapi up: a listed symbol stays real", ofa.real_symbol("BTCUSD") == "BTCUSDT", ofa.real_symbol("BTCUSD"))
check("fapi up: an unlisted one is refused", ofa.real_symbol("RMT_XAUUSD") is None, ofa.real_symbol("RMT_XAUUSD"))

# ---------------------------------------------------------------- _rows routing
ofa._cache.clear()
ofa.real_symbol = lambda t: "XAUUSDT"
ofa._fapi_up = lambda: False
ofa._binance_rows = lambda *a: (_ for _ in ()).throw(AssertionError("klines must not be called when fapi is down"))
called = {}


def fake_vision(sym, itf, a, b):
    called["args"] = (sym, itf, a, b)
    return {base: (5.0, 1.0, 0, 2001.0, 1999.0, 2001.0)}


ofa._vision_rows = fake_vision
rows = ofa._rows("real", "RMT_XAUUSD", "M1", base, base + 60, None)
check("_rows uses the archive when fapi is down", called.get("args") == ("XAUUSDT", "M1", base, base + 60), called)
check("_rows returns what the archive produced", rows.get(base, (None,))[0] == 5.0, rows)

# ---------------------------------------------------------------- source picking
check("pick_source('auto') prefers real once the archive has it", ofa.pick_source("RMT_XAUUSD") == "real",
      ofa.pick_source("RMT_XAUUSD"))

print(f"\n{'-' * 60}\n{n - len(fails)}/{n} passed" + (f", failed: {', '.join(fails)}" if fails else ""))
sys.exit(1 if fails else 0)
