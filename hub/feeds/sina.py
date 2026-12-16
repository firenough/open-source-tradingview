"""Sina domestic futures plugin for TradeX (public JSONP feeds, no key).

Ticker format: SINA_RB0 (continuous/main) or SINA_RB2701 / SINA_MA2703 (listed month contract; Sina uses a
four-digit year for CZCE too). The plain code (RB0, MA2703) is the search key.
The 36 main contracts are fixed; currently listed month contracts are discovered from Sina's per-product
listings once a day and cached under <data>/sina_futures_symbols.json. When a refresh fails the list falls back
to the 36 main contracts only.
The JSONP wrapper looks like: /*<script>...</script>*/\nvar t=([{...},{...}]);
"""
import concurrent.futures
import json
import os
import re
import time
import urllib.request
from datetime import datetime, timedelta, timezone

from .base import bar, resample

MANIFEST = {
    "id": "sina",
    "name": "新浪期货",
    "short": "SN",
    "needs": "none",
    "official": False,
    "default_on": True,
    "markets": "国内商品期货（主连 + 当前挂牌各月合约）",
    "terms": "https://finance.sina.com.cn/futures/",
    "notice": "第三方行情，可能有延迟，仅供看图，不作为交易依据。",
}

BASE = ("https://stock2.finance.sina.com.cn/futures/api/jsonp_v2.php/"
        "var%20t=/InnerFuturesNewService.")
LIST_API = ("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
            "Market_Center.getHQFuturesData")
HDR = {"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"}
TZ8 = timezone(timedelta(hours=8))
TF_TYPE = {"M1": 1, "M5": 5, "M15": 15, "M30": 30, "H1": 60}
POLL_EVERY = 5          # the minute endpoint returns the whole day, so poll slower than the 2 s default
_DAILY = {}             # symbol -> (fetched_at, bars); the daily endpoint returns the full history every call
DAILY_TTL = 60
DATA_DIR = os.environ.get("TRADEX_DATA") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "data")
CACHE = os.path.join(DATA_DIR, "sina_futures_symbols.json")
CACHE_TTL = 86400       # the listed months change rarely: refresh the listing once a day

# 交易所品种代码 -> (名称, 分组)。分组必须用前端识别的英文类别，否则会被归到 Stocks。
# 后缀 0 = 主力连续；也可换成具体月份如 RB2701。
SYMS = [
    ("RB0", "螺纹钢连续", "commodity"), ("HC0", "热卷连续", "commodity"),
    ("I0", "铁矿石连续", "commodity"), ("JM0", "焦煤连续", "commodity"),
    ("J0", "焦炭连续", "commodity"), ("CU0", "沪铜连续", "metal"),
    ("AL0", "沪铝连续", "metal"), ("ZN0", "沪锌连续", "metal"),
    ("NI0", "沪镍连续", "metal"), ("AU0", "黄金连续", "metal"),
    ("AG0", "白银连续", "metal"), ("SC0", "原油连续", "energy"),
    ("FU0", "燃油连续", "energy"), ("LU0", "低硫燃料油连续", "energy"),
    ("TA0", "PTA连续", "commodity"), ("MA0", "甲醇连续", "commodity"),
    ("PP0", "聚丙烯连续", "commodity"), ("L0", "塑料连续", "commodity"),
    ("V0", "PVC连续", "commodity"), ("RU0", "橡胶连续", "commodity"),
    ("FG0", "玻璃连续", "commodity"), ("SA0", "纯碱连续", "commodity"),
    ("M0", "豆粕连续", "commodity"), ("Y0", "豆油连续", "commodity"),
    ("P0", "棕榈油连续", "commodity"), ("C0", "玉米连续", "commodity"),
    ("CS0", "玉米淀粉连续", "commodity"), ("SR0", "白糖连续", "commodity"),
    ("CF0", "棉花连续", "commodity"), ("JD0", "鸡蛋连续", "commodity"),
    ("LH0", "生猪连续", "commodity"), ("AP0", "苹果连续", "commodity"),
    ("RM0", "菜粕连续", "commodity"), ("OI0", "菜油连续", "commodity"),
    ("UR0", "尿素连续", "commodity"), ("PF0", "短纤连续", "commodity"),
]

# 品种 -> 新浪行情页“各月份合约列表”的 node（品种专属，如 zc_qh 是甲醇）。
# Market_Center.getHQFuturesData?node=<node>&base=futures 返回该品种当前挂牌的 主连 + 各月合约。
NODES = {
    "RB": "lwg_qh", "HC": "rzjb_qh", "I": "tks_qh", "JM": "jm_qh", "J": "jt_qh",
    "CU": "tong_qh", "AL": "lv_qh", "ZN": "xing_qh", "NI": "ni_qh", "AU": "hj_qh",
    "AG": "by_qh", "SC": "yy_qh", "FU": "ry_qh", "LU": "lu_qh", "TA": "pta_qh",
    "MA": "zc_qh", "PP": "jbx_qh", "L": "lldpe_qh", "V": "pvc_qh", "RU": "xj_qh",
    "FG": "bl_qh", "SA": "cj_qh", "M": "dp_qh", "Y": "dy_qh", "P": "zly_qh",
    "C": "hym_qh", "CS": "ymdf_qh", "SR": "bst_qh", "CF": "mh_qh", "JD": "jd_qh",
    "LH": "lh_qh", "AP": "xpg_qh", "RM": "czp_qh", "OI": "czy_qh", "UR": "ns_qh",
    "PF": "pf_qh",
}
_MONTH_RE = re.compile(r"^([A-Z]+)(\d{4})$")


