"""Host / Origin guard tests for hub/server.py (no browser needed).

The two ports answer on 127.0.0.1, but any page in the same browser can reach them, and DNS rebinding can
point a public domain at loopback. The guard refuses a request whose Host or Origin is not this machine's.

Run: .venv/Scripts/python.exe hub/tests/security_guard.py
"""
import asyncio, base64, functools, http.client, os, socket, sys, threading

HERE = os.path.dirname(os.path.abspath(__file__))
HUB = os.path.dirname(HERE)
sys.path.insert(0, HUB)

import server as SV          # noqa: E402  (import only: main() starts the threads, not the module)
import websockets            # noqa: E402

HTTP_PORT, WS_PORT = 8870, 8865     # a test instance, so a running TradeX keeps its ports
fails, n = [], 0


def check(name, cond, extra=""):
    global n
    n += 1
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name}   {extra}")
        fails.append(name)


def http_req(method, path, host=None, origin=None, body=None):
    c = http.client.HTTPConnection("127.0.0.1", HTTP_PORT, timeout=15)
    c.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
    c.putheader("Host", f"127.0.0.1:{HTTP_PORT}" if host is None else host)
    if origin is not None:
        c.putheader("Origin", origin)
    if body is not None:
        c.putheader("Content-Type", "application/json")
        c.putheader("Content-Length", str(len(body)))
    c.endheaders(body)
    r = c.getresponse()
    data = r.read()
    c.close()
    return r.status, data.decode("utf-8", "replace")


def ws_handshake(host, origin=None):
    """Raw opening handshake; returns the HTTP status the server answered (101 = accepted)."""
    s = socket.create_connection(("127.0.0.1", WS_PORT), timeout=15)
    try:
        lines = ["GET / HTTP/1.1", f"Host: {host}", "Upgrade: websocket", "Connection: Upgrade",
                 "Sec-WebSocket-Key: " + base64.b64encode(os.urandom(16)).decode(), "Sec-WebSocket-Version: 13"]
        if origin is not None:
            lines.append(f"Origin: {origin}")
        s.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf and len(buf) < 4096:
            chunk = s.recv(1024)
            if not chunk:
                break
            buf += chunk
        return int(buf.split(b" ")[1]) if buf.startswith(b"HTTP/1.1") else 0
    finally:
        s.close()


def serve_http():
    SV.HubHTTPServer(("127.0.0.1", HTTP_PORT),
                    functools.partial(SV.LabHandler, directory=SV.HERE)).serve_forever()


async def ws_status(host, origin=None):
    """The raw handshake blocks, and the test WebSocket server runs on this same loop: do it in a thread."""
    return await asyncio.to_thread(ws_handshake, host, origin)


