"""Shared helpers for the test suite: receipt test cases, replaying/recording Claude responses,
comparing a scan result with a case's expected values, and a local app server for browser tests.

A test case is a folder in tests/cases/<name>/ containing:
    receipt.jpg (or receipt-1.jpg, receipt-2.jpg, ... for multi-photo receipts)
        Redacted photo(s), already downscaled the way the app does it (<= 3 MP, JPEG, no metadata).
    response.json
        Claude's raw API response for those photos, recorded by tests/regenerate.py.
        Tests replay it; they never call the Anthropic API.
    expected.json
        The correct values, written by hand from the receipt (see compare() for the format).
"""

import base64
import json
import sys
import threading
from dataclasses import dataclass
from functools import cached_property
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CASES_DIR = Path(__file__).resolve().parent / "cases"
sys.path.insert(0, str(ROOT / "backend"))

from anthropic.types.beta import BetaMessage  # noqa: E402

import dev_server  # noqa: E402


@dataclass(frozen=True)
class Case:
    name: str
    dir: Path

    @property
    def images(self) -> list[Path]:
        single = self.dir / "receipt.jpg"
        return [single] if single.exists() else sorted(self.dir.glob("receipt-*.jpg"))

    @property
    def response_path(self) -> Path:
        return self.dir / "response.json"

    @cached_property
    def expected(self) -> dict:
        return json.loads((self.dir / "expected.json").read_text())

    @cached_property
    def response(self) -> dict:
        return json.loads(self.response_path.read_text())

    def scan_request(self) -> dict:
        """The JSON body the app POSTs to /api/scan for this receipt."""
        return {"files": [{"media_type": "image/jpeg", "data": base64.b64encode(p.read_bytes()).decode()}
                          for p in self.images]}

    def __str__(self) -> str:  # used in pytest ids
        return self.name


def load_cases(names=None) -> list[Case]:
    cases = [Case(d.name, d) for d in sorted(CASES_DIR.iterdir()) if (d / "expected.json").exists()]
    if names:
        unknown = set(names) - {c.name for c in cases}
        if unknown:
            raise SystemExit(f"Unknown case(s): {', '.join(sorted(unknown))}")
        cases = [c for c in cases if c.name in names]
    return cases


# ---------- fake Anthropic clients ----------

class _Messages:
    def __init__(self, create):
        self.create = create


class _Beta:
    def __init__(self, create):
        self.messages = _Messages(create)


class ReplayClient:
    """Stands in for anthropic.Anthropic: returns a saved response instead of calling the API.

    `response` is a raw API message dict (as saved in response.json), or an exception to raise.
    Every call's keyword arguments are kept in `.requests` so tests can inspect what was sent.
    """

    def __init__(self, response):
        self.requests: list[dict] = []
        self._response = response
        self.beta = _Beta(self._create)

    def _create(self, **kwargs):
        self.requests.append(kwargs)
        if isinstance(self._response, BaseException):
            raise self._response
        return BetaMessage.model_validate(self._response)


class RecordingClient:
    """Wraps a real anthropic.Anthropic client and keeps the raw response of each call."""

    def __init__(self, client):
        self.responses: list[dict] = []
        self._client = client
        self.beta = _Beta(self._create)

    def _create(self, **kwargs):
        message = self._client.beta.messages.create(**kwargs)
        self.responses.append(message.to_dict())
        return message


# ---------- expected values ----------

def _norm(s) -> str:
    return " ".join(str(s or "").lower().split())


def _money_eq(a, b) -> bool:
    if a is None or b is None:
        return a is None and b is None
    return abs(float(a) - float(b)) < 0.005


def _valid_box(b) -> bool:
    return (isinstance(b, dict) and all(isinstance(b.get(k), int) for k in ("image", "x0", "y0", "x1", "y1"))
            and 0 <= b["x0"] < b["x1"] <= 1000 and 0 <= b["y0"] < b["y1"] <= 1000)


