// The Playwright code Playwright MCP records for each action becomes the test's steps; other steps are guesses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addSteps, pythonRecording, recordedSteps, uncheckedAssertions, unrecordedSteps } from '../recording.mjs';

const fence = '```';
const result = (...lines) => `### Ran Playwright code\n${fence}js\n${lines.join('\n')}\n${fence}\n### Page\n- Page URL: https://teams.microsoft.com/x`;
const meeting = 'https://teams.microsoft.com/meet/1?p=x';

test('recorded JavaScript becomes the same steps in Python', () => {
  const steps = recordedSteps(result(
    `await page.goto('${meeting}');`,
    "await page.getByRole('textbox', { name: 'Type your name' }).fill('Guest QA Tester');",
    "await page.getByRole('button', { name: 'Join now' }).click();",
    "await page.locator('#q').press('Enter');",
    '// Press Control+Shift+M',
    "await page.keyboard.press('Control+Shift+M');",
    'await page.getByText("L’usage").first().waitFor({ state: \'visible\' });',
    'await new Promise(f => setTimeout(f, 3 * 1000));',
  ));
  assert.deepEqual(steps.map(step => step.python), [
    `page.goto("${meeting}")`,
    'page.get_by_role("textbox", name="Type your name").fill("Guest QA Tester")',
    'page.get_by_role("button", name="Join now").click()',
    'page.locator("#q").press("Enter")',
    'page.keyboard.press("Control+Shift+M")',
    // A wait for text to appear confirms that the text is visible.
    'expect(page.get_by_text("L’usage").first).to_be_visible()',
  ]);
  // The model is shown the Python, not the JavaScript.
  const shown = pythonRecording(result("await page.getByRole('button', { name: 'Join now' }).click();"));
  assert.match(shown, /### Ran Playwright code \(Python\)\n```python\npage.get_by_role\("button", name="Join now"\).click\(\)\n```/);
  assert.doesNotMatch(shown, /getByRole/);
  // A failed action is not a step that worked.
  assert.deepEqual(recordedSteps('### Error\nError: Ref e59 not found\n' + result("await page.getByRole('button', { name: 'X' }).click();")), []);
  // Each step is kept once.
  const list = addSteps([], steps);
  assert.equal(addSteps(list, steps).length, steps.length);
});

test('a test may only use steps an agent performed', () => {
  const steps = recordedSteps(result(
    `await page.goto('${meeting}');`,
    "await page.getByRole('textbox', { name: 'Type your name' }).fill('Guest QA Tester');",
    "await page.getByRole('button', { name: 'Join now' }).click();",
    "await page.getByRole('button', { name: 'More' }).click();",
    "await page.locator('#q').press('Enter');",
  ));
  const code = [
    'from playwright.sync_api import Page, expect',
    `URL = "${meeting}"`,
    '',
    'def test_join(page: Page):',
    '    page.goto(URL)',
    "    page.get_by_role('textbox', name='Type your name').fill(\"Another Name\")  # any text may be typed",
    '    join = page.get_by_role("button", name="Join now", exact=True)',
    '    expect(join).to_be_enabled()',
    '    join.click()',
    '    page.locator("#q").press("Enter")',
    '    expect(page.get_by_role("button", name="Leave")).to_be_visible(timeout=90_000)',
    '    page.wait_for_timeout(130_000)',
    '    page.get_by_role("button", name="More actions").click()',
    '    page.locator("#q").press("Escape")',
    '    page.keyboard.press("Control+Shift+M")',
    '    page.get_by_role("button", name="Leave").click()',
    '    page.goto("https://teams.microsoft.com/elsewhere")',
  ].join('\n');
  assert.deepEqual(unrecordedSteps(code, steps, meeting), [
    'page.get_by_role("button", name="More actions").click()',
    'page.locator("#q").press("Escape")',
    'page.keyboard.press("Control+Shift+M")',
    'page.get_by_role("button", name="Leave").click()',
    'page.goto("https://teams.microsoft.com/elsewhere")',
  ]);
  // Without any recording there is nothing to check against.
  assert.deepEqual(unrecordedSteps(code, [], meeting), []);
});

test('checks confirmed with the verify tools are recorded after the step they followed', () => {
  const list = [];
  const cursor = {};
  for (const line of [
    `await page.goto('${meeting}');`,
    "await expect(page.getByRole('heading', { name: 'Meeting with candela technologies' })).toBeVisible();",
    "await page.getByRole('textbox', { name: 'Type your name' }).fill('Guest');",
    "await expect(page.getByRole('textbox', { name: 'Type your name' })).toHaveValue('Guest');",
    "await page.getByRole('button', { name: 'Join now' }).click();",
    'await page.getByText("Leave").first().waitFor({ state: \'visible\' });',
    "await expect(page.getByRole('button', { name: 'Leave' })).toBeVisible();",
    "await expect(page.getByRole('checkbox', { name: 'Remember' })).not.toBeChecked();",
  ]) addSteps(list, recordedSteps(result(line)), cursor);
  const checks = list.filter(step => step.kind === 'expect');
  assert.deepEqual(checks.map(check => [check.python, check.afterPython]), [
    ['expect(page.get_by_role("heading", name="Meeting with candela technologies")).to_be_visible()', `page.goto("${meeting}")`],
    ['expect(page.get_by_role("textbox", name="Type your name")).to_have_value("Guest")', 'page.get_by_role("textbox", name="Type your name").fill("Guest")'],
    ['expect(page.get_by_text("Leave").first).to_be_visible()', 'page.get_by_role("button", name="Join now").click()'],
    ['expect(page.get_by_role("button", name="Leave")).to_be_visible()', 'page.get_by_role("button", name="Join now").click()'],
    ['expect(page.get_by_role("checkbox", name="Remember")).not_to_be_checked()', 'page.get_by_role("button", name="Join now").click()'],
  ]);
  // The model sees the check in Python, like a step.
  assert.match(pythonRecording(result("await expect(page.getByText('FN-1042')).toBeVisible();")),
    /```python\nexpect\(page\.get_by_text\("FN-1042"\)\)\.to_be_visible\(\)\n```/);
  // The same check after another step is kept as well: it confirms the element on that screen too.
  addSteps(list, recordedSteps(result("await page.getByRole('button', { name: 'Mute mic' }).click();")), cursor);
  addSteps(list, recordedSteps(result("await expect(page.getByRole('button', { name: 'Leave' })).toBeVisible();")), cursor);
  assert.equal(list.filter(step => step.python.includes('name="Leave"')).length, 2);

  const code = `import re
from playwright.sync_api import Page, expect

URL = "${meeting}"


def test_join(page: Page):
    page.goto(URL)
    expect(page.get_by_role("heading", name="Meeting with candela technologies")).to_be_visible(timeout=60_000)
    name = page.get_by_role("textbox", name="Type your name")
    name.fill("Guest")
    expect(name).to_have_value("Guest")
    expect(page.get_by_label("Type your name")).to_have_value("Guest")
    page.get_by_role("button", name="Join now").click()
    expect(
        page.get_by_role("button", name="Leave")
    ).to_be_visible(timeout=90_000)
    expect(page.get_by_role("heading", name="Meeting with candela technologies")).to_be_visible()
    try:
        expect(page.get_by_text("Someone will let you in shortly")).to_be_visible()
    except AssertionError:
        pass
    expect(page.get_by_text(re.compile(r"\\d{2}:\\d{2}"))).to_be_visible()
    expect(page.get_by_role("button", name="Turn camera on")).not_to_be_visible()
    expect(page).to_have_title(re.compile("Meeting"))
    page.get_by_role("button", name="Mute mic").click()
    expect(page.get_by_role("button", name="Leave")).to_be_visible()
`;
  const problems = uncheckedAssertions(code, list);
  assert.deepEqual(problems.map(problem => [problem.line, problem.text, problem.after, problem.seenAfter]), [
    // Seen only on the pre-join screen, so it is not there after joining.
    [18, 'expect(page.get_by_role("heading", name="Meeting with candela technologies")).to_be_visible()',
      'page.get_by_role("button", name="Join now").click()', [`page.goto("${meeting}")`]],
    [20, 'expect(page.get_by_text("Someone will let you in shortly")).to_be_visible()',
      'page.get_by_role("button", name="Join now").click()', []],
  ]);
  // The heading check after goto, a check through a variable, the label alias, the multi-line Leave check, patterns,
  // absent elements and page checks are all accepted. Nothing recorded yet means nothing to compare with.
  assert.deepEqual(uncheckedAssertions(code, []), []);
});
