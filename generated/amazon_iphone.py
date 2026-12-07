"""Open the first filtered iPhone result on Amazon India."""

import re
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit

from playwright.sync_api import Error, Page, sync_playwright


HOME = "https://www.amazon.in/"
MAX_PRICE = 100_000


def open_page(page: Page, url: str) -> None:
    response = page.goto(url, wait_until="domcontentloaded")
    if response and (response.status >= 400 or response.status == 202):
        raise RuntimeError(f"Amazon returned HTTP {response.status} for {url}")


def select_filter(page: Page, label: re.Pattern[str]) -> None:
    sidebar = page.locator("#s-refinements, #refinements").first
    previous_url = page.url
    sidebar.get_by_text(label).filter(visible=True).first.click()
    page.wait_for_url(lambda url: url != previous_url, wait_until="domcontentloaded")


def open_first_iphone(page: Page) -> None:
    open_page(page, HOME)
    search = page.locator("#twotabsearchtextbox")
    search.fill("iphone")
    search.press("Enter")
    page.wait_for_url("**/s?**", wait_until="domcontentloaded")

    select_filter(page, re.compile(r"^Free\s+(?:Shipping|Delivery)(?:\s+by\s+Amazon)?$", re.I))
    select_filter(page, re.compile(r"^New$", re.I))

    # Amazon's price refinement uses paise. Preserve the other selected filters.
    results_url = urlsplit(page.url)
    params = dict(parse_qsl(results_url.query, keep_blank_values=True))
    refinements = [
        item for item in params.get("rh", "").split(",")
        if item and not item.startswith("p_36:")
    ]
    price_refinement = f"p_36:-{MAX_PRICE * 100}"
    params["rh"] = ",".join([*refinements, price_refinement])
    params.pop("high-price", None)
    params.pop("page", None)
    open_page(page, results_url._replace(query=urlencode(params), fragment="").geturl())

    active_params = dict(parse_qsl(urlsplit(page.url).query))
    active_refinements = active_params.get("rh", "").split(",")
    if not set([*refinements, price_refinement]).issubset(active_refinements):
        raise RuntimeError("Amazon dropped one or more refinements from the results URL")

    first_result = page.locator(
        '[data-component-type="s-search-result"][data-asin]:not([data-asin=""]):visible'
    ).first
    title_link = first_result.locator("a:has(h2), h2 a").first
    href = title_link.get_attribute("href")
    if not href:
        raise RuntimeError("The first result has no product link")
    open_page(page, urljoin(page.url, href))
    page.locator("#productTitle").wait_for(state="visible")


def main() -> None:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=False)
        try:
            page = browser.new_page()
            page.set_default_timeout(20_000)
            open_first_iphone(page)
            print(f"Opened: {page.url}", flush=True)
            print("Close the product tab to finish.", flush=True)
            page.wait_for_event("close", timeout=0)
        except (Error, RuntimeError) as error:
            raise SystemExit(f"Amazon search failed: {error}") from error
        finally:
            browser.close()


if __name__ == "__main__":
    main()
