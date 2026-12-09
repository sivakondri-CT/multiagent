import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexTimeoutMs, runCodexProcess } from '../codex-process.mjs';

function run(script, options = {}) {
  return runCodexProcess(process.execPath, ['-e', script], {
    input: '', onEvent() {}, timeoutMs: 5000, role: 'planner', ...options,
  });
}

test('meeting stages have time for admission and the requested wait', () => {
  assert.equal(codexTimeoutMs(false, ''), 600_000);
  assert.equal(codexTimeoutMs(true, ''), 1_200_000);
  assert.equal(codexTimeoutMs(true, '1000'), 2000);
  assert.equal(codexTimeoutMs(true, 'Infinity'), 1_200_000);
});

test('large Codex transcripts stream through the old output cap', async () => {
  const types = [];
  await run(`
    const line = JSON.stringify({ type: 'item.completed', text: 'x'.repeat(100_000) });
    for (let i = 0; i < 90; i++) console.log(line);
    process.stdout.write(JSON.stringify({ type: 'turn.completed' }));
  `, { onEvent: event => types.push(event.type) });
  assert.equal(types.length, 91);
  assert.equal(types.at(-1), 'turn.completed');
});

test('a timed-out planner reports its deadline instead of the last browser event', async () => {
  const types = [];
  await assert.rejects(run(`
    console.log(JSON.stringify({ type: 'item.started', item: { tool: 'browser_wait_for' } }));
    setInterval(() => {}, 1000);
  `, { timeoutMs: 500, onEvent: event => types.push(event.type) }),
  { message: /The Codex planner reached its .*time limit/ });
  assert.deepEqual(types, ['item.started']);
});

test('nonzero exits retain stderr and keep progress events out of errors', async () => {
  const event = 'console.log(JSON.stringify({ type: "item.started" }));';
  await assert.rejects(run(event + 'process.exitCode = 7;'), { message: 'Codex exited with status 7.' });
  await assert.rejects(run(event + 'console.error("OAuth token expired"); process.exitCode = 1;'),
    { message: 'OAuth token expired' });
});

test('cancelling Codex preserves the caller’s reason', async () => {
  const controller = new AbortController();
  const reason = new Error('Cancelled by the tester.');
  await assert.rejects(run(`
    console.log(JSON.stringify({ type: 'item.started' }));
    setInterval(() => {}, 1000);
  `, { signal: controller.signal, onEvent: () => controller.abort(reason) }), error => error === reason);
});
