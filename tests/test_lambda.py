"""backend/lambda_handler.py: the production scan endpoint, with Claude, Google and DynamoDB replaced.

Google sign-in tokens are signed here with a throwaway RSA key standing in for Google's."""

import base64
import json
import time

import anthropic
import httpx2
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from support import ReplayClient, compare

from lambda_handler import Denied, handle, verify_google_token

CLIENT_ID = "1234-test.apps.googleusercontent.com"
ALLOWED = {"friend@example.com"}
GOOGLE_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def google_token(email="friend@example.com", *, key=GOOGLE_KEY, **overrides):
    now = int(time.time())
    claims = {"iss": "https://accounts.google.com", "aud": CLIENT_ID, "sub": "1077", "email": email,
              "email_verified": True, "iat": now, "exp": now + 3600, **overrides}
    claims = {k: v for k, v in claims.items() if v is not None}
    return jwt.encode(claims, key, algorithm="RS256")


def authorize(token):
    return verify_google_token(token, client_id=CLIENT_ID, allowed=ALLOWED,
                               signing_key=lambda _: GOOGLE_KEY.public_key())


def event(body, *, method="POST", token=None, b64=False):
    headers = {"content-type": "application/json"}
    token = google_token() if token is None else token
    if token:
        headers["authorization"] = f"Bearer {token}"
    raw = body if isinstance(body, str) else json.dumps(body)
    return {
        "requestContext": {"http": {"method": method}},
        "headers": headers,
        "body": base64.b64encode(raw.encode()).decode() if b64 else raw,
        "isBase64Encoded": b64,
    }


class Slots:
    """Stands in for the DynamoDB daily counters."""

    def __init__(self, left=10, message="limit"):
        self.left, self.message, self.taken = left, message, []

    def __call__(self, email):
        if self.left <= 0:
            raise Denied(429, self.message)
        self.left -= 1
        self.taken.append(email)


def run(evt, response=None, slots=None):
    client = ReplayClient(response or {})
    slots = slots or Slots()
    out = handle(evt, client=client, authorize=authorize, take_slot=slots)
    return out["statusCode"], json.loads(out["body"]), client, slots


def test_scan(case):
    for b64 in (False, True):
        status, body, client, slots = run(event(case.scan_request(), b64=b64), case.response)
        assert status == 200, body
        assert compare(body, case.expected) == []
        assert len(client.requests) == 1 and slots.taken == ["friend@example.com"]


@pytest.mark.parametrize("token, status", [
    ("", 401),                                                   # not signed in
    ("not-a-jwt", 401),
    (google_token(key=OTHER_KEY), 401),                          # not signed by Google
    (google_token(aud="someone-elses-app"), 401),                # issued for another app
    (google_token(iss="https://evil.example"), 401),
    (google_token(exp=int(time.time()) - 120), 401),             # expired
    (google_token(email_verified=False), 401),
    (google_token(email=None), 401),
    (google_token(email="stranger@example.com"), 403),           # signed in, not on the list
], ids=["none", "garbage", "wrong-key", "wrong-aud", "wrong-iss", "expired", "unverified", "no-email",
        "not-allowed"])
def test_bad_sign_in_is_rejected_before_anything_else(case, token, status):
    status_, body, client, slots = run(event(case.scan_request(), token=token), case.response)
    assert status_ == status and body["error"]
    assert client.requests == [] and slots.taken == []


def test_allowed_email_is_case_insensitive(case):
    status, _, _, slots = run(event(case.scan_request(), token=google_token(email="Friend@Example.com")),
                              case.response)
    assert status == 200 and slots.taken == ["friend@example.com"]


def test_daily_limit(case):
    status, body, client, _ = run(event(case.scan_request()), case.response, Slots(left=0, message="used up"))
    assert (status, body["error"]) == (429, "used up")
    assert client.requests == []


def test_bad_requests_dont_use_a_slot():
    for evt, code in [
        (event({}, method="GET"), 405),
        (event("not json"), 400),
        (event({"files": []}), 400),
        (event({"files": [{"media_type": "text/plain", "data": "eA=="}]}), 415),
        (event("x" * (6 * 1024 * 1024 + 1)), 413),
    ]:
        status, body, client, slots = run(evt)
        assert status == code, (status, body)
        assert body["error"] and client.requests == [] and slots.taken == []


def test_api_errors_still_return_json(case):
    error = anthropic.APIConnectionError(request=httpx2.Request("POST", "https://api.anthropic.com"))
    status, body, _, _ = run(event(case.scan_request()), error)
    assert status == 502 and body["error"]


class FakeDynamo:
    """Just enough of DynamoDB's TransactWriteItems for the daily counters."""

    class ClientError(Exception):
        def __init__(self, response):
            self.response = response

    def __init__(self):
        self.counts = {}

    def transact_write_items(self, TransactItems):
        reasons, ok = [], True
        for item in TransactItems:
            u = item["Update"]
            key, limit = u["Key"]["id"]["S"], int(u["ExpressionAttributeValues"][":limit"]["N"])
            if self.counts.get(key, 0) >= limit:
                reasons.append({"Code": "ConditionalCheckFailed"}); ok = False
            else:
                reasons.append({"Code": "None"})
        if not ok:
            raise self.ClientError({"Error": {"Code": "TransactionCanceledException"}, "CancellationReasons": reasons})
        for item in TransactItems:
            key = item["Update"]["Key"]["id"]["S"]
            self.counts[key] = self.counts.get(key, 0) + 1


def test_daily_counters(monkeypatch):
    import sys
    import types
    from lambda_handler import take_daily_slot
    db = FakeDynamo()
    monkeypatch.setitem(sys.modules, "boto3", types.SimpleNamespace(client=lambda name: db))
    monkeypatch.setitem(sys.modules, "botocore", types.ModuleType("botocore"))
    monkeypatch.setitem(sys.modules, "botocore.exceptions", types.SimpleNamespace(ClientError=FakeDynamo.ClientError))
    monkeypatch.setenv("USAGE_TABLE", "usage")
    monkeypatch.setenv("DAILY_SCAN_LIMIT_PER_USER", "2")
    monkeypatch.setenv("DAILY_SCAN_LIMIT", "3")

    take_daily_slot("a@x.com")
    take_daily_slot("a@x.com")
    with pytest.raises(Denied, match="your 2 scans"):
        take_daily_slot("a@x.com")
    take_daily_slot("b@x.com")
    with pytest.raises(Denied, match="Split has reached"):
        take_daily_slot("c@x.com")
    assert sum(v for k, v in db.counts.items() if k.startswith("all#")) == 3  # refused scans not counted
