"""Browser tests: the real app in emulated phones (WebKit as an iPhone, Chromium as an Android phone).

Each test uploads a case's redacted receipt through the app's file input; the app downsizes it and
posts it to the local test server, which replays the case's saved Claude response.
"""

import base64
import math
import re
from pathlib import Path

import pytest
from playwright.sync_api import expect

from support import scan_result

pytestmark = pytest.mark.ui


# ---------- helpers ----------

def center(locator):
    """Scroll `locator` to the middle of the screen. Retries, because the browser may still be
    finishing an earlier scroll (e.g. WebKit revealing the field focused after a scan)."""
    page = locator.page
    for _ in range(20):
        locator.evaluate("el => el.scrollIntoView({ block: 'center' })")
        page.wait_for_timeout(50)
        box, height = locator.bounding_box(), page.viewport_size["height"]
        if 80 <= box["y"] and box["y"] + box["height"] <= height - 100:
            return
    raise AssertionError(f"couldn't scroll {locator} into view")


def scan(page, case):
    page.goto("/")
    page.set_input_files("header .scan-input", [str(p) for p in case.images])
    expect(page.locator(".item")).to_have_count(len(case.expected["items"]), timeout=20_000)
    expect(page.locator("#scanning")).to_be_hidden()


def add_people(page, *names):
    page.fill("#personInput", ", ".join(names))
    page.press("#personInput", "Enter")
    expect(page.locator("#people .person-tag")).to_have_count(len(names))


def money(text):
    return float(re.sub(r"[^\d.\-]", "", text))


def swipe(page, target, dx, steps=12):
    """Drag horizontally across `target` (negative dx = left), starting at a point that's on
    screen and clear of the sticky header and the bottom bar."""
    box = target.bounding_box()
    viewport = page.viewport_size["height"]
    x = box["x"] + box["width"] * (0.75 if dx < 0 else 0.25)
    y = min(max(box["y"] + min(18, box["height"] / 2), 80), viewport - 100)
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + dx, y, steps=steps)
    page.mouse.up()


def wait_open(page, panel_id):
    panel = page.locator(f"#{panel_id}")
    expect(panel).to_be_visible()
    expect(panel).to_have_attribute("style", re.compile(r"translateX\(0px\)"))
    page.wait_for_timeout(300)  # let the slide finish
    return panel


def wait_closed(page, panel_id):
    expect(page.locator(f"#{panel_id}")).to_be_hidden(timeout=2_000)


def assert_mark_on_line(page, panel, row_box, box):
    """The outline sits level with the swiped row, around the line `box` on the receipt photo."""
    mark = panel.locator(".rmark")
    expect(mark).to_have_count(1)
    m, img = mark.bounding_box(), panel.locator("img").bounding_box()
    row_mid = row_box["y"] + row_box["height"] / 2
    assert abs((m["y"] + m["height"] / 2) - row_mid) < 4, "outline isn't level with the row"
    # Undo the outline's padding (3px top/bottom) and map back to the photo's 0-1000 coordinates.
    top = (m["y"] + 3 - img["y"]) / img["height"] * 1000
    bottom = (m["y"] + m["height"] - 3 - img["y"]) / img["height"] * 1000
    assert abs(top - box["y0"]) < 2 and abs(bottom - box["y1"]) < 2, (top, bottom, box)


def expected_owed(prices, shares, people, paid, decimals=2):
    """Independent implementation of the split: each person's share of each item, scaled by
    paid / items total, rounded to cents with largest-remainder so the parts add up to `paid`."""
    subs = dict.fromkeys(people, 0.0)
    for price, item_shares in zip(prices, shares):
        weight = sum(item_shares.values())
        for person, w in item_shares.items():
            subs[person] += price * w / weight
    ratio = paid / sum(prices)
    unit = 10 ** decimals
    exact = {p: subs[p] * ratio * unit for p in people}
    owed = {p: math.floor(v) for p, v in exact.items()}
    leftover = round(sum(exact.values())) - sum(owed.values())
    for p in sorted(people, key=lambda p: exact[p] - owed[p], reverse=True)[:leftover]:
        owed[p] += 1
    return {p: owed[p] / unit for p in people}


# ---------- scanning ----------

