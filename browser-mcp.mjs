// Playwright MCP with one more tool, browser_inspect_element. The agents see only the accessibility tree, so without it
// they can name an element only by its role and text. For an element whose text changes between runs, such as a
// measured speed, they need its id, test id or classes. This tool runs one fixed function on the element, lists the
// CSS selectors that find only that element, and records a check with the best one, the way the verify tools do.
//
// Usage: node browser-mcp.mjs <playwright-mcp command> [its arguments...]. Every other tool is passed through.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The callers enforce their own time limits; this only stops the SDK's 60-second default from cutting a page load short.
const callTimeoutMs = 600_000;

export const inspectTool = {
  name: 'browser_inspect_element',
  title: 'Inspect element',
  description: 'Show the tag, id, test id, classes and attributes of an element and its parents, and the CSS selectors '
    + 'that find only this element. Records a visibility check with the most stable selector. Use it for elements whose '
    + 'text changes between runs, such as results, counts or times.',
  inputSchema: {
    type: 'object',
    properties: {
      element: { type: 'string', description: 'Human-readable element description' },
      ref: { type: 'string', description: 'Exact target element reference from the page snapshot' },
    },
    required: ['element', 'ref'],
    additionalProperties: false,
  },
};

// Runs in the page on the element. Class names and ids that look generated (hashes, long numbers) are left out,
// because they change between builds.
export const inspectElement = `(element) => {
  const stable = value => typeof value === 'string' && value.length > 0 && value.length <= 60 && !/^\\d/.test(value)
    && !/[:\\s]/.test(value) && !/\\d{4,}/.test(value) && !/^(?:css|sc|jsx|emotion|svelte|ng-tns|ember)-/i.test(value)
    && !value.split(/[-_]+/).some(token => token.length >= 5 && /\\d/.test(token) && /[a-z]/i.test(token));
  const testIds = ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-cy', 'data-tid'];
  const shown = [...testIds, 'name', 'type', 'role', 'aria-label', 'placeholder', 'title'];
  const quote = value => '"' + value.replace(/["\\\\]/g, '\\\\$&') + '"';
  const describe = node => ({ tag: node.tagName.toLowerCase(), id: node.id || undefined, classes: [...node.classList],
    attributes: Object.fromEntries(shown.filter(name => node.hasAttribute(name))
      .map(name => [name, node.getAttribute(name).slice(0, 80)])) });
  const candidates = node => {
    const tag = node.tagName.toLowerCase();
    const list = testIds.filter(name => stable(node.getAttribute(name))).map(name => '[' + name + '=' + quote(node.getAttribute(name)) + ']');
    if (stable(node.id)) list.push('#' + CSS.escape(node.id));
    const classes = [...node.classList].filter(stable).map(name => '.' + CSS.escape(name));
    list.push(...classes);
    if (classes.length > 1) list.push(tag + classes.join(''));
    if (stable(node.getAttribute('name'))) list.push(tag + '[name=' + quote(node.getAttribute('name')) + ']');
    return list;
  };
  const matches = selector => { try { return [...document.querySelectorAll(selector)]; } catch { return []; } };
  const only = (selector, node) => { const found = matches(selector); return found.length === 1 && found[0] === node; };
  const own = candidates(element);
  const ancestors = [];
  for (let node = element.parentElement; node && node !== document.body && ancestors.length < 4; node = node.parentElement) ancestors.push(node);
  let best = own.find(selector => only(selector, element)) || null;
  // Otherwise scope the element's own selector, or its tag, by the nearest parent that has a selector of its own.
  for (const ancestor of best ? [] : ancestors) {
    for (const scope of candidates(ancestor).filter(selector => only(selector, ancestor))) {
      best = [...own, element.tagName.toLowerCase()].map(inner => scope + ' ' + inner).find(selector => only(selector, element)) || null;
      if (best) break;
    }
    if (best) break;
  }
  return { element: describe(element), ancestors: ancestors.map(describe),
    selectors: own.map(selector => ({ selector, matches: matches(selector).length })), best,
    visible: element.checkVisibility ? element.checkVisibility() : true };
}`;

const textOf = result => (result.content ?? []).filter(item => item.type === 'text').map(item => item.text).join('\n');
const failure = text => ({ isError: true, content: [{ type: 'text', text: '### Error\n' + text }] });
const line = node => [node.tag + (node.id ? '#' + node.id : '') + node.classes.map(name => '.' + name).join(''),
  ...Object.entries(node.attributes).map(([name, value]) => `${name}=${JSON.stringify(value)}`)].join(' ');

// The tool's answer: what the element is, the selectors that find it, and the recorded check.
export function inspectionText(info) {
  const parts = ['### Element', line(info.element)];
  if (info.ancestors.length) parts.push('### Inside (nearest first)', ...info.ancestors.map(node => '- ' + line(node)));
  if (info.selectors.length) {
    parts.push('### CSS selectors', ...info.selectors.map(({ selector, matches }) =>
      `- ${selector} matches ${matches} element${matches === 1 ? '' : 's'}`));
  }
  if (!info.best) {
    parts.push('### Result', 'No stable CSS selector finds only this element. Identify it by its role and fixed name, or by the fixed label next to it.');
  } else if (!info.visible) {
    parts.push('### Result', `${info.best} finds only this element, but it is not visible, so no check was recorded.`);
  } else {
    const locator = "page.locator('" + info.best.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "')";
    parts.push('### Result', `${info.best} finds only this element.`, '### Ran Playwright code', '```js',
      `await expect(${locator}).toBeVisible();`, '```');
  }
  return parts.join('\n');
}

async function inspect(upstream, args, signal) {
  const result = await upstream.callTool({ name: 'browser_evaluate',
    arguments: { element: args.element || 'element', ref: args.ref, function: inspectElement } }, undefined, { timeout: callTimeoutMs, signal });
  const text = textOf(result);
  if (result.isError) return failure(text.replace(/^### Error\n/, ''));
  const json = /### Result\n([\s\S]*?)(?=\n### |$)/.exec(text)?.[1];
  try {
    return { content: [{ type: 'text', text: inspectionText(JSON.parse(json)) }] };
  } catch {
    return failure('The element could not be inspected.');
  }
}

async function main([command, ...args]) {
  if (!command) throw new Error('Usage: node browser-mcp.mjs <playwright-mcp command> [arguments...]');
  const upstream = new Client({ name: 'playwright-multi-agents', version: '1.0.0' });
  await upstream.connect(new StdioClientTransport({ command, args, cwd: process.cwd(), env: { ...process.env }, stderr: 'inherit' }));
  const server = new Server({ name: 'playwright-multi-agents-browser', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const { tools } = await upstream.listTools(request.params, { signal: extra.signal });
    return { tools: [...tools, inspectTool] };
  });
  server.setRequestHandler(CallToolRequestSchema, (request, extra) => request.params.name === inspectTool.name
    ? inspect(upstream, request.params.arguments ?? {}, extra.signal)
    : upstream.callTool(request.params, undefined, { timeout: callTimeoutMs, signal: extra.signal }));

  // Closing Playwright MCP closes its browser. The client ends stdin first, then sends SIGTERM.
  let closing = null;
  const shutdown = () => closing ??= upstream.close().catch(() => {}).finally(() => process.exit(0));
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  upstream.onclose = shutdown;
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}
