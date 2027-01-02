"""Offline tests for the Screen v2 named lists (hub/screen/lists_store.py + /api/screening/lists routes).

No network, no browser. Uses a throwaway TRADEX_DATA folder and an in-process hub HTTP server on a spare port.
Covers: exact-contract-code de-dupe, listed_month never replaced by main_continuous, no mixed contract types,
persistence (atomic write + .bak, reload, corrupt file), delete, limits, concurrency and the HTTP boundary
(status codes, Origin/Content-Type/size guards, forbidden static access).

Run: python hub/tests/screening_lists.py
"""
import http.client
import importlib.util
import json
import os
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
os.environ["TRADEX_DATA"] = tempfile.mkdtemp(prefix="tradex-screening-lists-")
sys.path.insert(0, HUB)

import server as SV          # noqa: E402  (import only: main() starts the threads, not the module)

LST = SV.screen_lists
ROOT_DIR = os.environ["TRADEX_DATA"]
fails = []


def ok(name, cond, detail=""):
    if not cond:
        fails.append(name + (("  [" + str(detail)[:600] + "]") if detail != "" else ""))


def fresh_dir(name):
    d = os.path.join(ROOT_DIR, name)
    os.makedirs(d, exist_ok=True)
    os.environ["TRADEX_DATA"] = d
    return d


