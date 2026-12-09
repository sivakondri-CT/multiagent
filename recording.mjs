// The Playwright code that Playwright MCP records for each browser action, turned into Python, and the check that a
// test's steps are ones an agent actually performed. Locators are converted and compared with Playwright's own
// locator parser and generator, so this is the same translation Playwright's codegen uses.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
// Internal to playwright-core, pinned by package-lock.json: there is no public API for converting locators.
const core = dirname(require.resolve('playwright-core/package.json'));
const { locatorOrSelectorAsSelector } = require(join(core, 'lib/utils/isomorphic/locatorParser.js'));
const { asLocator } = require(join(core, 'lib/utils/isomorphic/locatorGenerators.js'));

const testIdAttribute = 'data-testid';
// Actions a test performs on an element. fill, type and press_sequentially all enter text, so they match each other.
const actions = new Map([['click', 'click'], ['dblclick', 'dblclick'], ['fill', 'input'], ['pressSequentially', 'input'],
  ['press_sequentially', 'input'], ['type', 'input'], ['press', 'press'], ['hover', 'hover'], ['check', 'check'],
  ['uncheck', 'uncheck'], ['selectOption', 'select'], ['select_option', 'select'], ['set_checked', 'check'], ['tap', 'click']]);
const python = { pressSequentially: 'press_sequentially', selectOption: 'select_option' };
// Assertions Playwright MCP records for its browser_verify_* tools, in Python.
const verifications = new Map([['toBeVisible', 'to_be_visible'], ['toHaveValue', 'to_have_value'],
  ['toBeChecked', 'to_be_checked'], ['not.toBeChecked', 'not_to_be_checked']]);

// Splits an expression into its top-level chain: page.get_by_role("a").first.click() -> page, get_by_role("a"), first, click().
// Strings and brackets are skipped, so dots and parentheses inside them do not split.
function chain(text, start = 0) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let part = start;
  let i = start;
  for (; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === '\\') i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && char === '.') {
      parts.push(text.slice(part, i));
      part = i + 1;
    } else if (depth === 0 && !/[\w$]/.test(char)) break;
  }
  parts.push(text.slice(part, i));
  return { parts: parts.map(item => item.trim()), end: i };
}

