"""Sina US stock plugin for TradeX (public JSONP feeds, no key).

Ticker format: SINAUS_AAPL. The history API uses the plain symbol (AAPL);
Sina's realtime quote endpoint uses gb_aapl and is not needed for charting.
Times returned by Sina are US Eastern; DST is handled by zoneinfo.
"""
import json
import re
import time
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo

from .base import bar, resample

MANIFEST = {
    "id": "sina_us",
    "name": "新浪美股",
    "short": "SU",
    "needs": "none",
    "official": False,
    "default_on": True,
    "markets": "美股（纳斯达克 / 纽交所）",
    "terms": "https://finance.sina.com.cn/stock/usstock/",
    "notice": "第三方行情，可能有延迟，仅供看图，不作为交易依据。",
}

BASE = ("https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/"
        "var%20t=/US_MinKService.")
HDR = {"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn/"}
ET = ZoneInfo("America/New_York")
TF_TYPE = {"M1": 1, "M5": 5, "M15": 15, "M30": 30, "H1": 60}
POLL_EVERY = 5          # the minute endpoint returns the whole day, so poll slower than the 2 s default
_DAILY = {}             # symbol -> (fetched_at, bars); the daily endpoint returns 40 years (~950 KB) every call
DAILY_TTL = 60

SYMS = [
    ("AAPL", "苹果", "科技"), ("MSFT", "微软", "科技"),
    ("NVDA", "英伟达", "科技"), ("GOOGL", "谷歌", "科技"),
    ("AMZN", "亚马逊", "消费"), ("META", "Meta", "科技"),
    ("TSLA", "特斯拉", "汽车"), ("NFLX", "奈飞", "科技"),
    ("AMD", "AMD", "科技"), ("AVGO", "博通", "科技"),
    ("TSM", "台积电", "科技"), ("MU", "美光", "科技"),
    ("QCOM", "高通", "科技"), ("INTC", "英特尔", "科技"),
    ("CRM", "Salesforce", "科技"), ("ADBE", "Adobe", "科技"),
    ("ORCL", "甲骨文", "科技"), ("IBM", "IBM", "科技"),
    ("JPM", "摩根大通", "金融"), ("BAC", "美国银行", "金融"),
    ("GS", "高盛", "金融"), ("MS", "摩根士丹利", "金融"),
    ("V", "Visa", "金融"), ("MA", "万事达", "金融"),
    ("WMT", "沃尔玛", "消费"), ("COST", "好市多", "消费"),
    ("KO", "可口可乐", "消费"), ("PEP", "百事", "消费"),
    ("MCD", "麦当劳", "消费"), ("NKE", "耐克", "消费"),
    ("DIS", "迪士尼", "消费"), ("BA", "波音", "工业"),
    ("XOM", "埃克森美孚", "能源"), ("CVX", "雪佛龙", "能源"),
    ("JNJ", "强生", "医疗"), ("UNH", "联合健康", "医疗"),
    ("LLY", "礼来", "医疗"), ("PFE", "辉瑞", "医疗"),
    ("BABA", "阿里巴巴", "中概股"), ("JD", "京东", "中概股"),
    ("PDD", "拼多多", "中概股"), ("BIDU", "百度", "中概股"),
    ("NIO", "蔚来", "中概股"), ("LI", "理想汽车", "中概股"),
    ("XPEV", "小鹏汽车", "中概股"), ("TCOM", "携程", "中概股"),
]


def symbols():
    return [{"ticker": "SINAUS_" + s, "name": n, "group": g, "key": s}
            for s, n, g in SYMS]


def _get(api, **params):
    url = BASE + api + "?" + "&".join(f"{k}={v}" for k, v in params.items())
    req = urllib.request.Request(url, headers=HDR)
    with urllib.request.urlopen(req, timeout=20) as r:
        text = r.read().decode("utf-8", "replace")
    m = re.search(r"=\((.*)\);", text, re.S)
    if not m or m.group(1).strip() in ("", "null"):
        raise RuntimeError("Sina US returned empty JSONP")
    return json.loads(m.group(1))


def _parse(rows):
    out = []
    for r in rows:
        fmt = "%Y-%m-%d" if len(r["d"]) == 10 else "%Y-%m-%d %H:%M:%S"
        t = datetime.strptime(r["d"], fmt).replace(tzinfo=ET).timestamp()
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
    """Full daily series, cached for a minute: it is ~950 KB and never changes intraday."""
    hit = _DAILY.get(symbol)
    if hit and time.time() - hit[0] < DAILY_TTL:
        return [dict(b) for b in hit[1]]
    bars = _parse(_get("getDailyK", symbol=symbol))
    _DAILY[symbol] = (time.time(), bars)
    return [dict(b) for b in bars]


def history(symbol, tf, limit=1000, to_ms=None):
    s = symbol[7:] if symbol.startswith("SINAUS_") else symbol
    if tf == "D1":
        return _finish(_daily(s), limit, to_ms)
    if tf == "H4":
        hourly = _parse(_get("getMinK", symbol=s, type=60))
        return _finish(resample(hourly, "H1", "H4"), limit, to_ms)
    if tf not in TF_TYPE:
        raise ValueError(f"Sina US: unsupported timeframe {tf}")
    return _finish(_parse(_get("getMinK", symbol=s, type=TF_TYPE[tf])), limit, to_ms)


def selftest():
    b = history("SINAUS_AAPL", "M5", 3)
    return bool(b), f"{len(b)} bars, last close {b[-1]['close'] if b else '-'}"
