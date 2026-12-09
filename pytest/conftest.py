"""Copied next to each generated module by Playwright Multi Agents. Generated code never changes this file.

A failed test leaves evidence in failures/: a screenshot, the URL, the error and the page's accessibility snapshot,
which the Healer repairs from. The browser settings are appended to the test file itself, so it runs the same anywhere.
"""
import json
import re
from pathlib import Path

import pytest

HERE = Path(__file__).parent


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    report = outcome.get_result()
    page = item.funcargs.get("page")
    if report.when != "call" or not report.failed or page is None:
        return
    folder = HERE / "failures"
    folder.mkdir(exist_ok=True)
    name = re.sub(r"[^\w.-]", "_", item.name)
    evidence = {"test": item.name, "url": None, "error": report.longreprtext[-4000:], "snapshot": None}
    try:
        evidence["url"] = page.url
        page.screenshot(path=str(folder / f"{name}.png"))
        evidence["snapshot"] = page.locator("body").aria_snapshot(timeout=5000)[:12000]
    except Exception as error:  # The page may be closed or navigating; keep what was captured.
        evidence["capture_error"] = str(error)[:300]
    (folder / f"{name}.json").write_text(json.dumps(evidence))