async def main():
    threading.Thread(target=serve_http, daemon=True).start()
    async with websockets.serve(SV.handler, "127.0.0.1", WS_PORT, max_size=None, process_request=SV.ws_guard):
        await asyncio.sleep(0.2)

        print("helpers")
        for value, want in (("localhost:8770", True), ("127.0.0.1:8770", True), ("[::1]:8770", False),
                            ("::1", False), ("0.0.0.0:8770", False), ("localhost:8770:extra", False),
                            ("LOCALHOST:8770", True), ("evil.example", False), ("localhost.evil.example", False),
                            ("", False)):
            check(f"host_allowed({value!r}) is {want}", SV.host_allowed(value) is want, value)
        for value, want in (("", True), ("http://localhost:8770", True), ("http://127.0.0.1:8770", True),
                            ("http://[::1]:3000", False), ("https://evil.example", False), ("null", False),
                            ("http://evil.example:8770", False), ("http://localhost.evil.example", False)):
            check(f"origin_allowed({value!r}) is {want}", SV.origin_allowed(value) is want, value)

        print("HTTP Host")
        code, body = http_req("GET", "/api/health", host="evil.example")
        check("GET /api/health with Host evil.example -> 403", code == 403, code)
        check("...and the body names the reason", "forbidden host" in body, body[:80])
        code, body = http_req("GET", "/api/health", host="localhost.evil.example:8770")
        check("GET Host localhost.evil.example -> 403", code == 403, code)
        code, _ = http_req("GET", "/api/health", host=f"localhost:{HTTP_PORT}")
        check("GET Host localhost -> 200", code == 200, code)
        code, _ = http_req("GET", "/api/health", host=f"127.0.0.1:{HTTP_PORT}")
        check("GET Host 127.0.0.1 -> 200", code == 200, code)
        code, _ = http_req("GET", "/api/health", host=f"[::1]:{HTTP_PORT}")
        check("GET Host [::1] -> 403 (only IPv4 loopback is bound)", code == 403, code)
        code, _ = http_req("GET", "/hub.html", host="evil.example")
        check("GET /hub.html with Host evil.example -> 403", code == 403, code)
        code, body = http_req("GET", "/hub.html", host=f"127.0.0.1:{HTTP_PORT}")
        check("GET /hub.html with a local Host -> 200", code == 200, code)
        check("...and it is the page", "<html" in body.lower(), body[:60])
        code, _ = http_req("HEAD", "/hub.html", host="evil.example")
        check("HEAD /hub.html with Host evil.example -> 403", code == 403, code)

        print("HTTP Origin (POST)")
        code, _ = http_req("POST", "/api/layouts/", origin="https://evil.example", body=b"{}")
        check("POST layouts with Origin https://evil.example -> 403", code == 403, code)
        code, _ = http_req("POST", "/api/layouts/", origin="null", body=b"{}")
        check("POST layouts with Origin null -> 403", code == 403, code)
        code, body = http_req("POST", "/api/layouts/", origin=f"http://localhost:{HTTP_PORT}", body=b"{}")
        check("POST layouts with a local Origin -> not 403", code != 403, code)
        code, _ = http_req("POST", "/api/layouts/", body=b"{}")
        check("POST layouts with no Origin (a script) -> not 403", code != 403, code)
        # A refusal that leaves the body unread closes the socket with bytes still queued; Windows turns that
        # into a TCP reset which can beat the 403 to the client (WinError 10053), so the refusal looks like a
        # dropped connection. The reset gets likelier as the unread body grows, so use a big one, and repeat it:
        # one lucky pass is not proof that the body is drained.
        body = b'{"a":"' + b"0" * 200_000 + b'"}'
        codes = [http_req("POST", "/api/layouts/", origin="https://evil.example", body=body)[0] for _ in range(10)]
        check("10 refused POSTs with a 200 KB body all answer 403", all(c == 403 for c in codes), codes)

        print("WebSocket Host + Origin")
        code = await ws_status("evil.example", f"http://localhost:{SV.HTTP_PORT}")
        check("WS Host evil.example -> 403", code == 403, code)
        code = await ws_status(f"127.0.0.1:{WS_PORT}", "https://evil.example")
        check("WS Origin https://evil.example -> 403", code == 403, code)
        code = await ws_status(f"127.0.0.1:{WS_PORT}", "null")
        check("WS Origin null -> 403", code == 403, code)
        code = await ws_status("evil.example")
        check("WS Host evil.example, no Origin -> 403", code == 403, code)
        code = await ws_status(f"127.0.0.1:{WS_PORT}")
        check("WS local Host, no Origin (a script) -> 101", code == 101, code)
        code = await ws_status(f"127.0.0.1:{WS_PORT}", f"http://localhost:{SV.HTTP_PORT}")
        check("WS local Host + local Origin -> 101", code == 101, code)
        code = await ws_status(f"localhost:{WS_PORT}", f"http://127.0.0.1:{SV.HTTP_PORT}")
        check("WS localhost + 127.0.0.1 origin -> 101", code == 101, code)

        print("WebSocket, a real client")
        opened = False
        async with websockets.connect(f"ws://127.0.0.1:{WS_PORT}",
                                      additional_headers={"Origin": f"http://localhost:{SV.HTTP_PORT}"}) as ws:
            opened = True
        check("a page on localhost opens the feed", opened)
        denied = None
        try:
            async with websockets.connect(f"ws://127.0.0.1:{WS_PORT}",
                                          additional_headers={"Origin": "https://evil.example"}):
                pass
        except Exception as e:
            denied = e
        check("a foreign page is refused by the client too",
              denied is not None and "403" in str(denied), denied)


if __name__ == "__main__":
    asyncio.run(main())
    print(f"\n{'-' * 60}\n{n - len(fails)}/{n} passed" + (f", failed: {', '.join(fails)}" if fails else ""))
    sys.exit(1 if fails else 0)
