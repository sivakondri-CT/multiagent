import { LangfuseSpanProcessor } from '@langfuse/otel';
import { propagateAttributes, startActiveObservation } from '@langfuse/tracing';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';

// Prompts, browser pages, plans and code are traced unless LANGFUSE_CAPTURE_CONTENT=false.
let captureContent = true;
export const traced = value => captureContent ? value : undefined;

// Secrets that appear in meeting URLs, headers and keys are masked before export.
const secretPatterns = [
  [/([?&](?:pwd|passcode|password|token|tk|key|api_key|access_token|secret|sig|signature)=)[^&#\s"'\\]+/gi, '$1***'],
  [/\b(Bearer\s+)[\w.~+/-]+=*/gi, '$1***'],
  [/\b[sp]k-lf-[\w-]+/g, '***'],
];
export function maskSecrets(data) {
  return typeof data === 'string'
    ? secretPatterns.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), data)
    : data;
}

export function configureTelemetry(env = process.env) {
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey || !secretKey) {
    if (publicKey || secretKey) console.warn('Langfuse needs both project keys.');
    return null;
  }
  try {
    const baseUrl = new URL(env.LANGFUSE_BASE_URL?.trim() || 'https://cloud.langfuse.com');
    if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
      throw new Error('Invalid Langfuse URL');
    }
    captureContent = env.LANGFUSE_CAPTURE_CONTENT?.trim().toLowerCase() !== 'false';
    const provider = new NodeTracerProvider({
      spanProcessors: [new LangfuseSpanProcessor({
        publicKey, secretKey, baseUrl: baseUrl.href.replace(/\/$/, ''),
        environment: env.LANGFUSE_TRACING_ENVIRONMENT?.trim() || undefined,
        mask: ({ data }) => maskSecrets(data),
        mediaUploadEnabled: false, timeout: 5, flushInterval: 2,
      })],
    });
    provider.register();
    return provider;
  } catch {
    console.warn('Langfuse setup failed. Check the project URL and keys.');
    return null;
  }
}

// One trace per run or repair; the run ID groups them into a session.
const traceNames = { run: 'plan-and-generate-test', repair: 'repair-test' };
export function traceWork(run, operation, input, task) {
  return propagateAttributes({
    sessionId: run.id,
    tags: [run.provider, operation],
    metadata: { provider: run.provider, served_model: run.model },
  }, () => startActiveObservation(traceNames[operation], async root => {
    root.update({ input: traced(input) });
    return task(root);
  }, { endOnExit: false }));
}

const validCount = value => Number.isSafeInteger(value) && value >= 0;

export function usageDetails(input, cached, output) {
  const usage = {};
  if (validCount(input)) {
    const hasCache = validCount(cached) && cached <= input;
    // Langfuse usage buckets are exclusive. Providers report cached tokens inside input.
    usage.input = hasCache ? input - cached : input;
    if (hasCache) usage.input_cached_tokens = cached;
  }
  if (validCount(output)) usage.output = output;
  return Object.keys(usage).length ? usage : undefined;
}

// Ends an observation with its outcome. Failed work is ERROR; rejected tool calls and truncated turns are WARNING.
export function endObservation(observation, outcome, { usage, statusMessage, output } = {}) {
  if (!observation) return;
  const level = ['failed', 'blocked', 'unverified'].includes(outcome) ? 'ERROR' : ['rejected', 'truncated'].includes(outcome) ? 'WARNING' : undefined;
  const content = output === undefined ? undefined : traced(output);
  observation.update({
    metadata: { outcome },
    ...(level ? { level } : {}),
    ...(statusMessage ? { statusMessage: String(statusMessage).slice(0, 300) } : {}),
    ...(usage ? { usageDetails: usage } : {}),
    ...(content !== undefined ? { output: content } : {}),
  });
  observation.end();
}
