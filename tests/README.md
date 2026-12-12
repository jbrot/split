# Tests

The tests never call the Anthropic API. Each receipt test case keeps a redacted photo and
Claude's recorded response to it, and the tests replay that response.

```sh
# Everything (backend + browser tests). On NixOS, browser tests need the dev shell:
nix develop -c .venv/bin/pytest

.venv/bin/pytest tests/test_scan.py         # backend only: no browser, no dev shell, < 1 s
nix develop -c .venv/bin/pytest -m ui       # browser tests only
nix develop -c .venv/bin/pytest --engine webkit   # one engine (default: webkit,chromium)
nix develop -c .venv/bin/pytest --case amano      # one receipt case
```

Setup (once): `.venv/bin/pip install -r backend/requirements.txt -r tests/requirements.txt`.
Off NixOS, run `.venv/bin/playwright install webkit chromium` instead of using the dev shell.

## What's tested

- `test_scan.py`: `backend/scan.py`. The saved response for each case matches its expected
  values, the request sent to Claude is built correctly, bad uploads are rejected before
  calling Claude, and refusals, truncated or garbled responses, and API errors turn into clear
  messages.
- `test_lambda.py`: `backend/lambda_handler.py`, the production endpoint. Google sign-in tokens
  (signed with a test key) are checked for signature, app, issuer, expiry and allowed email
  before anything else runs, bad uploads don't use up a daily scan, and the per-person and
  overall daily limits. Claude, Google and DynamoDB are replaced; no AWS calls.
- `test_ui.py`: the real app in emulated phones. WebKit (Safari's engine) runs as an iPhone 15
  and Chromium as a Pixel 7. Each test uploads the case's photo through the app's file input. The
  app downsizes it and posts it to a local server that replays the saved response. Covered:
  scanned values, the split math (checked against an independent implementation), swipe-to-receipt
  lining up the right line for items and bill rows, edit sheets, moving items and fees, renaming,
  reload persistence, starting a new receipt, Google sign-in before the first scan (with a fake
  Google library), converting a HEIC photo with the bundled converter, and shrinking large photos
  to fit the upload limit. The test server sends the production Content-Security-Policy
  (`infra/csp.txt`), and anything it blocks fails the test, as does any request to anywhere other
  than the local test server.

The swipe-down-to-dismiss test is skipped on WebKit because WebKit won't let a page create touch
events from a script. It runs on Chromium.

## Receipt cases

Each folder in `tests/cases/` is one receipt; every test runs once per case.

| File | What it is |
|---|---|
| `receipt.jpg` (or `receipt-1.jpg`, `receipt-2.jpg`, … for multi-photo receipts) | The photo, **redacted** (names, card digits, payment IDs blacked out), no metadata, already at the size the app uploads (≤ 3 MP). |
| `response.json` | Claude's raw API response for those photos, recorded by `regenerate.py`. |
| `expected.json` | The correct values, typed in by a person from the receipt. See `compare()` in `support.py` for the format. |

### Re-recording Claude's responses

After changing the prompt, schema or model in `backend/scan.py`, re-record the responses. This
is the only thing that calls the API, at about 3¢ per case. It needs `ANTHROPIC_API_KEY` in
`.env` or the environment.

```sh
.venv/bin/python tests/regenerate.py           # all cases
.venv/bin/python tests/regenerate.py amano     # one case
```

A response that matches `expected.json` is saved to `response.json`. One that doesn't is saved
to `response.new.json` (gitignored) with the differences printed, and the tests keep using the
old response. `--force` saves it anyway.

### Adding a case

1. Make the photo the size the app sends and strip its metadata:
   `magick photo.heic -auto-orient -resize '3000000@>' -strip -quality 85 tests/cases/<name>/receipt.jpg`
2. Black out anything personal (names, card numbers, payment or approval IDs). Leave the items,
   fees and totals readable. For example: `magick receipt.jpg -fill black -draw "rectangle x0,y0 x1,y1" receipt.jpg`.
   Then look at the result.
3. Write `expected.json` from the receipt itself, not from what Claude returned.
4. `.venv/bin/python tests/regenerate.py <name>`, then run the tests.
