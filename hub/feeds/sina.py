"""Sina domestic futures plugin for TradeX (public JSONP feeds, no key).

Ticker format: SINA_RB0 (continuous/main) or SINA_RB2701 / SINA_MA2703 (listed month contract; Sina uses a
four-digit year for CZCE too). The plain code (RB0, MA2703) is the search key.
The 36 main contracts are fixed; currently listed month contracts are discovered from Sina's per-product
listings once a day and cached under <data>/sina_futures_symbols.json. When a refresh fails the list falls back
to the 36 main contracts only.
The JSONP wrapper looks like: /*<script>...</script>*/\nvar t=([{...},{...}]);
"""
import concurrent.futures
import hashlib
import json
import math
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

# ---- Screening pool (S1, 2026-12-21) -------------------------------------------------------------------------
# The screening panel reads only currently listed month contracts through GET /api/screening/pool. The static
# tables below (exchange, contract multiplier, company-basis margin rate) come from the S0 evidence:
#   * 国金期货《客户保证金基数表20261218》 (2026-12-18, exchange-base and company-base columns);
#   * per-contract calculation in D:/ccproject/tradex/筛选池_保证金测算明细_2026-12-21.csv;
#   * exchange mapping checked against the 2026-12-21 14:25:58 Sina listing snapshot (36 products: SHFE/INE/DCE/CZCE;
#     CFFEX and GFEX have 0 listed products in this catalogue).
# The exchange-base column is kept for reference only: v1 is fixed to the company basis (user decision 2026-12-21).
OPEN_PERIODS = ("M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1", "MO1")
# Source-level depth caps measured in S0 (p0_depth.json): the per-instrument intraday endpoint returns at most
# ~1023 bars; H4 is resampled from H1; W1/MO1 are folded from D1. Individual symbols may hold fewer bars.
PERIOD_DEPTH = {"M1": 1023, "M5": 1023, "M15": 1023, "M30": 1023, "H1": 1023,
                "H4": 512, "D1": 189, "W1": 40, "MO1": 10}
MARGIN_LOTS = 3
MARGIN_MAX_YUAN = 20000
MARGIN_BASIS = "company"
MARGIN_SOURCE = "国金期货《客户保证金基数表20261218》"
MARGIN_TABLE_DATE = "2026-12-18"
MARGIN_VERSION = "2026-12-18-v1"
POOL_PRICE_FIELD = "trade"
# product -> (exchange, contractMultiplier, companyMarginRate, exchangeBaseRateRef)
SPECS = {
    "RB": ("SHFE", 10, 0.12, 0.07), "HC": ("SHFE", 10, 0.11, 0.07),
    "I": ("DCE", 100, 0.13, 0.08), "JM": ("DCE", 60, 0.16, 0.12), "J": ("DCE", 100, 0.16, 0.12),
    "CU": ("SHFE", 5, 0.15, 0.09), "AL": ("SHFE", 5, 0.15, 0.09), "ZN": ("SHFE", 5, 0.13, 0.09),
    "NI": ("SHFE", 1, 0.15, 0.10), "AU": ("SHFE", 1000, 0.23, 0.16), "AG": ("SHFE", 15, 0.22, 0.16),
    "SC": ("INE", 1000, 0.23, 0.16), "FU": ("SHFE", 10, 0.24, 0.16), "LU": ("INE", 10, 0.23, 0.16),
    "TA": ("CZCE", 5, 0.12, 0.07), "MA": ("CZCE", 10, 0.13, 0.07), "PP": ("DCE", 5, 0.12, 0.07),
    "L": ("DCE", 5, 0.12, 0.07), "V": ("DCE", 5, 0.12, 0.07), "RU": ("SHFE", 10, 0.14, 0.09),
    "FG": ("CZCE", 20, 0.14, 0.09), "SA": ("CZCE", 20, 0.14, 0.08), "M": ("DCE", 10, 0.11, 0.07),
    "Y": ("DCE", 10, 0.11, 0.07), "P": ("DCE", 10, 0.13, 0.08), "C": ("DCE", 10, 0.11, 0.07),
    "CS": ("DCE", 10, 0.10, 0.06), "SR": ("CZCE", 10, 0.10, 0.06), "CF": ("CZCE", 5, 0.11, 0.07),
    "JD": ("DCE", 10, 0.12, 0.07), "LH": ("DCE", 16, 0.12, 0.08), "AP": ("CZCE", 10, 0.13, 0.09),
    "RM": ("CZCE", 10, 0.12, 0.07), "OI": ("CZCE", 10, 0.12, 0.07), "UR": ("CZCE", 20, 0.13, 0.08),
    "PF": ("CZCE", 5, 0.12, 0.07),
}
POOL_CACHE = os.path.join(DATA_DIR, "sina_futures_pool.json")
POOL_CACHE_TTL = 86400      # a valid pool snapshot may be served from disk for 24 h when the listing API fails
POOL_MEM_TTL = 10.0         # seconds; short in-process cache so a UI refresh does not hit Sina 36 times
_POOL_MEM = {"at": 0.0, "key": None, "data": None}


