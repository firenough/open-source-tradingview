"""Real-data before/after for 建议 8 (volume-basis badge).

Runs the real hub and a real headless Chrome, switches between three symbols whose volume column means three
different things, and records what the chart actually shows:

    frxXAUUSD   Deriv      no volume at all   -> "无成交量数据", no zero bars on the chart
    BTCUSD      Binance    real traded volume -> "成交量：真实成交量"
    RMT_XAUUSD  remote MT5 tick counts        -> "成交量：tick 数"

BEFORE is the locked baseline d6c54ee, extracted with `git archive` into a temp directory and served on its own
ports: the same three symbols, the same browser, the same screenshots. Nothing is simulated.

Two honest caveats about THIS machine, both recorded in the summary instead of being worked around:
  * the acceptance names BTCUSDT; this network cannot reach the Binance market list (fapi is blocked), so the hub
    falls back to its built-in names (BTCUSD, ETHUSD, ...). BTCUSD is the same feed and the same basis. The script
    additionally probes /api/bars for BTCUSDT itself and reports what came back.
  * there is no MT5 terminal and no remote bridge here (LOCAL_MT5=0, REMOTE_MT5_SSH_HOST empty), so RMT_XAUUSD
    cannot be loaded at all. That case is reported as unavailable; it is NOT substituted with another feed.

This is an EVIDENCE generator: it needs the hub, headless Chrome and the network. The offline test of the module
itself is hub/tests/volume_basis.mjs.

    .venv/Scripts/python.exe scripts/evidence_volume_basis.py            # after (working tree)
    .venv/Scripts/python.exe scripts/evidence_volume_basis.py --before   # before (baseline d6c54ee)

Writes docs/acceptance/2026-12-08/volume_basis_*.png and volume_basis_summary_<before|after>.json.
"""
import argparse
import asyncio
import base64
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "docs", "acceptance", "2026-12-08")
PY = os.path.join(ROOT, ".venv", "Scripts", "python.exe")
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
CDP_PORT = 9233
CDP = f"http://127.0.0.1:{CDP_PORT}"
BASELINE = "d6c54ee"
TF = "M15"

# ticker -> what its volume column is supposed to be (the module declares it; this is the expectation to check)
CASES = [
    {"ticker": "frxXAUUSD", "source": "deriv", "expect": "none", "badge": "无成交量数据"},
    {"ticker": "BTCUSD", "source": "binance", "expect": "real", "badge": "成交量：真实成交量"},
    {"ticker": "RMT_XAUUSD", "source": "arm", "expect": "tick", "badge": "成交量：tick 数"},
]
# The ticker the acceptance names, probed straight at the API (it is not in this machine's symbol list, see above).
API_PROBE = [("BTCUSDT", "binance"), ("frxXAUUSD", "deriv"), ("RMT_XAUUSD", "arm")]



def up(url):
    try:
        with urllib.request.urlopen(url, timeout=3) as r:
            return r.status == 200
    except Exception:
        return False


def wait(url, secs=90):
    t0 = time.time()
    while time.time() - t0 < secs:
        if up(url):
            return True
        time.sleep(0.5)
    return False


class Session:
    def __init__(self, ws):
        self.ws, self.n = ws, 0

    async def call(self, method, params=None):
        self.n += 1
        mid = self.n
        await self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        while True:
            msg = json.loads(await self.ws.recv())
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})

    async def eval(self, expr, await_promise=False):
        r = await self.call("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": await_promise})
        if r.get("exceptionDetails"):
            raise RuntimeError("JS: " + json.dumps(r["exceptionDetails"].get("exception", {}))[:400])
        return r.get("result", {}).get("value")

    async def until(self, expr, tries=60, delay=1.0, label=""):
        last = None
        for i in range(tries):
            try:
                last = await self.eval(expr)
            except Exception as e:
                last = None
                if label and i % 10 == 0:
                    print(f"  {label}: {type(e).__name__} {str(e)[:120]}", flush=True)
            if last:
                return last
            if label and i % 10 == 0:
                print(f"  {label}: waiting ({i}/{tries})", flush=True)
            await asyncio.sleep(delay)
        return last

    async def shot(self, path, clip=None):
        params = {"format": "png"}
        if clip:
            params["clip"] = {**clip, "scale": 2}
        r = await self.call("Page.captureScreenshot", params)
        with open(path, "wb") as f:
            f.write(base64.b64decode(r["data"]))
        return path


