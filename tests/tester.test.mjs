import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failingLine, repairScope, runPolicy, testerConfig, withSettings, withoutSettings } from '../tester.mjs';

test('only test code may run', () => {
  assert.deepEqual(runPolicy('import re\nimport pytest\nfrom playwright.sync_api import Page, expect\n'), []);
  assert.deepEqual(runPolicy('import os, re\n'), ['Imports os.']);
  assert.deepEqual(runPolicy('from subprocess import run\n'), ['Imports subprocess.']);
  assert.deepEqual(runPolicy('from . import helpers\n'), ['Imports ..']);
  assert.deepEqual(runPolicy('x = eval("1")\n'), ['Calls eval().']);
  assert.deepEqual(runPolicy('page.__class__\n'), ['Uses double-underscore names.']);
  assert.deepEqual(runPolicy('expect(page.get_by_text("open the menu")).to_be_visible()\n'), []);
  assert.deepEqual(runPolicy('expect(page).to_have_title(re.compile(r".*Zoom.*", re.IGNORECASE))\n'), []);
  assert.deepEqual(runPolicy('f = compile("x", "", "exec")\n'), ['Calls compile().']);
});

test('tester settings have safe defaults and accept overrides', () => {
  const defaults = testerConfig('/app', {});
  assert.equal(defaults.python, '/app/.venv/bin/python');
  assert.equal(defaults.repairs, 3);
  assert.equal(testerConfig('/app', { PLAYWRIGHT_PRO_REPAIR_ATTEMPTS: '0' }).repairs, 0);
  assert.equal(testerConfig('/app', { PLAYWRIGHT_PRO_REPAIR_ATTEMPTS: '-1' }).repairs, 3);
});

import { checkGrounding, parseJunit, staticChecks } from '../tester.mjs';

const snapshot = `- generic [ref=e1]:
  - heading "Field Notes Library" [level=1] [ref=e2]
  - searchbox "Search catalog" [ref=e3]
  - button "Search" [ref=e4]
  - link "Aurora Borealis Field Guide" [ref=e5] [cursor=pointer]:
    - /url: /items/aurora
  - paragraph [ref=e6]: Catalog number FN-1042`;

test('only locators an agent saw in a snapshot are accepted', () => {
  const observed = `page.get_by_role("searchbox", name="Search catalog").fill("aurora")
page.get_by_role("button", name="Search").click()
page.get_by_role("link", name="aurora borealis").click()
expect(page.get_by_role("heading", level=1)).to_be_visible()
expect(page.get_by_text("FN-1042")).to_be_visible()`;
  assert.deepEqual(checkGrounding(observed, snapshot), []);
  const guessed = `page.get_by_role("button", name="Continue without audio or video").click()
page.get_by_role("button", name="Searc", exact=True).click()
page.get_by_label("Your Name").fill("QA")
page.get_by_role("dialog").click()`;
  assert.deepEqual(checkGrounding(guessed, snapshot), ['get_by_role("button", name="continue without audio or video")',
    'get_by_role("button", name="searc")', 'get_by_role("dialog")', 'get_by_label("your name")']);
  assert.deepEqual(checkGrounding(guessed, ''), [], 'without evidence the check does not block');
  // The page has a typographic apostrophe; the model typed a straight one. Playwright would not match it either.
  const french = '- paragraph [ref=e10]: L’usage de ce domaine est réservé.';
  assert.match(checkGrounding('expect(page.get_by_text("L\'usage de ce domaine")).to_be_visible()', french)[0],
    /straight quotes or hyphens where the page has typographic ones/);
  assert.deepEqual(checkGrounding('expect(page.get_by_text("L’usage de ce domaine")).to_be_visible()', french), []);
});

