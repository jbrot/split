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
  vendor/         third-party code served from the site (heic-to, for HEIC photos)
backend/
  scan.py             receipt → JSON via Claude (shared by the dev server and the Lambda)
  dev_server.py       local server: serves web/ and POST /api/scan
  lambda_handler.py   production scan endpoint (Lambda function URL)
infra/            Terraform for AWS, the Lambda package build, and csp.txt (the site's
                  Content-Security-Policy)
deploy.sh         build + terraform apply + upload the site
tests/            pytest + Playwright; receipt cases with saved Claude responses
flake.nix         dev shells: browser tests on NixOS (default) and deploying (.#deploy)
```

The browser downsizes photos (and converts HEIC) before uploading. Locally the Anthropic API key
only lives in the dev server's `.env`; the deployed app has no API key at all (see below).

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

## Deploying

Everything runs in your AWS account:

- **Site:** `web/` in a private S3 bucket behind CloudFront, at `domain_name` (Route 53 + ACM).
- **Scanning:** `backend/lambda_handler.py` as a Lambda with a public function URL. The browser
  calls it directly, because CloudFront's origin timeout is shorter than a slow scan.
- **No Anthropic API key anywhere:** the Lambda signs in with
  [Workload Identity Federation](https://platform.claude.com/docs/en/manage-claude/wif-providers/aws).
  AWS STS gives the Lambda's IAM role a short-lived OIDC token, and Anthropic exchanges it for an
  access token under a federation rule that trusts that role.
- **Who can scan:** people on `allowed_emails`. The first time someone scans, the app asks them to
  sign in with Google (once per device); the Lambda checks Google's signature on the token and
  the email. Splitting by hand needs no sign-in.
- **Limits**, so nobody can run up a bill:
  - daily scan limits per person (default 15) and for everyone together (default 50, about 3¢ a
    scan), counted in DynamoDB;
  - reserved concurrency (default 3 scans at once), which also caps what a flood of junk
    requests can cost (they're rejected in milliseconds, before reaching Claude);
  - an optional AWS budget alert email (`budget_alert_email`);
  - the Anthropic workspace's monthly spend limit as the hard ceiling.

- **Browser hardening:** CloudFront sends a strict Content-Security-Policy (`infra/csp.txt`): the
  page may run only its own scripts and Google's sign-in library, and talk only to itself, the
  scan Lambda and Google sign-in. All other code it loads is served from the site itself. The dev
  and test servers send the same policy, and the tests fail if it blocks anything.
- **Pinned Lambda packages:** the Lambda is built from `backend/requirements-lambda.lock`, which
  records the exact version and SHA-256 of every package, dependencies included; the build fails
  on any mismatch. After changing a pin in `requirements-lambda.txt`, run
  `python3 infra/build_lambda.py --lock` and review the diff.

Running costs are effectively zero beyond Claude itself: Lambda and DynamoDB use stay inside AWS's
free tier, and S3 + CloudFront for a small static site is pennies a month.

### First time

1. `cp infra/prod.tfvars.example infra/prod.tfvars` and set `domain_name` and `route53_zone_id`.
2. **Anthropic:** `./deploy.sh --wif infra/prod.tfvars` turns on AWS outbound identity federation
   (an account setting) and prints what to enter in the Claude Console. Put the IDs the Console
   gives you in `prod.tfvars`. Give the workspace a monthly spend limit.
3. **Google:** in the [Google Cloud Console](https://console.cloud.google.com/), in any project:
   - *Google Auth Platform → Branding:* app name "Split"; *Audience:* External, then **Publish app**
     (only the basic email scope is used, so Google doesn't need to review it).
   - *Clients → Create client:* type **Web application**, authorized JavaScript origin
     `https://<domain_name>`. No redirect URI is needed.
   - Put the client ID in `google_client_id`, and the Google accounts allowed to scan in
     `allowed_emails`.
4. `./deploy.sh infra/prod.tfvars`

After that, the same command redeploys everything, including after changing `allowed_emails`. It
needs AWS credentials (for example `aws configure` or `AWS_PROFILE`), and runs itself in the
flake's `.#deploy` dev shell, which has Terraform, the AWS CLI and Python. Terraform state is
kept locally in `infra/` (gitignored).
