import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowedOrigins, meetingLobby, playwrightMcp, siteBlock, zoomWebClient } from '../browser.mjs';
import { startFixture } from '../fixtures/search-site.mjs';
import { checkToolCall, preflight, runLocalAgent, vllmConfig } from '../vllm.mjs';
import { startFakeVllm } from './fake-vllm.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const statuses = result => Object.fromEntries(result.checks.map(check => [check.id, check.status]));

test('configuration comes from environment variables', () => {
  assert.match(vllmConfig({}).error, /VLLM_BASE_URL/);
  assert.match(vllmConfig({ VLLM_BASE_URL: 'http://user:pw@host/v1' }).error, /without credentials/);
  assert.equal(vllmConfig({ VLLM_BASE_URL: 'http://10.0.0.5:8000' }).base, 'http://10.0.0.5:8000/v1');
  assert.equal(vllmConfig({ VLLM_BASE_URL: 'http://10.0.0.5:8000/v1/', VLLM_MODEL: ' m ' }).model, 'm');
});

test('preflight passes model discovery, completion, tool call, and tool result', async () => {
  const fake = await startFakeVllm({ model: 'qwen3.6-35b', mode: { key: 'secret', cached: true } });
  try {
    const result = await preflight({ ...vllmConfig({ VLLM_BASE_URL: fake.base, VLLM_API_KEY: 'secret' }) });
    assert.equal(result.ok, true, JSON.stringify(result.checks));
    assert.equal(result.model, fake.model, 'a single served model is discovered');
    assert.deepEqual(statuses(result), { models: 'passed', completion: 'passed', tool_call: 'passed', tool_result: 'passed' });
    assert.equal(result.maxModelLen, 32768);
    assert.ok(!('reportedTokens' in result));
    assert.deepEqual(fake.requests[0].chat_template_kwargs, { enable_thinking: false });
    assert.ok(fake.requests.slice(1).every(request => !request.chat_template_kwargs));
  } finally { await fake.close(); }
});

test('preflight shows the failed check and blocks when tool calling is not configured', async () => {
  const fake = await startFakeVllm({ mode: { noToolCalls: true } });
  try {
    const result = await preflight(vllmConfig({ VLLM_BASE_URL: fake.base }));
    assert.equal(result.ok, false);
    assert.deepEqual(statuses(result), { models: 'passed', completion: 'passed', tool_call: 'failed', tool_result: 'skipped' });
    assert.match(result.checks[2].detail, /--enable-auto-tool-choice/);
  } finally { await fake.close(); }
});

test('preflight skips discovery when unsupported and reports outages and wrong models', async () => {
  const fake = await startFakeVllm({ mode: { noModels: true } });
  try {
    const skipped = await preflight(vllmConfig({ VLLM_BASE_URL: fake.base, VLLM_MODEL: fake.model }));
    assert.equal(skipped.ok, true);
    assert.equal(statuses(skipped).models, 'skipped');
    const needsModel = await preflight(vllmConfig({ VLLM_BASE_URL: fake.base }));
    assert.equal(statuses(needsModel).models, 'failed');
  } finally { await fake.close(); }
  const other = await startFakeVllm();
  try {
    const wrong = await preflight(vllmConfig({ VLLM_BASE_URL: other.base, VLLM_MODEL: 'not-served' }));
    assert.match(wrong.checks[0].detail, /not served/);
  } finally { await other.close(); }
  const outage = await preflight(vllmConfig({ VLLM_BASE_URL: other.base }));
  assert.equal(outage.ok, false);
  assert.match(outage.checks[0].detail, /could not be reached/);
  const unset = await preflight(vllmConfig({}));
  assert.equal(statuses(unset).models, 'failed');
});

test('tool calls are validated against the schema and the target origin', () => {
  const schemas = new Map([
    ['browser_navigate', { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false }],
    ['browser_wait_for', { type: 'object', properties: { time: { type: 'number' } }, additionalProperties: false }],
    ['browser_snapshot', { type: 'object', properties: { filename: { type: 'string' } }, additionalProperties: false }],
  ]);
  const run = { origin: 'http://127.0.0.1:4180' };
  const call = (name, args) => ({ id: 'c', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });
  assert.deepEqual(checkToolCall(call('browser_navigate', { url: 'http://127.0.0.1:4180/x' }), schemas, run).args, { url: 'http://127.0.0.1:4180/x' });
  assert.match(checkToolCall(call('browser_navigate', '{"url": '), schemas, run).error, /not a JSON object/);
  assert.match(checkToolCall(call('browser_navigate', '[1]'), schemas, run).error, /not a JSON object/);
  assert.match(checkToolCall(call('browser_navigate', {}), schemas, run).error, /Missing required/);
  assert.match(checkToolCall(call('browser_navigate', { url: 5 }), schemas, run).error, /must be string/);
  // A snapshot saved to a file never reaches the model, so it comes back inline.
  assert.deepEqual(checkToolCall(call('browser_snapshot', { filename: '/snapshots/page.md' }), schemas, run).args, {});
  assert.match(checkToolCall(call('browser_navigate', { url: 'https://example.org/' }), schemas, run).error, /limited to/);
  assert.match(checkToolCall(call('browser_navigate', { url: 'http://127.0.0.1:4180/', extra: 1 }), schemas, run).error, /Unknown argument/);
  assert.match(checkToolCall(call('browser_wait_for', { time: 600 }), schemas, run).error, /at most/);
  assert.match(checkToolCall(call('browser_run_code', {}), schemas, run).error, /not available/);
});

