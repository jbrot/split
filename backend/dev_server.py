#!/usr/bin/env python3
"""Local development server: serves ../web and handles POST /api/scan with the key from ../.env.

    .venv/bin/python backend/dev_server.py            # http://0.0.0.0:8000
    .venv/bin/python backend/dev_server.py --port 9000
"""

import argparse
import json
import logging
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import anthropic

from scan import ScanError, scan

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
MAX_BODY = 20 * 1024 * 1024
CSP_FILE = ROOT / "infra" / "csp.txt"


def content_security_policy(scan_origin: str = "") -> str:
    """The site's CSP from infra/csp.txt (the same policy CloudFront sends), as a header value.
    Locally the scan endpoint is same-origin, which 'self' already covers."""
    lines = [line.strip() for line in CSP_FILE.read_text().splitlines()]
    directives = [" ".join(line.replace("${scan_origin}", scan_origin).split())
                  for line in lines if line and not line.startswith("#")]
    return "; ".join(directives)


def load_dotenv(path: Path) -> None:
    """Minimal .env loader (KEY=value lines); real environment variables win."""
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip("\"'"))


class Handler(SimpleHTTPRequestHandler):
    client: anthropic.Anthropic

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def end_headers(self):
        # Always serve fresh files while developing.
        self.send_header("Cache-Control", "no-store")
        # The production CSP, so anything it would block shows up while developing and in tests.
        self.send_header("Content-Security-Policy", content_security_policy())
        super().end_headers()

    def _json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path != "/api/scan":
            return self._json(404, {"error": "Not found."})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            return self._json(413, {"error": "Upload too large."})
        try:
            request = json.loads(self.rfile.read(length))
        except json.JSONDecodeError:
            return self._json(400, {"error": "Malformed request."})
        try:
            return self._json(200, scan(self.client, request))
        except ScanError as e:
            return self._json(e.status, {"error": e.message})


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    load_dotenv(ROOT / ".env")
    if not os.environ.get("ANTHROPIC_API_KEY"):
        sys.exit(f"ANTHROPIC_API_KEY is not set. Put ANTHROPIC_API_KEY=sk-ant-... in {ROOT / '.env'}")

    Handler.client = anthropic.Anthropic()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Split dev server on http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