test('static checks reject empty tests and repairs that remove assertions', () => {
  const one = 'def test_a(page):\n    expect(page).to_have_title("A")\n    expect(page).to_have_url("u")\n';
  assert.deepEqual(staticChecks(one), []);
  assert.deepEqual(staticChecks('x = 1\n'), ['The module defines no test_* functions.']);
  assert.match(staticChecks('def test_a(page):\n    page.goto("u")\n')[0], /assert nothing.*test_a/);
  const weaker = 'def test_a(page):\n    expect(page).to_have_title("A")\n';
  assert.match(staticChecks(weaker, one)[0], /removed assertions \(2 before, 1 now\)/);
  // A repair that turns a later case into a copy of an earlier one no longer checks that case.
  const copy = 'def test_a(page):\n    """A"""\n    expect(page).to_have_title("A")\n\n\ndef test_b(page):\n    """B"""\n    # same\n    expect(page).to_have_title("A")\n';
  assert.match(staticChecks(copy)[0], /test_b repeats the steps and checks of test_a/);
  const tag = 'def test_a(page):\n    expect(page.locator("progressbar")).to_be_visible()\n';
  assert.match(staticChecks(tag)[0], /locator\("progressbar"\) looks for an HTML tag/);
});

test('junit results become one row per test', () => {
  const xml = `<testsuites><testsuite><testcase classname="test_generated" name="test_ok[chromium]" time="1.25"/>
<testcase classname="test_generated" name="test_bad[chromium]" time="2"><failure message="AssertionError: Locator expected &quot;A&quot;">trace &lt;here&gt;</failure></testcase>
<testcase name="test_skip" time="0"><skipped message="no"/></testcase></testsuite></testsuites>`;
  assert.deepEqual(parseJunit(xml).map(({ name, status, durationMs }) => [name, status, durationMs]),
    [['test_ok[chromium]', 'passed', 1250], ['test_bad[chromium]', 'failed', 2000], ['test_skip', 'skipped', 0]]);
  assert.equal(parseJunit(xml)[1].message, 'AssertionError: Locator expected "A"');
  assert.equal(parseJunit(xml)[1].details, 'trace <here>');
});

