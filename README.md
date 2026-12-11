# Split

A phone-first web app for going dutch on a receipt:

1. **Scan**: take a photo (or several, for a long receipt) or upload a PDF. Claude reads the line items,
   and separates surcharges like "SF Mandate 4%" into fees.
2. **Assign**: tap people's chips on each item. Shared items split evenly. Open an item to give
   uneven shares (e.g. 2:1), fix a name or price, or split "3× IPA" into three rows.
3. **Check**: items + fees are compared with the receipt subtotal.
4. **Pay**: enter what you actually paid (tax, tip, fees, any currency). Each person's subtotal is
   scaled by `paid ÷ items total` and rounded so the shares add up to exactly what was paid.

The current bill and recent names are saved in the browser, so reloading the page doesn't lose your work.

## Layout

```
web/              static site (deploy this to S3)
  config.js       scanEndpoint: where receipts are sent for reading
backend/
  scan.py         receipt → JSON via Claude (shared by the dev server and the future Lambda)
  dev_server.py   local server: serves web/ and POST /api/scan
tests/            pytest + Playwright; receipt cases with saved Claude responses
flake.nix         dev shell for the browser tests on NixOS
```

The browser downsizes photos (and converts HEIC) before uploading. The Anthropic API key only
lives on the server.

## Local development

```sh
python3 -m venv .venv && .venv/bin/pip install -r backend/requirements.txt
cp .env.example .env          # then put your key in .env (it's gitignored)
.venv/bin/python backend/dev_server.py
```

Open http://localhost:8000, or http://<this machine's LAN IP>:8000 on your phone. On NixOS, open
the port first with `sudo nixos-firewall-tool open tcp 8000`.

Get an API key at console.anthropic.com → API Keys. A dedicated workspace with a monthly spend
limit is a good idea.

## Tests

```sh
.venv/bin/pip install -r tests/requirements.txt
nix develop -c .venv/bin/pytest          # NixOS: the dev shell supplies the browsers
```

The tests never call the Anthropic API. They replay Claude's saved responses to redacted test
receipts in `tests/cases/`. To re-record those after changing the prompt or schema, run
`.venv/bin/python tests/regenerate.py`. See [tests/README.md](tests/README.md).

## Deploying (planned)

`web/` goes to S3 + CloudFront; `backend/scan.py` runs behind a Lambda function URL. Point
`web/config.js` at the Lambda URL.
