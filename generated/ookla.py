from playwright.sync_api import Page, expect


def test_qa_01_run_guest_speed_test(page: Page):
    # QA-01 — Run guest speed test.
    page.goto("https://www.speedtest.net/")
    expect(page.get_by_role("button", name="start speed test - connection type multi")).to_be_visible()

    page.get_by_role("button", name="start speed test - connection").click()
    expect(page.get_by_text("Download Mbps")).to_be_visible()
    expect(page.get_by_role("button", name="Change Server")).to_be_visible(timeout=60000)
    expect(page.get_by_text("Upload Mbps")).to_be_visible()
    expect(page.get_by_text("Ping ms")).to_be_visible()
    expect(page.get_by_role("img", name="Receiving Time")).to_be_visible()
    expect(page.get_by_role("img", name="Sending Time")).to_be_visible()
    expect(page.get_by_role("img", name="Idle Latency")).to_be_visible()


def test_qa_02_verify_reported_metrics(page: Page):
    # QA-02 — Independently run a test and inspect completed metrics.
    page.goto("https://www.speedtest.net/")
    expect(page.get_by_role("button", name="start speed test - connection type multi")).to_be_visible()

    page.get_by_role("button", name="start speed test - connection").click()
    expect(page.get_by_text("Download Mbps")).to_be_visible()
    expect(page.get_by_role("button", name="Change Server")).to_be_visible(timeout=60000)
    expect(page.get_by_text("Download Mbps")).to_be_visible()
    expect(page.get_by_text("Upload Mbps")).to_be_visible()
    expect(page.get_by_text("Ping ms")).to_be_visible()
    expect(page.get_by_role("img", name="Receiving Time")).to_be_visible()
    expect(page.get_by_role("img", name="Sending Time")).to_be_visible()
    expect(page.get_by_role("img", name="Idle Latency")).to_be_visible()

    # Metric values were inspected, but inspection recorded no unique stable
    # selectors or expect() lines; direct value assertions are omitted.


# --- Playwright Multi Agents browser settings ---
# The same browser setup the agents and the verified pytest runs used, so this file runs the same way anywhere.
import pytest
from playwright.sync_api import expect as playwright_multi_agents_expect

PLAYWRIGHT_MULTI_AGENTS_BROWSER = {"viewport":{"width":1280,"height":720},"locale":"en-US","permissions":[],"args":[],"actionTimeoutMs":30000,"navigationTimeoutMs":60000}
playwright_multi_agents_expect.set_options(timeout=PLAYWRIGHT_MULTI_AGENTS_BROWSER["actionTimeoutMs"])


@pytest.fixture(scope="session")
def browser_context_args(browser_context_args):
    return {**browser_context_args, "viewport": PLAYWRIGHT_MULTI_AGENTS_BROWSER["viewport"],
            "locale": PLAYWRIGHT_MULTI_AGENTS_BROWSER["locale"], "permissions": PLAYWRIGHT_MULTI_AGENTS_BROWSER["permissions"]}


@pytest.fixture(scope="session")
def browser_type_launch_args(browser_type_launch_args):
    return {**browser_type_launch_args,
            "args": [*browser_type_launch_args.get("args", []), *PLAYWRIGHT_MULTI_AGENTS_BROWSER["args"]]}


@pytest.fixture(autouse=True)
def playwright_multi_agents_timeouts(page):
    page.set_default_timeout(PLAYWRIGHT_MULTI_AGENTS_BROWSER["actionTimeoutMs"])
    page.set_default_navigation_timeout(PLAYWRIGHT_MULTI_AGENTS_BROWSER["navigationTimeoutMs"])
    yield
