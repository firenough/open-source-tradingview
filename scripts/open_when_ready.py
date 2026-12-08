"""Open the hub page once the server really answers on both ports.

The launcher used to open the browser first and start the server afterwards. On a cold start the HTTP port comes
up quickly but the WebSocket port comes up seconds later (a clock probe can sit on a timeout first), so the page
loaded into a chart that could never connect. Wait for both ports, then open.

Ports are read from .env, so a changed HUB_HTTP_PORT/HUB_WS_PORT still opens the right URL.

Usage: python scripts/open_when_ready.py [--timeout 60] [--no-open]
Exit: 0 = both ports answered (page opened), 1 = timed out, 2 = server never came up and was given up on.
"""
import argparse
import os
import socket
import sys
import time
import webbrowser

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def env_ports():
    """HUB_HTTP_PORT / HUB_WS_PORT, read the way hub/server.py reads them: the real environment wins over .env."""
    values = {}
    path = os.path.join(HERE, ".env")
    try:
        with open(path, encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                values[key.strip()] = val.split("#", 1)[0].strip()
    except OSError:
        pass
    def port(name, default):
        try:
            return int(os.environ.get(name) or values.get(name) or default)
        except ValueError:
            return default
    return port("HUB_HTTP_PORT", 8770), port("HUB_WS_PORT", 8765)


def answers(port, timeout=0.6):
    """True when something accepts a connection on 127.0.0.1:port (the server binds loopback only)."""
    try:
        with socket.create_connection(("127.0.0.1", port), timeout):
            return True
    except OSError:
        return False


def main():
    ap = argparse.ArgumentParser(description="Open TradeX once both of its ports answer.")
    ap.add_argument("--timeout", type=float, default=60.0, help="seconds to wait before giving up (default 60)")
    ap.add_argument("--no-open", action="store_true", help="only report readiness; do not open a browser")
    args = ap.parse_args()

    http_port, ws_port = env_ports()
    # 127.0.0.1, not "localhost": Windows resolves localhost to ::1 first while the hub binds IPv4 only, so the
    # browser wastes a round trip on the dead address before falling back. It is also a different origin, and
    # localStorage (theme, own Pine scripts) does not travel between the two.
    url = f"http://127.0.0.1:{http_port}/hub.html"
    started = time.time()
    while True:
        if answers(http_port) and answers(ws_port):
            break
        if time.time() - started > args.timeout:
            print(f"TradeX did not answer on {http_port}/{ws_port} within {args.timeout:.0f} s; open {url} by hand.",
                  flush=True)
            return 1
        time.sleep(0.25)

    waited = time.time() - started
    if args.no_open:
        print(f"ready: {url} ({waited:.1f} s)", flush=True)
        return 0
    webbrowser.open(url)
    print(f"TradeX is ready: {url} ({waited:.1f} s)", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
