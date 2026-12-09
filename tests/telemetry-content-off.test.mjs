import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configureTelemetry, traceWork, traced, endObservation } from '../telemetry.mjs';
import { startReceiver } from './otlp-receiver.mjs';

// A separate file runs in its own process: OpenTelemetry registers one global provider per process.
test('LANGFUSE_CAPTURE_CONTENT=false sends structure, outcomes and usage but no content', async () => {
  const receiver = await startReceiver();
  const provider = configureTelemetry({ LANGFUSE_PUBLIC_KEY: 'pk-test', LANGFUSE_SECRET_KEY: 'sk-test',
    LANGFUSE_BASE_URL: receiver.url, LANGFUSE_CAPTURE_CONTENT: 'false' });
  try {
    const run = { id: 'run-1', provider: 'codex', model: 'm' };
    await traceWork(run, 'run', { url: 'https://private.example/' }, async root => {
      const agent = root.startObservation('planner', { input: traced('private prompt') }, { asType: 'agent' });
      endObservation(agent, 'completed', { output: 'private plan' });
      endObservation(root, 'ready', { output: { code: 'private Python' } });
    });
    await provider.forceFlush();
    const text = JSON.stringify(receiver.spans());
    assert.equal(receiver.spans().length, 2);
    assert.doesNotMatch(text, /private|langfuse\.observation\.(input|output)/);
  } finally {
    await provider.shutdown();
    await receiver.close();
  }
});
