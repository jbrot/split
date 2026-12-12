"""AWS Lambda entry point: the production twin of dev_server.py's POST /api/scan.

The browser calls this function's URL directly (not through CloudFront, whose origin timeout is
too short for a slow scan). Function URL CORS settings allow only the site's origin.

Guards, cheapest first, so a stranger who finds the URL can't spend the API budget:
  1. Google sign-in: the request carries a Google ID token (Authorization: Bearer ...) for this
     app's OAuth client, and its verified email must be on ALLOWED_EMAILS. Rejected requests
     never reach Claude.
  2. Daily limits: per person (DAILY_SCAN_LIMIT_PER_USER) and for everyone together
     (DAILY_SCAN_LIMIT), per UTC day, counted in DynamoDB.
  3. Reserved concurrency (set in Terraform) caps parallel scans.
  4. The Anthropic workspace's monthly spend limit is the hard ceiling.

No API key: the function authenticates to Anthropic with Workload Identity Federation. AWS STS
issues a short-lived OIDC token for the function's IAM role, and the SDK exchanges it for an
Anthropic access token under a federation rule set up in the Claude Console (see README).

Environment:
  GOOGLE_CLIENT_ID               OAuth client ID the ID tokens must be issued for
  ALLOWED_EMAILS                 comma-separated emails allowed to scan
  USAGE_TABLE                    DynamoDB table for the daily counters
  DAILY_SCAN_LIMIT               scans per UTC day, everyone together
  DAILY_SCAN_LIMIT_PER_USER      scans per UTC day, per person
  ANTHROPIC_FEDERATION_RULE_ID   fdrl_... rule that trusts this function's role
  ANTHROPIC_ORGANIZATION_ID      organization UUID
  ANTHROPIC_SERVICE_ACCOUNT_ID   optional svac_..., the rule's target
  ANTHROPIC_WORKSPACE_ID         optional wrkspc_..., when the rule covers several workspaces
"""

import base64
import json
import logging
import os
import time
from datetime import datetime, timezone

import anthropic
import jwt

from scan import ScanError, _content_blocks, scan

log = logging.getLogger()
log.setLevel(logging.INFO)

# Lambda rejects request payloads over 6 MB before the handler runs; this catches the rest.
MAX_BODY = 6 * 1024 * 1024

GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs"
GOOGLE_ISSUERS = ("https://accounts.google.com", "accounts.google.com")


