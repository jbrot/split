import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from support import AppServer, load_cases  # noqa: E402

CASES = load_cases()

# Browser engines and the phone each one emulates. WebKit is Safari's engine (iPhone);
# Chromium stands in for Android.
DEVICES = {"webkit": "iPhone 15", "chromium": "Pixel 7"}


def pytest_addoption(parser):
    parser.addoption("--engine", default="webkit,chromium",
                     help="comma-separated browser engines for the UI tests (webkit, chromium)")
    parser.addoption("--case", default="", help="comma-separated receipt cases to run (default: all)")


def pytest_generate_tests(metafunc):
    if "case" in metafunc.fixturenames:
        wanted = [c for c in metafunc.config.getoption("--case").split(",") if c]
        cases = [c for c in CASES if not wanted or c.name in wanted]
        metafunc.parametrize("case", cases, ids=str, scope="module")
    if "engine" in metafunc.fixturenames:
        engines = [e for e in metafunc.config.getoption("--engine").split(",") if e]
        metafunc.parametrize("engine", engines, scope="session")


@pytest.fixture(scope="session")
def playwright():
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        yield p


@pytest.fixture(scope="session")
def browser(playwright, engine):
    browser = getattr(playwright, engine).launch()
    yield browser
    browser.close()


@pytest.fixture(scope="module")
def server(case):
    """The app, with /api/scan replaying the case's saved Claude response."""
    with AppServer(case.response) as srv:
        yield srv


@pytest.fixture
def page(browser, playwright, engine, server):
    context = browser.new_context(**playwright.devices[DEVICES[engine]], base_url=server.url)
    page = context.new_page()
    # Tests are hermetic: anything not served by the local test server (Anthropic, CDNs, ...) fails.
    outside = []
    def only_local(route):
        if route.request.url.startswith((server.url, "blob:", "data:")):  # blob/data: in-page, no network
            return route.continue_()
        outside.append(route.request.url)
        return route.abort()
    context.route("**/*", only_local)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    # The test server sends the production Content-Security-Policy; anything it blocks fails the test.
    blocked = []
    context.expose_binding("__cspViolation", lambda _, v: blocked.append(v))
    context.add_init_script("""document.addEventListener("securitypolicyviolation",
        (e) => window.__cspViolation(`${e.effectiveDirective} blocked ${e.blockedURI || "inline"}`));""")
    page.on("console", lambda m: blocked.append(m.text) if "Content Security Policy" in m.text
            or "Content-Security-Policy" in m.text else None)
    page.on("dialog", lambda d: d.accept())  # confirm() prompts, e.g. "Start a new receipt?"
    yield page
    context.close()
    assert not errors, f"JavaScript errors: {errors}"
    assert not outside, f"requests outside the test server: {outside}"
    assert not blocked, f"blocked by the Content-Security-Policy: {blocked}"
