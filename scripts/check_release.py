"""Run every check that must pass before a release (or before bumping Vela).

What it runs by default: everything that needs no network, no browser and no running hub.

  * every node suite in hub/tests/*.mjs (pure: parsing, maths, generated Pine, wiring);
  * the python suites that bring up their own throwaway server or database
    (security_guard, cross_site_get, store_*, resample_session, orderflow_vision, own_scripts).

Two opt-in groups, because they need something running:

  --live      smoke_deploy.py, against the hub at 127.0.0.1:8770 (skipped if it is down);
  --browser   the headless-Chrome suites (need CDP on 9222; skipped if the port is closed).

The third-party version guard (hub/tests/third_party_versions.mjs) is part of the default set: a release built from
a tree whose THIRD_PARTY_NOTICES.md disagrees with build/engine-baseline.json must not ship.

Usage:
    .venv/Scripts/python.exe scripts/check_release.py
    .venv/Scripts/python.exe scripts/check_release.py --live
    .venv/Scripts/python.exe scripts/check_release.py --browser --live
    .venv/Scripts/python.exe scripts/check_release.py --only third_party

Exit code: 0 when everything that ran passed, 1 when anything failed. A skip (missing hub / missing Chrome) is not
a failure, but it is printed, so a "green" run never hides a group that did not run.
"""
import argparse
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TESTS = ROOT / "hub" / "tests"

# Python suites that need nothing running: each one starts its own server on a spare port or uses a temp database.
OFFLINE_PY = [
    "security_guard.py",
    "cross_site_get.py",
    "store_conflict.py",
    "store_only_source.py",
    "resample_session.py",
    "sina_months.py",
    "timeframe_agg.py",
    "orderflow_vision.py",
    "own_scripts.py",
]
LIVE_PY = ["smoke_deploy.py"]
BROWSER_PY = [
    "headless_strategy.py",
    "headless_replay.py",
    "headless_labchart.py",
    "headless_lab_grid.py",
    "headless_dialog_drag.py",
    "own_scripts_ui.py",
    "color_hex_input.py",
    "indicator_dialog_width.py",
    "palette_import_ui.py",
    "font_size_ui.py",
    "font_local.py",
]


def hub_up():
    try:
        with urllib.request.urlopen("http://127.0.0.1:8770/api/health", timeout=3) as r:
            return r.status == 200
    except Exception:
        return False


def cdp_up():
    try:
        with socket.create_connection(("127.0.0.1", 9222), timeout=2):
            return True
    except OSError:
        return False


def run(name, cmd, timeout):
    t0 = time.time()
    try:
        p = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=timeout)
        out = (p.stdout or "") + (p.stderr or "")
        ok = p.returncode == 0
    except subprocess.TimeoutExpired:
        out, ok = f"timed out after {timeout} s", False
    except FileNotFoundError as e:
        out, ok = f"could not start: {e}", False
    secs = time.time() - t0
    tail = [ln for ln in out.strip().splitlines() if ln.strip()][-12:]
    return {"name": name, "ok": ok, "secs": secs, "tail": tail}


def main():
    ap = argparse.ArgumentParser(description="Run every check that must pass before a release.")
    ap.add_argument("--live", action="store_true", help="also run smoke_deploy.py against the hub on :8770")
    ap.add_argument("--browser", action="store_true", help="also run the suites that need headless Chrome on :9222")
    ap.add_argument("--only", default="", help="only run tests whose name contains this text")
    ap.add_argument("--timeout", type=int, default=600, help="per-test timeout in seconds (default 600)")
    args = ap.parse_args()

    if not shutil.which("node"):
        print("node is not on PATH: the *.mjs suites cannot run. Install Node 20+ and retry.")
        return 1
    if not TESTS.is_dir():
        print(f"no test folder at {TESTS}")
        return 1

    node_tests = sorted(p.name for p in TESTS.glob("*.mjs"))
    py_tests = list(OFFLINE_PY)

    skipped = []
    if args.live:
        if hub_up():
            py_tests += LIVE_PY
        else:
            skipped.append(("--live", "the hub is not answering on 127.0.0.1:8770"))
    if args.browser:
        if cdp_up():
            py_tests += BROWSER_PY
        else:
            skipped.append(("--browser", "no headless Chrome listening on 9222"))

    if args.only:
        node_tests = [n for n in node_tests if args.only in n]
        py_tests = [n for n in py_tests if args.only in n]

    py_exe = sys.executable
    jobs = [("node", n, ["node", str(TESTS / n)]) for n in node_tests]
    jobs += [("py", n, [py_exe, str(TESTS / n)]) for n in py_tests]

    if not jobs:
        print(f"no suites matched --only {args.only!r}: nothing ran, so nothing is verified")
        return 2

    print(f"release check: {len(jobs)} suites ({len(node_tests)} node, {len(py_tests)} python)")
    for kind, reason in skipped:
        print(f"  SKIP {kind}: {reason}")
    print()

    results = []
    for kind, name, cmd in jobs:
        r = run(name, cmd, args.timeout)
        results.append(r)
        mark = "ok  " if r["ok"] else "FAIL"
        print(f"  {mark} {name:<30} {r['secs']:6.1f} s")
        if not r["ok"]:
            for line in r["tail"]:
                print(f"         {line}")

    failed = [r["name"] for r in results if not r["ok"]]
    total = sum(r["secs"] for r in results)
    print()
    if failed:
        print(f"FAIL {len(failed)}/{len(results)} suites failed in {total:.0f} s:")
        for name in failed:
            print(f"  - {name}")
        return 1
    print(f"PASS {len(results)} suites in {total:.0f} s")
    if skipped:
        print("  (skipped: " + "; ".join(f"{k} because {v}" for k, v in skipped) + ")")
    return 0


if __name__ == "__main__":
    sys.exit(main())
