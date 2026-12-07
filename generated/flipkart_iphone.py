"""Open the first Flipkart iPhone result priced at or below ₹1,00,000."""

from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit

from playwright.sync_api import Error, Page, sync_playwright


HOME = "https://www.flipkart.com/"
MAX_PRICE = 100_000
PRODUCT_LINKS = 'a[href*="/p/"][href*="pid="]:visible'


def open_first_iphone(page: Page) -> None:
    page.goto(HOME, wait_until="domcontentloaded")
    search = page.locator('input[name="q"]:visible').first
    search.fill("iphone")
    search.press("Enter")
    page.wait_for_url("**/search?**", wait_until="domcontentloaded")

    print("Free Shipping and New condition filters were unavailable on the tested Flipkart results.", flush=True)
    search_url = urlsplit(page.url)
    params = [
        (key, value) for key, value in parse_qsl(search_url.query)
        if not (key == "p[]" and value.startswith("facets.price_range."))
    ]
    params.extend([
        ("p[]", "facets.price_range.from=Min"),
        ("p[]", f"facets.price_range.to={MAX_PRICE}"),
    ])
    page.goto(search_url._replace(query=urlencode(params)).geturl(), wait_until="domcontentloaded")

    results = page.locator(PRODUCT_LINKS)
    results.first.wait_for()
    for result in results.all():
        price = result.locator(".hZ3P6w").first
        if not price.is_visible():
            continue
        amount = int(price.inner_text().strip().removeprefix("₹").replace(",", ""))
        href = result.get_attribute("href")
        if href and amount <= MAX_PRICE:
            page.goto(urljoin(page.url, href), wait_until="domcontentloaded")
            page.locator("h1").first.wait_for()
            print(f"Opened result listed at ₹{amount:,}: {page.url}", flush=True)
            return

    raise RuntimeError(f"No result on the first page had a visible price at or below ₹{MAX_PRICE:,}")


def main() -> None:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=False)
        try:
            page = browser.new_page()
            page.set_default_timeout(20_000)
            open_first_iphone(page)
            print("Close the product tab to finish.", flush=True)
            page.wait_for_event("close", timeout=0)
        except (Error, RuntimeError, ValueError) as error:
            raise SystemExit(f"Flipkart search failed: {error}") from error
        finally:
            browser.close()


if __name__ == "__main__":
    main()