test('meeting runs can load provider resources and navigate to their browser join hosts', () => {
  const schemas = new Map([['browser_navigate', { properties: { url: { type: 'string' } } }]]);
  const teams = { origin: 'https://teams.microsoft.com' };
  const zoom = { origin: 'https://us02web.zoom.us' };
  const navigation = (run, url) => checkToolCall({ function: { name: 'browser_navigate', arguments: { url } } }, schemas, run);
  assert.ok(allowedOrigins(teams).includes('https://teams.public.onecdn.static.microsoft'));
  assert.ok(allowedOrigins(zoom).includes('https://*.zoom.us'));
  assert.ok(allowedOrigins(zoom).includes('https://www.gstatic.com'), 'the web client can load its captcha check');
  assert.equal(zoomWebClient(new URL('https://us06web.zoom.us/j/4536153497?pwd=abc.1')).href,
    'https://app.zoom.us/wc/4536153497/join?pwd=abc.1');
  assert.equal(zoomWebClient(new URL('https://example.com/j/4536153497')).href, 'https://example.com/j/4536153497');
  assert.match(navigation(zoom, 'https://www.google.com/').error, /limited to/, 'captcha hosts load resources but are not navigable');
  assert.ok(!navigation(teams, 'https://teams.cloud.microsoft/').error);
  assert.ok(!navigation(zoom, 'https://app.zoom.us/wc').error);
  assert.match(navigation(teams, 'https://teams.public.onecdn.static.microsoft/').error, /limited to/);
  assert.match(navigation(zoom, 'https://app.zoom.us.example.org/wc').error, /limited to/);
  const joined = { origin: 'https://app.zoom.us', url: 'https://app.zoom.us/wc/4536153497/join?pwd=abc.1' };
  assert.match(navigation(joined, 'https://app.zoom.us/wc/4536153497/join').error, /Keep the meeting passcode/);
  assert.ok(!navigation(joined, 'https://app.zoom.us/wc/4536153497/join?pwd=abc.1').error);
  assert.match(siteBlock("- alert: Automated bots aren't allowed to join this meeting. If this was a mistake"), /automated bot/);
  assert.equal(siteBlock('- button "Join"'), null);
  assert.match(meetingLobby('- heading "Hi, Guest QA Tester. Someone will let you in shortly."'), /bypass the lobby/);
  assert.equal(meetingLobby('- button "Leave"'), null);
  assert.deepEqual(allowedOrigins({ origin: 'https://zoom.us.example.org' }), ['https://zoom.us.example.org']);
});

// Counts Playwright MCP and Playwright Chromium processes so tests can prove sessions close.
async function browserProcesses(directory) {
  const found = [];
  for (const pid of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const command = (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).replaceAll('\0', ' ');
    if (command.includes(directory)) found.push(pid);
  }
  return found;
}

