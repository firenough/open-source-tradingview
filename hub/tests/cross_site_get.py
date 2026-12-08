"""Cross-site GET guard (review C1): another page can reach loopback with an <img>, so the request must be marked.

The response is unreadable to that page (no CORS), but the server still runs the query, writes bars.db and spends the
exchange quota. Browsers say so themselves: Sec-Fetch-Site: cross-site, and a Referer from the foreign site. Scripts
send neither and must keep working.
"""
import functools
import http.client
import os
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import server as SV  # noqa: E402

PORT = 8872          # a throwaway instance, so a running hub keeps 8770
fails, n = [], 0


def check(name, ok, detail=""):
    global n
    n += 1
    if ok:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name}   {detail}")
        fails.append(name)


def get(path="/hub.html", **headers):
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=15)
    c.putrequest("GET", path, skip_host=True, skip_accept_encoding=True)
    c.putheader("Host", f"127.0.0.1:{PORT}")
    for k, v in headers.items():
        c.putheader(k.replace("_", "-"), v)
    c.endheaders()
    r = c.getresponse()
    body = r.read()
    c.close()
    return r.status, body.decode("utf-8", "replace")


def serve():
    SV.HubHTTPServer(("127.0.0.1", PORT), functools.partial(SV.LabHandler, directory=SV.HERE)).serve_forever()


threading.Thread(target=serve, daemon=True).start()
time.sleep(0.4)

code, _ = get()
check("a plain GET still works (curl, a test, an agent)", code == 200, code)

code, _ = get(Sec_Fetch_Site="cross-site")
check("Sec-Fetch-Site: cross-site is refused", code == 403, code)

code, _ = get(Sec_Fetch_Site="same-origin")
check("same-origin is allowed", code == 200, code)

code, _ = get(Sec_Fetch_Site="none")
check("a typed URL (Sec-Fetch-Site: none) is allowed", code == 200, code)

code, _ = get(Referer="https://evil.example/page")
check("a foreign Referer is refused", code == 403, code)

code, _ = get(Referer=f"http://127.0.0.1:{PORT}/hub.html")
check("a local Referer is allowed", code == 200, code)

code, _ = get(Referer="http://localhost:3000/")
check("localhost:3000 is this machine, so allowed", code == 200, code)

code, _ = get(Referer="http://localhost.evil.example/")
check("localhost.evil.example is refused", code == 403, code)

code, _ = get("/api/bars?source=deriv&symbol=frxXAUUSD&tf=M1&limit=1", Sec_Fetch_Site="cross-site")
check("the API is covered too, not just pages", code == 403, code)

code, _ = get("/hub.html", Sec_Fetch_Site="cross-site", Referer=f"http://127.0.0.1:{PORT}/")
check("cross-site wins even with a local Referer", code == 403, code)

print(f"\n{'-' * 60}\n{n - len(fails)}/{n} passed" + (f", failed: {', '.join(fails)}" if fails else ""))
sys.exit(1 if fails else 0)
