import re
import time
from datetime import datetime
import json
import typing
import urllib.parse
import pytest
from playwright.sync_api import Page, expect


def test_case1_prejoin_screen(page: Page):
    """
    Case 1: Pre-join screen (launcher)
    Navigated to Zoom meeting URL → Pre-join screen loaded with name field and audio/video controls
    """
    # Navigate to the Zoom meeting URL
    page.goto("https://app.zoom.us/wc/4536153497/join?pwd=reP2NbbaYdara13fzrLjUrPR4FEdjH.1")
    
    # Wait for the pre-join screen to load
    page.wait_for_load_state("domcontentloaded")
    time.sleep(3)
    
    # Assert that the page title is correct
    expect(page).to_have_title(re.compile(r".*Zoom meeting on web.*", re.IGNORECASE))
    
    # Assert that the "Your Name" textbox is present
    expect(page.get_by_role("textbox", name="Your Name")).to_be_visible()
    
    # Assert that the "Join" button is present
    expect(page.get_by_role("button", name="Join")).to_be_visible()
    
    # Assert that the "Mute" button is present
    expect(page.get_by_role("button", name="Mute")).to_be_visible()
    
    # Assert that the "Start Video" button is present
    expect(page.get_by_role("button", name="Start Video")).to_be_visible()
    
    # Assert that the "More audio controls" button is present
    expect(page.get_by_role("button", name="More audio controls")).to_be_visible()
    
    # Assert that the "More video controls" button is present
    expect(page.get_by_role("button", name="More video controls")).to_be_visible()
    
    # Assert that the "Remember my name for future meetings" checkbox is present
    expect(page.get_by_role("checkbox", name="Remember my name for future meetings")).to_be_visible()


def test_case2_waiting_room_admission(page: Page):
    """
    Case 2: Waiting room admission
    Clicked "Join" → Placed in waiting room with message "Host has joined. We've let them know you're here."
    """
    # Navigate to the Zoom meeting URL
    page.goto("https://app.zoom.us/wc/4536153497/join?pwd=reP2NbbaYdara13fzrLjUrPR4FEdjH.1")
    
    # Wait for the pre-join screen to load
    page.wait_for_load_state("domcontentloaded")
    time.sleep(3)
    
    # Fill in the name field first (required for Join to work)
    page.get_by_role("textbox", name="Your Name").fill("TestUser")
    
    # Click the "Join" button
    page.get_by_role("button", name="Join").click()
    
    # Wait for the waiting room to appear
    time.sleep(5)
    
    # Assert that the "Exit" button is present
    expect(page.get_by_role("button", name="Exit")).to_be_visible()
    
    # Assert that the waiting room message is present
    # The message "Host has joined. We've let them know you're here." should be visible
    expect(page.get_by_text("Host has joined. We've let them know you're here.")).to_be_visible()
    
    # Assert that the "Send Report" button is present
    expect(page.get_by_role("button", name="Send Report")).to_be_visible()
    
    # Assert that the "Report Abuse" button is present
    expect(page.get_by_role("button", name="Report Abuse")).to_be_visible()