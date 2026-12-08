from playwright.sync_api import Page, expect


def test_cc_01_find_codechef_profile_link(page: Page) -> None:
    page.set_default_timeout(10_000)
    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(
        "https://gsmpraneeth.netlify.app/",
        wait_until="domcontentloaded",
        timeout=30_000,
    )

    page.get_by_role("button", name="Open navigation", exact=True).click()
    page.get_by_role("navigation", name="Mobile navigation", exact=True).get_by_role(
        "link", name="03 Contact", exact=True
    ).click()

    expect(page, "CC-01: Contact navigation reaches #contact").to_have_url(
        "https://gsmpraneeth.netlify.app/#contact"
    )

    codechef_link = page.get_by_role(
        "link", name="CodeChef Competitive programming.", exact=True
    )
    expect(
        codechef_link, "CC-01: Contact provides a visible CodeChef profile link"
    ).to_be_visible()
    expect(
        codechef_link, "CC-01: CodeChef link targets the observed profile"
    ).to_have_attribute("href", "https://www.codechef.com/users/gsmpraneeth")

    # External profile content was not inspected during origin-restricted QA.
    with page.expect_popup() as popup_info:
        codechef_link.click()

    profile_page = popup_info.value
    profile_page.set_default_timeout(10_000)
    profile_page.wait_for_load_state("domcontentloaded", timeout=30_000)

    expect(profile_page, "CC-01: CodeChef profile opens").to_have_url(
        "https://www.codechef.com/users/gsmpraneeth"
    )
    expect(
        profile_page.get_by_text("gsmpraneeth", exact=True),
        "CC-01: CodeChef profile displays gsmpraneeth under Name",
    ).to_be_visible()