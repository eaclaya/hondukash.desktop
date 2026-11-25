#!/usr/bin/env python3
"""
A proxy that can fail in each of the ways the terminal's queue distinguishes.

`statusAfterRequestFailure` branches four ways and each lands the document in a
different state, so "offline" tested by pulling the network only exercises one
of them. Point the terminal's `apiUrl` at this and switch modes with
`GET /__mode/<name>`:

    pass       forward and reply normally
    500        reply 500 without forwarding      -> failed, retried with backoff
    422        reply 422 without forwarding      -> blocked, never retried
    blackhole  FORWARD, then drop the response   -> the server commits and the
                                                    terminal is never told

`blackhole` is the one worth building this for: it is the only way to find out
whether a retry writes the sale a second time.

    python3 qa/flaky_proxy.py --port 8899 --target 127.0.0.1:80 --host vemeg.hondukash.test
"""
import argparse
import http.client
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

STATE = {"mode": "pass", "forwarded": 0, "dropped": 0, "log": []}

# The mode outlives the process. A restart that silently came back in 'pass'
# while a terminal still pointed at this port let a sweep push a queue of
# aborted sales to the live tenant: five invoices committed with no copy left
# on the till. A restart must resume refusing, not start forwarding.
MODE_FILE = None


def load_mode():
    if MODE_FILE and os.path.exists(MODE_FILE):
        mode = open(MODE_FILE).read().strip()
        if mode:
            STATE["mode"] = mode


def save_mode():
    if MODE_FILE:
        tmp = MODE_FILE + ".tmp"
        with open(tmp, "w") as fh:
            fh.write(STATE["mode"])
        os.replace(tmp, MODE_FILE)
HOP_BY_HOP = {"connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-authenticate"}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "*")

    def _short(self, status, body=b"{}"):
        self.send_response(status)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def _route(self):
        path = self.path
        if path.startswith("/__mode/"):
            STATE["mode"] = path.rsplit("/", 1)[-1]
            save_mode()
            return self._short(200, f'{{"mode":"{STATE["mode"]}"}}'.encode())
        if path == "/__state":
            import json
            return self._short(200, json.dumps(STATE).encode())
        if self.command == "OPTIONS":
            return self._short(204, b"")

        mode = STATE["mode"]
        STATE["log"].append(f"{mode} {self.command} {path}")
        del STATE["log"][:-200]

        # Drain the request body before answering, even when the answer is a
        # short-circuit. On a keep-alive connection an unread body is parsed as
        # the start of the next request, which breaks that connection: the
        # terminal then records a dropped connection ('pending') instead of the
        # refusal it was actually sent, and the 500/422 ladders cannot be
        # measured at all after the first request.
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None

        if mode == "500":
            return self._short(500, b'{"message":"simulated server fault"}')
        if mode == "422":
            return self._short(422, b'{"message":"simulated refusal"}')
        conn = http.client.HTTPConnection(ARGS.target, timeout=30)
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_BY_HOP}
        headers["Host"] = ARGS.host
        conn.request(self.command, path, body=body, headers=headers)
        upstream = conn.getresponse()
        payload = upstream.read()
        STATE["forwarded"] += 1

        if mode == "blackhole":
            # The server has already answered; the terminal never hears it.
            STATE["dropped"] += 1
            self.close_connection = True
            try:
                self.connection.close()
            except OSError:
                pass
            return

        self.send_response(upstream.status)
        for k, v in upstream.getheaders():
            if k.lower() in HOP_BY_HOP or k.lower() == "content-length":
                continue
            self.send_header(k, v)
        if "access-control-allow-origin" not in {k.lower() for k, _ in upstream.getheaders()}:
            self._cors()
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _route


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=8899)
    p.add_argument("--target", default="127.0.0.1:80")
    p.add_argument("--host", default="vemeg.hondukash.test")
    p.add_argument("--mode", default=None, help="start in this mode instead of the persisted one")
    p.add_argument("--state-file", default=None, help="where the mode is persisted across restarts")
    ARGS = p.parse_args()
    MODE_FILE = ARGS.state_file or f"/tmp/flaky_proxy_{ARGS.port}.mode"
    load_mode()
    if ARGS.mode:
        STATE["mode"] = ARGS.mode
        save_mode()
    print(f"flaky proxy on :{ARGS.port} -> {ARGS.target} (Host: {ARGS.host}) mode={STATE['mode']} state={MODE_FILE}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", ARGS.port), Handler).serve_forever()