// The value of a JavaScript or Python string literal, or null.
function stringValue(literal) {
  const match = /^\s*(?:[rbu]{0,2})(["'`])([\s\S]*)\1\s*$/i.exec(literal || '');
  if (!match) return null;
  return match[2].replace(/\\(u[\da-f]{4}|x[\da-f]{2}|.)/gi, (_, escape) =>
    /^[ux]/i.test(escape) && escape.length > 1 ? String.fromCharCode(parseInt(escape.slice(1), 16))
      : ({ n: '\n', t: '\t', r: '\r' })[escape] ?? escape);
}
const firstArgument = call => {
  const inner = /^\w+\(([\s\S]*)\)$/.exec(call)?.[1] ?? '';
  const end = inner.search(/,(?=(?:[^"'\\]|\\.|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')*$)/);
  return stringValue(end < 0 ? inner : inner.slice(0, end));
};

// Python written with single quotes, as models often do, is rewritten with double quotes for Playwright's parser.
const doubleQuoted = text => text.replace(/(["'])((?:\\.|(?!\1).)*)\1/g, (whole, quote, body) =>
  quote === '"' ? whole : JSON.stringify(stringValue(whole)));
// Playwright's selector for a locator, or null when it cannot be read.
function parseLocator(language, locator) {
  try {
    return locatorOrSelectorAsSelector(language, language === 'python' ? doubleQuoted(locator) : locator, testIdAttribute) || null;
  } catch {
    return null;
  }
}
// One key per element: exact=True and the default case-insensitive match find the same element for the same name.
const sameElement = parsed => parsed?.replace(/"([is])(?=\]| >>|$)/g, '"') ?? null;
const selector = (language, locator) => sameElement(parseLocator(language, locator));
// A check is about an element on a screen, so .first or .nth() on the same locator checks the same thing.
const checkTarget = parsed => sameElement(parsed)?.replace(/ >> nth=-?\d+/g, '') ?? null;

// A line without its comment. A # inside a string, as in locator("#q"), is not a comment.
function withoutComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote) {
      if (char === '\\') i++;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '#') return line.slice(0, i);
  }
  return line;
}

const sameUrl = (a, b) => (a || '').replace(/\/$/, '') === (b || '').replace(/\/$/, '');
const stepKey = step => [step.kind, step.kind === 'goto' ? step.target?.replace(/\/$/, '') : step.target,
  (step.kind === 'expect' ? step.after : step.value) ?? ''].join('|');

// The steps recorded in one Playwright MCP result, as { kind, target, value, python }. A failed action is not recorded.
export function recordedSteps(text) {
  if (!text || /^### Error/m.test(text)) return [];
  const code = /### Ran Playwright code\n```js\n([\s\S]*?)\n```/.exec(text)?.[1];
  if (!code) return [];
  const steps = [];
  for (const line of code.split('\n').map(item => item.trim().replace(/^await\s+/, '').replace(/;$/, ''))) {
    if (line.startsWith('expect(')) {
      const { parts, end } = chain(line, 'expect('.length);
      const call = line.slice(end + 1).replace(/^\./, '');
      const matcher = /^((?:not\.)?\w+)\(/.exec(call)?.[1];
      const parsed = parts[0] === 'page' && parts.length > 1 && verifications.has(matcher)
        ? parseLocator('javascript', parts.slice(1).join('.')) : null;
      if (!parsed) continue;
      const value = matcher === 'toHaveValue' ? firstArgument(call) : null;
      steps.push({ kind: 'expect', target: checkTarget(parsed),
        python: `expect(page.${asLocator('python', parsed)}).${verifications.get(matcher)}(${value == null ? '' : JSON.stringify(value)})` });
      continue;
    }
    const { parts } = chain(line);
    if (parts[0] !== 'page' || parts.length < 2) continue;
    if (/^goto\(/.test(parts[1])) {
      const url = firstArgument(parts[1]);
      if (url) steps.push({ kind: 'goto', target: url, python: `page.goto(${JSON.stringify(url)})` });
      continue;
    }
    if (parts[1] === 'keyboard') {
      const method = /^(\w+)\(/.exec(parts[2] || '')?.[1];
      const value = firstArgument(parts[2] || '');
      if (['press', 'type'].includes(method) && value != null) {
        steps.push({ kind: 'keyboard.' + method, target: value, python: `page.keyboard.${method}(${JSON.stringify(value)})` });
      }
      continue;
    }
    const last = parts.at(-1);
    const method = /^(\w+)\(/.exec(last)?.[1];
    // browser_wait_for records a wait for text to appear: the same check as text being visible.
    if (method === 'waitFor' && /state:\s*['"]visible/.test(last)) {
      const parsed = parseLocator('javascript', parts.slice(1, -1).join('.'));
      if (parsed) steps.push({ kind: 'expect', target: checkTarget(parsed), python: `expect(page.${asLocator('python', parsed)}).to_be_visible()` });
      continue;
    }
    if (!actions.has(method)) continue;
    const parsed = parseLocator('javascript', parts.slice(1, -1).join('.'));
    if (!parsed) continue;
    const value = firstArgument(last);
    const args = value == null ? '' : JSON.stringify(value);
    steps.push({ kind: actions.get(method), target: sameElement(parsed), value: actions.get(method) === 'press' ? value : undefined,
      python: `page.${asLocator('python', parsed)}.${python[method] ?? method}(${args})` });
  }
  return steps;
}

// Adds recorded steps to a run's list, once each. A check is stored with the step it followed, from cursor, which
// carries the last step across one agent's browser results.
export function addSteps(list, steps, cursor = {}) {
  for (let step of steps) {
    if (step.kind === 'expect') step = { ...step, after: cursor.last?.key ?? null, afterPython: cursor.last?.python ?? null };
    else cursor.last = { key: stepKey(step), python: step.python };
    if (!list.some(known => stepKey(known) === stepKey(step))) list.push(step);
  }
  return list;
}

// Replaces the JavaScript Playwright MCP recorded with the same steps in Python, for the model to copy.
export function pythonRecording(text) {
  if (!text?.includes('### Ran Playwright code')) return text;
  const steps = recordedSteps(text);
  return text.replace(/### Ran Playwright code\n```js\n[\s\S]*?\n```\n?/, steps.length
    ? '### Ran Playwright code (Python)\n```python\n' + steps.map(step => step.python).join('\n') + '\n```\n' : '');
}

// A module as logical lines: comments and docstrings removed, and a statement split over lines joined into one.
function logicalLines(code) {
  const source = code.replace(/("{3}|'{3})[\s\S]*?\1/g, text => text.replace(/[^\n]/g, ''));
  const lines = [];
  let open = null;
  source.split('\n').forEach((raw, index) => {
    const text = withoutComment(raw);
    if (open) open.text += ' ' + text.trim();
    else open = { text, line: index + 1 };
    let depth = 0;
    let quote = null;
    for (let i = 0; i < open.text.length; i++) {
      const char = open.text[i];
      if (quote) {
        if (char === '\\') i++;
        else if (char === quote) quote = null;
      } else if (char === '"' || char === "'") quote = char;
      else if ('([{'.includes(char)) depth++;
      else if (')]}'.includes(char)) depth--;
    }
    if (depth <= 0) {
      lines.push(open);
      open = null;
    }
  });
  if (open) lines.push(open);
  return lines;
}

// What a Python test does, in order: { type: 'test' } at each function, { type: 'action', step, text, line } for each
// browser step, and { type: 'check', target, text, line } for each expect() on an element (target is null when the
// check cannot be read, uses a pattern, or checks that something is absent).
function testEvents(code) {
  const events = [];
  const variables = new Map();
  // Module-level string constants, so page.goto(URL) is read as the URL it names.
  const constants = new Map([...code.matchAll(/^(\w+)\s*=\s*((["'])(?:\\.|(?!\3).)*\3)\s*$/gm)]
    .map(match => [match[1], stringValue(match[2])]));
  const argument = call => firstArgument(call) ?? constants.get(/^\w+\(\s*(\w+)\s*\)$/.exec(call)?.[1]) ?? null;
  const locatorPath = (name, rest) => [...(name === 'page' ? [] : variables.get(name) ?? []), ...rest];
  for (const { text: statement, line } of logicalLines(code)) {
    if (/^\s*def\s+\w+/.test(statement)) {
      events.push({ type: 'test', line });
      continue;
    }
    const assigned = /^\s*(\w+)\s*=\s*(?=\w)/.exec(statement);
    for (const match of statement.matchAll(/\bexpect\s*\(/g)) {
      const { parts, end } = chain(statement, match.index + match[0].length);
      const call = statement.slice(end + 1).replace(/^\s*\.\s*/, '');
      const matcher = /^(\w+)\s*\(/.exec(call)?.[1] ?? '';
      const name = parts[0];
      const path = name === 'page' || variables.has(name) ? locatorPath(name, parts.slice(1)) : [];
      const positive = !/^not_|^to_be_hidden$|^to_have_count$/.test(matcher);
      const parsed = path.length && positive ? parseLocator('python', path.join('.')) : null;
      const target = parsed && !/=\/|=\s*\//.test(parsed) ? checkTarget(parsed) : null;
      events.push({ type: 'check', target, text: statement.slice(match.index, chain(statement, match.index).end).trim(), line });
    }
    for (const match of statement.matchAll(/\b(page|\w+)\./g)) {
      const name = match[1];
      if (name !== 'page' && !variables.has(name)) continue;
      if (match.index > 0 && /[\w.]/.test(statement[match.index - 1])) continue;
      const { parts, end } = chain(statement, match.index);
      const text = statement.slice(match.index, end).trim();
      const rest = parts.slice(1);
      if (name === 'page' && /^goto\(/.test(rest[0] || '')) {
        events.push({ type: 'action', step: { kind: 'goto', target: argument(rest[0]) }, text, line });
        continue;
      }
      if (name === 'page' && rest[0] === 'keyboard') {
        const method = /^(\w+)\(/.exec(rest[1] || '')?.[1];
        if (['press', 'type'].includes(method)) {
          events.push({ type: 'action', step: { kind: 'keyboard.' + method, target: firstArgument(rest[1]) }, text, line });
        }
        continue;
      }
      const method = /^(\w+)\(/.exec(rest.at(-1) || '')?.[1];
      const path = locatorPath(name, actions.has(method) ? rest.slice(0, -1) : rest);
      if (!actions.has(method)) {
        // name = page.get_by_role(...) keeps the locator for later lines such as name.click().
        if (assigned && match.index === assigned[0].length && path.length && !/^(?:wait_for|expect|goto|title|url)/.test(path[0])) {
          variables.set(assigned[1], path);
        }
        continue;
      }
      if (!path.length || /^(?:keyboard|mouse)$/.test(path[0])) continue;
      const kind = actions.get(method);
      events.push({ type: 'action', line, text, step: { kind, target: selector('python', path.join('.')),
        value: kind === 'press' ? firstArgument(rest.at(-1)) : undefined } });
    }
  }
  return events;
}

// The steps in a Python test that no agent performed in the browser. Assertions, waits and the start URL are not steps.
export function unrecordedSteps(code, recorded, startUrl) {
  if (!code || !recorded?.length) return [];
  const known = new Set(recorded.map(stepKey));
  const missing = testEvents(code).filter(event => event.type === 'action')
    .filter(({ step }) => !(step.kind === 'goto' && sameUrl(step.target, startUrl)))
    .filter(({ step }) => !step.target || !known.has(stepKey(step)))
    .map(event => event.text);
  return [...new Set(missing)];
}

// What a check is about: its accessible name or text, or its role when it has no name. get_by_label("Name") and
// get_by_role("textbox", name="Name") check the same thing on a screen, so they match.
function checkKeys(target) {
  const last = (target || '').split(' >> ').at(-1);
  const name = /(?:\[name=|^internal:(?:text|label)=|^internal:attr=\[(?:placeholder|title|alt)=)"((?:\\.|[^"\\])*)"/.exec(last)?.[1];
  const role = /^internal:role=([\w-]+)/.exec(last)?.[1];
  return [name != null && 'name:' + name.toLowerCase(), role && 'role:' + role, target].filter(Boolean);
}
const checkKey = target => checkKeys(target)[0];

// The expect() checks in a Python test that no agent confirmed in the browser right after the step the test makes
// them after: a check made on another screen, or never made, is a guess. Returns { line, text, after, seenAfter }.
// Checks at the start of a test or after a page.goto() match a check made after any navigation.
export function uncheckedAssertions(code, recorded) {
  if (!code || !recorded?.length) return [];
  const checks = recorded.filter(step => step.kind === 'expect');
  const problems = [];
  let last = null;
  for (const event of testEvents(code)) {
    if (event.type === 'test') last = null;
    else if (event.type === 'action') last = event;
    else if (event.target) {
      const wanted = checkKey(event.target);
      const same = checks.filter(check => checkKeys(check.target).includes(wanted));
      const confirmed = !last || last.step.kind === 'goto'
        ? same.some(check => !check.after || check.after.startsWith('goto|'))
        : same.some(check => check.after === stepKey(last.step));
      if (!confirmed) {
        problems.push({ line: event.line, text: event.text, after: last?.text ?? null,
          seenAfter: [...new Set(same.map(check => check.afterPython).filter(Boolean))] });
      }
    }
  }
  return problems;
}
