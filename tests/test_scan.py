"""Backend tests for backend/scan.py. Claude is replaced by saved or synthetic responses."""

import base64
import json

import anthropic
import httpx2
import pytest

from scan import MAX_FILES, MODEL, ScanError, scan
from support import ReplayClient, compare, scan_result

TINY_PNG = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
ONE_IMAGE = {"files": [{"media_type": "image/png", "data": TINY_PNG}]}


def message(text="{}", stop_reason="end_turn"):
    """A minimal raw API response with the given text."""
    return {"id": "msg_test", "type": "message", "role": "assistant", "model": MODEL,
            "content": [{"type": "text", "text": text}], "stop_reason": stop_reason,
            "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 10}}


# ---------- saved receipt cases ----------

def test_saved_response_matches_expected(case):
    """The recorded Claude response for each receipt has the right items, fees and totals."""
    assert compare(scan_result(case), case.expected) == []


def test_scan_returns_saved_result(case):
    client = ReplayClient(case.response)
    assert scan(client, case.scan_request()) == scan_result(case)


def test_request_sent_to_claude(case):
    client = ReplayClient(case.response)
    scan(client, case.scan_request())
    (req,) = client.requests
    assert req["model"] == MODEL
    assert req["fallbacks"] == "default" and "server-side-fallback-2026-07-01" in req["betas"]
    assert req["output_config"]["format"]["type"] == "json_schema"
    blocks = req["messages"][0]["content"]
    images = [b for b in blocks if b["type"] == "image"]
    assert len(images) == len(case.images)
    assert [b["source"]["data"] for b in images] == [f["data"] for f in case.scan_request()["files"]]
    assert blocks[-1]["type"] == "text"  # the instructions come after the photos


# ---------- request validation ----------

@pytest.mark.parametrize("request_body, status", [
    ({}, 400),
    ({"files": []}, 400),
    ({"files": "nope"}, 400),
    ({"files": [{"media_type": "image/png"}]}, 400),
    ({"files": [{"media_type": "image/png", "data": "not base64!"}]}, 400),
    ({"files": [{"media_type": "image/tiff", "data": TINY_PNG}]}, 415),
    ({"files": [{"media_type": "image/png", "data": TINY_PNG}] * (MAX_FILES + 1)}, 400),
])
def test_rejects_bad_requests_without_calling_claude(request_body, status):
    client = ReplayClient(message())
    with pytest.raises(ScanError) as err:
        scan(client, request_body)
    assert err.value.status == status
    assert client.requests == []


def test_pdf_is_sent_as_a_document():
    client = ReplayClient(message("{}"))
    pdf = base64.b64encode(b"%PDF-1.4 test").decode()
    scan(client, {"files": [{"media_type": "application/pdf", "data": pdf}]})
    assert client.requests[0]["messages"][0]["content"][0]["type"] == "document"


# ---------- Claude responses and API errors ----------

@pytest.mark.parametrize("response, status", [
    (message(stop_reason="refusal"), 422),
    (message(stop_reason="max_tokens"), 502),
    (message("this is not json"), 502),
])
def test_unusable_responses(response, status):
    with pytest.raises(ScanError) as err:
        scan(ReplayClient(response), ONE_IMAGE)
    assert err.value.status == status


def api_error(cls, code):
    request = httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
    return cls("error", response=httpx2.Response(code, request=request), body=None)


@pytest.mark.parametrize("error, status", [
    (api_error(anthropic.AuthenticationError, 401), 500),
    (api_error(anthropic.PermissionDeniedError, 403), 500),
    (api_error(anthropic.RateLimitError, 429), 429),
    (api_error(anthropic.BadRequestError, 400), 400),
    (api_error(anthropic.InternalServerError, 500), 502),
    (anthropic.APIConnectionError(request=httpx2.Request("POST", "https://api.anthropic.com")), 502),
])
def test_api_errors_become_user_facing_messages(error, status):
    with pytest.raises(ScanError) as err:
        scan(ReplayClient(error), ONE_IMAGE)
    assert err.value.status == status
    assert err.value.message


# ---------- the compare() helper itself ----------

def test_compare_reports_differences(case):
    wrong = json.loads(json.dumps(scan_result(case)))
    wrong["items"][0]["price"] += 1
    wrong["total"] = None
    problems = compare(wrong, case.expected)
    assert any("item 0" in p and "price" in p for p in problems)
    assert any(p.startswith("total") for p in problems)