def test_scan_fills_items_and_bill(page, server, case):
    sent_before = len(server.client.requests)
    scan(page, case)
    exp = case.expected

    rows = page.locator(".item")
    for i, item in enumerate(exp["items"]):
        row = rows.nth(i)
        expect(row.locator(".item-name")).to_contain_text(item["name"], ignore_case=True)
        assert money(row.locator(".item-price").inner_text()) == pytest.approx(item["price"])

    card = page.locator("#checkCard")
    expect(card.locator('[data-key^="fee:"]')).to_have_count(len(exp.get("fees", [])))
    for fee, row in zip(exp.get("fees", []), card.locator('[data-key^="fee:"]').all()):
        expect(row).to_contain_text(fee["name_contains"], ignore_case=True)
        assert money(row.locator(".val").inner_text()) == pytest.approx(fee["amount"])
    assert money(card.locator('[data-key="subtotal"] .val').inner_text()) == pytest.approx(exp["subtotal"])
    assert money(card.locator('[data-key="total"] .val').inner_text()) == pytest.approx(exp["total"])
    expect(card.locator(".mismatch")).to_have_count(0)  # items + fees match the subtotal

    # Nothing entered yet, so the amount paid defaults to the receipt total.
    assert money(page.get_attribute("#paid", "placeholder")) == pytest.approx(exp["total"])
    if case.expected.get("merchant_contains"):
        expect(page.locator("#title")).to_contain_text(exp["merchant_contains"], ignore_case=True)

    # The app sent one downsized JPEG per photo.
    assert len(server.client.requests) == sent_before + 1
    req = server.client.requests[-1]
    images = [b for b in req["messages"][0]["content"] if b["type"] == "image"]
    assert len(images) == len(case.images) and all(b["source"]["media_type"] == "image/jpeg" for b in images)


def test_split_math(page, case):
    """Assign items (including an "All" item and an uneven 2:1 split), enter the amount paid, and
    check every person's amount against an independent calculation."""
    scan(page, case)
    people = ["Ann", "Ben", "Cat"]
    add_people(page, *people)
    items = case.expected["items"]
    prices = [it["price"] for it in items]
    shares = []
    rows = page.locator(".item")
    uneven = min(4, len(items) - 1)
    for i in range(len(items)):
        row = rows.nth(i)
        if i == 0:
            row.locator(".chip.all").click()
            shares.append(dict.fromkeys(people, 1))
        elif i == uneven:
            row.locator(".item-main").click()
            sheet = page.locator("#itemSheet")
            more = sheet.locator(".share-row").locator('button[aria-label="More"]')
            more.nth(0).click()
            more.nth(0).click()
            more.nth(1).click()
            sheet.locator("button.btn.primary").click()
            expect(sheet).not_to_be_visible()
            shares.append({"Ann": 2, "Ben": 1})
        else:
            person = people[i % 3]
            row.locator(".chip", has_text=person).click()
            shares.append({person: 1})
    expect(page.locator("#barStatus")).to_contain_text("All items assigned")

    paid = 301.17  # e.g. a bigger tip than the slip shows
    page.fill("#paid", f"{paid}")
    want = expected_owed(prices, shares, people, paid)
    got = {}
    for summary in page.locator("#owed summary").all():
        got[summary.locator(".who b").inner_text()] = money(summary.locator(".amt").inner_text())
    assert got == pytest.approx(want, abs=0.001)
    assert sum(got.values()) == pytest.approx(paid, abs=0.001)


def test_split_rest_evenly_from_bottom_bar(page, case):
    scan(page, case)
    expect(page.locator("#barSplit")).to_be_hidden()  # nobody to split with yet
    add_people(page, "Ann", "Ben")
    page.locator(".item").first.locator(".chip", has_text="Ann").click()
    page.click("#barSplit")
    expect(page.locator("#barStatus")).to_contain_text("All items assigned")
    expect(page.locator("#barSplit")).to_be_hidden()
    expect(page.locator(".item").first.locator(".chip.on")).to_have_count(1)  # already-assigned item untouched
    expect(page.locator(".item").nth(1).locator(".chip.all.on")).to_have_count(1)


# ---------- receipt panels ----------

