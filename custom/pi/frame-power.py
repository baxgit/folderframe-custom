#!/usr/bin/env python3
"""Power helper for the photo frame.

Listens on 127.0.0.1 only (so only a browser running on this Pi can reach it) and does exactly two things:
  POST /shutdown  -> power the Pi off
  POST /reboot    -> restart the Pi
Used by the "Shut down frame" and "Restart frame" buttons that appear in the FolderFrame menu when the URL
contains power=1. Set DRY_RUN=1 to log instead of acting (for testing).
"""
import os
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HOST = "127.0.0.1"
PORT = int(os.environ.get("FRAME_POWER_PORT", "8099"))
DRY_RUN = os.environ.get("DRY_RUN") == "1"
ACTIONS = {"/shutdown": ["systemctl", "poweroff"], "/reboot": ["systemctl", "reboot"]}


class Handler(BaseHTTPRequestHandler):
    server_version = "frame-power"

    def _headers(self, code, body=b""):
        self.send_response(code)
        # Lets a page served from the NAS call this helper, including Chromium's local-network preflight.
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._headers(204)

    def do_GET(self):
        self._headers(200, b"frame-power ok\n") if self.path == "/ping" else self._headers(404, b"not found\n")

    def do_POST(self):
        command = ACTIONS.get(self.path)
        if not command:
            return self._headers(404, b"not found\n")
        self._headers(200, b"ok\n")
        print(f"{'DRY RUN: would run' if DRY_RUN else 'running'}: {' '.join(command)}", flush=True)
        if not DRY_RUN:
            # Short delay so the browser receives the reply before the system goes down.
            threading.Timer(1.0, lambda: subprocess.run(command, check=False)).start()

    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args), flush=True)


if __name__ == "__main__":
    print(f"frame-power listening on {HOST}:{PORT}{' (dry run)' if DRY_RUN else ''}", flush=True)
    HTTPServer((HOST, PORT), Handler).serve_forever()
