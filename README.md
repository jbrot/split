# Split

A static, phone-first web app for going dutch on a receipt:

1. **Scan**: take a photo (or several, for a long receipt) or upload a PDF. Claude reads the line items.
2. **Assign**: tap people's chips on each item. Shared items split evenly. Open an item to give
   uneven shares (e.g. 2:1), fix a name or price, or split "3× IPA" into three rows.
3. **Check**: the app compares the items total with the receipt subtotal.
4. **Pay**: enter what you actually paid (tax, tip, fees, any currency). Each person's subtotal is
   scaled by `paid ÷ items total`, then rounded so the shares add up to exactly what was paid.

The current bill and recent names are saved in the browser, so reloading the page doesn't lose your work.

## Scanning / API key

Scanning calls the Claude API (`claude-opus-5-5`) directly from the browser. Open **Settings** (gear icon)
and paste an Anthropic API key. The key is stored only in that browser's localStorage and is only
sent to `api.anthropic.com`. You don't need a key to enter items by hand.

Because the key lives in the browser, only use this on your own devices. A dedicated key with a
spend limit (set in the Anthropic Console) is a good idea.

## Run locally

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

## Host on S3

It's plain static files, with no build step:

```sh
aws s3 sync . s3://YOUR-BUCKET --exclude ".*" --exclude "README.md"
```

Serve the bucket with static website hosting (index document `index.html`) or, better, through
CloudFront. Use HTTPS if you can: "Add to Home Screen", the share sheet and clipboard copy all need
a secure context.

On iPhone: open the site in Safari → Share → **Add to Home Screen** for a full-screen app.
