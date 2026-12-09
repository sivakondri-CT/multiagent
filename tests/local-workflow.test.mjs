// Full local workflow on vLLM with the Codex executable and OpenAI credentials unavailable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenario, startFixture } from '../fixtures/search-site.mjs';
import { healedMarker, startFakeVllm } from './fake-vllm.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const python = join(root, '.venv', 'bin', 'python');
const freePort = () => new Promise(resolve => {
  const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

function pytest(file) {
  return new Promise(resolve => execFile(python, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', file],
    { cwd: dirname(file), timeout: 120_000, env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: join(homedir(), '.cache', 'ms-playwright') } },
    (error, stdout, stderr) => resolve({ passed: !error, output: stdout + stderr })));
}

test('Planner, Generator, and Healer run on vLLM without Codex or OpenAI credentials', { timeout: 300_000 }, async () => {
  const work = await mkdtemp(join(tmpdir(), 'playwrightpro-local-'));
  const fixturePort = await freePort();
  let fixture = await startFixture({ port: fixturePort });
  const mode = { cached: true, singleHash: true, guessedFirst: true };
  const fake = await startFakeVllm({ mode });
  const port = await freePort();
  const runsDir = join(work, 'runs');
  const legacyId = '11111111-2222-4333-8444-555555555555';
  await mkdir(join(runsDir, legacyId), { recursive: true });
  await writeFile(join(runsDir, legacyId, 'test-plan.md'), '## Verified cases\nNone\n');
  await writeFile(join(runsDir, legacyId, 'usage.json'), JSON.stringify({ id: legacyId, attempts: [
    { role: 'planner', status: 'completed', tokens: { input_tokens: 656862, cached_input_tokens: 617856, output_tokens: 2011 }, finishedAt: '2026-12-07T11:35:19.000Z' },
    { role: 'generator', status: 'failed', tokens: null, finishedAt: '2026-12-07T11:36:08.153Z' },
  ] }));

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENAI|CODEX|VLLM|LANGFUSE)_/.test(key)));
  Object.assign(env, {
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    HOME: join(work, 'home'),
    PLAYWRIGHT_BROWSERS_PATH: join(homedir(), '.cache', 'ms-playwright'),
    PLAYWRIGHT_PRO_PORT: String(port), PLAYWRIGHT_PRO_RUNS_DIR: runsDir,
    PLAYWRIGHT_PRO_ENV_FILE: '',
    VLLM_BASE_URL: fake.base, VLLM_AGENT_TIMEOUT_MS: '120000',
    // Langfuse is configured but unreachable: export cannot interfere with the browser workflow.
    LANGFUSE_PUBLIC_KEY: 'pk-test', LANGFUSE_SECRET_KEY: 'sk-test', LANGFUSE_BASE_URL: 'http://127.0.0.1:9',
  });
  const server = spawn(process.execPath, [join(root, 'server.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stderr.on('data', chunk => { log += chunk; });
  try {
    await new Promise((resolve, reject) => {
      server.stdout.on('data', chunk => { if (String(chunk).includes('Playwright Multi Agents at')) resolve(); });
      server.on('exit', code => reject(new Error('server exited ' + code + ': ' + log)));
    });
    const origin = `http://127.0.0.1:${port}`;
    const call = async (path, data) => {
      const response = await fetch(origin + path, data === undefined ? {} : { method: 'POST', body: JSON.stringify(data),
        headers: { 'Content-Type': 'application/json', Origin: origin } });
      return { status: response.status, body: await response.json() };
    };
    const until = async (id, done) => {
      for (let i = 0; i < 480; i++) {
        const { body } = await call('/runs/' + id);
        if (done(body)) return body;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      throw new Error('run did not finish');
    };

    const providers = (await call('/providers')).body;
    assert.equal(providers.codex.available, false);
    assert.match(providers.codex.detail, /not installed/);
    const codexRun = await call('/runs', { url: fixture.url, requirements: scenario.requirements, provider: 'codex' });
    assert.equal(codexRun.status, 409, 'Codex runs are refused, and vLLM runs never fall back to it');

    const check = (await call('/providers/vllm/check', {})).body;
    assert.equal(check.ok, true, JSON.stringify(check.checks));

    const started = await call('/runs', { url: fixture.url, requirements: scenario.requirements, provider: 'vllm' });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const id = started.body.id;
    const hasPython = await access(python).then(() => true, () => false);
    const ready = await until(id, run => ['ready', 'failed', 'blocked', 'unverified'].includes(run.stage));
    assert.equal(ready.stage, hasPython ? 'ready' : 'unverified', ready.error);
    if (hasPython) {
      // The Generator guessed the heading, pytest caught it, and the Healer repaired it in the browser.
      assert.equal(ready.tests.passed, true, ready.tests.output);
      assert.equal(ready.tests.repairs, 1);
      assert.ok(ready.code.startsWith(healedMarker));
      // Verified means two passing runs of the repaired module.
      const tester = ready.activity.filter(event => event.role === 'tester').map(event => event.status);
      assert.deepEqual(tester, ['failed', 'passed', 'passed']);
      assert.ok(ready.activity.some(event => event.role === 'generator' && event.action === 'navigate'), 'the Generator used the browser');
      // The fake, like a vLLM server that ignores tool_choice, first answered without the browser. That answer was refused.
      for (const role of ['generator', 'healer']) {
        assert.ok(ready.activity.some(event => event.role === role && event.action === 'answer' && event.status === 'rejected'), role);
      }
      assert.deepEqual(ready.tests.tests.map(test => [test.name, test.status]), [['test_so1_search_and_open_field_guide[chromium]', 'passed']]);
      assert.deepEqual(ready.attempts.map(attempt => attempt.passed), [false, true]);
      assert.ok(ready.activity.some(event => event.role === 'healer' && event.action === 'navigate'));
    }
    assert.equal(ready.provider, 'vllm');
    assert.equal(ready.model, fake.model);
    assert.ok(!('usage' in ready));
    assert.ok(ready.activity.some(event => event.role === 'planner' && event.action === 'click'));
    assert.match(ready.code, /def test_so1_search_and_open_field_guide/);
    assert.deepEqual(ready.review, []);

    const directory = join(runsDir, id);
    const files = await readdir(directory);
    for (const name of ['test-plan.md', 'test_generated.py', 'preview.png', 'videos']) assert.ok(files.includes(name), name);
    assert.ok((await readdir(join(directory, 'videos'))).some(name => name.endsWith('.webm')), 'the browser recording was saved');

    // Playwright MCP recorded each action's code; those are the steps the test was checked against.
    const recorded = JSON.parse(await readFile(join(directory, 'run.json'), 'utf8')).steps.map(step => step.python);
    for (const step of ['page.get_by_role("searchbox", name="Search catalog").fill("aurora")',
      'page.get_by_role("searchbox", name="Search catalog").press("Enter")',
      'page.get_by_role("link", name="Aurora Borealis Field Guide").click()']) {
      assert.ok(recorded.includes(step), step + ' in ' + JSON.stringify(recorded));
    }

    const generated = join(directory, 'test_generated.py');
    for (const name of ['run.json', 'conftest.py', 'profile.json', 'mcp-config.json']) assert.ok(!hasPython || files.includes(name), name);
    if (hasPython) {
      const pass = await pytest(generated);
      assert.ok(pass.passed, pass.output);
      // The downloaded test carries its browser settings, so plain pytest runs it the same way in any folder.
      const download = await fetch(`${origin}/runs/${id}/code`);
      const file = await download.text();
      assert.match(file, /# --- Playwright Multi Agents browser settings ---/);
      assert.ok(file.startsWith(ready.code), 'the module comes first, so its line numbers match the run');
      const elsewhere = await mkdtemp(join(tmpdir(), 'playwrightpro-download-'));
      await writeFile(join(elsewhere, 'test_downloaded.py'), file);
      const standalone = await pytest(join(elsewhere, 'test_downloaded.py'));
      await rm(elsewhere, { recursive: true, force: true });
      assert.ok(standalone.passed, standalone.output);
      await fixture.close();
      fixture = await startFixture({ port: fixturePort, broken: true });
      const fail = await pytest(generated);
      assert.equal(fail.passed, false, 'the generated test catches a wrong detail page');
      await fixture.close();
      fixture = await startFixture({ port: fixturePort });
    }

    const heal = await call(`/runs/${id}/heal`, { failure: 'E   AssertionError: Locator expected to have text "Aurora Borealis Field Guide"' });
    assert.equal(heal.status, 202, JSON.stringify(heal.body));
    const healed = await until(id, run => ['ready', 'failed', 'unverified'].includes(run.stage));
    assert.equal(healed.stage, hasPython ? 'ready' : 'unverified', healed.error);
    if (hasPython) assert.equal(healed.tests.passed, true);
    assert.ok(healed.code.startsWith(healedMarker));
    assert.ok(healed.activity.some(event => event.role === 'healer' && event.action === 'navigate'));
    if (hasPython) assert.ok((await pytest(generated)).passed);

    // History lists the run with its final state.
    const listed = (await call('/runs')).body.runs;
    assert.equal(listed.find(entry => entry.id === id)?.stage, hasPython ? 'ready' : 'unverified');

    if (hasPython) {
      // A test that passes once and fails on the identical second run is flaky, not verified. Cancel stops the repairs.
      mode.guessedFirst = false;
      await fixture.close();
      // The Planner and the Generator each open the detail page once, then the first pytest run; the second run fails.
      fixture = await startFixture({ port: fixturePort, flakyFrom: 4 });
      const flakyRun = await call('/runs', { url: fixture.url, requirements: scenario.requirements, provider: 'vllm' });
      assert.equal(flakyRun.status, 202, JSON.stringify(flakyRun.body));
      // The live stream sends the run's state as Server-Sent Events.
      const stream = await fetch(`${origin}/runs/${flakyRun.body.id}/events`);
      assert.equal(stream.headers.get('content-type'), 'text/event-stream');
      const reader = stream.body.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      assert.match(first, /^data: \{.*"stage":/);
      await reader.cancel();
      const flaky = await until(flakyRun.body.id, run => run.tests?.flaky || ['ready', 'failed', 'unverified'].includes(run.stage));
      assert.equal(flaky.tests?.flaky, true, JSON.stringify(flaky.tests));
      assert.match(flaky.tests.summary, /^Flaky: passed once, then failed/);
      const cancel = await call(`/runs/${flakyRun.body.id}/cancel`, {});
      assert.equal(cancel.status, 202);
      const cancelled = await until(flakyRun.body.id, run => ['cancelled', 'ready', 'failed', 'unverified'].includes(run.stage));
      assert.equal(cancelled.stage, 'cancelled', cancelled.error);
      assert.equal((await call(`/runs/${flakyRun.body.id}/cancel`, {})).status, 409, 'a finished run cannot be cancelled');
      await fixture.close();
      fixture = await startFixture({ port: fixturePort });
    }

    // A Generator that never opens the browser fails the run instead of handing over unchecked code.
    mode.neverBrowse = true;
    const unchecked = await call('/runs', { url: fixture.url, requirements: scenario.requirements, provider: 'vllm' });
    assert.equal(unchecked.status, 202, JSON.stringify(unchecked.body));
    const refused = await until(unchecked.body.id, run => ['blocked', 'ready', 'failed', 'unverified', 'cancelled'].includes(run.stage));
    assert.equal(refused.stage, 'failed', refused.error);
    assert.match(refused.error, /answered without opening the page in the browser/);
    assert.equal(refused.activity.filter(event => event.role === 'generator' && event.action === 'answer').length, 2);
    mode.neverBrowse = false;

    // A step no agent performed is stopped before pytest runs, and the Healer replaces it with the recorded one.
    if (hasPython) {
      mode.unperformedFirst = true;
      const stepped = await call('/runs', { url: fixture.url, requirements: scenario.requirements, provider: 'vllm' });
      assert.equal(stepped.status, 202, JSON.stringify(stepped.body));
      const rebuilt = await until(stepped.body.id, run => ['blocked', 'ready', 'failed', 'unverified', 'cancelled'].includes(run.stage));
      assert.match(rebuilt.attempts[0].summary, /^Not run: 1 step no agent performed in the browser/);
      assert.equal(rebuilt.stage, 'ready', rebuilt.error);
      assert.doesNotMatch(rebuilt.code, /name="Search"\)\.click/);
      mode.unperformedFirst = false;

      // Checks no agent confirmed in the browser are stopped too, and the Healer confirms them before it answers.
      mode.uncheckedFirst = true;
      const checked = await call('/runs', { url: fixture.url, requirements: scenario.requirements, provider: 'vllm' });
      assert.equal(checked.status, 202, JSON.stringify(checked.body));
      const confirmed = await until(checked.body.id, run => ['blocked', 'ready', 'failed', 'unverified', 'cancelled'].includes(run.stage));
      assert.match(confirmed.attempts[0].summary, /^Not run: 2 checks no agent confirmed on that screen/);
      assert.equal(confirmed.stage, 'ready', confirmed.error);
      assert.ok(confirmed.activity.some(event => event.role === 'healer' && event.action === 'verify element visible'),
        JSON.stringify(confirmed.activity.filter(event => event.role === 'healer').map(event => event.action)));
      mode.uncheckedFirst = false;
    }

    // A page that turns the browser away as a bot stops the run at once instead of retrying into it.
    await fixture.close();
    fixture = await startFixture({ port: fixturePort, botWall: true });
    const walled = await call('/runs', { url: fixture.url, requirements: scenario.requirements, provider: 'vllm' });
    assert.equal(walled.status, 202, JSON.stringify(walled.body));
    const stopped = await until(walled.body.id, run => ['blocked', 'ready', 'failed', 'unverified', 'cancelled'].includes(run.stage));
    assert.equal(stopped.stage, 'blocked', stopped.error);
    assert.match(stopped.error, /automated bot.*The run stopped there/);
    await fixture.close();
    fixture = await startFixture({ port: fixturePort });

    for (const obsolete of ['usage.json', 'comparison.json']) {
      await assert.rejects(access(join(directory, obsolete)), { code: 'ENOENT' });
    }
    for (const path of ['/usage', '/codex-sessions', '/runs/' + id + '/compare']) {
      assert.equal((await call(path)).status, 404);
    }
    const legacy = (await call('/runs/' + legacyId)).body;
    assert.equal(legacy.stage, 'saved');
    assert.match(legacy.planHtml, /Verified cases/);
    assert.ok(!('usage' in legacy));

    // Endpoint outage: the check shows the failed step and new vLLM runs stay blocked.
    await fake.close();
    const down = (await call('/providers/vllm/check', {})).body;
    assert.equal(down.ok, false);
    assert.equal(down.checks.find(item => item.status === 'failed').id, 'models');
    const blocked = await call('/runs', { url: fixture.url, requirements: scenario.requirements, provider: 'vllm' });
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.error, /vLLM is blocked\. Model discovery failed/);
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      const closed = once(server, 'close');
      server.kill();
      await closed;
    }
    await fake.close().catch(() => {});
    await fixture.close().catch(() => {});
    await rm(work, { recursive: true, force: true });
  }
});