async function agentRun(mode, model) {
  const fixture = await startFixture();
  const fake = await startFakeVllm({ mode, model });
  const directory = await mkdtemp(join(tmpdir(), 'playwrightpro-'));
  const previousTmp = process.env.TMPDIR;
  // Chromium puts its temporary profile here, letting us scope cleanup to this agent.
  process.env.TMPDIR = directory;
  const run = { url: fixture.url, origin: new URL(fixture.url).origin, directory };
  const observations = [];
  const stage = { startObservation(name, attributes, options) {
    const entry = { name, type: options.asType, attributes, updates: [], ended: false };
    observations.push(entry);
    return { update(values) { entry.updates.push(values); }, end() { entry.ended = true; } };
  } };
  const events = [];
  try {
    const result = await runLocalAgent({
      config: { ...vllmConfig({ VLLM_BASE_URL: fake.base, VLLM_MODEL: fake.model, VLLM_AGENT_TIMEOUT_MS: '90000' }) },
      run, stage, browser: true, system: 'test', launch: playwrightMcp(run, { root }),
      prompt: `Use Playwright MCP to open and explore ${JSON.stringify(fixture.url)}. Return "Verified cases" and "Blocked or unverified".`,
      onTool: (tool, status, info) => events.push({ tool, status, detail: info?.detail }),
    }).then(value => ({ value }), error => ({ error }));
    const preview = await stat(join(directory, 'preview.png')).catch(() => null);
    let leftover = await browserProcesses(directory);
    for (let wait = 0; wait < 30 && leftover.length; wait++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      leftover = await browserProcesses(directory);
    }
    assert.deepEqual(leftover, [], 'browser processes were left running: ' + leftover.join(', '));
    assert.ok(observations.every(entry => entry.ended), 'every observation was ended');
    const generations = observations.filter(entry => entry.type === 'generation');
    assert.ok(generations.every(entry => entry.name === 'call-local-model' && entry.attributes.model === fake.model));
    return { ...result, events, preview, requests: fake.requests.length, first: fake.requests[0],
      generations: generations.map(entry => entry.updates.at(-1)), generationStarts: generations.map(entry => entry.attributes),
      tools: observations.filter(entry => entry.type === 'tool') };
  } finally {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    await fake.close();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('the local runner drives Playwright MCP and captures usage from every response', async () => {
  const outcome = await agentRun({ cached: true });
  assert.ok(outcome.value?.includes('## Verified cases'), outcome.error?.message);
  assert.ok(outcome.events.some(event => event.tool === 'browser_click' && event.status === 'completed'));
  assert.ok(outcome.preview, 'the runner saves preview.png after page changes');
  assert.equal(outcome.generations.length, outcome.requests);
  assert.ok(outcome.generations.every(({ usageDetails }) =>
    usageDetails.input > 0 && usageDetails.input_cached_tokens > 0 && usageDetails.output > 0));
  // Each generation records the history it was sent and the message it returned.
  assert.ok(outcome.generationStarts.every(({ input }) => Array.isArray(input) && input[0].role === 'system'));
  assert.ok(outcome.generations.every(({ output }) => output?.role === 'assistant'));
  const click = outcome.tools.find(tool => tool.name === 'browser_click');
  assert.ok(click?.attributes.input?.ref && typeof click.updates.at(-1).output === 'string');
  assert.equal(click.updates.at(-1).metadata.outcome, 'completed');
});

test('Qwen can finish from its browser evidence after a truncated tool-enabled turn', async () => {
  const outcome = await agentRun({ truncateAfterTools: true }, 'qwen3.6-35b');
  assert.ok(outcome.value?.includes('## Verified cases'), outcome.error?.message);
  assert.equal(outcome.first.tool_choice.function.name, 'browser_navigate');
  assert.equal(outcome.generations.at(-2).metadata.outcome, 'truncated');
  assert.equal(outcome.generations.at(-2).level, 'WARNING');
  assert.ok(outcome.generations.at(-2).usageDetails);
  assert.equal(outcome.generations.at(-1).metadata.outcome, 'completed');
});

test('malformed tool calls are rejected and end the attempt after the limit', async () => {
  const outcome = await agentRun({ malformed: true });
  assert.match(outcome.error?.message, /too many invalid tool calls.*not a JSON object/);
  assert.equal(outcome.events.filter(event => event.status === 'rejected').length, 4);
  assert.ok(!outcome.events.some(event => event.status === 'started'), 'no browser action ran');
  assert.equal(outcome.tools.filter(tool => tool.updates.at(-1).level === 'WARNING').length, 4);
});

test('off-site navigation and unlisted tools are refused without running them', async () => {
  const offsite = await agentRun({ offsite: true });
  assert.ok(offsite.events.some(event => event.status === 'rejected' && /limited to/.test(event.detail)));
  assert.ok(offsite.value?.includes('## Verified cases'), 'the model can recover after a refusal');
  const forbidden = await agentRun({ forbiddenTool: true });
  assert.ok(forbidden.events.some(event => event.tool === 'browser_run_code' && event.status === 'rejected'));
  // A tool name the model invented never becomes an observation name.
  assert.ok(forbidden.tools.some(tool => tool.name === 'unavailable-tool' && tool.attributes.metadata.requested === 'browser_run_code'));
});

test('missing usage stays unavailable and an endpoint outage fails the attempt', async () => {
  const noUsage = await agentRun({ noUsage: true });
  assert.ok(noUsage.value);
  assert.ok(noUsage.generations.every(entry => !('usageDetails' in entry)));
  const outage = await agentRun({ failAfter: 2 });
  assert.match(outage.error?.message, /HTTP 503/);
  assert.ok(outage.generations.slice(0,-1).every(entry => entry.usageDetails));
  assert.deepEqual(outage.generations.at(-1), { metadata: { outcome: 'failed' }, level: 'ERROR', statusMessage: 'vLLM request failed.' });
  const wrongModel = await agentRun({ otherModel: true });
  assert.match(wrongModel.error?.message, /different model/);
});
