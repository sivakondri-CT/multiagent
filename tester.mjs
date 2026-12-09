import { execFile } from 'node:child_process';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Generated modules run on this machine, so only test code is allowed: these imports and no dynamic code.
const allowedModules = new Set(['playwright.sync_api', 'pytest', 're', 'time', 'datetime', 'json', 'typing', 'urllib.parse']);
// Bare built-in calls only: re.compile(...) or page.open(...) are methods, not the built-ins.
const forbiddenCalls = /(?<![.\w])(eval|exec|compile|open|getattr|setattr|delattr|globals|locals|vars|breakpoint|input)\s*\(/g;

// Returns why a module may not run; an empty list means it may.
export function runPolicy(code) {
  if (!code) return [];
  const problems = [];
  const modules = [...code.matchAll(/^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import\b|import[ \t]+([\w., \t]+))/gm)]
    .flatMap(match => match[1] ? [match[1]] : match[2].split(',').map(part => part.trim().split(/\s+as\s+/)[0]));
  const blocked = [...new Set(modules.filter(name => name && !allowedModules.has(name)))];
  if (blocked.length) problems.push('Imports ' + blocked.join(', ') + '.');
  const calls = [...new Set([...code.matchAll(forbiddenCalls)].map(match => match[1]))];
  if (calls.length) problems.push('Calls ' + calls.join('(), ') + '().');
  if (/__\w+__/.test(code)) problems.push('Uses double-underscore names.');
  return problems;
}

export const allowedImports = [...allowedModules].join(', ');

