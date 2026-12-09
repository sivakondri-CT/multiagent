"""Play the first Rumble result for '8k animals' in fullscreen."""

import re
from urllib.parse import urlencode

from playwright.sync_api import Page, TimeoutError, sync_playwright


HOME_URL = "https://rumble.com/"
QUERY = "8k animals"
WATCH_MS = 120_000


def open_page(page: Page, url: str) -> None:
    response = page.goto(url, wait_until="domcontentloaded")
    if response and response.status >= 400:
        raise RuntimeError(f"Rumble returned HTTP {response.status} for {url}")


def play_first_result(page: Page) -> None:
    open_page(page, HOME_URL)
    open_page(page, f"{HOME_URL}search/video?{urlencode({'q': QUERY})}")
    first_video = page.locator("a.video-item--a:visible").first
    first_video.click()
    print(f"Opened first result: {page.url}", flush=True)

    video = page.locator("video:visible").first
    video.wait_for(timeout=30_000)
    if video.evaluate("(video) => video.paused"):
        play_button = page.get_by_role("button", name=re.compile(r"^play(?: video)?$", re.I))
        if play_button.first.is_visible():
            play_button.first.click()
        else:
            video.evaluate("(video) => video.play()")

    page.wait_for_function(
        "(video) => !video.paused && video.currentTime > 0",
        arg=video.element_handle(),
        timeout=60_000,
    )

    # Use the player's HTML fullscreen API so the video fills the display.
    video.evaluate("(video) => video.requestFullscreen()")
    page.wait_for_function("document.fullscreenElement !== null")
    print("Playing in fullscreen. Closing in 2 minutes.", flush=True)
    page.wait_for_timeout(WATCH_MS)


def main() -> None:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=False)
        try:
            page = browser.new_page(viewport=None, no_viewport=True)
            play_first_result(page)
        except (RuntimeError, TimeoutError) as error:
            raise SystemExit(f"Rumble playback failed: {error}") from error
        finally:
            browser.close()


if __name__ == "__main__":
    main()