def compare(result: dict, expected: dict) -> list[str]:
    """Differences between a scan result and a case's expected.json; empty when they agree.

    expected.json keys (all optional except items):
      merchant_contains, currency, items [{name, quantity, price}], fees [{name_contains, amount}],
      subtotal, tax, tip, total,
      boxes {required: [items|fees|subtotal|total ...], items_in_receipt_order: bool}
    Names are compared case-insensitively, amounts to the cent.
    """
    problems = []
    if "merchant_contains" in expected and _norm(expected["merchant_contains"]) not in _norm(result.get("merchant")):
        problems.append(f"merchant {result.get('merchant')!r} doesn't contain {expected['merchant_contains']!r}")
    if "currency" in expected and result.get("currency") != expected["currency"]:
        problems.append(f"currency {result.get('currency')!r} != {expected['currency']!r}")

    items, want = result.get("items") or [], expected["items"]
    if len(items) != len(want):
        problems.append(f"{len(items)} items, expected {len(want)}: {[i.get('name') for i in items]}")
    for i, (got, exp) in enumerate(zip(items, want)):
        if _norm(got.get("name")) != _norm(exp["name"]):
            problems.append(f"item {i}: name {got.get('name')!r} != {exp['name']!r}")
        if got.get("quantity") != exp["quantity"]:
            problems.append(f"item {i} ({exp['name']}): quantity {got.get('quantity')} != {exp['quantity']}")
        if not _money_eq(got.get("price"), exp["price"]):
            problems.append(f"item {i} ({exp['name']}): price {got.get('price')} != {exp['price']}")

    if "fees" in expected:
        fees, want_fees = result.get("fees") or [], expected["fees"]
        if len(fees) != len(want_fees):
            problems.append(f"{len(fees)} fees, expected {len(want_fees)}: {[f.get('name') for f in fees]}")
        for i, (got, exp) in enumerate(zip(fees, want_fees)):
            if _norm(exp["name_contains"]) not in _norm(got.get("name")):
                problems.append(f"fee {i}: name {got.get('name')!r} doesn't contain {exp['name_contains']!r}")
            if not _money_eq(got.get("amount"), exp["amount"]):
                problems.append(f"fee {i}: amount {got.get('amount')} != {exp['amount']}")

    for key in ("subtotal", "tax", "tip", "total"):
        if key in expected and not _money_eq(result.get(key), expected[key]):
            problems.append(f"{key} {result.get(key)} != {expected[key]}")

    boxes = expected.get("boxes") or {}
    required = set(boxes.get("required", []))
    if "items" in required:
        problems += [f"item {i} ({it.get('name')}): missing or invalid box {it.get('box')}"
                     for i, it in enumerate(items) if not _valid_box(it.get("box"))]
    if "fees" in required:
        problems += [f"fee {i} ({f.get('name')}): missing or invalid box {f.get('box')}"
                     for i, f in enumerate(result.get("fees") or []) if not _valid_box(f.get("box"))]
    for key in ("subtotal", "total"):
        if key in required and not _valid_box(result.get(f"{key}_box")):
            problems.append(f"{key}_box missing or invalid: {result.get(f'{key}_box')}")
    if boxes.get("items_in_receipt_order"):
        ys = [it["box"]["y0"] for it in items if _valid_box(it.get("box"))]
        if ys != sorted(ys):
            problems.append(f"item boxes aren't in top-to-bottom order: y0 = {ys}")
    return problems


def scan_result(case: Case) -> dict:
    """The JSON object Claude returned in this case's saved response."""
    return json.loads("".join(b["text"] for b in case.response["content"] if b["type"] == "text"))


# ---------- local app server ----------

class AppServer:
    """Serves web/ and answers POST /api/scan by replaying a saved response (never the real API)."""

    def __init__(self, response):
        self.client = ReplayClient(response)

        class Handler(dev_server.Handler):
            client = self.client

            def log_message(self, *args):
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}/"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._server.shutdown()
        self._server.server_close()