def load_store_module():
    spec = importlib.util.spec_from_file_location("lists_store_reload_%d" % id(object()),
                                                  os.path.join(HUB, "screen", "lists_store.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def post(path, obj, raw=None):
    body = raw if raw is not None else json.dumps(obj, ensure_ascii=False).encode("utf-8")
    return path, body


def entry(code, ct="listed_month", **kw):
    e = {"code": code, "symbol": "SINA_" + code, "name": "合约" + code, "exchange": "CZCE",
         "contractType": ct, "stage": 1, "stages": [{"stage": 1, "scriptId": "lux-breaker-signals", "timeframe": "M15",
                                                     "scriptHash": "e" * 64, "parameters": {"len": 5},
                                                     "parametersHash": "7" * 64, "parameterSource": "default",
                                                     "hit": {"field": "script:lux-breaker-signals#SIG_LUX_BB_BULL",
                                                             "direction": "long", "matchedBar": {"time": 1797000000000, "close": 2501}}}]}
    e.update(kw)
    return e


# ---- HTTP helpers ------------------------------------------------------------------------------------------
SRV = SV.HubHTTPServer(("127.0.0.1", 0), lambda *a, **kw: SV.LabHandler(*a, directory=SV.HERE, **kw))
PORT = SRV.server_address[1]
threading.Thread(target=SRV.serve_forever, daemon=True).start()


def http_req(method, path, body=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=30)
    hdrs = {"Host": "127.0.0.1:%d" % PORT}
    if headers:
        hdrs.update(headers)
    if isinstance(body, (dict, list)):
        body = json.dumps(body, ensure_ascii=False).encode("utf-8")
    conn.request(method, path, body=body, headers=hdrs)
    r = conn.getresponse()
    data = r.read()
    status, ctype = r.status, r.getheader("Content-Type")
    conn.close()
    try:
        parsed = json.loads(data.decode("utf-8")) if data else None
    except Exception:
        parsed = data.decode("utf-8", "replace")
    return status, parsed, ctype


def post_json(path, obj, extra=None):
    h = {"Content-Type": "application/json"}
    if extra:
        h.update(extra)
    return http_req("POST", path, body=obj, headers=h)


# ---- 1. merge rules (pure) ---------------------------------------------------------------------------------
existing = [entry("MA2701"), entry("RB2701")]
merged, added, skipped = LST.merge_entries(existing, [
    entry("MA2701"),
    entry("MA2701", "main_continuous", symbol="SINA_MA0", name="甲醇连续"),
    entry("RB2701", "main_continuous", symbol="SINA_RB0", name="螺纹钢连续"),
    entry("AG2706"),
    {"name": "no code"},
    "not-an-object",
], "listed_month")
ok("merge: exact contract code is the de-dupe key", [e["code"] for e in merged] == ["MA2701", "RB2701", "AG2706"], [e["code"] for e in merged])
ok("merge: existing month entry is unchanged by incoming duplicates", merged[0]["stages"][0]["stage"] == 1 and merged[0]["symbol"] == "SINA_MA2701")
ok("merge: added lists only the new codes", added == ["AG2706"], added)
reasons = {(s["code"], s["reason"]) for s in skipped}
ok("merge: duplicate_code reported", ("MA2701", "duplicate_code") in reasons, skipped)
ok("merge: main_continuous never replaces a listed_month contract with the same code",
   ("MA2701", "main_continuous_cannot_replace_listed_month") in reasons and ("RB2701", "main_continuous_cannot_replace_listed_month") in reasons, skipped)
ok("merge: missing code and non-object entries are reported, never stored", ("", "missing_code") in reasons and ("", "invalid_entry") in reasons, skipped)
m2, a2, s2 = LST.merge_entries([entry("X1", "main_continuous")], [entry("X1", "listed_month")], "main_continuous")
ok("merge: opposite contract type conflict is reported", a2 == [] and s2[0]["reason"] == "contract_type_conflict", s2)
ok("merge: does not mutate the existing list", len(existing) == 2 and existing[0]["stages"][0]["stage"] == 1)

# ---- 2. store / handlers -----------------------------------------------------------------------------------
d1 = fresh_dir("basic")
ok("GET on an empty store returns an empty listing", LST.handle_get({}) == (200, {"lists": []}))
code, body = LST.handle_post("/api/screening/lists/save", b"{bad json")
ok("bad JSON -> 400", code == 400 and "bad JSON" in body.get("error", ""), (code, body))
code, body = LST.handle_post("/api/screening/lists/save", b"[]")
ok("non-object body -> 400", code == 400, (code, body))
code, body = LST.handle_post("/api/screening/lists/save", json.dumps({"entries": [entry("MA2701")]}).encode())
ok("new list without a name -> 400", code == 400 and "name" in body.get("error", ""), (code, body))
code, body = LST.handle_post("/api/screening/lists/save", json.dumps({"name": "x", "entries": []}).encode())
ok("empty entries -> 400", code == 400 and "entries" in body.get("error", ""), (code, body))

payload = {"name": "  我的多头 List  ", "contractType": "listed_month",
           "entries": [entry("MA2701"), entry("MA2701"), entry("RB2701")],
           "meta": {"savedFrom": "screen-v2", "stageCount": 2}}
res = LST.handle_post("/api/screening/lists/save", json.dumps(payload, ensure_ascii=False).encode("utf-8"))
code, body = res
lid = body.get("id", "")
ok("create list -> 200 with id + summary + added/skipped",
   code == 200 and body.get("ok") is True and len(lid) == 12 and body["added"] == ["MA2701", "RB2701"]
   and body["skipped"] == [{"code": "MA2701", "reason": "duplicate_code"}]
   and body["list"]["name"] == "我的多头 List" and body["list"]["count"] == 2
   and body["list"]["contractType"] == "listed_month" and body["list"]["createdAt"] > 0, (code, body))
ok("store file written under TRADEX_DATA (no .tmp left)", os.path.isfile(os.path.join(d1, "screening_lists.json"))
   and not os.path.exists(os.path.join(d1, "screening_lists.json.tmp")), os.listdir(d1))

code, body = LST.handle_post("/api/screening/lists/save", json.dumps({
    "listId": lid, "entries": [entry("MA2701"), entry("AG2706"), entry("AG2706")],
}).encode("utf-8"))
ok("append to an existing list -> only new exact codes are added",
   code == 200 and body["added"] == ["AG2706"]
   and body["skipped"] == [{"code": "MA2701", "reason": "duplicate_code"}, {"code": "AG2706", "reason": "duplicate_code"}]
   and body["list"]["count"] == 3, (code, body))
ok("append keeps the original name and writes a .bak of the previous file",
   body["list"]["name"] == "我的多头 List" and os.path.isfile(os.path.join(d1, "screening_lists.json.bak")), os.listdir(d1))

code, body = LST.handle_get({"id": lid})
ok("GET ?id returns the full list with every entry's stage snapshot intact",
   code == 200 and body["list"]["id"] == lid and len(body["list"]["entries"]) == 3
   and body["list"]["entries"][0]["code"] == "MA2701"
   and body["list"]["entries"][0]["stages"][0]["hit"]["matchedBar"]["close"] == 2501
   and body["list"]["entries"][0]["stages"][0]["parameters"] == {"len": 5}
   and body["list"]["entries"][0]["stages"][0]["parameterSource"] == "default"
   and body["list"]["meta"].get("savedFrom") == "screen-v2", (code, body))
code, body = LST.handle_get({"id": "does-not-exist"})
ok("GET ?id unknown -> 404", code == 404, (code, body))

# contract type guards
code, body = LST.handle_post("/api/screening/lists/save", json.dumps({
    "listId": lid, "entries": [entry("MA2701", "main_continuous", symbol="SINA_MA0")],
}).encode("utf-8"))
ok("appending a main_continuous entry to a listed_month list -> 400 (lists never mix pools)",
   code == 400 and "differs from list contractType" in body.get("error", ""), (code, body))
code, body = LST.handle_post("/api/screening/lists/save", json.dumps({
    "name": "主连池", "contractType": "main_continuous", "entries": [entry("RB0", "main_continuous")],
}).encode("utf-8"))
mid = body.get("id", "")
ok("a main_continuous list can be created from main_continuous entries", code == 200 and body["list"]["contractType"] == "main_continuous", (code, body))
code, body = LST.handle_post("/api/screening/lists/save", json.dumps({
    "listId": mid, "entries": [entry("RB0", "listed_month")],
}).encode("utf-8"))
ok("appending a listed_month entry to a main_continuous list -> 400", code == 400, (code, body))
code, body = LST.handle_post("/api/screening/lists/save", json.dumps({
    "name": "x", "contractType": "mixed", "entries": [entry("MA2701")],
}).encode("utf-8"))
ok("invalid contractType on create -> 400", code == 400, (code, body))
code, body = LST.handle_post("/api/screening/lists/save", json.dumps({
    "name": "bad code", "entries": [entry("MA 2701")],
}).encode("utf-8"))
ok("contract code with spaces -> 400", code == 400 and "contract code" in body.get("error", ""), (code, body))
code, body = LST.handle_post("/api/screening/lists/save", json.dumps({
    "name": "bad code", "entries": [entry("MA2701", "futures")],
}).encode("utf-8"))
ok("invalid entry contractType -> 400", code == 400, (code, body))
code, body = LST.handle_post("/api/screening/lists/save", json.dumps({
    "name": "default ct", "entries": [{k: v for k, v in entry("M2705").items() if k != "contractType"}],
}).encode("utf-8"))
ok("entry without contractType defaults to the list contractType", code == 200 and body["list"]["contractType"] == "listed_month", (code, body))

# listing order + delete + restart persistence
import time as _time
_time.sleep(0.01)
LST.handle_post("/api/screening/lists/save", json.dumps({"listId": lid, "entries": [entry("MA2701")]}).encode())
code, body = LST.handle_get({})
items = body.get("lists", [])
ok("listing returns summaries only (newest updated first)",
   code == 200 and len(items) == 3 and items[0]["id"] == lid and all("entries" not in x for x in items)
   and set(items[0].keys()) == {"id", "name", "contractType", "count", "createdAt", "updatedAt"}, items)
code, body = LST.handle_post("/api/screening/lists/delete", json.dumps({"id": mid}).encode())
ok("delete existing -> {ok, deleted:true}", code == 200 and body == {"ok": True, "deleted": True}, (code, body))
code, body = LST.handle_post("/api/screening/lists/delete", json.dumps({"id": mid}).encode())
ok("delete missing -> 200 {deleted:false}", code == 200 and body == {"ok": True, "deleted": False}, (code, body))
code, body = LST.handle_post("/api/screening/lists/delete", json.dumps({"listId": "nope"}).encode())
ok("delete accepts listId too", code == 200 and body.get("deleted") is False, (code, body))

LST2 = load_store_module()
ok("a fresh module instance reads the same persisted store (restart persistence)",
   any(x["id"] == lid and x["count"] == 3 for x in LST2.handle_get({})[1]["lists"]))
ok("store_path follows TRADEX_DATA at call time",
   LST2.store_path() == os.path.join(d1, "screening_lists.json"))
saved_env = os.environ.pop("TRADEX_DATA")
try:
    ok("without TRADEX_DATA the store defaults to hub/user_data/screening_lists.json",
       LST2.store_path() == os.path.join(HUB, "user_data", "screening_lists.json"), LST2.store_path())
finally:
    os.environ["TRADEX_DATA"] = saved_env

d_corrupt = fresh_dir("corrupt")
p_corrupt = os.path.join(d_corrupt, "screening_lists.json")
with open(p_corrupt, "w", encoding="utf-8") as f:
    f.write("{ this is not json")
bad_bytes = open(p_corrupt, "rb").read()
code, body = LST.handle_get({})
ok("a corrupt store with no backup returns 500 store_corrupt (never an empty listing or crash)",
   code == 500 and body.get("error") == "store_corrupt" and "corrupt" in body.get("detail", ""), (code, body))
code, body = LST.handle_post("/api/screening/lists/save", json.dumps({"name": "after corrupt", "entries": [entry("AU2706")]}).encode())
ok("saving over a corrupt store with no backup is refused and leaves the file untouched",
   code == 500 and body.get("error") == "store_corrupt" and open(p_corrupt, "rb").read() == bad_bytes, (code, body))

# corrupt main file + a valid backup: reads recover from .bak, and a later save keeps that good backup
d_bak = fresh_dir("corrupt_bak")
p_bak = os.path.join(d_bak, "screening_lists.json")
c1, b1 = LST.handle_post("/api/screening/lists/save", json.dumps({"name": "backup-list", "entries": [entry("MA2701")]}).encode())
c2, b2 = LST.handle_post("/api/screening/lists/save", json.dumps({"name": "second-list", "entries": [entry("RB2701")]}).encode())
with open(p_bak, "w", encoding="utf-8") as f:
    f.write("{broken main")
code, body = LST.handle_get({})
ok("a corrupt main file with a valid .bak recovers the backup (backup names, not an empty store)",
   c1 == 200 and c2 == 200 and code == 200 and sorted(x["name"] for x in body.get("lists", [])) == ["backup-list"], (code, body, c1, c2))
c3, b3 = LST.handle_post("/api/screening/lists/save", json.dumps({"name": "after-recovery", "entries": [entry("AU2706")]}).encode())
main_after = json.load(open(p_bak, encoding="utf-8"))
bak_after = json.load(open(p_bak + ".bak", encoding="utf-8"))
ok("saving after recovery writes a fresh main and preserves the good .bak (not the corrupt bytes)",
   c3 == 200 and sorted(x["name"] for x in main_after["lists"].values()) == ["after-recovery", "backup-list"]
   and sorted(x["name"] for x in bak_after["lists"].values()) == ["backup-list"], (c3, b3))

# corrupt main + corrupt backup both unavailable: explicit error, refuse to overwrite either file
d_both = fresh_dir("corrupt_both")
p_both = os.path.join(d_both, "screening_lists.json")
for suffix in ("", ".bak"):
    with open(p_both + suffix, "w", encoding="utf-8") as f:
        f.write("{broken " + (suffix or "main"))
code, body = LST.handle_get({})
ok("corrupt main + corrupt .bak -> 500 store_corrupt", code == 500 and body.get("error") == "store_corrupt", (code, body))
code, body = LST.handle_post("/api/screening/lists/save", json.dumps({"name": "nope", "entries": [entry("AU2706")]}).encode())
ok("with main and backup both corrupt, a save is refused and neither file is overwritten",
   code == 500 and body.get("error") == "store_corrupt"
   and open(p_both, "rb").read() == b"{broken main" and open(p_both + ".bak", "rb").read() == b"{broken .bak", (code, body))

# limits (monkeypatched small so the checks stay fast)
d_lim = fresh_dir("limits")
old_max_lists, old_max_entries, old_max_body = LST.MAX_LISTS, LST.MAX_ENTRIES, LST.MAX_BODY
try:
    LST.MAX_LISTS = 1
    c1, _ = LST.handle_post("/api/screening/lists/save", json.dumps({"name": "a", "entries": [entry("MA2701")]}).encode())
    c2, b2 = LST.handle_post("/api/screening/lists/save", json.dumps({"name": "b", "entries": [entry("MA2701")]}).encode())
    ok("MAX_LISTS enforced (400 with message)", c1 == 200 and c2 == 400 and "too many saved lists" in b2.get("error", ""), (c1, c2, b2))
    LST.MAX_LISTS = 200
    LST.MAX_ENTRIES = 2
    c3, b3 = LST.handle_post("/api/screening/lists/save", json.dumps({"name": "c", "entries": [entry("MA2701"), entry("RB2701"), entry("AG2706")]}).encode())
    ok("MAX_ENTRIES enforced", c3 == 400 and "too many entries" in b3.get("error", ""), (c3, b3))
    LST.MAX_ENTRIES = 5000
    LST.MAX_BODY = 200
    c4, b4 = LST.handle_post("/api/screening/lists/save", json.dumps({"name": "d", "entries": [entry("MA2701")]}).encode())
    ok("MAX_BODY enforced in handle_post -> 413", c4 == 413 and "too large" in b4.get("error", ""), (c4, b4))
finally:
    LST.MAX_LISTS, LST.MAX_ENTRIES, LST.MAX_BODY = old_max_lists, old_max_entries, old_max_body
c5, b5 = LST.handle_post("/api/screening/lists/save", json.dumps({
    "name": "  x" + "x" * 300 + "  ", "entries": [entry("MA2701")]}).encode())
ok("list names are trimmed and capped at MAX_NAME (60)", c5 == 200 and len(b5["list"]["name"]) == 60, (c5, b5))

# ---- 3. HTTP boundary (real server, spare port) ------------------------------------------------------------
d_http = fresh_dir("http")
st, body, _ct = http_req("GET", "/api/screening/lists")
ok("GET /api/screening/lists -> 200 {lists:[]}", st == 200 and body == {"lists": []}, (st, body))
st, body, _ct = post_json("/api/screening/lists/save", {"name": "http list", "contractType": "listed_month",
                                                        "entries": [entry("MA2701"), entry("MA2705")]})
http_id = (body or {}).get("id", "")
ok("POST /api/screening/lists/save (JSON) -> 200 ok", st == 200 and body.get("ok") is True and body.get("added") == ["MA2701", "MA2705"]
   and isinstance(http_id, str) and len(http_id) == 12, (st, body))
st, body, _ct = http_req("GET", "/api/screening/lists?id=" + http_id)
ok("GET /api/screening/lists?id= -> full list", st == 200 and body["list"]["id"] == http_id and len(body["list"]["entries"]) == 2, (st, body))
st, body, _ct = http_req("GET", "/api/screening/lists/get?id=" + http_id)
ok("GET /api/screening/lists/get?id= alias works", st == 200 and body["list"]["id"] == http_id, (st, body))
st, body, _ct = http_req("GET", "/api/screening/lists?id=nope")
ok("GET unknown id -> 404", st == 404, (st, body))
st, body, _ct = http_req("GET", "/api/screening/lists/save")
ok("GET on a POST-only lists path -> 404", st == 404, (st, body))
st, body, _ct = post_json("/api/screening/lists/save", {"listId": http_id, "entries": [entry("AG2706")]})
ok("HTTP append works", st == 200 and body.get("added") == ["AG2706"] and body["list"]["count"] == 3, (st, body))
st, body, _ct = http_req("POST", "/api/screening/lists/save", body=json.dumps({"name": "x", "entries": [entry("MA2701")]}).encode(),
                         headers={"Content-Type": "text/plain"})
ok("non-JSON Content-Type -> 415", st == 415 and "JSON only" in str(body.get("error", "")), (st, body))
st, body, _ct = post_json("/api/screening/lists/save", {"name": "evil", "entries": [entry("MA2701")]}, extra={"Origin": "http://evil.example"})
ok("foreign Origin -> 403", st == 403 and "origin" in str(body.get("error", "")), (st, body))
st, body, _ct = post_json("/api/screening/lists/save", {"name": "same origin", "entries": [entry("AU2706")]},
                          extra={"Origin": "http://127.0.0.1:%d" % PORT})
ok("same-origin Origin -> 200", st == 200 and body.get("ok") is True, (st, body))
st, body, _ct = post_json("/api/screening/lists/nope", {"x": 1})
ok("POST unknown lists sub-path -> 404", st == 404, (st, body))
st, body, _ct = http_req("POST", "/api/screening/lists/save", body=b"x" * (LST.MAX_BODY + 10),
                         headers={"Content-Type": "application/json"})
ok("oversize body (> MAX_BODY) -> 413 too large (server Content-Length guard)", st == 413 and body.get("error") == "too large", (st, body))
st, body, _ct = post_json("/api/screening/lists/save", {"name": "bad", "entries": [entry("MA 2701")]})
ok("HTTP validation error -> 400 JSON", st == 400 and "error" in body, (st, body))
st, body, _ct = http_req("GET", "/screen/lists_store.py")
ok("lists_store.py is not served as a static screen asset", st in (403, 404), st)
st, body, _ct = http_req("GET", "/screen/params.js")
ok("screen params.js is still served as a static screen asset", st == 200, st)
st, body, _ct = post_json("/api/screening/lists/delete", {"id": http_id})
ok("POST /api/screening/lists/delete -> 200", st == 200 and body.get("deleted") is True, (st, body))
st, body, _ct = http_req("GET", "/api/screening/lists")
ok("deleted list disappears from the listing", st == 200 and all(x["id"] != http_id for x in body["lists"]), body)

# concurrent appends to one list are serialised by the store lock
st, body, _ct = post_json("/api/screening/lists/save", {"name": "concurrent", "entries": [entry("MA2701")]})
cid = body["id"]
codes = ["RB2701", "RB2705", "AG2706", "AU2706", "AP2704", "SC2704", "M2705", "CU2701"]
results = []


def worker(c):
    results.append(post_json("/api/screening/lists/save", {"listId": cid, "entries": [entry(c)]}))


threads = [threading.Thread(target=worker, args=(c,)) for c in codes]
for t in threads:
    t.start()
for t in threads:
    t.join()
st, body, _ct = http_req("GET", "/api/screening/lists?id=" + cid)
got = sorted(e["code"] for e in body["list"]["entries"])
ok("8 concurrent appends keep every distinct code and no duplicates",
   all(r[0] == 200 for r in results) and got == sorted(["MA2701"] + codes), (results, got))
summary = next((x for x in http_req("GET", "/api/screening/lists")[1]["lists"] if x["id"] == cid), None)
ok("listing count matches the stored entries", summary and summary["count"] == 9, summary)

if fails:
    print("FAILED %d check(s) in screening_lists.py:" % len(fails))
    for f in fails:
        print("  - " + f)
    sys.exit(1)
print("all screening_lists checks passed")
