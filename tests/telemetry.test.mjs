import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configureTelemetry, traceWork, endObservation, maskSecrets, usageDetails } from '../telemetry.mjs';
import { startReceiver } from './otlp-receiver.mjs';

test('telemetry stays disabled without project keys', () => {
  assert.equal(configureTelemetry({}), null);
});

test('Langfuse gets exclusive usage buckets and preserves missing counts', () => {
  assert.deepEqual(usageDetails(90, 20, 5), { input: 70, input_cached_tokens: 20, output: 5 });
  assert.deepEqual(usageDetails(40, 0, 0), { input: 40, input_cached_tokens: 0, output: 0 });
  assert.deepEqual(usageDetails(40, undefined, 2), { input: 40, output: 2 });
  assert.deepEqual(usageDetails(4, 40, 2), { input: 4, output: 2 });
  assert.deepEqual(usageDetails(null, 2, 7), { output: 7 });
  assert.equal(usageDetails(), undefined);
});

test('secrets in meeting URLs, headers and keys are masked', () => {
  assert.equal(maskSecrets('"https://zoom.us/j/123?pwd=abcDEF.1&uname=x"'), '"https://zoom.us/j/123?pwd=***&uname=x"');
  assert.equal(maskSecrets('Authorization: Bearer abc.def-ghi'), 'Authorization: Bearer ***');
  assert.equal(maskSecrets('key sk-lf-1234-abcd'), 'key ***');
  assert.equal(maskSecrets('plain text'), 'plain text');
});

test('the SDK exports grouped traces with input, output, nesting, usage and masked secrets', async () => {
  const receiver = await startReceiver();
  const provider = configureTelemetry({
    LANGFUSE_PUBLIC_KEY: 'pk-test', LANGFUSE_SECRET_KEY: 'sk-test', LANGFUSE_BASE_URL: receiver.url,
    LANGFUSE_TRACING_ENVIRONMENT: 'test',
  });
  try {
    const run = { id: 'run-123', provider: 'vllm', model: 'local-model' };
    const url = 'https://zoom.us/j/1?pwd=meeting-secret';
    await traceWork(run, 'run', { url, requirements: 'join as guest' }, async root => {
      const planner = root.startObservation('planner', { input: 'Open ' + url }, { asType: 'agent' });
      const first = planner.startObservation('call-local-model', { model: run.model, input: [{ role: 'user', content: 'go' }] },
        { asType: 'generation' });
      endObservation(first, 'completed', { usage: usageDetails(40, 10, 5), output: { role: 'assistant', content: 'ok' } });
      const click = planner.startObservation('browser_click', { input: { ref: 'e1' } }, { asType: 'tool' });
      endObservation(click, 'rejected', { statusMessage: 'Unknown argument.' });
      const second = planner.startObservation('call-local-model', { model: run.model }, { asType: 'generation' });
      endObservation(second, 'failed', { statusMessage: 'vLLM request failed.' });
      endObservation(planner, 'failed');
      endObservation(root, 'failed', { output: { stage: 'failed' } });
    });
    await traceWork(run, 'repair', { url, failure: 'timeout' }, async root => {
      endObservation(root.startObservation('healer', {}, { asType: 'agent' }), 'completed');
      endObservation(root, 'ready');
    });
    await provider.forceFlush();
    const spans = receiver.spans();
    const attributes = span => Object.fromEntries(span.attributes.map(({ key, value }) => [key, Object.values(value)[0]]));
    const named = name => spans.find(span => span.name === name);
    const root = named('plan-and-generate-test');
    const repair = named('repair-test');
    const planner = named('planner');
    assert.equal(spans.length, 7);
    assert.notEqual(root.traceId, repair.traceId);
    assert.equal(planner.parentSpanId, root.spanId);
    assert.equal(named('healer').parentSpanId, repair.spanId);
    assert.ok(spans.every(span => attributes(span)['session.id'] === run.id));
    assert.ok(spans.every(span => attributes(span)['langfuse.environment'] === 'test'));
    const rootValues = attributes(root);
    assert.deepEqual(JSON.parse(rootValues['langfuse.observation.input']), { url: 'https://zoom.us/j/1?pwd=***', requirements: 'join as guest' });
    assert.deepEqual(JSON.parse(rootValues['langfuse.observation.output']), { stage: 'failed' });
    const generations = spans.filter(span => span.name === 'call-local-model').map(attributes);
    assert.ok(generations.every(values => values['langfuse.observation.model.name'] === run.model));
    const usage = generations.find(values => values['langfuse.observation.usage_details']);
    assert.deepEqual(JSON.parse(usage['langfuse.observation.usage_details']), { input: 30, input_cached_tokens: 10, output: 5 });
    assert.deepEqual(JSON.parse(usage['langfuse.observation.output']), { role: 'assistant', content: 'ok' });
    assert.ok(generations.some(values => values['langfuse.observation.level'] === 'ERROR'));
    const tool = attributes(named('browser_click'));
    assert.equal(tool['langfuse.observation.type'], 'tool');
    assert.equal(tool['langfuse.observation.level'], 'WARNING');
    assert.ok(receiver.batches.every(batch => batch.path === '/api/public/otel/v1/traces'));
    assert.ok(receiver.batches.every(batch => batch.headers.authorization === 'Basic ' + Buffer.from('pk-test:sk-test').toString('base64')));
    assert.doesNotMatch(JSON.stringify(spans), /meeting-secret/);
  } finally {
    await provider.shutdown();
    await receiver.close();
  }
});
