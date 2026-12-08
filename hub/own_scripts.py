"""TradeX own Pine scripts as plain files on disk (2026-12-08).

The Personal list (Indicators > Personal) and the Pine Editor used to keep their scripts in the browser's
localStorage "chartHubScripts": closing the tab never lost them, but clearing site data did, another browser saw
none of them, and no editor outside the browser could reach them. Now one script = one *.pine file, and the
browser is only a viewer/editor of that folder.

Store: $USER_PINE, else <repo>/../my-pine -- outside the repo on purpose, so `git clean -xdf` or a re-clone can
never take the scripts (the repo has a commit that refuses to commit user strategies for the same reason).
The file name is the script id and its display name: "gold-session.pine" is the script "gold-session".
A sub-folder is a group: "trend/gold-session.pine" has the id "trend/gold-session" and shows up under "trend" in
the Personal list, so a growing library can be sorted the way the folder is -- by moving files, nothing else.
An overwrite keeps the previous content as "<name>.pine.bak": one step back, no history folder to prune.

Concurrency: the browser sends the mtime it read; a mismatch means the file changed under it (VSCode, a git
checkout, another tab) and the caller gets a Conflict instead of silently losing that edit.
"""
import json
import os
import re
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
FOLDER = os.path.realpath(os.environ.get("USER_PINE") or os.path.join(HERE, "..", "..", "my-pine"))

LOCK = threading.Lock()
EXT = ".pine"
MAX_NAME = 80                # characters, without ".pine"
MAX_DEPTH = 3                # path segments: "a/b/c.pine" is the deepest (two folders)
MAX_BYTES = 1_000_000        # one script; the editor refuses 1 MB too
MAX_FILES = 500              # listed at most; the folder can hold more
BAD_CHARS = set('\\/:*?"<>|')
RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}
PINE_VER = re.compile(r"@version\s*=\s*(\d+)")


class Conflict(Exception):
    """The file changed on disk since the caller read it. Carries both sides so the UI can offer a choice."""

    def __init__(self, text, mtime):
        super().__init__("changed on disk")
        self.text = text
        self.mtime = mtime


def safe_rel(name):
    """'trend/gold-session.pine' -> ['trend', 'gold-session']. Every segment is checked like a plain file name, so a
    group is a folder the user made and not a way out of the scripts folder."""
    raw = str(name or "").strip().replace("\\", "/")
    if raw.lower().endswith(EXT):
        raw = raw[:-len(EXT)]
    if raw.startswith("/"):
        raise ValueError("a script name is a name inside the scripts folder, not a path")
    parts = [p for p in raw.split("/") if p != ""]
    if not parts:
        raise ValueError("a script name cannot be empty or start with a dot")
    if len(parts) > MAX_DEPTH:
        raise ValueError(f"a script is at most {MAX_DEPTH - 1} folders deep")
    out = []
    for p in parts:
        p = p.strip().rstrip(".").strip()
        if not p or p in (".", "..") or p.startswith("."):
            raise ValueError("a script name cannot be empty or start with a dot")
        if any(c in BAD_CHARS or ord(c) < 32 for c in p):
            raise ValueError('a script name cannot contain \\ / : * ? " < > | or control characters')
        if p.split(".")[0].strip().lower() in RESERVED:
            raise ValueError(f'"{p}" is a reserved name on Windows')
        if len(p) > MAX_NAME:
            raise ValueError(f"a script name is at most {MAX_NAME} characters")
        out.append(p)
    return out


def safe_name(name):
    """'gold-session.pine' -> 'gold-session'. Raises ValueError for anything that is not one plain file name."""
    parts = safe_rel(name)
    if len(parts) != 1:
        raise ValueError('a script name cannot contain \\ / : * ? " < > | or control characters')
    return parts[0]


def path_of(name):
    """Absolute path inside the folder. safe_rel already refuses separators-and-dots; the realpath check is the belt."""
    parts = safe_rel(name)
    p = os.path.realpath(os.path.join(FOLDER, *parts[:-1], parts[-1] + EXT))
    if os.path.commonpath([p, FOLDER]) != FOLDER or p == FOLDER:
        raise ValueError("script name escapes the scripts folder")
    return p


