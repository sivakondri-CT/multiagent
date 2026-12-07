import re

from playwright.sync_api import Page, expect


def test_qa_01_open_free_collection(page: Page) -> None:
    page.goto("https://www.primevideo.com/")
    page.get_by_role("link", name="Free to me", exact=True).click()

    expect(page, "QA-01: Free collection opens").to_have_title(
        re.compile(
            r"MX Player on Prime Video \| Watch Movies, Web Series for Free"
        )
    )


def test_qa_02_open_free_title(page: Page) -> None:
    page.goto("https://www.primevideo.com/")
    page.get_by_role("link", name="Free to me", exact=True).click()
    page.get_by_role("link", name="Kiska Kasoor", exact=True).first.click()

    expect(
        page.get_by_role("heading", name="Kiska Kasoor", exact=True),
        "QA-02: Title details display Kiska Kasoor",
    ).to_be_visible()
    expect(
        page.get_by_text("Watch for free", exact=True).first,
        "QA-02: Free viewing option is displayed",
    ).to_be_visible()
    expect(
        page.get_by_role("button", name="Play Episode 1", exact=True),
        "QA-02: Episode play control is displayed",
    ).to_be_visible()