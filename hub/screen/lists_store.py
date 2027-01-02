"""Screen v2 named result lists (2026-12-30).

One JSON file under the user data folder (TRADEX_DATA or hub/user_data): screening_lists.json
  {"lists": {id: {"id", "name", "contractType", "createdAt", "updatedAt", "meta", "entries": [...]}}}

A named list is separate from the screening work area (the current list in the drawer). Each entry
is keyed by the EXACT contract code (e.g. MA2701, never *0) and keeps the source run, the stage
records (conditions, script version/hash, parameter snapshot, timeframe, signal bar time/close and
direction) that produced it.

Rules (docs/screening/STAGE_V2_handoff_2027-01-01.md section 2.5):
  * dedupe by exact contract code; duplicates are reported as skipped, never duplicated;
  * a list never mixes contract types (listed_month / main_continuous);
  * appending main_continuous entries over an existing listed_month code is refused with an explicit
    reason (a month contract is never replaced by a continuous one).

Corruption handling: a corrupt screening_lists.json is never silently treated as an empty store.
If a valid .bak exists it is read instead and the next write keeps that good backup; if neither the
main file nor the backup can be parsed, GET/POST answer 500 store_corrupt and leave the files alone.
LOCK is an in-process threading.Lock: it serialises the threads of one hub process, not multiple
processes sharing the same TRADEX_DATA folder.
"""
import json, os, re, shutil, threading, time, uuid

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
LOCK = threading.Lock()
MAX_NAME = 60
MAX_LISTS = 200
MAX_ENTRIES = 5000
MAX_BODY = 2_000_000
CONTRACT_TYPES = ("listed_month", "main_continuous")


class StoreCorrupt(RuntimeError):
    """The store exists but cannot be parsed, and no valid .bak is available."""


def store_path():
    """Resolved on every call so a test can point TRADEX_DATA at a throwaway folder."""
    base = os.environ.get("TRADEX_DATA") or os.path.join(HUB, "user_data")
    return os.path.join(base, "screening_lists.json")


def _read_store(path):
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    lists = d.get("lists") if isinstance(d, dict) else None
    if not isinstance(lists, dict):
        raise ValueError("store structure must be {lists: {...}}")
    return {"lists": lists}


def _load():
    path = store_path()
    if not os.path.exists(path):
        return {"lists": {}}
    try:
        return _read_store(path)
    except (OSError, ValueError) as e:
        bak = path + ".bak"
        if os.path.isfile(bak):
            try:
                return _read_store(bak)
            except (OSError, ValueError):
                pass
        raise StoreCorrupt("screening_lists.json is corrupt or unreadable (%s); refusing to use or overwrite it" % e)


def _write(d):
    path = store_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False)
    # Rotate only a VALID current file into .bak. When the current file was corrupt and _load()
    # recovered from .bak, keep that good backup instead of replacing it with the corrupt bytes.
    if os.path.isfile(path):
        try:
            _read_store(path)
            try:
                shutil.copyfile(path, path + ".bak")
            except OSError:
                pass
        except (OSError, ValueError):
            pass
    os.replace(tmp, path)


def _now_ms():
    return int(time.time() * 1000)


def _summary(rec):
    return {
        "id": rec.get("id", ""),
        "name": rec.get("name", ""),
        "contractType": rec.get("contractType", "listed_month"),
        "count": len(rec.get("entries") or []),
        "createdAt": rec.get("createdAt", 0),
        "updatedAt": rec.get("updatedAt", 0),
    }


def listing():
    d = _load()
    items = [_summary(rec) for rec in d["lists"].values() if isinstance(rec, dict)]
    items.sort(key=lambda x: (-int(x.get("updatedAt") or 0), x.get("name", "")))
    return {"lists": items}


def get(id_):
    rec = _load()["lists"].get(str(id_ or ""))
    return rec if isinstance(rec, dict) else None


def entry_key(entry):
    return str((entry or {}).get("code") or (entry or {}).get("symbol") or "")


def merge_entries(existing, incoming, contract_type):
    """Append incoming entries to existing ones (both lists of dicts). Returns (entries, added, skipped)."""
    out = [dict(e) for e in (existing or []) if isinstance(e, dict)]
    seen = {entry_key(e): i for i, e in enumerate(out)}
    added, skipped = [], []
    for raw in incoming or []:
        if not isinstance(raw, dict):
            skipped.append({"code": "", "reason": "invalid_entry"})
            continue
        code = entry_key(raw)
        if not code:
            skipped.append({"code": "", "reason": "missing_code"})
            continue
        if code in seen:
            cur = out[seen[code]]
            if raw.get("contractType") == "main_continuous" and cur.get("contractType") == "listed_month":
                skipped.append({"code": code, "reason": "main_continuous_cannot_replace_listed_month"})
            elif raw.get("contractType") != cur.get("contractType"):
                skipped.append({"code": code, "reason": "contract_type_conflict"})
            else:
                skipped.append({"code": code, "reason": "duplicate_code"})
            continue
        seen[code] = len(out)
        out.append(dict(raw))
        added.append(code)
    return out, added, skipped