def _decode(raw):
    """Bytes -> text. Notepad on a Chinese Windows writes GBK, old files may carry a BOM; neither may garble."""
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8", "replace")
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", "replace")
    for enc in ("utf-8", "gbk", "cp1252"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")


def _mtime(p):
    return int(os.stat(p).st_mtime * 1000)


def _entry(p):
    """One row for the dialog: the file's own facts, nothing cached elsewhere."""
    rel = os.path.relpath(p, FOLDER).replace("\\", "/")
    parts = rel[:-len(EXT)].split("/")
    st = os.stat(p)
    with open(p, "rb") as f:
        raw = f.read(MAX_BYTES + 1)
    text, err = ("", "larger than 1 MB") if len(raw) > MAX_BYTES else (_decode(raw), None)
    m = PINE_VER.search(text)
    return {"id": "/".join(parts), "name": parts[-1], "group": "/".join(parts[:-1]),
            "source": text, "pine": int(m.group(1)) if m else 1,
            "mtime": int(st.st_mtime * 1000), "size": st.st_size, "error": err}


def listing():
    """Every *.pine under the folder (sub-folders are groups), root first, recent first inside each group."""
    rows = []
    try:
        for root, dirs, files in os.walk(FOLDER):
            rel = os.path.relpath(root, FOLDER)
            parts = [] if rel == "." else rel.replace("\\", "/").split("/")
            dirs[:] = sorted(d for d in dirs if not d.startswith(".") and len(parts) + 1 < MAX_DEPTH)
            for n in files:
                if not n.lower().endswith(EXT) or n.startswith("."):
                    continue
                try:
                    rows.append(_entry(os.path.join(root, n)))
                except OSError:
                    continue                 # deleted between listdir and open, or locked by another program
    except OSError:
        return []                            # no folder yet: an empty list, not an error
    rows.sort(key=lambda r: (r["group"], -r["mtime"], r["name"].lower()))
    return rows[:MAX_FILES]


def read(name):
    p = path_of(name)
    with open(p, "rb") as f:
        return _decode(f.read())


def save(name, source, base_mtime=None):
    """Write one script. base_mtime is what the caller last read (ms); None means "overwrite whatever is there"."""
    if not isinstance(source, str):
        raise ValueError("source must be text")
    data = source.encode("utf-8")
    if len(data) > MAX_BYTES:
        raise ValueError("a script is at most 1 MB")
    p = path_of(name)
    with LOCK:
        if os.path.isfile(p):
            if base_mtime not in (None, "", 0):
                now = _mtime(p)
                if int(base_mtime) != now:
                    with open(p, "rb") as f:
                        raise Conflict(_decode(f.read()), now)
            with open(p, "rb") as f:
                old = f.read()
            if old != data:                       # keep exactly one step back, and only when the text changed
                with open(p + ".bak", "wb") as f:
                    f.write(old)
        os.makedirs(os.path.dirname(p), exist_ok=True)   # a new group folder is made on the first save into it
        tmp = f"{p}.{os.getpid()}.tmp"
        try:
            with open(tmp, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, p)                    # atomic: a crash never leaves half a script
        finally:
            if os.path.exists(tmp):
                try:
                    os.remove(tmp)
                except OSError:
                    pass
        return _entry(p)


def delete(name):
    """Remove from the list by moving the file to "<name>.pine.bak", so a wrong click is still recoverable."""
    p = path_of(name)
    with LOCK:
        if not os.path.isfile(p):
            return False
        os.replace(p, p + ".bak")
        return True


def import_many(items):
    """One-time move of the scripts a browser kept in localStorage. Existing files win; nothing is overwritten."""
    added, skipped = 0, []
    for it in items if isinstance(items, list) else []:
        if not isinstance(it, dict) or not it.get("name"):
            continue
        try:
            if os.path.isfile(path_of(it["name"])):
                skipped.append("/".join(safe_rel(it["name"])))
                continue
            save(it["name"], it.get("source") or "", None)
            added += 1
        except (ValueError, OSError):
            skipped.append(str(it.get("name"))[:60])
    return {"imported": added, "skipped": skipped}


def info():
    return {"dir": FOLDER, "count": len(listing()), "exists": os.path.isdir(FOLDER),
            "max_name": MAX_NAME, "max_bytes": MAX_BYTES}


def handle_get():
    return 200, {"dir": FOLDER, "scripts": listing(), "max_bytes": MAX_BYTES}


def handle_post(path, body):
    """POST /api/own-scripts/save|delete|import. Returns (http code, object)."""
    try:
        req = json.loads(body or b"{}")
    except ValueError:
        return 400, {"error": "bad JSON"}
    if not isinstance(req, dict):
        return 400, {"error": "bad JSON"}
    try:
        if path.endswith("/save"):
            if "source" not in req:
                return 400, {"error": "source is required"}
            row = save(req.get("name"), req["source"], req.get("mtime"))
            return 200, {"ok": True, **row}
        if path.endswith("/delete"):
            return 200, {"ok": delete(req.get("name"))}
        if path.endswith("/import"):
            return 200, {"ok": True, **import_many(req.get("items"))}
    except Conflict as e:
        return 409, {"error": "changed on disk since it was opened", "conflict": True,
                     "mtime": e.mtime, "source": e.text}
    except ValueError as e:
        return 400, {"error": str(e)}
    except OSError as e:
        return 500, {"error": f"{e.__class__.__name__}: {e.strerror or e}"}
    return 404, {"error": "not found"}
