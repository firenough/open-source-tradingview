"""The store-only source key for forward-adjusted A-share prices (hub/server.py + hub/bars_store.py).

Offline: no network, no fapi. The adjusted series is backfilled history, so the only thing the server may do with
its key is serve what is on disk — and say what to run when there is nothing there.

Run: .venv/Scripts/python.exe hub/tests/store_only_source.py
"""
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
# A throwaway data folder, so this test never touches the user's bars.db (and TRADEX_DATA wins over .env).
os.environ["TRADEX_DATA"] = tempfile.mkdtemp(prefix="tradex-store-only-")
sys.path.insert(0, HUB)

import server as SV      # noqa: E402  (import only: main() starts the threads, not the module)
import bars_store        # noqa: E402

fails = []


def ok(name, cond, detail=""):
    if not cond:
        fails.append(f"{name}  [{detail}]")


SYM, TF = "SINAC_sh600519", "D1"
T = 1796000000

# --- 1. the key is registered and refuses to pretend it has a feed ---------------------------------------
ok("sina_cn_adj is a store-only source", "sina_cn_adj" in SV.STORE_ONLY_SOURCES, str(list(SV.STORE_ONLY_SOURCES)))
fn = SV.history_fn("sina_cn_adj")
try:
    fn(SYM, TF, 10, None)
    ok("the store-only history refuses instead of guessing", False, "no exception")
except RuntimeError as e:
    ok("the store-only history refuses instead of guessing", True)
    ok("...and says what to run", "--adjust" in str(e), str(e))

# --- 2. the two keys do not overwrite each other ---------------------------------------------------------
bars_store.merge("sina_cn", SYM, TF, [{"time": T, "open": 100.0, "high": 101.0, "low": 99.0, "close": 100.5, "volume": 10}])
bars_store.merge("sina_cn_adj", SYM, TF, [{"time": T, "open": 50.0, "high": 50.5, "low": 49.5, "close": 50.2, "volume": 10}])
raw = bars_store.window("sina_cn", SYM, TF, 10)
adj = bars_store.window("sina_cn_adj", SYM, TF, 10)
ok("the raw key keeps its own price", len(raw) == 1 and raw[0]["close"] == 100.5, str(raw))
ok("the adjusted key keeps its own price", len(adj) == 1 and adj[0]["close"] == 50.2, str(adj))
ok("same symbol, same timeframe, same time: two different rows", raw[0]["time"] == adj[0]["time"] == T)

# --- 3. /api/bars answers the adjusted key from the store -----------------------------------------------
served = SV.history_with_store("sina_cn_adj", SYM, TF, 10, None)
ok("the adjusted key is served from the store", len(served) == 1 and served[0]["close"] == 50.2, str(served))
ok("...and not with the raw series", served[0]["close"] != 100.5)

# --- 4. an empty key reports what to do instead of answering with the wrong series -----------------------
try:
    SV.history_with_store("sina_cn_adj", "SINAC_sz000001", TF, 10, None)
    ok("an empty adjusted key does not silently fall back", False, "no exception")
except RuntimeError as e:
    ok("an empty adjusted key does not silently fall back", True)
    ok("...and names the backfill", "backfill" in str(e), str(e))

# --- 5. nothing else moved ---------------------------------------------------------------------------
ok("an unknown source still maps to the built-in default", SV.history_fn("nonsense").__name__ == "binance_history",
   SV.history_fn("nonsense").__name__)
ok("a plugin source still maps to the plugin", SV.history_fn("sina_cn").__module__.endswith("sina_cn"),
   SV.history_fn("sina_cn").__module__)
ok("the raw key still answers from the store", len(bars_store.window("sina_cn", SYM, TF, 10)) == 1)

if fails:
    print(f"\n{len(fails)} FAILED")
    for f in fails:
        print("  -", f)
    sys.exit(1)
print("\nall store_only_source checks passed")