def _validate_entries(entries, contract_type):
    if not isinstance(entries, list) or not entries:
        return None, {"error": "entries must be a non-empty array"}
    if len(entries) > MAX_ENTRIES:
        return None, {"error": "too many entries (max %d)" % MAX_ENTRIES}
    clean = []
    for i, e in enumerate(entries):
        if not isinstance(e, dict):
            return None, {"error": "entries[%d] must be an object" % i}
        code = e.get("code")
        if not isinstance(code, str) or not code or len(code) > 40 or not re.fullmatch(r"[0-9A-Za-z_-]+", code):
            return None, {"error": "entries[%d].code must be a contract code (e.g. MA2701)" % i}
        ct = e.get("contractType", contract_type)
        if ct not in CONTRACT_TYPES:
            return None, {"error": "entries[%d].contractType must be listed_month|main_continuous" % i}
        if ct != contract_type:
            return None, {"error": "entries[%d] contractType %s differs from list contractType %s (lists never mix pools)" % (i, ct, contract_type)}
        item = dict(e)
        item["code"] = code
        if not isinstance(item.get("symbol"), str) or not item.get("symbol"):
            item["symbol"] = code
        item["contractType"] = ct
        clean.append(item)
    return clean, None


def handle_get(query):
    """GET /api/screening/lists (summaries) or ?id=<id> (full list)."""
    q = query or {}
    try:
        if q.get("id"):
            rec = get(q.get("id"))
            if not rec:
                return 404, {"error": "list not found"}
            return 200, {"list": rec}
        return 200, listing()
    except StoreCorrupt as e:
        return 500, {"error": "store_corrupt", "detail": str(e)}


def handle_post(path, body):
    try:
        req = json.loads(body or b"{}")
    except ValueError:
        return 400, {"error": "bad JSON"}
    if not isinstance(req, dict):
        return 400, {"error": "body must be a JSON object"}
    if path.endswith("/delete"):
        with LOCK:
            try:
                d = _load()
            except StoreCorrupt as e:
                return 500, {"error": "store_corrupt", "detail": str(e)}
            existed = str(req.get("id") or req.get("listId") or "") in d["lists"]
            d["lists"].pop(str(req.get("id") or req.get("listId") or ""), None)
            _write(d)
        return 200, {"ok": True, "deleted": existed}
    if not path.endswith("/save"):
        return 404, {"error": "not found"}
    list_id = str(req.get("listId") or req.get("id") or "")
    if len(json.dumps(req, ensure_ascii=False)) > MAX_BODY:
        return 413, {"error": "list payload too large (over %d bytes)" % MAX_BODY}
    with LOCK:
        try:
            d = _load()
        except StoreCorrupt as e:
            return 500, {"error": "store_corrupt", "detail": str(e)}
        now = _now_ms()
        if list_id:
            rec = d["lists"].get(list_id)
            if not isinstance(rec, dict):
                return 404, {"error": "list not found: " + list_id}
            contract_type = rec.get("contractType", "listed_month")
            name = rec.get("name", "")
        else:
            if len(d["lists"]) >= MAX_LISTS:
                return 400, {"error": "too many saved lists (max %d)" % MAX_LISTS}
            name = re.sub(r"[\x00-\x1f]", "", str(req.get("name") or "").strip())[:MAX_NAME]
            if not name:
                return 400, {"error": "name is required for a new list"}
            contract_type = str(req.get("contractType") or "listed_month")
            if contract_type not in CONTRACT_TYPES:
                return 400, {"error": "contractType must be listed_month|main_continuous"}
            list_id = uuid.uuid4().hex[:12]
            rec = {"id": list_id, "name": name, "contractType": contract_type, "createdAt": now,
                   "updatedAt": now, "meta": {}, "entries": []}
        entries, err = _validate_entries(req.get("entries"), contract_type)
        if err:
            return 400, err
        merged, added, skipped = merge_entries(rec.get("entries") or [], entries, contract_type)
        if not list_id or rec.get("id") is None:
            rec["id"] = list_id
        rec["entries"] = merged
        rec["updatedAt"] = now
        if isinstance(req.get("meta"), dict):
            meta = dict(rec.get("meta") or {})
            meta.update(req["meta"])
            rec["meta"] = meta
        d["lists"][list_id] = rec
        _write(d)
        return 200, {"ok": True, "id": list_id, "list": _summary(rec), "added": added, "skipped": skipped}