class PoolUnavailable(Exception):
    """Requested pool contractType cannot be served (e.g. main_continuous requested while months are available)."""


def _labels():
    return {s[:-1]: (n[:-2] if n.endswith("连续") else n, g) for s, n, g in SYMS}


def _main_names():
    return {s[:-1]: (n, g) for s, n, g in SYMS}


def _is_month(product, symbol):
    m = _MONTH_RE.match(symbol or "")
    return bool(m) and m.group(1) == product


def _num(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _listing_rows(code, timeout=15):
    """Raw rows of one product's Sina listing page (main continuous + listed month contracts)."""
    req = urllib.request.Request(f"{LIST_API}?node={NODES[code]}&base=futures", headers=HDR)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        rows = json.loads(r.read().decode("utf-8", "replace"))
    if not isinstance(rows, list):
        raise RuntimeError(f"{code}: unexpected listing payload")
    return rows


def _slim_listing_row(x):
    return {
        "symbol": str(x.get("symbol") or "").upper(),
        "exchange": str(x.get("exchange") or "").lower(),
        "trade": x.get("trade"), "preclose": x.get("preclose"),
        "volume": x.get("volume"), "position": x.get("position"),
        "ticktime": x.get("ticktime"), "tradedate": x.get("tradedate"),
    }


def _fetch_pool_rows():
    """One request per product; None unless all 36 products answer with at least one month contract."""
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            got = dict(zip(NODES, pool.map(_listing_rows, NODES)))
    except Exception as e:
        print(f"sina: pool listing failed ({e.__class__.__name__}: {e})", flush=True)
        return None
    rows = {}
    for product, lst in got.items():
        slim = [_slim_listing_row(x) for x in (lst or []) if isinstance(x, dict)]
        if not any(_is_month(product, r["symbol"]) for r in slim):
            print(f"sina: pool listing for {product} has no month contracts; treating the listing as unavailable",
                  flush=True)
            return None
        rows[product] = slim
    return rows


def _pool_cache_ok(rows):
    if not isinstance(rows, dict) or set(rows) != set(NODES):
        return False
    for product, lst in rows.items():
        if not isinstance(lst, list) or not all(isinstance(r, dict) for r in lst):
            return False
        if not any(_is_month(product, r.get("symbol", "")) for r in lst):
            return False
    return True


def _save_pool_cache(rows, fetched_ms):
    try:
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = POOL_CACHE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"fetchedAt": int(fetched_ms), "rows": rows}, f, ensure_ascii=False)
        os.replace(tmp, POOL_CACHE)
    except OSError as e:
        print(f"sina: could not write pool cache {POOL_CACHE}: {e}", flush=True)


def _load_pool_cache(now_ms):
    try:
        with open(POOL_CACHE, encoding="utf-8") as f:
            doc = json.load(f)
        fetched = int(doc["fetchedAt"])
        rows = doc.get("rows")
        if now_ms - fetched > POOL_CACHE_TTL * 1000:
            return None
        if not _pool_cache_ok(rows):
            return None
        return rows, fetched
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None


def _margin_policy():
    return {
        "lots": MARGIN_LOTS, "maxMarginYuan": MARGIN_MAX_YUAN, "rateBasis": MARGIN_BASIS,
        "marginSource": MARGIN_SOURCE, "marginVersion": MARGIN_VERSION,
        "marginTableDate": MARGIN_TABLE_DATE, "priceField": POOL_PRICE_FIELD,
    }


def _pool_instrument(product, code, name, group, price, volume, position, require_liquidity=True):
    """One pool item, or None when it must not enter the pool (missing spec/price, low liquidity, margin too high)."""
    spec = SPECS.get(product)
    if not spec:
        return None
    price = _num(price)
    if price is None or price <= 0:
        return None
    if require_liquidity:
        volume, position = _num(volume), _num(position)
        if volume is None or position is None or volume <= 0 or position <= 0:
            return None
    else:
        volume = _num(volume) or 0.0
    exchange, mult, rate, _ref = spec
    per_lot = price * mult * rate
    three = per_lot * MARGIN_LOTS
    if three > MARGIN_MAX_YUAN:
        return None
    return {
        "symbol": "SINA_" + code,
        "code": code,
        "name": name,
        "exchange": exchange,
        "group": group,
        "assetClass": "futures",
        "status": "active",
        "available": True,
        "liquidity": "normal",
        "periods": list(OPEN_PERIODS),
        "periodDepth": dict(PERIOD_DEPTH),
        "minBars": 1,
        "contractMultiplier": mult,
        "marginRate": rate,
        "marginPerLot": round(per_lot, 2),
        "margin3Lots": round(three, 2),
        "marginSource": MARGIN_SOURCE,
        "marginVersion": MARGIN_VERSION,
        "turnover": round(price * mult * volume, 2),
    }


