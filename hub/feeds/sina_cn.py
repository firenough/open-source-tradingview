"""Sina A-share / ETF / STAR-market plugin for TradeX (public JSON feed, no key).

Ticker format: SINAC_sh600519 (Shanghai), SINAC_sz000001 (Shenzhen), SINAC_sh688981 (STAR),
SINAC_sh510300 (ETF), SINAC_sh000001 (index). The plain code (sh600519) is the search key.

History endpoint (plain JSON array, Beijing time, no JSONP wrapper):
  https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData
    ?symbol=sh600519&scale=5&ma=no&datalen=1023
scale: 1/5/15/30/60 minute, 120 (2h), 240 (daily). Max datalen = 1023.
"""
import json
import os
import time
import urllib.request
from datetime import datetime, timedelta, timezone

from .base import bar, resample, A_SHARE_SESSION

MANIFEST = {
    "id": "sina_cn",
    "name": "新浪A股",
    "short": "SC",
    "needs": "none",
    "official": False,
    "default_on": True,
    "markets": "A股 / ETF / 科创板 / 创业板 / 指数",
    "terms": "https://finance.sina.com.cn/stock/",
    "notice": "第三方行情，可能有延迟，仅供看图，不作为交易依据。",
}

BASE = "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData"
LIST_API = ("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
            "Market_Center.getHQNodeData?page={page}&num=100&sort=symbol&asc=1&node={node}&symbol=&_s_r_a=page")
HDR = {"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"}
TZ8 = timezone(timedelta(hours=8))
TF_SCALE = {"M1": 1, "M5": 5, "M15": 15, "M30": 30, "H1": 60, "D1": 240}
MAX_LEN = 1023                       # Sina returns null above this
DATA_DIR = os.environ.get("TRADEX_DATA") or os.path.join(os.path.dirname(__file__), "..", "..", "data")
CACHE = os.path.join(DATA_DIR, "sina_cn_symbols.json")   # local cache: full list fetched once/day
CACHE_TTL = 86400                    # refresh the full list once a day
_fetched = []                        # in-memory result of the last successful fetch

# Indices are not in the stock/ETF lists, so keep a short fixed list as a base.
# Everything else (all A-shares incl. 北交所/科创板/创业板, and all ETFs) is fetched live.
INDEX_SYMS = [
    ("sh000001", "上证指数"), ("sz399001", "深证成指"),
    ("sz399006", "创业板指"), ("sh000688", "科创50"),
    ("sh000300", "沪深300"), ("sh000905", "中证500"),
    ("sh000016", "上证50"), ("sh000852", "中证1000"),
    ("sz399005", "中小板指"), ("sh000903", "中证100"),
]


def _node_codes(node):
    """Fetch every code+name from one Sina market node (100 per page)."""
    out, page = [], 1
    while page <= 120:                       # hard cap: 12000 codes per node
        url = LIST_API.format(page=page, node=node)
        req = urllib.request.Request(url, headers=HDR)
        with urllib.request.urlopen(req, timeout=20) as r:
            rows = json.loads(r.read().decode("utf-8", "replace"))
        if not rows:
            break
        out.extend((x["symbol"], x["name"]) for x in rows if x.get("symbol"))
        if len(rows) < 100:                  # short page = last page
            break
        page += 1
    return out


def _fetch_all():
    """Full A-share + ETF universe, cached to <data>/sina_cn_symbols.json for 1 day."""
    # Try the local cache first (also serves as an offline fallback).
    try:
        st = os.stat(CACHE)
        if time.time() - st.st_mtime < CACHE_TTL:
            cached = json.load(open(CACHE, encoding="utf-8"))
            if cached and len(cached) > 1000:
                return cached
    except (OSError, ValueError):
        pass
    # Fetch: hs_a = all A-shares (沪/深/京), etf_hq_fund = all ETFs.
    merged = {}
    for node in ("hs_a", "etf_hq_fund"):
        try:
            for code, name in _node_codes(node):
                merged[code] = name
        except Exception as e:
            print(f"sina_cn: node {node} failed: {e}", flush=True)
    rows = [[code, name] for code, name in sorted(merged.items())]
    if len(rows) > 1000:                     # only overwrite cache with a good result
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            json.dump(rows, open(CACHE, "w", encoding="utf-8"), ensure_ascii=False)
        except OSError:
            pass
        return rows
    # Network failed and no cache: fall back to whatever we fetched before, if any.
    return _fetched or []


def symbols():
    global _fetched
    rows = _fetch_all()
    if rows:
        _fetched = rows
    # Merge fetched stocks/ETFs with the fixed index list; indices win on code collision.
    merged = {code: (name, "stock") for code, name in rows}
    for code, name in INDEX_SYMS:
        merged[code] = (name, "index")
    return [{"ticker": "SINAC_" + code, "name": name, "group": grp, "key": code}
            for code, (name, grp) in sorted(merged.items())]


def _get(code, scale, datalen):
    url = f"{BASE}?symbol={code}&scale={scale}&ma=no&datalen={int(datalen)}"
    req = urllib.request.Request(url, headers=HDR)
    with urllib.request.urlopen(req, timeout=20) as r:
        text = r.read().decode("utf-8", "replace").strip()
    rows = json.loads(text)
    if not rows or not isinstance(rows, list):
        raise RuntimeError("Sina CN returned no bars")
    return rows


def _parse(rows):
    out = []
    for r in rows:
        day = r["day"]
        fmt = "%Y-%m-%d" if len(day) == 10 else "%Y-%m-%d %H:%M:%S"
        t = datetime.strptime(day, fmt).replace(tzinfo=TZ8).timestamp()
        out.append(bar(int(t), r["open"], r["high"], r["low"], r["close"], r.get("volume", 0)))
    return out


def _finish(bars, limit, to_ms):
    bars.sort(key=lambda b: b["time"])
    limit = int(limit)                          # HTTP params arrive as strings
    if to_ms:
        to_ms = int(to_ms)
        bars = [b for b in bars if b["time"] * 1000 <= to_ms]
    return bars[-limit:]


def history(symbol, tf, limit=1000, to_ms=None):
    code = symbol[6:] if symbol.startswith("SINAC_") else symbol
    if tf == "H4":                              # no native 4h: resample 60m (oldest first)
        hourly = _parse(_get(code, 60, MAX_LEN))
        # An A-share day is four trading hours (09:30-11:30 + 13:00-15:00), so the H4 candle IS the day. On the
        # UTC grid it used to come out as two candles stamped 08:00 and 12:00 Beijing time, neither of which is a
        # time this market trades. See hub/feeds/base.py session_table.
        return _finish(resample(hourly, "H1", "H4", session=A_SHARE_SESSION), limit, to_ms)
    if tf not in TF_SCALE:
        raise ValueError(f"Sina CN: unsupported timeframe {tf}")
    rows = _get(code, TF_SCALE[tf], min(int(limit), MAX_LEN))
    return _finish(_parse(rows), limit, to_ms)


def selftest():
    b = history("SINAC_sh600519", "M5", 3)
    return bool(b), f"{len(b)} bars, last close {b[-1]['close'] if b else '-'}"