class Denied(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- who is asking ----------

def verify_google_token(token: str, *, client_id: str, allowed: set[str], signing_key) -> str:
    """The verified, allowed email address in a Google ID token, or raise Denied.

    `signing_key(token)` returns the public key the token claims to be signed with (from Google's
    published keys in production)."""
    if not token:
        raise Denied(401, "Sign in with Google to scan receipts.")
    try:
        claims = jwt.decode(token, signing_key(token), algorithms=["RS256"], audience=client_id,
                            options={"require": ["exp", "iat", "iss", "aud", "email"]}, leeway=30)
    except jwt.PyJWTError as e:
        log.info("rejected token: %s", type(e).__name__)
        raise Denied(401, "Your sign-in has expired. Sign in again to scan.")
    if claims.get("iss") not in GOOGLE_ISSUERS or claims.get("email_verified") is not True:
        raise Denied(401, "Sign in with Google to scan receipts.")
    email = claims["email"].strip().lower()
    if email not in allowed:
        raise Denied(403, f"{email} can't scan receipts yet. Ask whoever shared Split with you to add you.")
    return email


_jwks = None


def _google_signing_key(token: str):
    global _jwks
    if _jwks is None:
        _jwks = jwt.PyJWKClient(GOOGLE_CERTS_URL, cache_keys=True, lifespan=6 * 3600, timeout=5)
    try:
        return _jwks.get_signing_key_from_jwt(token).key
    except jwt.PyJWKClientConnectionError:
        log.exception("couldn't fetch Google's signing keys")
        raise Denied(503, "Couldn't check your sign-in. Try again in a minute.")
    except jwt.PyJWTError:
        raise Denied(401, "Your sign-in has expired. Sign in again to scan.")


# ---------- daily limits ----------

def take_daily_slot(email: str, now=None) -> None:
    """Count one scan against today's limits (per person and overall), or raise Denied."""
    import boto3
    from botocore.exceptions import ClientError
    now = now or datetime.now(timezone.utc)
    day = now.strftime("%Y-%m-%d")
    table = os.environ["USAGE_TABLE"]

    def bump(key: str, limit: int) -> dict:
        return {"Update": {
            "TableName": table,
            "Key": {"id": {"S": key}},
            "UpdateExpression": "ADD scans :one SET expires_at = :expires",
            "ConditionExpression": "attribute_not_exists(scans) OR scans < :limit",
            "ExpressionAttributeValues": {
                ":one": {"N": "1"}, ":limit": {"N": str(limit)},
                ":expires": {"N": str(int(now.timestamp()) + 90 * 86400)},
            },
        }}

    per_user = int(os.environ["DAILY_SCAN_LIMIT_PER_USER"])
    try:
        boto3.client("dynamodb").transact_write_items(TransactItems=[
            bump(f"user#{day}#{email}", per_user),
            bump(f"all#{day}", int(os.environ["DAILY_SCAN_LIMIT"])),
        ])
    except ClientError as e:
        if e.response["Error"]["Code"] != "TransactionCanceledException":
            raise
        reasons = [r.get("Code") for r in e.response.get("CancellationReasons", [])]
        if reasons[:1] == ["ConditionalCheckFailed"]:
            raise Denied(429, f"You've used your {per_user} scans for today. Try again tomorrow, "
                              "or add the items by hand.")
        if "ConditionalCheckFailed" in reasons:
            raise Denied(429, "Split has reached its scan limit for today. Try again tomorrow, "
                              "or add the items by hand.")
        raise


# ---------- request handling ----------

def _response(status: int, payload: dict) -> dict:
    return {"statusCode": status, "headers": {"Content-Type": "application/json"}, "body": json.dumps(payload)}


def handle(event: dict, *, client, authorize, take_slot) -> dict:
    """Process one function URL event. Dependencies are passed in so tests can replace them:
    authorize(token) -> email, take_slot(email); both raise Denied."""
    method = event.get("requestContext", {}).get("http", {}).get("method", "")
    if method != "POST":
        return _response(405, {"error": "Use POST."})

    headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
    auth = headers.get("authorization", "")
    token = auth[7:].strip() if auth[:7].lower() == "bearer " else ""
    try:
        email = authorize(token)
    except Denied as e:
        return _response(e.status, {"error": e.message})

    body = event.get("body") or ""
    if event.get("isBase64Encoded"):
        body = base64.b64decode(body)
    if len(body) > MAX_BODY:
        return _response(413, {"error": "Those photos are too large to send together. Try fewer photos."})
    try:
        request = json.loads(body)
        _content_blocks(request.get("files") if isinstance(request, dict) else None)  # reject bad uploads free
    except (ValueError, UnicodeDecodeError):
        return _response(400, {"error": "Request body must be JSON."})
    except ScanError as e:
        return _response(e.status, {"error": e.message})

    try:
        take_slot(email)
    except Denied as e:
        log.info("limit reached: %s", e.message)
        return _response(e.status, {"error": e.message})

    started = time.monotonic()
    try:
        result = scan(client, request)
    except ScanError as e:
        log.warning("scan failed: %s %s", e.status, e.message)
        return _response(e.status, {"error": e.message})
    log.info("scan ok: %d items in %.1fs", len(result.get("items") or []), time.monotonic() - started)
    return _response(200, result)


# ---------- Anthropic client (Workload Identity Federation) ----------

# The audience the federation rule expects in the AWS-issued token.
TOKEN_AUDIENCE = "https://api.anthropic.com"

_client = None


def _aws_identity_token() -> str:
    """A fresh OIDC token for this function's IAM role. The SDK calls this on every token refresh
    (a token can only be exchanged once)."""
    import boto3  # bundled in the Lambda package; not needed for tests
    region = os.environ["AWS_REGION"]
    sts = boto3.client("sts", region_name=region, endpoint_url=f"https://sts.{region}.amazonaws.com")
    resp = sts.get_web_identity_token(Audience=[TOKEN_AUDIENCE], SigningAlgorithm="RS256", DurationSeconds=300)
    return resp["WebIdentityToken"]


def _anthropic_client():
    global _client
    if _client is None:
        from anthropic.lib.credentials import WorkloadIdentityCredentials
        _client = anthropic.Anthropic(credentials=WorkloadIdentityCredentials(
            identity_token_provider=_aws_identity_token,
            federation_rule_id=os.environ["ANTHROPIC_FEDERATION_RULE_ID"],
            organization_id=os.environ["ANTHROPIC_ORGANIZATION_ID"],
            service_account_id=os.environ.get("ANTHROPIC_SERVICE_ACCOUNT_ID") or None,
            workspace_id=os.environ.get("ANTHROPIC_WORKSPACE_ID") or None,
        ))
    return _client


class _LazyClient:
    """Builds the Anthropic client on first use, so rejected requests never fetch a token."""

    def __getattr__(self, name):
        return getattr(_anthropic_client(), name)


def handler(event, context):
    allowed = {e.strip().lower() for e in os.environ.get("ALLOWED_EMAILS", "").split(",") if e.strip()}
    client_id = os.environ["GOOGLE_CLIENT_ID"]

    def authorize(token: str) -> str:
        return verify_google_token(token, client_id=client_id, allowed=allowed, signing_key=_google_signing_key)

    return handle(event, client=_LazyClient(), authorize=authorize, take_slot=take_daily_slot)