// Splits a module into its test functions: { name, body }.
function testFunctions(code) {
  const starts = [...code.matchAll(/^def[ \t]+(test_\w+)[ \t]*\(/gm)];
  return starts.map((match, index) => ({
    name: match[1], body: code.slice(match.index, starts[index + 1]?.index ?? code.length),
  }));
}

const assertions = code => (code.match(/\bexpect\s*\(/g) || []).length;
// expect() on a plain value, such as expect(page.title()), fails at run time.
const valueExpect = /\bexpect\(\s*(?:page\.(?:title\(\)|url\b|content\(\))|[\w.]+\.(?:inner_text|text_content|get_attribute|input_value|is_visible|is_enabled|count)\([^()]*\))/g;
// An exact clock or call-timer value, such as get_by_text("01:25"), is only on screen for one second.
// A measured value: a number, amount, time or speed, alone or with its unit. It changes between runs, so it cannot
// identify an element: "335.80", "4", "01:25", "12 ms", "289.99 Mbps", "$9.99", "50%".
const measured = /^[\s(]*[-+~≈]?\s*[$€£₹¥]?\s*\d[\d\s.,:/]*(?:\s*(?:%|ms|s|secs?|seconds?|mins?|minutes?|h|hrs?|hours?|[kmgt]?bps|[kmgt]?b\/s|[kmgt]i?b|fps|°[cf]?|x))?[\s)]*$/i;
// Where a module names an element by its text or expects a text: get_by_role(..., name=...), get_by_text(...),
// has_text=..., to_have_text(...) and the like.
const textUses = /(?:\bname\s*=\s*|\bhas_text\s*=\s*|\b(?:get_by_text|get_by_label|get_by_title|to_have_text|to_contain_text)\(\s*)(?:[rbuf]{0,2})(["'])((?:\\.|(?!\1).)*)\1/g;
// Text the module types itself, which it may look for afterwards.
const typedText = /\.(?:fill|type|press_sequentially)\(\s*(["'])((?:\\.|(?!\1).)*)\1/g;
// ARIA roles that are not HTML tags, so locator("progressbar") matches nothing.
const roleAsSelector = /\blocator\(\s*(["'])(progressbar|textbox|heading|checkbox|switch|menuitem|alert|region|toolbar|tab|listitem|combobox|radio|slider|tooltip|status|grid|gridcell)\1\s*\)/g;

// The first line of each try block that contains an expect(): an exception handler turns the check into a no-op.
function optionalChecks(code) {
  const lines = code.split('\n');
  const found = [];
  lines.forEach((line, index) => {
    const indent = /^([ \t]*)try\s*:\s*(?:#.*)?$/.exec(line)?.[1];
    if (indent == null) return;
    for (let next = index + 1; next < lines.length; next++) {
      const text = lines[next];
      if (!text.trim() || text.trim().startsWith('#')) continue;
      if (!text.startsWith(indent) || !/^[ \t]/.test(text.slice(indent.length))) break;
      if (/\bexpect\s*\(/.test(text)) {
        found.push(index + 1);
        break;
      }
    }
  });
  return found;
}

// Checks a module must pass before it runs. A repair may not remove assertions to make a test pass.
export function staticChecks(code, previous = null) {
  const tests = testFunctions(code);
  if (!tests.length) return ['The module defines no test_* functions.'];
  const problems = [];
  const empty = tests.filter(test => !assertions(test.body)).map(test => test.name);
  if (empty.length) problems.push('These tests assert nothing with expect(): ' + empty.join(', ') + '.');
  const bodies = new Map();
  for (const test of tests) {
    const steps = test.body.replace(/^def[^\n]*\n/, '').replace(/^\s*("{3}|'{3})[\s\S]*?\1/, '')
      .replace(/#[^\n]*/g, '').replace(/\s+/g, ' ').trim();
    if (bodies.has(steps)) problems.push(`${test.name} repeats the steps and checks of ${bodies.get(steps)}. Each test must check its own case.`);
    else bodies.set(steps, test.name);
  }
  const roleSelectors = [...new Set([...code.matchAll(roleAsSelector)].map(match => match[2]))];
  if (roleSelectors.length) {
    problems.push(`locator("${roleSelectors.join('"), locator("')}") looks for an HTML tag, not a role. Use get_by_role().`);
  }
  const values = [...new Set([...code.matchAll(valueExpect)].map(match => match[0].replace(/\s+/g, ' ') + ')'))];
  if (values.length) {
    problems.push(`${values.join(', ')}: expect() takes a page or a locator, not a value. Use expect(page).to_have_title(...), `
      + 'expect(page).to_have_url(...) or expect(locator).to_have_text(...).');
  }
  if (/\blocator\(\s*(["'])title\1\s*\)/.test(code)) {
    problems.push('locator("title") is the page\'s <title> element, which is never visible. Check the title with '
      + 'expect(page).to_have_title(...), using re.compile(...) for part of it.');
  }
  const guarded = optionalChecks(code);
  if (guarded.length) {
    problems.push(`Line${guarded.length === 1 ? '' : 's'} ${guarded.join(', ')} wrap${guarded.length === 1 ? 's' : ''} expect() in try/except, `
      + 'so the check can never fail. For a screen that may not appear, such as a waiting room, do not check it: wait for '
      + 'the control that comes after it, with a longer timeout.');
  }
  const typed = new Set([...code.matchAll(typedText)].map(match => match[2].trim()));
  const changing = [...new Set([...code.matchAll(textUses)].map(match => match[2].trim())
    .filter(value => measured.test(value) && !typed.has(value)))];
  if (changing.length) {
    problems.push(`These locators or checks use values that change between runs: "${changing.join('", "')}". A check is there `
      + 'to find the right element, not to compare its value. Identify the element by what stays the same: a stable CSS '
      + 'selector from browser_inspect_element (an id, test id or class), its role without the value, or the fixed label '
      + 'next to it, and check that it is visible.');
  }
  if (previous && assertions(code) < assertions(previous)) {
    problems.push(`The repair removed assertions (${assertions(previous)} before, ${assertions(code)} now). If an assertion is `
      + 'wrong, replace it with a correct check of the same thing, for example a pattern for a value that changes. Do not delete it.');
  }
  return problems;
}

const unquote = (value, quote) => value.replace(/\\(.)/g, (_, next) => next === quote || next === '\\' ? next : '\\' + next);
// A quoted Python string; group is the number of its quote group within the larger pattern.
const literal = (group = 1) => `(["'])((?:\\\\.|(?!\\${group}).)*)\\${group}`;
const normal = text => text.replace(/\s+/g, ' ').trim().toLowerCase();
// Models often type straight quotes and hyphens where a page has typographic ones; Playwright does not match those.
const plain = text => text.replace(/[‘’‚‛′]/g, "'").replace(/[“”„‟″]/g, '"').replace(/[‐‑‒–—―]/g, '-');
const typography = 'it uses straight quotes or hyphens where the page has typographic ones (’ “ ” –). Copy the page text exactly';

// Lists locators in the module that no agent observed in a browser snapshot. Playwright matches names as
// case-insensitive substrings unless exact=True, so this check does the same.
export function checkGrounding(code, evidence) {
  if (!evidence?.trim()) return [];
  const seen = normal(evidence);
  const roleNames = new Map();
  for (const [, role, name] of evidence.matchAll(/^\s*-\s+([a-z]+)\s+"((?:[^"\\]|\\.)*)"/gm)) {
    if (!roleNames.has(role)) roleNames.set(role, []);
    roleNames.get(role).push(normal(name.replace(/\\"/g, '"')));
  }
  const roles = new Set([...evidence.matchAll(/^\s*-\s+([a-z]+)\b/gm)].map(match => match[1]));
  const missing = [];
  for (const match of code.matchAll(new RegExp(String.raw`get_by_role\(\s*${literal()}([^)]*)\)`, 'g'))) {
    const role = unquote(match[2], match[1]);
    const nameMatch = new RegExp(String.raw`name\s*=\s*${literal()}`).exec(match[3]);
    const exact = /exact\s*=\s*True/.test(match[3]);
    if (!nameMatch) {
      if (!roles.has(role)) missing.push(`get_by_role("${role}")`);
      continue;
    }
    const name = normal(unquote(nameMatch[2], nameMatch[1]));
    const names = roleNames.get(role) || [];
    const found = (seenName, wanted) => exact ? seenName === wanted : seenName.includes(wanted);
    if (!names.some(seenName => found(seenName, name))) {
      const near = names.some(seenName => found(plain(seenName), plain(name)));
      missing.push(`get_by_role("${role}", name="${name}")` + (near ? `: ${typography}` : ''));
    }
  }
  for (const match of code.matchAll(new RegExp(String.raw`get_by_(text|label|placeholder|title)\(\s*${literal(2)}`, 'g'))) {
    const text = normal(unquote(match[3], match[2]));
    if (text && !seen.includes(text)) {
      missing.push(`get_by_${match[1]}("${text}")` + (plain(seen).includes(plain(text)) ? `: ${typography}` : ''));
    }
  }
  // A string title must match a whole title the agents saw; a pattern may match part of one.
  const titles = [...evidence.matchAll(/^- Page Title: (.*)$/gm)].map(match => match[1].trim());
  for (const match of code.matchAll(new RegExp(String.raw`to_have_title\(\s*${literal()}`, 'g'))) {
    const title = unquote(match[2], match[1]);
    if (!titles.length || titles.includes(title)) continue;
    const part = titles.find(seenTitle => seenTitle.includes(title));
    missing.push(`to_have_title("${title}")` + (part ? `: the page title is "${part}"; match part of it with re.compile(...)` : ''));
  }
  return [...new Set(missing)];
}

// The module line where a test failed, from the test's own frame in its pytest traceback.
export function failingLine(test, file = 'test_generated.py') {
  const name = test.name.replace(/\[.*\]$/, '');
  const frames = [...`${test.details}\n${test.message}`.matchAll(new RegExp(`${file.replace(/\./g, '\\.')}:(\\d+): in ${name}\\b`, 'g'))];
  return frames.length ? Number(frames.at(-1)[1]) : null;
}

// Statements in order, without comments, docstrings or blank lines, so only real steps are compared.
const statements = text => text.replace(/("{3}|'{3})[\s\S]*?\1/g, '').split('\n')
  .map(line => line.trim()).filter(line => line && !line.startsWith('#'));
// True when every step in kept still appears in body, in order. Steps may be added between them.
function keeps(kept, body) {
  let next = 0;
  for (const step of kept) {
    while (next < body.length && body[next] !== step) next++;
    if (next++ >= body.length) return step;
  }
  return null;
}

// A repair may add steps, but steps that already passed stay as they were: the lines before each failing line,
// and the whole of each passing test. Otherwise the Healer can rewrite what worked from a guess.
export function repairScope(before, after, results) {
  if (!before || !results?.length) return [];
  const lines = before.split('\n');
  const earlier = new Map(testFunctions(before).map(test => [test.name, test]));
  const repaired = new Map(testFunctions(after).map(test => [test.name, statements(test.body.replace(/^def[^\n]*\n/, ''))]));
  const problems = [];
  for (const result of results) {
    const name = result.name.replace(/\[.*\]$/, '');
    if (!earlier.has(name)) continue;
    const failed = ['failed', 'error'].includes(result.status);
    const line = failed ? failingLine(result) : null;
    if (failed && !line) continue;
    const body = earlier.get(name).body.replace(/^def[^\n]*\n/, '');
    // For a failed test, only the lines between its def and the failing line.
    const start = lines.findIndex(text => new RegExp(`^def[ \\t]+${name}[ \\t]*\\(`).test(text));
    const kept = statements(failed ? lines.slice(start + 1, line - 1).join('\n') : body);
    if (!repaired.has(name)) {
      problems.push(`The repair removed or renamed ${name}.`);
      continue;
    }
    const changed = keeps(kept, repaired.get(name));
    if (changed) {
      problems.push(failed
        ? `The repair changed a step of ${name} before line ${line}, where it failed: "${changed.slice(0, 120)}". Steps before the failing line passed; keep them and change the failing step and the ones after it.`
        : `The repair changed ${name}, which passed: "${changed.slice(0, 120)}". Keep passing tests as they are.`);
    }
  }
  return problems;
}

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = text => text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi,
  (whole, dec, hex, name) => dec ? String.fromCodePoint(+dec) : hex ? String.fromCodePoint(parseInt(hex, 16)) : entities[name] ?? whole);

// Reads pytest's junit XML into one result per test.
export function parseJunit(xml) {
  return [...(xml || '').matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(([, attributes, body = '']) => {
    const attribute = key => decode(new RegExp(`\\b${key}="([^"]*)"`).exec(attributes)?.[1] ?? '');
    const problem = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    const status = problem ? (problem[1] === 'error' ? 'error' : 'failed') : /<skipped\b/.test(body) ? 'skipped' : 'passed';
    return {
      name: attribute('name'), status, durationMs: Math.round(Number(attribute('time') || 0) * 1000),
      message: problem ? decode(/message="([^"]*)"/.exec(problem[2])?.[1] || '').slice(0, 1000) : '',
      details: problem ? decode(problem[3] || '').slice(-4000) : '',
    };
  });
}

const count = (value, fallback, min) => Number.isSafeInteger(Number(value)) && Number(value) >= min ? Number(value) : fallback;

export function testerConfig(root, env = process.env) {
  return {
    root,
    python: env.PLAYWRIGHT_PRO_PYTHON?.trim() || join(root, '.venv', 'bin', 'python'),
    // A meeting journey joins, waits for admission and stays in the call, so allow 10 minutes.
    timeoutMs: count(env.PLAYWRIGHT_PRO_TEST_TIMEOUT_MS, 600_000, 1),
    repairs: count(env.PLAYWRIGHT_PRO_REPAIR_ATTEMPTS, 3, 0),
    browsersPath: env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache', 'ms-playwright'),
  };
}

// The browser settings the agents and the verified pytest runs used, appended to the test file itself, so the
// file runs the same way anywhere with plain `pytest file.py`. Appended, so the module's line numbers stay the same.
export const settingsMarker = '# --- Playwright Multi Agents browser settings ---';
// Files saved before the app was renamed carry this marker.
const legacySettingsMarker = '# --- PlaywrightPRO browser settings ---';
export function withSettings(code, profile) {
  const settings = {
    viewport: profile.viewport, locale: profile.locale, permissions: profile.permissions, args: profile.args,
    actionTimeoutMs: profile.actionTimeoutMs, navigationTimeoutMs: profile.navigationTimeoutMs,
  };
  return `${code.trimEnd()}


${settingsMarker}
# The same browser setup the agents and the verified pytest runs used, so this file runs the same way anywhere.
import pytest
from playwright.sync_api import expect as playwright_multi_agents_expect

PLAYWRIGHT_MULTI_AGENTS_BROWSER = ${JSON.stringify(settings)}
playwright_multi_agents_expect.set_options(timeout=PLAYWRIGHT_MULTI_AGENTS_BROWSER["actionTimeoutMs"])


@pytest.fixture(scope="session")
def browser_context_args(browser_context_args):
    return {**browser_context_args, "viewport": PLAYWRIGHT_MULTI_AGENTS_BROWSER["viewport"],
            "locale": PLAYWRIGHT_MULTI_AGENTS_BROWSER["locale"], "permissions": PLAYWRIGHT_MULTI_AGENTS_BROWSER["permissions"]}


@pytest.fixture(scope="session")
def browser_type_launch_args(browser_type_launch_args):
    return {**browser_type_launch_args,
            "args": [*browser_type_launch_args.get("args", []), *PLAYWRIGHT_MULTI_AGENTS_BROWSER["args"]]}


@pytest.fixture(autouse=True)
def playwright_multi_agents_timeouts(page):
    page.set_default_timeout(PLAYWRIGHT_MULTI_AGENTS_BROWSER["actionTimeoutMs"])
    page.set_default_navigation_timeout(PLAYWRIGHT_MULTI_AGENTS_BROWSER["navigationTimeoutMs"])
    yield
`;
}
// The module without the appended settings.
export const withoutSettings = file => file.split(settingsMarker)[0].split(legacySettingsMarker)[0].trimEnd();

// Puts the server's conftest.py and the shared browser profile next to the module, and clears the last results.
export async function prepareRunFolder(directory, profile, config) {
  await copyFile(join(config.root, 'pytest', 'conftest.py'), join(directory, 'conftest.py'));
  await writeFile(join(directory, 'profile.json'), JSON.stringify(profile));
  await Promise.all(['failures', 'results.xml'].map(name => rm(join(directory, name), { recursive: true, force: true })));
}

// Runs pytest on one module in its run folder. Secrets and the caller's pytest settings stay out of its environment.
export function runTests(directory, file, config, signal) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG || 'C.UTF-8',
    PLAYWRIGHT_BROWSERS_PATH: config.browsersPath, PYTHONDONTWRITEBYTECODE: '1' };
  const args = ['-m', 'pytest', '-q', '--tb=short', '-p', 'no:cacheprovider', '--rootdir', directory,
    '--confcutdir', directory, '--browser', 'chromium',
    // pytest-playwright's own base_url fixture triggers this pytest 9 deprecation; it is not about the generated code.
    '-W', 'ignore::pytest.PytestRemovedIn10Warning', '--junitxml', join(directory, 'results.xml'), file];
  return new Promise(resolve => execFile(config.python, args,
    { cwd: directory, env, timeout: config.timeoutMs, maxBuffer: 8_000_000, signal }, async (error, stdout = '', stderr = '') => {
      if (error?.code === 'ENOENT') {
        return resolve({ passed: false, unavailable: true, output: '', tests: [],
          summary: `Python was not found at ${config.python}. Set PLAYWRIGHT_PRO_PYTHON to a Python with pytest-playwright.` });
      }
      const output = (stdout + (stderr.trim() ? '\n' + stderr : '')).trim();
      const missing = /No module named pytest/.test(output);
      const last = output.split('\n').filter(line => line.trim()).at(-1)?.replace(/^=+\s*|\s*=+$/g, '');
      const summary = signal?.aborted ? 'Cancelled.'
        : error?.killed ? `pytest did not finish within ${Math.round(config.timeoutMs / 1000)} s.`
        : missing ? 'pytest is not installed for ' + config.python + '.'
        : last || 'pytest returned no output.';
      const tests = parseJunit(await readFile(join(directory, 'results.xml'), 'utf8').catch(() => ''));
      resolve({ passed: !error, unavailable: missing, summary, output: output.slice(-12_000), tests });
    }));
}

const fileName = name => name.replace(/[^\w.-]/g, '_');

// What the Healer needs about each failed test: its error and the page at the moment it failed.
export async function failureReport(directory, result) {
  const failed = result.tests.filter(test => ['failed', 'error'].includes(test.status));
  if (!failed.length) return result.output || result.summary;
  const parts = [];
  for (const test of failed) {
    const evidence = await readFile(join(directory, 'failures', fileName(test.name) + '.json'), 'utf8')
      .then(JSON.parse).catch(() => null);
    test.hasScreenshot = Boolean(evidence);
    const line = failingLine(test);
    parts.push([`### ${test.name}`, `Error: ${(test.details || test.message).slice(-2500)}`,
      line ? `It failed at line ${line}. Every step before line ${line} ran and passed, so the snapshot below shows the page `
        + 'after those steps, not the page at the start of the test.' : '',
      evidence?.url ? `Page URL at failure: ${evidence.url}` : '',
      evidence?.snapshot ? 'Page accessibility snapshot at failure:\n' + evidence.snapshot.slice(0, 5000) : '',
    ].filter(Boolean).join('\n'));
  }
  const passed = result.tests.filter(test => test.status === 'passed').map(test => test.name);
  return [`Failing tests: ${failed.map(test => test.name).join(', ')}.`,
    passed.length ? `Passing tests (keep them unchanged): ${passed.join(', ')}.` : '', ...parts].filter(Boolean).join('\n\n');
}
