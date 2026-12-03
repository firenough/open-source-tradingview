"""Sina domestic futures plugin for TradeX (public JSONP feeds, no key).

Ticker format: SINA_RB0 (continuous/main) or SINA_RB2701 (fixed month).
The JSONP wrapper looks like: /*<script>...</script>*/\nvar t=([{...},{...}]);
"""
import json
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
    "markets": "国内商品期货连续合约",
    "terms": "https://finance.sina.com.cn/futures/",
    "notice": "第三方行情，可能有延迟，仅供看图，不作为交易依据。",
}

BASE = ("https://stock2.finance.sina.com.cn/futures/api/jsonp_v2.php/"
        "var%20t=/InnerFuturesNewService.")
HDR = {"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"}
TZ8 = timezone(timedelta(hours=8))
TF_TYPE = {"M1": 1, "M5": 5, "M15": 15, "M30": 30, "H1": 60}
POLL_EVERY = 5          # the minute endpoint returns the whole day, so poll slower than the 2 s default
_DAILY = {}             # symbol -> (fetched_at, bars); the daily endpoint returns the full history every call
DAILY_TTL = 60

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


def symbols():
    return [{"ticker": "SINA_" + s, "name": n, "group": g, "key": s}
            for s, n, g in SYMS]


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
    for r in rows:
        fmt = "%Y-%m-%d" if len(r["d"]) == 10 else "%Y-%m-%d %H:%M:%S"
        t = datetime.strptime(r["d"], fmt).replace(tzinfo=TZ8).timestamp()
        out.append(bar(int(t), r["o"], r["h"], r["l"], r["c"], r.get("v", 0)))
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
