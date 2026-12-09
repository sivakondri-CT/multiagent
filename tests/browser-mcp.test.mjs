// browser_inspect_element gives agents the stable CSS of an element they can otherwise name only by its text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { inspectionText } from '../browser-mcp.mjs';
import { playwrightMcp } from '../browser.mjs';
import { startFixture } from '../fixtures/search-site.mjs';
import { recordedSteps } from '../recording.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const text = result => result.content.map(item => item.text).join('\n');

test('the answer lists the selectors and records a check only for one visible element', () => {
  const element = { tag: 'span', id: undefined, classes: ['result-data-value', 'download-speed'], attributes: {} };
  const info = { element, ancestors: [{ tag: 'div', classes: ['result-item'], attributes: { 'data-testid': 'download' } }],
    selectors: [{ selector: '.result-data-value', matches: 2 }, { selector: '.download-speed', matches: 1 }],
    best: '.download-speed', visible: true };
  const answer = inspectionText(info);
  assert.match(answer, /span\.result-data-value\.download-speed/);
  assert.match(answer, /- div\.result-item data-testid="download"/);
  assert.match(answer, /\.result-data-value matches 2 elements/);
  assert.deepEqual(recordedSteps(answer).map(step => step.python), ['expect(page.locator(".download-speed")).to_be_visible()']);
  assert.deepEqual(recordedSteps(inspectionText({ ...info, visible: false })), []);
  const none = inspectionText({ ...info, best: null });
  assert.match(none, /No stable CSS selector finds only this element/);
  assert.deepEqual(recordedSteps(none), []);
});

test('Playwright MCP gains browser_inspect_element, which finds stable CSS on the live page and closes cleanly', async () => {
  const fixture = await startFixture();
  const directory = await mkdtemp(join(tmpdir(), 'browser-mcp-'));
  const client = new Client({ name: 'test', version: '1.0.0' });
  try {
    const run = { origin: new URL(fixture.url).origin, url: fixture.url, directory };
    await client.connect(new StdioClientTransport({ ...playwrightMcp(run, { root }), cwd: directory, stderr: 'ignore' }));
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === 'browser_inspect_element'));
    assert.ok(tools.some(tool => tool.name === 'browser_navigate'), 'the other tools are passed through');
    const page = text(await client.callTool({ name: 'browser_navigate',
      arguments: { url: fixture.url + 'items/aurora-borealis-field-guide' } }, undefined, { timeout: 90_000 }));
    const ref = /- strong \[ref=(e\d+)\]: FN-1042/.exec(page)?.[1];
    assert.ok(ref, page);
    const answer = text(await client.callTool({ name: 'browser_inspect_element', arguments: { element: 'catalog number', ref } }));
    // The generated-looking class is left out; the stable one finds only this element.
    assert.match(answer, /strong\.catalog-number\.sc-x7f2k9q/);
    assert.doesNotMatch(answer, /- \.sc-x7f2k9q/);
    assert.deepEqual(recordedSteps(answer).map(step => step.python), ['expect(page.locator(".catalog-number")).to_be_visible()']);
    const missing = await client.callTool({ name: 'browser_inspect_element', arguments: { element: 'x', ref: 'e9999' } });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /not found/);
  } finally {
    await client.close();
    await fixture.close();
  }
  // The wrapper, Playwright MCP and the browser are all gone.
  let left = [];
  for (let wait = 0; wait < 50; wait++) {
    left = [];
    for (const pid of await readdir('/proc').catch(() => [])) {
      if (!/^\d+$/.test(pid)) continue;
      const command = (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).replaceAll('\0', ' ');
      if (command.includes(directory)) left.push(pid);
    }
    if (!left.length) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.deepEqual(left, [], 'processes were left running');
  await rm(directory, { recursive: true, force: true });
});
