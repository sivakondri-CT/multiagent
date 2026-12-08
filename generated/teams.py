import re
import time
from playwright.sync_api import Page, expect


def test_teams_meeting_guest_flow(page: Page):
    """Test guest join flow, mic toggle, camera toggle, and leave."""
    
    # Navigate to the Teams meeting URL
    page.goto("https://teams.microsoft.com/meet/486406540615254?p=yke8TK1R6sipFCFq7a")
    
    # Wait for the pre-join screen to load - the name input field
    expect(page.get_by_placeholder("Type your name")).to_be_visible(timeout=60_000)
    
    # Case 1: Guest Join Flow and Waiting Room Admission
    
    # Enter "Guest User" into the name field
    page.get_by_placeholder("Type your name").fill("Guest User")
    
    # The "Join now" button should become enabled
    expect(page.get_by_role("button", name="Join now")).to_be_enabled()
    
    # Click "Join now"
    page.get_by_role("button", name="Join now").click()
    
    # Wait for the waiting room to appear - the heading
    expect(page.get_by_role("heading", name="Hi, Guest User. Someone will let you in shortly.")).to_be_visible(timeout=90_000)
    
    # Wait for admission to the call - wait for the "Leave" button to appear
    expect(page.get_by_role("button", name="Leave")).to_be_visible(timeout=90_000)
    
    # Verify in-call controls are present
    expect(page.get_by_role("button", name="Mute mic")).to_be_visible()
    expect(page.get_by_role("button", name="Turn camera off")).to_be_visible()
    
    # Case 2: Mic Toggle
    
    # Click "Mute mic" button
    page.get_by_role("button", name="Mute mic").click()
    
    # The button should change to "Unmute mic" with tooltip
    expect(page.get_by_role("button", name="Unmute mic")).to_be_visible()
    expect(page.get_by_role("tooltip", name="Unmute mic (Ctrl+Shift+M)")).to_be_visible()
    
    # Click "Unmute mic" button
    page.get_by_role("button", name="Unmute mic").click()
    
    # The button should change back to "Mute mic"
    expect(page.get_by_role("button", name="Mute mic")).to_be_visible()
    expect(page.get_by_role("tooltip", name="Mute mic (Ctrl+Shift+M)")).to_be_visible()
    
    # Case 3: Camera Toggle
    
    # Click "Turn camera off" button
    page.get_by_role("button", name="Turn camera off").click()
    
    # The button should change to "Turn camera on" with tooltip
    expect(page.get_by_role("button", name="Turn camera on")).to_be_visible()
    expect(page.get_by_role("tooltip", name="Turn camera on (Ctrl+Shift+O)")).to_be_visible()
    
    # Leave the meeting
    page.get_by_role("button", name="Leave").click()
    
    # Wait for the post-meeting screen - "Rejoin" button should appear
    expect(page.get_by_role("button", name="Rejoin")).to_be_visible()
    
    # Verify the post-meeting heading
    expect(page.get_by_role("heading", name="Meetings are just one tool in our belt.")).to_be_visible()


# --- PlaywrightPRO browser settings ---
# The same browser setup the agents and the verified pytest runs used, so this file runs the same way anywhere.
import pytest
from playwright.sync_api import expect as playwright_pro_expect

PLAYWRIGHT_PRO_BROWSER = {"viewport":{"width":1280,"height":720},"locale":"en-US","permissions":["camera","microphone"],"args":["--use-fake-ui-for-media-stream","--use-fake-device-for-media-stream"],"actionTimeoutMs":10000,"navigationTimeoutMs":60000}
playwright_pro_expect.set_options(timeout=PLAYWRIGHT_PRO_BROWSER["actionTimeoutMs"])


@pytest.fixture(scope="session")
def browser_context_args(browser_context_args):
    return {**browser_context_args, "viewport": PLAYWRIGHT_PRO_BROWSER["viewport"],
            "locale": PLAYWRIGHT_PRO_BROWSER["locale"], "permissions": PLAYWRIGHT_PRO_BROWSER["permissions"]}


@pytest.fixture(scope="session")
def browser_type_launch_args(browser_type_launch_args):
    return {**browser_type_launch_args,
            "args": [*browser_type_launch_args.get("args", []), *PLAYWRIGHT_PRO_BROWSER["args"]]}


@pytest.fixture(autouse=True)
def playwright_pro_timeouts(page):
    page.set_default_timeout(PLAYWRIGHT_PRO_BROWSER["actionTimeoutMs"])
    page.set_default_navigation_timeout(PLAYWRIGHT_PRO_BROWSER["navigationTimeoutMs"])
    yield
