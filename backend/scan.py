"""Receipt scanning with Claude. Shared by the local dev server and the (future) Lambda handler.

Request contract (POST JSON):
    {"files": [{"media_type": "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "application/pdf",
                "data": "<base64>"}, ...]}
Response: the RECEIPT_SCHEMA object on success, or {"error": "<message>"} with a non-2xx status.
"""

import base64
import binascii
import json
import logging

import anthropic

MODEL = "claude-opus-5-5"
MAX_FILES = 6
IMAGE_TYPES = {"image/jpeg", "image/png", "image/gif", "image/webp"}

log = logging.getLogger("split.scan")

RECEIPT_SCHEMA = {
    "type": "object",
    "properties": {
        "merchant": {"type": "string"},
        "currency": {
            "type": "string",
            "description": "ISO 4217 code of the prices on the receipt, e.g. USD, EUR, JPY.",
        },
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "quantity": {"type": "number"},
                    "price": {
                        "type": "number",
                        "description": "Line total for this row (quantity x unit price, after any per-item discount).",
                    },
                    "box": {
                        "anyOf": [
                            {
                                "type": "object",
                                "description": (
                                    "Where this line is printed: the tight bounding box around the item's text "
                                    "and its price, as integers from 0 to 1000 relative to the image's width (x) "
                                    "and height (y). Origin is the top-left corner."
                                ),
                                "properties": {
                                    "image": {"type": "integer", "description": "0-based index of the image."},
                                    "x0": {"type": "integer"},
                                    "y0": {"type": "integer"},
                                    "x1": {"type": "integer"},
                                    "y1": {"type": "integer"},
                                },
                                "required": ["image", "x0", "y0", "x1", "y1"],
                                "additionalProperties": False,
                            },
                            {"type": "null"},
                        ]
                    },
                },
                "required": ["name", "quantity", "price", "box"],
                "additionalProperties": False,
            },
        },
        "fees": {
            "type": "array",
            "description": (
                "Surcharges, service charges, or fees that are included in the printed subtotal but are not "
                "food/drink items (e.g. 'SF Mandate 4%', 'Employee Benefits 5%', 'Service charge 18%'). Not tax or tip."
            ),
            "items": {
                "type": "object",
                "properties": {"name": {"type": "string"}, "amount": {"type": "number"}},
                "required": ["name", "amount"],
                "additionalProperties": False,
            },
        },
        "subtotal": {"type": ["number", "null"]},
        "tax": {"type": ["number", "null"]},
        "tip": {"type": ["number", "null"]},
        "total": {"type": ["number", "null"]},
        "notes": {
            "type": "string",
            "description": "Anything the user should double-check (illegible rows, sums that don't match). Empty if none.",
        },
    },
    "required": ["merchant", "currency", "items", "fees", "subtotal", "tax", "tip", "total", "notes"],
    "additionalProperties": False,
}

PROMPT = """Extract the purchased line items from this receipt. If there are several images, they are parts of the same receipt; don't double-count overlapping rows. The photo may show more than one copy of the same bill (e.g. an itemized check next to a signed card slip); read it once.

- One entry per printed line item. Keep the item name as printed, in a short readable form (expand obvious abbreviations only if certain).
- `price` is the line total for the row, not the unit price. Use negative prices for discounts/comps listed above the subtotal.
- Do NOT include subtotal, tax, tip, or totals as items; put them in their own fields (null if absent).
- Percentage surcharges, service charges, and fees (anything that isn't something a person ordered) go in `fees`, not `items`, even when they're listed among the items above the subtotal.
- `tip` and `total`: if any copy shows a tip and a final total (printed or handwritten), use those; otherwise `total` is the amount due as printed.
- Fold modifiers printed beneath an item with their own price (e.g. "+ avocado 2.00") into the parent item's price.
- `box` locates the item on the copy you read it from, covering the name through the price (include continuation lines if the name or price wraps). Use null for files that aren't images.
- Check that items plus fees sum to the printed subtotal. If they don't, re-read the receipt; if it still doesn't match, explain briefly in `notes`."""


class ScanError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _content_blocks(files) -> list:
    if not isinstance(files, list) or not files:
        raise ScanError(400, "No files in request.")
    if len(files) > MAX_FILES:
        raise ScanError(400, f"At most {MAX_FILES} photos per receipt.")
    blocks = []
    for f in files:
        try:
            media_type, data = f["media_type"], f["data"]
            base64.b64decode(data, validate=True)
        except (KeyError, TypeError, ValueError, binascii.Error):
            raise ScanError(400, "Malformed file in request.")
        if media_type in IMAGE_TYPES:
            kind = "image"
        elif media_type == "application/pdf":
            kind = "document"
        else:
            raise ScanError(415, f"Unsupported file type {media_type}.")
        blocks.append({"type": kind, "source": {"type": "base64", "media_type": media_type, "data": data}})
    return blocks


def scan(client: anthropic.Anthropic, request: dict) -> dict:
    """Run one scan. Raises ScanError with an HTTP status and a user-facing message on failure."""
    blocks = _content_blocks(request.get("files") if isinstance(request, dict) else None)
    try:
        response = client.beta.messages.create(
            model=MODEL,
            max_tokens=16000,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            output_config={
                "effort": "medium",
                "format": {"type": "json_schema", "schema": RECEIPT_SCHEMA},
            },
            messages=[{"role": "user", "content": [*blocks, {"type": "text", "text": PROMPT}]}],
        )
    except anthropic.AuthenticationError:
        log.error("Anthropic API key rejected")
        raise ScanError(500, "The server's Anthropic API key is invalid.")
    except anthropic.PermissionDeniedError:
        raise ScanError(500, "The server's API key doesn't have access to this model.")
    except anthropic.RateLimitError:
        raise ScanError(429, "Too many scans right now. Wait a moment and try again.")
    except anthropic.BadRequestError as e:
        log.warning("bad request: %s", e.message)
        raise ScanError(400, f"Claude couldn't process that file: {e.message}")
    except anthropic.APIStatusError as e:
        log.warning("api error %s: %s", e.status_code, e.message)
        raise ScanError(502, f"Claude API error ({e.status_code}). Try again.")
    except anthropic.APIConnectionError:
        raise ScanError(502, "Couldn't reach the Claude API.")

    if response.stop_reason == "refusal":
        raise ScanError(422, "Claude couldn't read this image. Try another photo.")
    if response.stop_reason == "max_tokens":
        raise ScanError(502, "Receipt too long to read in one go. Try photographing it in parts.")

    text = "".join(b.text for b in response.content if b.type == "text")
    try:
        result = json.loads(text)
    except json.JSONDecodeError:
        raise ScanError(502, "Couldn't parse Claude's response. Try again.")

    u = response.usage
    log.info(
        "scan ok: %d items, model=%s, tokens in=%s out=%s, request_id=%s",
        len(result.get("items", [])), response.model, u.input_tokens, u.output_tokens, response._request_id,
    )
    return result