def item_rows_to_check(case):
    n = len(case.expected["items"])
    return sorted({0, n // 2, n - 1})


def test_swipe_item_shows_its_receipt_line(page, case):
    scan(page, case)
    result = scan_result(case)
    for i in item_rows_to_check(case):
        row = page.locator(".item").nth(i)
        center(row)
        row_box = row.bounding_box()
        swipe(page, row, -220)
        panel = wait_open(page, "itemsPanel")
        assert_mark_on_line(page, panel, row_box, result["items"][i]["box"])
        expect(panel.locator(".rmark")).to_have_attribute(
            "aria-label", re.compile(re.escape(case.expected["items"][i]["name"]), re.I))
        swipe(page, panel, 220)  # swipe right to close
        wait_closed(page, "itemsPanel")


def bill_rows(case):
    rows = [("fee", i) for i in range(len(case.expected.get("fees", [])))]
    rows += [(key, None) for key in ("subtotal", "total") if case.expected.get(key) is not None]
    return rows


def test_swipe_bill_rows_show_their_receipt_lines(page, case):
    scan(page, case)
    result = scan_result(case)
    for kind, i in bill_rows(case):
        if kind == "fee":
            row, box, title = page.locator('#checkCard [data-key^="fee:"]').nth(i), result["fees"][i]["box"], "Edit fee"
        else:
            row, box = page.locator(f'#checkCard [data-key="{kind}"]'), result[f"{kind}_box"]
            title = f"Receipt {kind}"
        center(row)
        row_box = row.bounding_box()
        swipe(page, row, -220)
        panel = wait_open(page, "billPanel")
        assert_mark_on_line(page, panel, row_box, box)
        panel.locator(".rmark").click()  # tapping the outline opens that row's editor
        expect(page.locator("#itemSheet h3")).to_have_text(title)
        page.locator("#itemSheet button.btn.primary").click()
        panel.locator(".receipt-close").click()
        wait_closed(page, "billPanel")


@pytest.mark.parametrize("section, panel_id, close_label", [
    ("#itemsCount", "itemsPanel", "‹ Items"), ("#billAside", "billPanel", "‹ Bill")])
def test_receipt_buttons_show_plain_receipt(page, case, section, panel_id, close_label):
    scan(page, case)
    page.locator(f"{section} button", has_text="Receipt").click()
    panel = wait_open(page, panel_id)
    expect(panel.locator(".rmark")).to_have_count(0)
    expect(panel.locator(".receipt-close")).to_have_text(close_label)
    page.locator(f"{section} button", has_text="Receipt").click()
    wait_closed(page, panel_id)


def test_short_swipe_snaps_back(page, case):
    scan(page, case)
    swipe(page, page.locator(".item").first, -40)
    wait_closed(page, "itemsPanel")


# ---------- sheets and editing ----------

def test_tapping_an_item_opens_sheet_without_keyboard(page, case):
    scan(page, case)
    page.locator(".item .item-main").first.click()
    sheet = page.locator("#itemSheet")
    expect(sheet).to_be_visible()
    expect(sheet.locator(".crop")).to_be_visible()
    assert page.evaluate("document.activeElement.className") == "sheet-grip"  # no text field focused

    price = sheet.locator("input").nth(1)
    price.fill(str(case.expected["items"][0]["price"] + 1))
    expect(page.locator("#checkCard .mismatch")).to_contain_text("than the subtotal")
    price.fill(str(case.expected["items"][0]["price"]))
    expect(page.locator("#checkCard .mismatch")).to_have_count(0)


def test_add_item_opens_sheet_without_keyboard(page, case):
    scan(page, case)
    n = page.locator(".item").count()
    page.get_by_role("button", name="+ Add item").click()
    sheet = page.locator("#itemSheet")
    expect(sheet.locator("h3")).to_have_text("New item")
    assert page.evaluate("document.activeElement.className") == "sheet-grip"  # no keyboard until tapped
    sheet.locator("input").nth(0).fill("Dessert")
    sheet.locator("input").nth(1).fill("12")
    sheet.locator("button.btn.primary").click()
    expect(page.locator(".item")).to_have_count(n + 1)
    expect(page.locator(".item").last).to_contain_text("Dessert")


def test_swipe_down_dismisses_sheet(page, case):
    scan(page, case)
    page.locator(".item .item-main").first.click()
    expect(page.locator("#itemSheet")).to_be_visible()
    assert page.evaluate("document.documentElement.classList.contains('sheet-open')")  # page locked
    supported = page.evaluate("""async () => {
        try { new Touch({ identifier: 0, target: document.body }); } catch { return false; }
        const el = document.querySelector('#itemSheet h3'), r = el.getBoundingClientRect();
        const t = (y) => new Touch({ identifier: 1, target: el, clientX: r.left + 40, clientY: y });
        const fire = (type, y) => el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true,
            touches: type === 'touchend' ? [] : [t(y)], changedTouches: [t(y)] }));
        fire('touchstart', r.top);
        for (let i = 1; i <= 8; i++) { fire('touchmove', r.top + 25 * i); await new Promise(res => setTimeout(res, 16)); }
        fire('touchend', r.top + 200);
        return true;
    }""")
    if not supported:
        pytest.skip("this engine can't synthesize touch events")
    expect(page.locator("#itemSheet")).not_to_be_visible()
    assert not page.evaluate("document.documentElement.classList.contains('sheet-open')")


def test_move_fee_to_items_and_back(page, case):
    if not case.expected.get("fees"):
        pytest.skip("case has no fees")
    scan(page, case)
    n_items, n_fees = len(case.expected["items"]), len(case.expected["fees"])
    page.locator('#checkCard [data-key^="fee:"]').first.click()
    page.locator("#itemSheet .sheet-actions button", has_text="Move to items").click()
    expect(page.locator(".item")).to_have_count(n_items + 1)
    expect(page.locator('#checkCard [data-key^="fee:"]')).to_have_count(n_fees - 1)
    expect(page.locator("#checkCard .mismatch")).to_have_count(0)  # still adds up

    page.locator(".item .item-main").last.click()
    page.locator("#itemSheet .sheet-actions button", has_text="Move to fees").click()
    expect(page.locator(".item")).to_have_count(n_items)
    expect(page.locator('#checkCard [data-key^="fee:"]')).to_have_count(n_fees)


def test_edit_subtotal_and_add_fee(page, case):
    scan(page, case)
    page.locator('#checkCard [data-key="subtotal"]').click()
    page.locator("#itemSheet input").fill(str(case.expected["subtotal"] + 5))
    expect(page.locator("#checkCard .mismatch")).to_contain_text("than the subtotal")
    page.locator("#itemSheet button.btn.primary").click()

    page.locator("#addFee").click()
    sheet = page.locator("#itemSheet")
    expect(sheet.locator("h3")).to_have_text("New fee")
    assert page.evaluate("document.activeElement.className") == "sheet-grip"  # no keyboard until tapped
    sheet.locator("input").nth(0).fill("Kitchen appreciation")
    sheet.locator("input").nth(1).fill("5")
    sheet.locator("button.btn.primary").click()
    expect(page.locator("#checkCard")).to_contain_text("Kitchen appreciation")
    expect(page.locator("#checkCard .mismatch")).to_have_count(0)


# ---------- people, persistence, new receipt ----------

def test_rename_person(page, case):
    scan(page, case)
    add_people(page, "Jon")
    page.locator(".item").first.locator(".chip", has_text="Jon").click()
    page.locator("#people .pname", has_text="Jon").click()
    page.locator("#people .pname-input").fill("John")
    page.locator("#people .pname-input").press("Enter")
    expect(page.locator("#people .pname")).to_have_text(["John"])
    expect(page.locator(".item").first.locator(".chip.on")).to_contain_text("John")


def test_bill_survives_reload(page, case):
    scan(page, case)
    add_people(page, "Ann", "Ben")
    page.locator(".item").first.locator(".chip", has_text="Ann").click()
    page.reload()
    expect(page.locator(".item")).to_have_count(len(case.expected["items"]))
    expect(page.locator(".item").first.locator(".chip.on")).to_contain_text("Ann")
    swipe(page, page.locator(".item").first, -220)  # the photo was saved too
    wait_open(page, "itemsPanel")


def test_new_receipt_clears_everything(page, case):
    scan(page, case)
    add_people(page, "Ann")
    page.locator(".item").first.locator(".chip", has_text="Ann").click()
    page.click("#newBill")
    expect(page.locator(".item")).to_have_count(0)
    expect(page.locator("#people .person-tag")).to_have_count(0)
    expect(page.locator("#checkCard [data-key^='fee:']")).to_have_count(0)
    expect(page.locator("#itemsCount button")).to_have_count(0)
    assert page.evaluate("localStorage.getItem('split.images.v1')") in (None, "[]")
    expect(page.locator("#recent")).to_contain_text("Ann")  # still offered as a suggestion


# ---------- hosted scan endpoint ----------

# Stands in for Google's sign-in library (accounts.google.com/gsi/client): its button signs in
# straight away with a made-up ID token for friend@example.com.
FAKE_GIS = """
window.google = { accounts: { id: {
  initialize(cfg) { window.__gis = cfg; },
  renderButton(el) {
    const b = document.createElement("button");
    b.type = "button"; b.id = "fakeGoogle"; b.textContent = "Continue with Google";
    const enc = (o) => btoa(JSON.stringify(o)).replace(/=+$/, "");
    const exp = Math.floor(Date.now() / 1000) + 3600;
    b.onclick = () => window.__gis.callback({ credential:
      enc({ alg: "RS256" }) + "." + enc({ email: "friend@example.com", exp }) + ".sig" });
    el.append(b);
  },
  disableAutoSelect() { window.__signedOut = true; },
} } };
"""


def with_google_sign_in(page):
    page.route("**/config.js", lambda r: r.fulfill(content_type="text/javascript", body=(
        'window.SPLIT_CONFIG = { scanEndpoint: "api/scan", googleClientId: "test.apps.googleusercontent.com" };')))
    page.route("https://accounts.google.com/gsi/client", lambda r: r.fulfill(
        content_type="text/javascript", body=FAKE_GIS))


def test_google_sign_in_before_first_scan(page, case):
    with_google_sign_in(page)
    sent = []
    page.on("request", lambda r: sent.append(r.headers.get("authorization")) if r.url.endswith("/api/scan") else None)
    page.goto("/")
    files = [str(p) for p in case.images]

    # Dismissing the sign-in sheet cancels the scan.
    page.set_input_files("header .scan-input", files)
    sheet = page.locator("#signInSheet")
    expect(sheet).to_be_visible()
    sheet.get_by_role("button", name="Not now").click()
    expect(sheet).to_be_hidden()
    assert sent == []

    page.set_input_files("header .scan-input", files)
    sheet.locator("#fakeGoogle").click()
    expect(page.locator(".item")).to_have_count(len(case.expected["items"]), timeout=20_000)
    assert len(sent) == 1 and sent[0].startswith("Bearer ")

    # Remembered across reloads: no sign-in the second time.
    page.reload()
    with page.expect_response(lambda r: r.url.endswith("/api/scan"), timeout=20_000):
        page.set_input_files("header .scan-input", files)
    expect(sheet).to_be_hidden()
    assert sent[-1] == sent[0]

    page.locator("#settingsBtn").click()
    settings = page.locator("#settingsSheet")
    expect(settings).to_contain_text("Signed in as friend@example.com")
    settings.get_by_role("button", name="Sign out").click()
    expect(settings).not_to_contain_text("Signed in")
    settings.locator("button.btn.primary").click()
    page.set_input_files("header .scan-input", files)
    expect(sheet).to_be_visible()


def test_no_sign_in_without_a_client_id(page, case):
    scan(page, case)  # the dev config: scanning works without signing in
    expect(page.locator("#signInSheet")).to_be_hidden()


def test_large_photos_are_shrunk_to_fit_the_upload_limit(page, server, tmp_path):
    page.goto("/")
    # Six 3 MP photos of random noise (which barely compresses): several times 6 MB as uploaded.
    photos = page.evaluate("""async () => {
        const out = [];
        for (let i = 0; i < 6; i++) {
            const c = document.createElement("canvas"); c.width = 2000; c.height = 1500;
            const ctx = c.getContext("2d"), img = ctx.createImageData(2000, 1500);
            const px = new Uint32Array(img.data.buffer);
            for (let j = 0; j < px.length; j++) px[j] = (Math.random() * 0xffffffff) | 0xff000000;
            ctx.putImageData(img, 0, 0);
            const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.95));
            const buf = new Uint8Array(await blob.arrayBuffer());
            let s = ""; for (let k = 0; k < buf.length; k += 0x8000) s += String.fromCharCode(...buf.subarray(k, k + 0x8000));
            out.push(btoa(s));
        }
        return out;
    }""")
    before = len(server.client.requests)
    paths = []
    for i, b in enumerate(photos):
        paths.append(tmp_path / f"p{i}.jpg")
        paths[-1].write_bytes(base64.b64decode(b))
    with page.expect_response(lambda r: r.url.endswith("/api/scan"), timeout=60_000):
        page.set_input_files("header .scan-input", [str(p) for p in paths])
    assert len(server.client.requests) == before + 1
    files = server.client.requests[-1]["messages"][0]["content"]
    images = [b for b in files if b["type"] == "image"]
    assert len(images) == 6
    assert sum(len(b["source"]["data"]) for b in images) <= 5_500_000


def test_heic_photo_is_converted_on_device(page, case, server):
    """iPhone HEIC photos: browsers that can't decode them use the bundled converter
    (web/vendor/heic-to-*), which runs in a blob: worker under the site's CSP."""
    page.goto("/")
    heic = Path(__file__).parent / "fixtures" / "receipt.heic"
    before = len(server.client.requests)
    with page.expect_response(lambda r: r.url.endswith("/api/scan"), timeout=60_000):
        page.set_input_files("header .scan-input", [str(heic)])
    expect(page.locator(".item")).to_have_count(len(case.expected["items"]), timeout=20_000)
    assert len(server.client.requests) == before + 1
    images = [b for b in server.client.requests[-1]["messages"][0]["content"] if b["type"] == "image"]
    assert [b["source"]["media_type"] for b in images] == ["image/jpeg"]
    assert base64.b64decode(images[0]["source"]["data"])[:3] == b"\xff\xd8\xff"  # really a JPEG
