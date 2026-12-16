"""Sina listed month contracts (hub/feeds/sina.py + feeds/__init__.py + server.py instrument cache).

Offline: no network. _listing is replaced with a stub and the daily cache goes to a throwaway TRADEX_DATA folder.
Covers:
  * symbols() = 36 main continuous + currently listed month contracts (Sina four-digit code, key == code,
    ticker SINA_<code>, no 3-digit alias);
  * the daily cache is reused inside 24 h without touching the listing;
  * any listing failure falls back to the 36 main contracts only (no stale months, no partial list);
  * a corrupt / incomplete cache is rejected and refetched;
  * a same-size swap (one month expires, another is listed) invalidates server.build_instruments().

Run: .venv/Scripts/python.exe hub/tests/sina_months.py
"""
import json
import os
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
# A throwaway data folder, so this test never touches the user's symbols cache or bars.db.
os.environ["TRADEX_DATA"] = tempfile.mkdtemp(prefix="tradex-sina-months-")
sys.path.insert(0, HUB)

import feeds              # noqa: E402
from feeds import sina as S   # noqa: E402
import server as SV       # noqa: E402  (import only: main() starts the threads, not the module)

fails = []


def ok(name, cond, detail=""):
    if not cond:
        fails.append(f"{name}  [{detail}]")


MAIN_KEYS = {s for s, _, _ in S.SYMS}


def fake_listing(code):
    if code == "MA":
        return ["MA2701", "MA2703", "MA2710"]      # 2710: a month code that ends in 0, like the real listings
    return [code + "2701", code + "2710"]


calls = []


def wire(fn):
    def wrapped(code):
        calls.append(code)
        return fn(code)
    S._listing = wrapped


def is_main_rows(rows):
    return len(rows) == 36 and all(x["key"] in MAIN_KEYS and x["ticker"] == "SINA_" + x["key"] for x in rows)


# --- 1. main + listed months, Sina naming ---------------------------------------------------------------
wire(fake_listing)
rows = S.symbols()
ok("36 main contracts are always in the list", is_main_rows(rows[:36]), str(len(rows[:36])))
months = rows[36:]
ok("all listed month contracts are added", len(months) == 35 * 2 + 3, str(len(months)))
ma = next((x for x in months if x["ticker"] == "SINA_MA2703"), None)
ok("MA2703 keeps the Sina four-digit code as key/ticker, Chinese name, commodity group",
   ma == {"ticker": "SINA_MA2703", "name": "甲醇2703", "group": "commodity", "key": "MA2703"}, str(ma))
ok("a month code ending in 0 (RB2710) is a month, not confused with a main contract",
   any(x["key"] == "RB2710" and x["name"] == "螺纹钢2710" for x in months), str([x for x in months if x["key"] == "RB2710"]))
ok("no 3-digit alias key is generated", not any(x["key"] == "MA703" for x in rows))
ok("every ticker is unique", len({x["ticker"] for x in rows}) == len(rows))
ok("cache file is written to the throwaway data dir", os.path.isfile(S.CACHE), S.CACHE)
ok("cache passes validation", S._cache_ok(json.load(open(S.CACHE, encoding="utf-8"))))
ok("one listing call per product (36)", len(calls) == 36, str(len(calls)))

# --- 2. inside 24 h the cache is used, listing not called ------------------------------------------------
calls.clear()
rows2 = S.symbols()
ok("inside 24 h the symbols come from the cache without network calls", len(calls) == 0 and rows2 == rows,
   f"{len(calls)} calls")

# --- 3. stale cache + offline: main contracts only, old cache left untouched ----------------------------
old = time.time() - S.CACHE_TTL - 10
os.utime(S.CACHE, (old, old))
before = open(S.CACHE, encoding="utf-8").read()


def offline(code):
    raise RuntimeError("offline")


