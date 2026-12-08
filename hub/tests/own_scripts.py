"""Tests for hub/own_scripts.py: the folder these scripts live in, and the ways a name could escape it.

No server, no browser: the module's FOLDER points at a temp directory, so a run never touches the real my-pine.
Run: .venv/Scripts/python.exe hub/tests/own_scripts.py
"""
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import own_scripts as OS_  # noqa: E402

fails, n = [], 0


def check(name, cond, extra=""):
    global n
    n += 1
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name}   {extra}")
        fails.append(name)


def raises(fn, *a, **kw):
    try:
        fn(*a, **kw)
        return None
    except Exception as e:
        return e


def main():
    tmp = tempfile.mkdtemp(prefix="tradex-own-")
    OS_.FOLDER = os.path.realpath(tmp)
    try:
        print("names")
        check("'.pine' is stripped and kept out of the id", OS_.safe_name("gold.pine") == "gold")
        check("Chinese and spaces survive", OS_.safe_name("黄金 突破 (v2)") == "黄金 突破 (v2)")
        for bad, why in (("../evil", "parent dir"), ("a/b", "slash"), ("C:\\evil", "drive"),
                         ("a:b", "colon"), ("", "empty"), (".", "dot"), ("..", "dotdot"),
                         (".hidden", "leading dot"), ("con", "reserved"), ("LPT1", "reserved"),
                         ("a<b", "bracket"), ("a\x00b", "control"), ("x" * 81, "too long")):
            check(f"rejects {why}", isinstance(raises(OS_.safe_name, bad), ValueError), repr(bad)[:40])
        check("accepts a trailing dot by trimming it", OS_.safe_name("gold.") == "gold")
        check("path_of refuses a parent dir too", isinstance(raises(OS_.path_of, "../x"), ValueError))
        raw = lambda p: open(os.path.join(OS_.FOLDER, p), "rb").read().decode("utf-8", "replace")  # noqa: E731

        print("save / read / list")
        row = OS_.save("gold-session", "//@version=6\nindicator(\"Gold\")\nplot(close)\n")
        check("save writes one file", os.path.isfile(os.path.join(OS_.FOLDER, "gold-session.pine")))
        check("save returns id without extension", row["id"] == "gold-session", row["id"])
        check("save returns a pine version", row["pine"] == 6, row["pine"])
        check("content round-trips", OS_.read("gold-session").startswith("//@version=6"))
        check("bytes are UTF-8 without a BOM", open(os.path.join(OS_.FOLDER, "gold-session.pine"), "rb").read(3) != b"\xef\xbb\xbf")
        check("listing has it", [r["id"] for r in OS_.listing()] == ["gold-session"])
        check("no temp file left behind", [f for f in os.listdir(OS_.FOLDER) if f.endswith(".tmp")] == [])

        print("conflict detection")
        stale = row["mtime"] - 5000                       # what the browser read a while ago
        e = raises(OS_.save, "gold-session", "// edited elsewhere\n", stale)
        check("stale mtime raises Conflict", isinstance(e, OS_.Conflict), type(e).__name__)
        check("...and the file is untouched", OS_.read("gold-session").startswith("//@version=6"))
        check("Conflict carries the disk text", isinstance(e, OS_.Conflict) and "edited elsewhere" not in e.text)
        row2 = OS_.save("gold-session", "//@version=6\nplot(high)\n", row["mtime"])
        check("the mtime it just read is accepted", row2["mtime"] >= row["mtime"])
        check("a .bak holds the previous text", raw("gold-session.pine.bak").startswith("//@version=6\nindicator"))
        bak = os.stat(os.path.join(OS_.FOLDER, "gold-session.pine.bak")).st_mtime
        OS_.save("gold-session", "//@version=6\nplot(high)\n", row2["mtime"])
        check("an identical save does not touch .bak", os.stat(os.path.join(OS_.FOLDER, "gold-session.pine.bak")).st_mtime == bak)
        check("mtime=0 forces an overwrite", OS_.save("gold-session", "//@version=6\nplot(low)\n", 0)["size"] > 0)

        print("delete")
        check("delete moves it to .bak", OS_.delete("gold-session") is True)
        check("...and it leaves the list", OS_.listing() == [])
        check("...keeping the text on disk", "plot(low)" in raw("gold-session.pine.bak"))
        check("deleting again is False, not an error", OS_.delete("gold-session") is False)

        print("encodings a Windows editor may produce")
        gbk = os.path.join(OS_.FOLDER, "gbk.pine")
        with open(gbk, "wb") as f:
            f.write("//@version=5\n// 中文注释\nplot(close)\n".encode("gbk"))
        check("GBK is decoded", "中文注释" in OS_.read("gbk"))
        bom = os.path.join(OS_.FOLDER, "bom.pine")
        with open(bom, "wb") as f:
            f.write(b"\xef\xbb\xbf//@version=6\nplot(close)\n")
        check("UTF-8 BOM is dropped", OS_.read("bom").startswith("//@version"))
        u16 = os.path.join(OS_.FOLDER, "u16.pine")
        with open(u16, "wb") as f:
            f.write("//@version=6\n// 注释\n".encode("utf-16"))
        check("UTF-16 is decoded", "注释" in OS_.read("u16"))

        print("what the list ignores")
        open(os.path.join(OS_.FOLDER, "notes.txt"), "w").close()
        open(os.path.join(OS_.FOLDER, "old.pine.bak"), "w").close()
        open(os.path.join(OS_.FOLDER, ".hidden.pine"), "w").close()
        os.makedirs(os.path.join(OS_.FOLDER, "sub", "deeper"), exist_ok=True)
        open(os.path.join(OS_.FOLDER, "sub", "nested.pine"), "w").close()
        open(os.path.join(OS_.FOLDER, "sub", "deeper", "still-fine.pine"), "w").close()
        os.makedirs(os.path.join(OS_.FOLDER, "sub", "deeper", "worst"), exist_ok=True)
        open(os.path.join(OS_.FOLDER, "sub", "deeper", "worst", "too-far.pine"), "w").close()
        ids = sorted(r["id"] for r in OS_.listing())
        check("lists *.pine including sub-folders, not .txt / .bak / dot files",
              ids == ["bom", "gbk", "sub/deeper/still-fine", "sub/nested", "u16"], ids)
        row = next(r for r in OS_.listing() if r["id"] == "sub/nested")
        check("a sub-folder is the group, the file name is the row title",
              row["group"] == "sub" and row["name"] == "nested", (row["group"], row["name"]))
        check("the root group sorts first", OS_.listing()[0]["group"] == "", OS_.listing()[0]["group"])
        check("a folder three deep is not listed", all(r["id"] != "sub/deeper/worst/too-far" for r in OS_.listing()))

        print("groups are folders")
        g = OS_.save("trend/gold", "//@version=6\nplot(close)\n")
        check("save makes the group folder", os.path.isfile(os.path.join(OS_.FOLDER, "trend", "gold.pine")), g["id"])
        check("...and the id keeps the folder", g["id"] == "trend/gold" and g["group"] == "trend", g["id"])
        check("read and list round-trip a grouped script",
              OS_.read("trend/gold").startswith("//@version=6") and any(r["id"] == "trend/gold" for r in OS_.listing()))
        check("delete moves it to .bak inside its own folder", OS_.delete("trend/gold") is True and
              os.path.isfile(os.path.join(OS_.FOLDER, "trend", "gold.pine.bak")))
        for bad, why in (("a/b/c/d", "more than two folders"), ("a/../b", "a dotdot segment"),
                         ("/abs", "a leading slash"), ("c:/x", "a drive inside a segment")):
            e = raises(OS_.save, bad, "//@version=6\n")
            check(f"refuses {why}", isinstance(e, ValueError), type(e).__name__)

        print("limits and import")
        e = raises(OS_.save, "big", "x" * (OS_.MAX_BYTES + 1))
        check("a script over 1 MB is refused", isinstance(e, ValueError))
        res = OS_.import_many([{"name": "bom", "source": "// overwritten?\n"}, {"name": "fresh", "source": "//@version=6\nplot(close)\n"},
                               {"name": "../evil", "source": "x"}, "not a dict"])
        check("import adds the new one", res["imported"] == 1, res)
        check("...and never overwrites an existing one", OS_.read("bom").startswith("//@version=6"))
        check("...and reports what it skipped", "../evil" in res["skipped"], res["skipped"])

        print("HTTP handler")
        code, obj = OS_.handle_post("/api/own-scripts/save", b'{"name":"via-http","source":"//@version=6\\nplot(close)\\n"}')
        check("POST save -> 200", code == 200 and obj.get("ok"), (code, obj))
        code, obj = OS_.handle_post("/api/own-scripts/save", b'{"name":"via-http"}')
        check("POST save without source -> 400", code == 400, code)
        code, obj = OS_.handle_post("/api/own-scripts/save", b'{"name":"../escape","source":"x"}')
        check("POST save with a path -> 400", code == 400, code)
        code, obj = OS_.handle_post("/api/own-scripts/save", b"not json")
        check("POST with bad JSON -> 400", code == 400, code)
        code, obj = OS_.handle_get()
        check("GET lists it", code == 200 and any(r["id"] == "via-http" for r in obj["scripts"]))
        check("GET reports the folder", obj["dir"] == OS_.FOLDER, obj.get("dir"))
        code, obj = OS_.handle_post("/api/own-scripts/save", b'{"name":"via-http","source":"x","mtime":1}')
        check("POST with a stale mtime -> 409", code == 409 and obj.get("conflict") is True, code)
        code, obj = OS_.handle_post("/api/own-scripts/nope", b"{}")
        check("unknown action -> 404", code == 404, code)
        code, obj = OS_.handle_post("/api/own-scripts/delete", b'{"name":"via-http"}')
        check("POST delete -> 200", code == 200 and obj.get("ok"), (code, obj))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print()
    print("-" * 60)
    print(f"{n - len(fails)}/{n} passed" + (f"   failed: {fails}" if fails else ""))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