def _build_listed_instruments(rows):
    labels = _labels()
    out = []
    for product in NODES:
        base, group = labels.get(product, (product, "commodity"))
        for r in rows.get(product, []):
            code = r.get("symbol")
            if code == product + "0" or not _is_month(product, code):
                continue
            inst = _pool_instrument(product, code, base + code[len(product):], group,
                                    r.get("trade"), r.get("volume"), r.get("position"))
            if inst:
                out.append(inst)
    out.sort(key=lambda i: i["symbol"])
    return out


def _build_main_instruments(price_by_product):
    mains = _main_names()
    out = []
    for product in NODES:
        code = product + "0"
        name, group = mains.get(product, (product + "连续", "commodity"))
        inst = _pool_instrument(product, code, name, group, (price_by_product or {}).get(product),
                                0, 0, require_liquidity=False)
        if inst:
            out.append(inst)
    out.sort(key=lambda i: i["symbol"])
    return out


def _pool_version(contract_type, as_of, policy, instruments):
    """Content hash of the pool snapshot: contract type, mapping, periods, margin table and price snapshot."""
    material = {
        "schema": "screen-pool-v1", "contractType": contract_type, "asOf": int(as_of),
        "mapping": [[p, SPECS[p][0]] for p in NODES],
        "periods": list(OPEN_PERIODS), "periodDepth": PERIOD_DEPTH,
        "marginPolicy": policy,
        "instruments": [[i[k] for k in (
            "symbol", "code", "exchange", "group", "assetClass", "status", "available", "liquidity",
            "minBars", "contractMultiplier", "marginRate", "marginPerLot", "margin3Lots",
            "marginSource", "marginVersion", "turnover")] for i in instruments],
    }
    raw = json.dumps(material, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _pool_response(contract_type, fallback_reason, as_of, instruments):
    policy = _margin_policy()
    return {
        "source": "sina",
        "contractType": contract_type,
        "fallbackReason": fallback_reason,
        "poolVersion": _pool_version(contract_type, as_of, policy, instruments),
        "asOf": int(as_of),
        "marginPolicy": policy,
        "instruments": instruments,
    }


def _main_price(product):
    """Last traded price of a main continuous contract, used only when the listing API is unavailable."""
    try:
        bars = history(product + "0", "M1", 5)
        return float(bars[-1]["close"]) if bars else None
    except Exception:
        return None


def pool_snapshot(now_ms=None, requested_type=None, force=False, rows_fetcher=None, price_fetcher=None):
    """Screen pool response (contract.schema.json 'pool response').

    Default: currently listed month contracts filtered by the company-basis margin rule
    (3 lots <= 20,000 CNY). When the listing request fails AND no pool snapshot inside the 24 h TTL exists,
    falls back to main continuous contracts (fallbackReason='month_list_unavailable'); the two types are never
    mixed. A single symbol's missing price/volume only drops that symbol, never the whole pool.
    """
    if requested_type not in (None, "listed_month", "main_continuous"):
        raise ValueError(f"invalid contractType {requested_type!r}")
    now_ms = int(time.time() * 1000) if now_ms is None else int(now_ms)
    key = requested_type or "default"
    if (not force and _POOL_MEM["data"] is not None and _POOL_MEM["key"] == key
            and abs(now_ms - _POOL_MEM["at"]) < POOL_MEM_TTL * 1000):
        return _POOL_MEM["data"]
    rows, fetched_ms = None, now_ms
    fetch = rows_fetcher or _fetch_pool_rows
    try:
        rows = fetch()
    except Exception as e:
        print(f"sina: pool listing failed ({e.__class__.__name__}: {e})", flush=True)
        rows = None
    if rows and _pool_cache_ok(rows):
        _save_pool_cache(rows, fetched_ms)
    else:
        cached = _load_pool_cache(now_ms)
        if cached:
            rows, fetched_ms = cached
        else:
            rows = None
    if rows is not None:
        if requested_type == "main_continuous":
            raise PoolUnavailable("month_list_available")
        data = _pool_response("listed_month", None, fetched_ms, _build_listed_instruments(rows))
    else:
        prices = {}
        price_of = price_fetcher or _main_price
        for product in NODES:
            try:
                prices[product] = price_of(product)
            except Exception:
                prices[product] = None
        instruments = _build_main_instruments(prices)
        if not instruments:   # no main contract price at all: nothing usable, never cache an empty fallback
            raise PoolUnavailable("main_continuous_unavailable")
        data = _pool_response("main_continuous", "month_list_unavailable", now_ms, instruments)
    _POOL_MEM.update(at=now_ms, key=key, data=data)
    return data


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