wire(offline)
rows3 = S.symbols()
ok("stale cache + offline -> exactly the 36 main contracts", is_main_rows(rows3), str(len(rows3)))
ok("...and the old cache file is not overwritten", open(S.CACHE, encoding="utf-8").read() == before)


# --- 4. one failed product: no partial month list -------------------------------------------------------
def partial(code):
    if code == "MA":
        raise RuntimeError("node changed")
    return fake_listing(code)


wire(partial)
rows4 = S.symbols()
ok("one failed product -> main contracts only, no partial months", is_main_rows(rows4), str(len(rows4)))

# --- 5. a corrupt / incomplete cache is never served -----------------------------------------------------
ok("_cache_ok rejects a truncated list", not S._cache_ok(["MA2703"]))
ok("_cache_ok rejects an unknown product", not S._cache_ok(["MA2703", "XX2701"]))
ok("_cache_ok rejects non-lists", not S._cache_ok({"MA": ["MA2701"]}))
with open(S.CACHE, "w", encoding="utf-8") as f:
    json.dump(["MA2703"], f)
wire(offline)
rows5 = S.symbols()
ok("incomplete cache is ignored; offline -> main contracts only", is_main_rows(rows5), str(len(rows5)))

# --- 6. recovery: cache gone, listing answers -> months return and the cache is rewritten ---------------
os.remove(S.CACHE)
calls.clear()
wire(fake_listing)
rows6 = S.symbols()
ok("listing back -> months return and the cache is rewritten",
   len(rows6) == 36 + 73 and os.path.isfile(S.CACHE) and len(calls) == 36, f"{len(rows6)} {len(calls)}")

# --- 7. history() sends the bare Sina code for a month contract ------------------------------------------
seen = {}


def fake_get(api, **params):
    seen.update(params)
    return [{"d": "2026-12-16 09:55:00", "o": "1", "h": "2", "l": "0.5", "c": "1.5", "v": "10"}]


orig_get = S._get
S._get = fake_get
try:
    bars = S.history("SINA_MA2703", "M5", 3)
finally:
    S._get = orig_get
ok("history() strips SINA_ and asks Sina for MA2703 M5",
   seen.get("symbol") == "MA2703" and seen.get("type") == 5 and len(bars) == 1, str(seen))

# --- 8. same-size swap of the symbol list invalidates the instrument table cache -------------------------
mod = feeds._plugins.get("sina")
ok("sina plugin loaded", mod is not None)
if mod is not None:
    orig_symbols = mod.symbols
    try:
        mod.symbols = lambda: [{"ticker": "SINA_MA2701", "key": "MA2701", "name": "甲醇2701", "group": "commodity"}]
        feeds._refresh("sina", mod)
        a = SV.build_instruments()
        m1 = next((i for i in a["instruments"] if i["key"] == "MA2701"), None)
        ok("instrument table offers SINA_MA2701 at sina as a commodity",
           bool(m1) and m1["cat"] == "commodity"
           and any(o["ticker"] == "SINA_MA2701" for o in m1["brokers"].get("sina", [])), str(m1))
        res = SV.search_instruments("ma2701", "", "sina", 0, 50)
        ok("search by Sina code finds MA2701", res["total"] == 1 and res["results"][0]["key"] == "MA2701",
           str(res["total"]))
        # one contract expires, another is listed: same count, different ticker
        mod.symbols = lambda: [{"ticker": "SINA_MA2703", "key": "MA2703", "name": "甲醇2703", "group": "commodity"}]
        feeds._refresh("sina", mod)
        b = SV.build_instruments()
        keys = {i["key"] for i in b["instruments"]}
        ok("same-size swap invalidates the instrument cache", "MA2703" in keys and "MA2701" not in keys,
           str(sorted(keys)))
    finally:
        mod.symbols = orig_symbols

if fails:
    print(f"\n{len(fails)} FAILED")
    for f in fails:
        print("  -", f)
    sys.exit(1)
print("\nall sina_months checks passed")