def baseline_tree():
    """The locked baseline in a temp directory, so the BEFORE run is the real old page, not a copy of it."""
    d = tempfile.mkdtemp(prefix="tradex_baseline_")
    p = subprocess.run(["git", "-C", ROOT, "archive", BASELINE], capture_output=True)
    if p.returncode:
        raise SystemExit(f"git archive {BASELINE} failed: {p.stderr.decode(errors='replace').strip()}")
    with tarfile.open(fileobj=io.BytesIO(p.stdout)) as t:
        t.extractall(d)
    return d


async def run(before):
    import websockets

    os.makedirs(OUT, exist_ok=True)
    tree = baseline_tree() if before else ROOT
    port = 8793 if before else 8791
    env = dict(os.environ, HUB_HTTP_PORT=str(port), HUB_WS_PORT=str(port + 1), TRADEX_PRIVATE="0")
    base = f"http://127.0.0.1:{port}"
    server = chrome = None
    # Never reuse whatever is already listening: a leftover hub from the other tree, or a Chrome profile that
    # carries an old theme / layout, would quietly make the two runs incomparable.
    if up(base + "/api/status"):
        raise SystemExit(f"port {port} is already serving something: stop it first")
    print(f"starting {'baseline ' if before else ''}hub/server.py on {port} ...")
    server = subprocess.Popen([PY, os.path.join(tree, "hub", "server.py")], cwd=tree, env=env,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if not wait(base + "/api/status", 120):
        raise SystemExit(f"the hub did not answer on {port}")
    if up(f"{CDP}/json/version"):
        raise SystemExit(f"port {CDP_PORT} is already serving a browser: stop it first")
    print("starting headless Chrome ...")
    profile = tempfile.mkdtemp(prefix="tradex-evidence-")
    chrome = subprocess.Popen([CHROME, "--headless=new", f"--remote-debugging-port={CDP_PORT}", f"--user-data-dir={profile}",
                               "--no-first-run", "--disable-gpu", "--window-size=1440,900", "about:blank"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if not wait(f"{CDP}/json/version", 60):
        raise SystemExit("Chrome did not open a DevTools port")

    results = []
    try:
        req = urllib.request.Request(f"{CDP}/json/new?about:blank", method="PUT")
        with urllib.request.urlopen(req, timeout=10) as r:
            target = json.loads(r.read())["webSocketDebuggerUrl"]
        async with websockets.connect(target, max_size=None) as ws:
            s = Session(ws)
            await s.call("Runtime.enable")
            await s.call("Page.enable")
            await s.call("Emulation.setDeviceMetricsOverride", {"width": 1440, "height": 900, "deviceScaleFactor": 1, "mobile": False})
            await s.call("Page.navigate", {"url": base + "/hub.html"})
            await s.until("document.readyState === 'complete'", tries=30)
            await s.eval("localStorage.setItem('chartHubLayoutAutosave','0')")
            await s.call("Page.reload")
            await s.until("document.readyState === 'complete'", tries=30)
            if not await s.until("!!(document.querySelector('#frame') && document.querySelector('#frame').contentWindow.labChart)", tries=90):
                raise SystemExit("the chart engine never became ready")
            # count what the page does to the BADGE while bars keep streaming (the status bar itself is rewritten
            # every second by the HUD and the clock, which says nothing about the badge)
            await s.eval("""(window.__vb = { msgs: 0, muts: 0, log: [] },
              window.addEventListener('message', (e) => { if (e.data && e.data.evt === 'volbasis') { window.__vb.msgs++; window.__vb.log.push(e.data.text); } }),
              (() => { const b = document.querySelector('#volBasis'); if (!b) return;   // the baseline has no badge at all
                new MutationObserver((l) => { window.__vb.muts += l.length; }).observe(b, { childList: true, subtree: true, characterData: true, attributes: true }); })(),
              true)""")

            symbols = json.loads(urllib.request.urlopen(base + "/api/symbols", timeout=20).read())["symbols"]
            have = {x["ticker"]: x for x in symbols}
            probes = []
            for tk, src in API_PROBE:
                rec = {"ticker": tk, "source": src}
                try:
                    with urllib.request.urlopen(f"{base}/api/bars?symbol={tk}&tf={TF}&limit=200&source={src}", timeout=60) as r:
                        bars = json.loads(r.read())
                    vols = [float(b.get("volume") or 0) for b in bars]
                    rec.update({"http": 200, "bars": len(bars), "nonzero_volume_bars": sum(1 for v in vols if v > 0),
                                "max_volume": max(vols) if vols else None})
                except urllib.error.HTTPError as e:
                    rec.update({"http": e.code, "error": json.loads(e.read() or b"{}").get("error")})
                except Exception as e:
                    rec.update({"error": f"{type(e).__name__}: {e}"})
                print(f"api probe {tk} ({src}): {rec}")
                probes.append(rec)

            for case in CASES:
                tk = case["ticker"]
                rec = {"ticker": tk, "source": case["source"], "expected_basis": case["expect"]}
                if tk not in have:
                    rec["status"] = "unavailable"
                    rec["reason"] = f"{tk} is not in /api/symbols on this machine (source {case['source']} is off)"
                    print(f"{tk}: UNAVAILABLE — {rec['reason']}")
                    results.append(rec)
                    continue
                rec["status"] = "ok"
                await s.eval(f"""(() => {{
                  const m = (typeof BY_TICKER !== 'undefined' && BY_TICKER.get({json.dumps(tk)})) || null;
                  if (m) Object.assign(st, {{ key: m.key, broker: m.broker }}); else st.key = {json.dumps(tk)};
                  st.ticker = {json.dumps(tk)}; st.tf = {json.dumps(TF)}; save(); paint(); push(); return true; }})()""")
                loaded = await s.until(
                    f"(() => {{ const w = document.querySelector('#frame').contentWindow; return w.labChart && w.labChart.barCount() > 60 ? w.labChart.barCount() : 0; }})()",
                    tries=90, delay=1.0, label=tk)
                if not loaded:
                    rec["status"] = "no_data"
                    rec["reason"] = "the chart never loaded bars for this symbol"
                    print(f"{tk}: NO DATA — {rec['reason']}")
                    results.append(rec)
                    continue
                # Count how often the page ASKS for the basis (once per data load / market change) against how often
                # the badge is actually repainted: the second number must stay at 1 while bars stream in.
                await s.eval("""(() => { const w = document.querySelector('#frame').contentWindow;
                  if (w.TradeXVolumeBasis && !w.__rep) { w.__rep = { calls: 0 }; const o = w.TradeXVolumeBasis.report;
                    w.TradeXVolumeBasis.report = function (...a) { w.__rep.calls++; return o.apply(this, a); }; }
                  if (w.__rep) w.__rep.calls = 0; w.__mark = 1; return true; })()""")
                # The experiment a person would do: put the Volume indicator on the chart, then look at it.
                # (A fresh browser profile has no saved indicators, so without this step neither run would show a
                # volume pane at all and the comparison would prove nothing.)
                add = json.loads(await s.eval("""(async () => { const w = document.querySelector('#frame').contentWindow;
                  if (!w.labChart.addNative) return JSON.stringify({ ok: false, error: 'this engine has no addNative' });
                  try { return JSON.stringify(await w.labChart.addNative('volume')); } catch (e) { return JSON.stringify({ ok: false, error: String(e) }); } })()""",
                    await_promise=True))
                rec["add_volume_indicator"] = add
                # let the volume indicator mount / be dropped, then let live bars run for a while
                await asyncio.sleep(6)
                await s.eval("(window.__vb.msgs = 0, window.__vb.muts = 0, window.__vb.log = [], true)")
                await asyncio.sleep(10)
                state = json.loads(await s.eval("""(() => {
                  const w = document.querySelector('#frame').contentWindow, b = document.querySelector('#volBasis');
                  const ind = w.labChart.onChart ? w.labChart.onChart() : [];
                  const rect = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
                  const series = (w.seriesBars ? w.seriesBars() : []).slice(-50);
                  return JSON.stringify({
                    badge: b ? { text: b.textContent, hidden: b.hidden, tone: b.dataset.tone || null, title: b.title } : null,
                    indicators: ind.map((h) => ({ id: h.id, title: h.title, native: h.native || null })),
                    volume_indicator_present: ind.some((h) => h.native === 'volume'),
                    last50_bar_volumes_all_zero: series.length ? series.every((x) => !(Number(x.volume) > 0)) : null,
                    last50_max_volume: series.length ? Math.max(...series.map((x) => Number(x.volume) || 0)) : null,
                    badge_msgs: window.__vb.msgs, badge_msg_texts: window.__vb.log, badge_dom_mutations: window.__vb.muts,
                    basis_calls: w.__rep ? w.__rep.calls : null, iframe_reloaded: !w.__mark,
                    bars: w.labChart.barCount(),
                    layout: { stage: rect(document.querySelector('#stage')), status: rect(document.querySelector('#status')),
                              badge: b && !b.hidden ? rect(b) : null, frame: rect(document.querySelector('#frame')) },
                  });
                })()"""))
                rec.update(state)
                rec["badge_expected"] = case["badge"] if not before else None
                tag = "before" if before else "after"
                shot = os.path.join(OUT, f"volume_basis_{tk}_{tag}.png")
                await s.shot(shot)
                rec["screenshot"] = os.path.relpath(shot, ROOT).replace("\\", "/")
                # the status bar on its own, to read the badge
                clip = await s.eval("""(() => { const r = document.querySelector('#status').getBoundingClientRect();
                  return JSON.stringify({ x: r.x, y: r.y, width: r.width, height: r.height }); })()""")
                await s.shot(os.path.join(OUT, f"volume_basis_{tk}_{tag}_status.png"), clip=json.loads(clip))
                print(f"{tk}: badge={state['badge'] and state['badge']['text']!r} volume_indicator={state['volume_indicator_present']} "
                      f"add_volume={add.get('ok')} {add.get('error') or ''} bars={state['bars']} "
                      f"last50_volumes_all_zero={state['last50_bar_volumes_all_zero']} max={state['last50_max_volume']} "
                      f"basis_calls={state['basis_calls']} badge_msgs={state['badge_msgs']} dom_mutations={state['badge_dom_mutations']}")
                results.append(rec)

            try:
                await s.call("Page.close")
            except Exception:
                pass
    finally:
        if chrome:
            chrome.terminate()
        if server:
            server.terminate()

    tag = "before" if before else "after"
    path = os.path.join(OUT, f"volume_basis_summary_{tag}.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"run": tag, "tree": BASELINE if before else "working tree", "tf": TF,
                   "api_probes": probes, "cases": results}, f, ensure_ascii=False, indent=2)
    print(f"\nsummary written to {path}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--before", action="store_true", help="run against the locked baseline d6c54ee")
    a = ap.parse_args()
    sys.exit(asyncio.run(run(a.before)))