def _listing(code):
    """Currently listed month contracts of one product, e.g. ['MA2701', ..., 'MA2712']."""
    req = urllib.request.Request(f"{LIST_API}?node={NODES[code]}&base=futures", headers=HDR)
    with urllib.request.urlopen(req, timeout=15) as r:
        rows = json.loads(r.read().decode("utf-8", "replace"))
    syms = [str(x.get("symbol") or "").upper() for x in (rows or []) if isinstance(x, dict)]
    if (code + "0") not in syms:        # the node no longer points at this product
        raise RuntimeError(f"{code}: listing has no {code}0")
    months = sorted({s for s in syms if (m := _MONTH_RE.match(s)) and m.group(1) == code})
    if not months:
        raise RuntimeError(f"{code}: listing has no month contracts")
    return months


def _fetch_months():
    """One request per product; every product must answer or the whole refresh returns [] (main contracts only)."""
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            got = dict(zip(NODES, pool.map(_listing, NODES)))
    except Exception as e:
        print(f"sina: month contract list failed ({e.__class__.__name__}: {e}); keeping the 36 main contracts only",
              flush=True)
        return []
    return [m for s, _, _ in SYMS for m in got[s[:-1]]]


def _cache_ok(rows):
    """A complete listing of all 36 products and nothing else (a truncated / corrupt cache is refetched)."""
    if not isinstance(rows, list) or not rows:
        return False
    seen = set()
    for s in rows:
        m = _MONTH_RE.match(s) if isinstance(s, str) else None
        if not m or m.group(1) not in NODES:
            return False
        seen.add(m.group(1))
    return seen == set(NODES)


def _month_symbols():
    """Listed month contracts, cached for one day. [] when the listing cannot be fetched (never stale months)."""
    try:
        if time.time() - os.stat(CACHE).st_mtime < CACHE_TTL:
            with open(CACHE, encoding="utf-8") as f:
                cached = json.load(f)
            if _cache_ok(cached):
                return cached
    except (OSError, ValueError):
        pass
    rows = _fetch_months()
    if not rows:
        return []
    try:
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = CACHE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(rows, f, ensure_ascii=False)
        os.replace(tmp, CACHE)
    except OSError as e:
        print(f"sina: could not write symbol cache {CACHE}: {e}", flush=True)
    return rows


def symbols():
    out = [{"ticker": "SINA_" + s, "name": n, "group": g, "key": s}
           for s, n, g in SYMS]
    label = {s[:-1]: (n[:-2] if n.endswith("连续") else n, g) for s, n, g in SYMS}
    for sym in _month_symbols():
        code, tail = _MONTH_RE.match(sym).groups()
        name, group = label[code]
        out.append({"ticker": "SINA_" + sym, "name": name + tail, "group": group, "key": sym})
    return out


def _get(api, **params):
    url = BASE + api + "?" + "&".join(f"{k}={v}" for k, v in params.items())
    req = urllib.request.Request(url, headers=HDR)
    with urllib.request.urlopen(req, timeout=20) as r:
        text = r.read().decode("utf-8", "replace")
    m = re.search(r"=\((.*)\);", text, re.S)
    if not m:
        raise RuntimeError("Sina returned empty JSONP")
    return json.loads(m.group(1))


def _parse(rows):
    out = []
    now8 = datetime.now(TZ8)
    for r in rows:
        is_day = len(r["d"]) == 10
        fmt = "%Y-%m-%d" if is_day else "%Y-%m-%d %H:%M:%S"
        t = datetime.strptime(r["d"], fmt).replace(tzinfo=TZ8)
        close = r["c"]
        if is_day:
            # Sina's daily row carries two closes: "c" is the last trade (what its minute bars end at) and "s" is
            # the settlement price the Exchange publishes after the day session. TradingView's DAILY bar closes at
            # "s" once the session is done (checked against MAF2027: TV 2026-12-16 C 3281 = s, last trade c 3323;
            # O/H/L agreed exactly). Keep "c" while the day is still trading, and for a bar dated in the future (the
            # night session belongs to the next trading day).
            settled = t.date() < now8.date() or (t.date() == now8.date() and now8.hour >= 16)
            if settled and r.get("s") and float(r["s"]) > 0:
                close = r["s"]
        out.append(bar(int(t.timestamp()), r["o"], r["h"], r["l"], close, r.get("v", 0)))
    return out


def _finish(bars, limit, to_ms):
    bars.sort(key=lambda b: b["time"])
    limit = int(limit)                      # HTTP query params arrive as strings
    if to_ms:
        to_ms = int(to_ms)
        bars = [b for b in bars if b["time"] * 1000 <= to_ms]
    return bars[-limit:]


def _daily(symbol):
    """Full daily series, cached for a minute: it is ~500 KB and never changes intraday."""
    hit = _DAILY.get(symbol)
    if hit and time.time() - hit[0] < DAILY_TTL:
        return [dict(b) for b in hit[1]]
    bars = _parse(_get("getDailyKLine", symbol=symbol))
    _DAILY[symbol] = (time.time(), bars)
    return [dict(b) for b in bars]


def history(symbol, tf, limit=1000, to_ms=None):
    s = symbol[5:] if symbol.startswith("SINA_") else symbol
    if tf == "D1":
        return _finish(_daily(s), limit, to_ms)
    if tf == "H4":                       # 由 60 分钟合成 4 小时
        hourly = _parse(_get("getFewMinLine", symbol=s, type=60))
        return _finish(resample(hourly, "H1", "H4"), limit, to_ms)
    if tf not in TF_TYPE:
        raise ValueError(f"Sina: unsupported timeframe {tf}")
    return _finish(_parse(_get("getFewMinLine", symbol=s, type=TF_TYPE[tf])), limit, to_ms)


def selftest():
    b = history("SINA_RB0", "M5", 3)
    return bool(b), f"{len(b)} bars, last close {b[-1]['close'] if b else '-'}"