test('a repair keeps the steps that passed before the failing line and the tests that passed', () => {
  const module = ['def test_join(page):', '    """Journey."""', '    page.goto("u")', '    # admitted',
    '    expect(page.get_by_role("button", name="Turn camera off")).to_be_visible()',
    '    page.wait_for_timeout(milliseconds=130000)', '    expect(page.get_by_role("button", name="Leave")).to_be_visible()',
    '', '', 'def test_other(page):', '    page.goto("u")', '    expect(page).to_have_url("u")', ''].join('\n');
  const results = [
    { name: 'test_join[chromium]', status: 'failed', message: '', details: 'test_generated.py:6: in test_join\n    page.wait_for_timeout(milliseconds=130000)\nE   TypeError' },
    { name: 'test_other[chromium]', status: 'passed', message: '', details: '' },
  ];
  assert.equal(failingLine(results[0]), 6);
  // Fixing the failing line, adding a wait before it and changing comments or docstrings is allowed.
  const fixed = module.replace('milliseconds=130000', '130_000').replace('# admitted', '# in the call\n    page.wait_for_timeout(1000)')
    .replace('"""Journey."""', '"""The whole journey."""');
  assert.deepEqual(repairScope(module, fixed, results), []);
  // Changing a step that passed, from a guess about the page, is not.
  assert.match(repairScope(module, fixed.replace('Turn camera off', 'Turn camera on'), results)[0],
    /changed a step of test_join before line 6, where it failed: "expect\(page.get_by_role\("button", name="Turn camera off"\)\)/);
  assert.match(repairScope(module, fixed.replace('to_have_url("u")', 'to_have_url("v")'), results)[0], /changed test_other, which passed/);
  assert.match(repairScope(module, fixed.replace('def test_other', 'def test_renamed'), results)[0], /removed or renamed test_other/);
  assert.deepEqual(repairScope(null, fixed, results), []);
});

test('the test file carries its browser settings after the module, and they come off again', () => {
  const module = 'from playwright.sync_api import Page, expect\n\n\ndef test_a(page):\n    expect(page).to_have_title("A")\n';
  const profile = { viewport: { width: 1280, height: 720 }, locale: 'en-US', permissions: ['camera'], args: ['--x'],
    ignoreDefaultArgs: [], actionTimeoutMs: 10_000, navigationTimeoutMs: 60_000 };
  const file = withSettings(module, profile);
  assert.ok(file.startsWith(module.trimEnd()), 'line numbers of the module do not move');
  assert.match(file, /def browser_context_args\(browser_context_args\)/);
  assert.match(file, /"permissions":\["camera"\]/);
  assert.equal(withoutSettings(file), module.trimEnd());
  assert.equal(withoutSettings(module), module.trimEnd());
  // Files saved before the rename keep the old marker.
  assert.equal(withoutSettings(module + '\n\n# --- PlaywrightPRO browser settings ---\nimport pytest\n'), module.trimEnd());
  assert.deepEqual(runPolicy(file), [], 'the settings use only allowed modules');
});

test('static checks reject expect() on values and exact clock times', () => {
  const value = 'def test_a(page):\n    expect(page.title()).to_contain("Meeting")\n';
  assert.match(staticChecks(value)[0], /expect\(page\.title\(\)\): expect\(\) takes a page or a locator/);
  const clock = 'def test_a(page):\n    expect(page.get_by_text("01:25")).to_be_visible()\n';
  assert.match(staticChecks(clock)[0], /values that change between runs: "01:25"/);
  const pattern = 'def test_a(page):\n    expect(page.get_by_text(re.compile(r"\\d{2}:\\d{2}"))).to_be_visible()\n';
  assert.deepEqual(staticChecks(pattern), []);
});

test('static checks reject the title element and checks that cannot fail', () => {
  const module = body => `from playwright.sync_api import Page, expect\n\n\ndef test_join(page: Page):\n${body}\n`;
  const [title] = staticChecks(module('    expect(page.locator("title")).to_contain_text("Meeting")'));
  assert.match(title, /locator\("title"\).*to_have_title/);
  const [guarded] = staticChecks(module(`    page.goto("https://example.com")
    try:
        # The waiting room may not appear.
        expect(page.get_by_text("Someone will let you in shortly")).to_be_visible(timeout=30_000)
    except:
        pass
    expect(page.get_by_role("button", name="Leave")).to_be_visible()`));
  assert.match(guarded, /^Line 6 wraps expect\(\) in try\/except/);
  // A try block without a check is not a hidden check.
  assert.deepEqual(staticChecks(module(`    try:
        page.get_by_role("button", name="Dismiss").click()
    except Exception:
        pass
    expect(page.get_by_role("button", name="Leave")).to_be_visible()`)), []);
});

test('a page title is checked against the titles the agents saw', () => {
  const evidence = '- Page Title: Meeting with candela technologies | Microsoft Teams\n- Page Title: Microsoft Teams';
  assert.deepEqual(checkGrounding(`expect(page).to_have_title("Microsoft Teams")
expect(page).to_have_title(re.compile("candela"))
expect(page).to_have_title("Meeting with candela technologies")`, evidence), [
    'to_have_title("Meeting with candela technologies"): the page title is "Meeting with candela technologies | Microsoft Teams"; match part of it with re.compile(...)',
  ]);
});

test('elements are found by what stays the same, not by values that change between runs', () => {
  const module = body => `from playwright.sync_api import Page, expect\n\n\ndef test_a(page: Page):\n${body}\n`;
  // The Ookla test asserted one run's download speed, upload and ping.
  const [problem] = staticChecks(module(`    expect(page.get_by_text("4")).to_be_visible()
    expect(page.get_by_role("heading", name="335.80")).to_be_visible()
    expect(page.locator(".upload-speed")).to_have_text("0.00")
    expect(page.get_by_text("289.99 Mbps")).to_be_visible()
    expect(page.get_by_role("cell", name="$9.99")).to_be_visible()`));
  assert.match(problem, /values that change between runs: "4", "335.80", "0.00", "289.99 Mbps", "\$9.99"/);
  assert.match(problem, /browser_inspect_element/);
  // Fixed text, text the test typed itself, structural locators and patterns are fine.
  assert.deepEqual(staticChecks(module(`    page.get_by_role("textbox", name="Zip").fill("12345")
    expect(page.get_by_text("12345")).to_be_visible()
    expect(page.get_by_text("FN-1042")).to_be_visible()
    expect(page.locator(".download-speed")).to_be_visible()
    expect(page.get_by_text("Download Mbps").locator("..").get_by_role("heading")).to_be_visible()
    expect(page.get_by_role("heading", name="Results for 2 items")).to_be_visible()`)), []);
});
