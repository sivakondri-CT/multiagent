import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { browserTools, canNavigateTo, meetingProvider, meetingWaitSeconds } from './browser.mjs';
import { pythonRecording } from './recording.mjs';
import { endObservation, traced, usageDetails } from './telemetry.mjs';

// The model drives these actions. The runner saves preview.png itself after page changes.
const modelTools = browserTools.filter(name => name !== 'browser_take_screenshot');
const pageChanges = new Set(['browser_navigate', 'browser_click', 'browser_type', 'browser_press_key']);
// No request cap: an agent runs until it answers or reaches VLLM_AGENT_TIMEOUT_MS.
const limits = { callsPerResponse: 4, invalidCalls: 3, argumentChars: 8000, stringChars: 2000,
  toolText: 12_000, waitSeconds: 10, requestMs: 180_000,
  // Longer than a page load (60 s) plus the snapshot that follows it. A timed-out action is reported to the model.
  toolMs: 90_000, toolTimeouts: 3, browserRefusals: 2,
  // After a request gets no answer, how long vLLM's counters are watched for any progress.
  stallProbeMs: 10_000 };
const preflightRequest = { requestMs: 25_000, retries: 0 };
const positive = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;

export function vllmConfig(env = process.env) {
  const value = env.VLLM_BASE_URL?.trim();
  if (!value) return { error: 'Set VLLM_BASE_URL to the server’s OpenAI-compatible URL, for example http://127.0.0.1:8000/v1.' };
  let url;
  try { url = new URL(value); } catch { return { error: 'VLLM_BASE_URL is not a valid URL.' }; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    return { error: 'Use an HTTP or HTTPS VLLM_BASE_URL without credentials, query, or fragment. Put a key in VLLM_API_KEY.' };
  }
  const base = url.href.replace(/\/+$/, '');
  return {
    base: url.pathname === '/' ? base + '/v1' : base,
    model: env.VLLM_MODEL?.trim() || null,
    key: env.VLLM_API_KEY?.trim() || null,
    // A meeting agent joins, waits for admission and stays in the call for minutes.
    timeoutMs: positive(env.VLLM_AGENT_TIMEOUT_MS, 600_000),
    // Thinking models spend part of this on reasoning before they write a whole test module.
    maxTokens: positive(env.VLLM_MAX_TOKENS, 16_384),
  };
}

// A stuck engine keeps answering /models and /health while every completion waits forever.
export const stuckMessage = 'vLLM is stuck: the server accepts requests, but its engine has stopped generating '
  + '(its requests stay running and no tokens are produced). /models and /health still answer, so only a completion '
  + 'shows it. Restart the vLLM server; no change in this app can make it answer.';

// Reads vLLM's own counters (/metrics) twice: stuck means requests are running or queued and not one token was
// processed in between. false when the server is idle, making progress, or has no metrics.
export async function engineStuck(config, signal, waitMs = limits.stallProbeMs) {
  const root = config.base.replace(/\/v1$/, '');
  const read = async () => {
    const response = await fetch(root + '/metrics', { redirect: 'error',
      headers: config.key ? { Authorization: 'Bearer ' + config.key } : {},
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    if (!response.ok) return null;
    const lines = (await response.text()).split('\n');
    const sum = name => lines.filter(line => line.startsWith(name + '{') || line.startsWith(name + ' '))
      .reduce((total, line) => total + Number(line.trim().split(/\s+/).at(-1)), 0);
    return { busy: sum('vllm:num_requests_running') + sum('vllm:num_requests_waiting'),
      tokens: sum('vllm:generation_tokens_total') + sum('vllm:prompt_tokens_total') };
  };
  try {
    const before = await read();
    if (!before?.busy) return false;
    await sleep(waitMs, undefined, { signal });
    const after = await read();
    return Boolean(after?.busy) && after.tokens === before.tokens;
  } catch {
    return false;
  }
}

// Agent requests retry transient failures. The readiness check reports them once. A request that got no answer from a
// stuck engine is not retried: the run stops with a message that says the server needs a restart.
async function callApi(config, path, payload, signal, { requestMs = limits.requestMs, retries = 2 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await callOnce(config, path, payload, signal, requestMs);
    } catch (error) {
      if (error.timedOut && !signal.aborted && await engineStuck(config, signal)) {
        throw Object.assign(new Error(stuckMessage), { stuck: true });
      }
      if (!error.transient || signal.aborted || attempt >= retries) throw error;
      await sleep(1000 * 3 ** attempt, undefined, { signal }).catch(() => {});
    }
  }
}

const stopped = signal => signal.reason?.name === 'TimeoutError' ? 'The vLLM run reached its time limit.' : 'Cancelled.';

async function callOnce(config, path, payload, signal, requestMs) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(requestMs)]);
  let response, raw;
  try {
    response = await fetch(config.base + path, {
      method: payload ? 'POST' : 'GET',
      headers: {
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
        ...(config.key ? { Authorization: 'Bearer ' + config.key } : {}),
      },
      redirect: 'error', body: payload ? JSON.stringify(payload) : undefined,
      signal: requestSignal,
    });
    raw = await response.text();
  } catch {
    if (signal.aborted) throw new Error(stopped(signal));
    const timedOut = requestSignal.reason?.name === 'TimeoutError';
    throw Object.assign(new Error(timedOut
      ? `vLLM did not answer ${path} within ${Math.round(requestMs / 1000)} seconds.`
      : `vLLM could not be reached at ${path}.`), { transient: true, timedOut });
  }
  if (!response.ok) {
    let detail = '';
    try { detail = JSON.parse(raw)?.error?.message || JSON.parse(raw)?.message || ''; } catch { /* Not JSON. */ }
    const error = new Error(/context length|maximum.*tokens/i.test(detail) && response.status === 400
      ? 'The conversation no longer fits the model\'s context window. Raise --max-model-len on the vLLM server or shorten the requirements.'
      : `vLLM returned HTTP ${response.status} at ${path}` + (detail ? ': ' + String(detail).slice(0, 240) : '.'));
    error.status = response.status;
    error.transient = response.status >= 500;
    throw error;
  }
  try { return JSON.parse(raw); } catch { throw new Error(`vLLM returned invalid JSON at ${path}.`); }
}

const isQwen3 = model => /(?:^|[/-])qwen3(?:[.-]|$)/i.test(model);

function chatBody(config, messages, tools, maxTokens = config.maxTokens, firstNavigation = false) {
  // Qwen uses reasoning for open-ended tool selection. The first navigation and text-only completion are already specified.
  const quickCompletion = isQwen3(config.model) && (firstNavigation || !tools.length);
  const toolChoice = firstNavigation ? { type: 'function', function: { name: 'browser_navigate' } } : 'auto';
  return {
    model: config.model, messages, stream: false, max_tokens: maxTokens, temperature: 0,
    ...(tools.length ? { tools, tool_choice: toolChoice } : {}),
    ...(quickCompletion ? { chat_template_kwargs: { enable_thinking: false } } : {}),
  };
}

const checkChat = (config, messages, tools, signal, maxTokens) =>
  callApi(config, '/chat/completions', chatBody(config, messages, tools, maxTokens), signal, preflightRequest);

// The fields of an assistant message that Langfuse shows: text, tool calls and reasoning.
function assistantMessage(message) {
  if (!message) return undefined;
  const reasoning = message.reasoning ?? message.reasoning_content;
  return { role: 'assistant', content: message.content ?? '',
    ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}), ...(reasoning ? { reasoning } : {}) };
}

// Langfuse model parameters are flat strings or numbers.
function modelParameters(body) {
  return {
    temperature: body.temperature, max_tokens: body.max_tokens,
    ...(body.tool_choice ? { tool_choice: body.tool_choice.function?.name ?? body.tool_choice } : {}),
    ...(body.chat_template_kwargs ? { enable_thinking: 'false' } : {}),
  };
}

const functionTool = (name, description, parameters) =>
  ({ type: 'function', function: { name, description: description || name, parameters } });

const finalText = content => typeof content === 'string'
  ? content.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, '').trim() : '';

function parseArguments(call) {
  const raw = call?.function?.arguments;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw.length > limits.argumentChars) return null;
  try {
    const value = JSON.parse(raw || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

const preflightChecks = [
  ['models', 'Model discovery'], ['completion', 'Completion'],
  ['tool_call', 'Tool call'], ['tool_result', 'Tool result follow-up'],
];

// Runs the sequence a vLLM run needs. Never throws: each check reports passed, failed, or skipped.
export async function preflight(config, signal = AbortSignal.timeout(90_000)) {
  const checks = preflightChecks.map(([id, label]) => ({ id, label, status: 'skipped', detail: '' }));
  const result = { ok: false, model: config.model ?? null, checkedAt: new Date().toISOString(), checks };
  let index = 0;
  const pass = detail => { checks[index].status = 'passed'; checks[index].detail = detail; index++; };
  try {
    if (config.error) throw new Error(config.error);
    try {
      const listed = await callApi(config, '/models', null, signal, preflightRequest);
      const ids = Array.isArray(listed?.data) ? listed.data.map(entry => entry?.id).filter(id => typeof id === 'string') : [];
      if (!config.model) {
        if (ids.length !== 1) {
          throw new Error(ids.length ? 'The server lists several models. Set VLLM_MODEL to one of: ' + ids.slice(0, 6).join(', ')
            : 'The server listed no models. Set VLLM_MODEL.');
        }
        config = { ...config, model: ids[0] };
      } else if (!ids.includes(config.model)) {
        throw new Error(`VLLM_MODEL "${config.model}" is not served. Available: ${ids.slice(0, 6).join(', ') || 'none'}.`);
      }
      const context = listed.data.find(entry => entry?.id === config.model)?.max_model_len;
      if (Number.isSafeInteger(context) && context > 0) result.maxModelLen = context;
      pass('Serving ' + config.model + '.');
    } catch (error) {
      if (![404, 405].includes(error.status) || !config.model) throw error;
      checks[index].detail = 'The server does not list models. Using VLLM_MODEL.';
      index++;
    }
    result.model = config.model;

    const reply = await checkChat(config, [{ role: 'user', content: 'Reply with the single word: ready' }], [],
      signal, isQwen3(config.model) ? 32 : 512);
    if (!finalText(reply.choices?.[0]?.message?.content)) throw new Error('The model returned an empty completion.');
    pass('The model answered.');

    const probe = functionTool('lookup_status', 'Returns the verification code for a named system.', {
      type: 'object', properties: { system: { type: 'string', description: 'System name' } },
      required: ['system'], additionalProperties: false,
    });
    const system = 'pw-' + randomUUID().slice(0, 8);
    const messages = [
      { role: 'system', content: 'The verification code is known only to the tool. Do not guess or reply in text until you have received the tool result.' },
      { role: 'user', content: 'Call lookup_status with system set to "' + system + '". Then reply with only the code it returns.' },
    ];
    let message, call;
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await checkChat(config, messages, [probe], signal, 1024);
      message = reply.choices?.[0]?.message;
      const candidate = message?.tool_calls?.[0];
      if (candidate?.id && candidate.function?.name === 'lookup_status' && parseArguments(candidate)?.system === system) {
        call = candidate;
        break;
      }
    }
    if (!call) {
      throw new Error('The model did not return a valid lookup_status tool call. Start vLLM with --enable-auto-tool-choice and a --tool-call-parser that matches the model.');
    }
    pass('lookup_status was called with valid arguments.');

    const code = 'PW-' + randomUUID().slice(0, 8).toUpperCase();
    messages.push({ role: 'assistant', content: message.content || '', tool_calls: [call] },
      { role: 'tool', tool_call_id: call.id, content: code });
    const last = await checkChat(config, messages, [probe], signal, 1024);
    const answer = last.choices?.[0]?.message;
    if (answer?.tool_calls?.length) throw new Error('The model called the tool again instead of using its result.');
    if (!finalText(answer?.content).includes(code)) throw new Error('The model did not use the tool result in its reply.');
    pass('The reply used the tool result.');
    result.ok = true;
  } catch (error) {
    checks[index].status = 'failed';
    checks[index].detail = signal.reason?.name === 'TimeoutError' ? 'The vLLM check reached its time limit.' : error.message;
  }
  return result;
}

// Checks one tool call against the MCP input schema and the run's target origin.
export function checkToolCall(call, schemas, run) {
  const name = call?.function?.name;
  if (!schemas.has(name)) return { error: `The tool "${String(name).slice(0, 60)}" is not available.` };
  const args = parseArguments(call);
  if (!args) return { error: 'The arguments are not a JSON object.' };
  const schema = schemas.get(name) || {};
  const properties = schema.properties || {};
  for (const key of schema.required || []) {
    if (args[key] === undefined) return { error: `Missing required argument "${key}".` };
  }
  for (const [key, value] of Object.entries(args)) {
    const property = properties[key];
    if (!property) {
      if (schema.additionalProperties === false) return { error: `Unknown argument "${key}".` };
      continue;
    }
    const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
    if (property.type === 'integer' ? !Number.isInteger(value) : property.type && property.type !== type) {
      return { error: `Argument "${key}" must be ${property.type}.` };
    }
    if (property.enum && !property.enum.includes(value)) return { error: `Argument "${key}" has an unsupported value.` };
    if (typeof value === 'string' && value.length > limits.stringChars) return { error: `Argument "${key}" is too long.` };
  }
  if (name === 'browser_navigate') {
    let url;
    try { url = new URL(args.url); } catch { return { error: 'The navigation URL is invalid.' }; }
    if (!canNavigateTo(run, url.origin) || url.username || url.password) {
      const scope = meetingProvider(run.origin);
      return { error: 'Navigation is limited to ' + (scope ? scope + ' browser join pages' : run.origin) + '.' };
    }
    // Dropping the meeting passcode lands on a page that asks for it, which the agent cannot know.
    const start = URL.canParse(run.url ?? '') ? new URL(run.url) : null;
    if (start?.searchParams.has('pwd') && url.pathname === start.pathname && !url.searchParams.has('pwd')) {
      return { error: 'Keep the meeting passcode: navigate to ' + run.url + ' exactly.' };
    }
  }
  if (name === 'browser_snapshot' && args.filename != null) {
    const { filename, ...inline } = args;
    return { name, args: inline };
  }
  if (name === 'browser_wait_for' && args.time != null) {
    const maxWait = meetingProvider(run.origin) ? meetingWaitSeconds : limits.waitSeconds;
    if (!(args.time >= 0 && args.time <= maxWait)) return { error: `Wait at most ${maxWait} seconds.` };
  }
  return { name, args };
}

function browserEnvironment() {
  return Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'PLAYWRIGHT_BROWSERS_PATH']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]));
}

// One Planner, Generator, or Healer attempt against vLLM.
// Old page snapshots are the bulk of a long conversation. Keep the latest two in full so it fits the context window.
function compactHistory(messages) {
  const large = messages.filter(message => message.role === 'tool' && message.content.length > 2000);
  for (const message of large.slice(0, -2)) {
    message.content = '[An older page snapshot was removed to save context. Use the latest snapshot.]';
  }
}

export async function runLocalAgent({ config, run, system, prompt, browser, launch, stage, signal: cancel, onTool = () => {} }) {
  const signal = AbortSignal.any([AbortSignal.timeout(config.timeoutMs), ...(cancel ? [cancel] : [])]);
  const messages = [{ role: 'system', content: system }, { role: 'user', content: prompt }];
  const schemas = new Map();
  let tools = [];
  let client = null;
  let invalid = 0;
  let timeouts = 0;
  // Some vLLM servers ignore tool_choice, so the loop itself makes a browser agent open the page before it answers.
  let navigated = false;
  let refusals = 0;
  const repeats = new Map();
  try {
    if (browser) {
      client = new Client({ name: 'playwright-multi-agents', version: '1.0.0' });
      await client.connect(new StdioClientTransport({ ...launch, cwd: run.directory, env: browserEnvironment(), stderr: 'ignore' }),
        { signal, timeout: 30_000 });
      const { tools: available } = await client.listTools(undefined, { signal, timeout: 15_000 });
      for (const tool of available) {
        if (modelTools.includes(tool.name)) {
          schemas.set(tool.name, tool.inputSchema);
          tools.push(functionTool(tool.name, tool.description, tool.inputSchema));
        }
      }
      if (!schemas.has('browser_navigate') || !schemas.has('browser_snapshot')) {
        throw new Error('Playwright MCP did not expose the required browser tools.');
      }
    }
    for (let step = 0; ; step++) {
      const firstNavigation = browser && !navigated && isQwen3(config.model);
      const body = chatBody(config, messages, tools, config.maxTokens, firstNavigation);
      // Input is the full history the model saw, so Langfuse can show the conversation and each decision.
      const generation = stage?.startObservation('call-local-model', {
        model: config.model, modelParameters: modelParameters(body), input: traced(messages),
        metadata: { provider: 'vllm', request: step + 1, tools: tools.map(tool => tool.function.name) },
      }, { asType: 'generation' });
      let response;
      try {
        response = await callApi(config, '/chat/completions', body, signal);
      } finally {
        const usage = response?.usage;
        const choice = response?.choices?.[0];
        const valid = choice?.message && choice.finish_reason !== 'length' && (!response.model || response.model === config.model);
        const truncated = choice?.message && choice.finish_reason === 'length';
        generation?.update({ metadata: { finish_reason: choice?.finish_reason } });
        // A truncated turn is a warning: the runner may still recover from it.
        endObservation(generation, valid ? 'completed' : truncated ? 'truncated' : 'failed', {
          usage: usageDetails(usage?.prompt_tokens, usage?.prompt_tokens_details?.cached_tokens, usage?.completion_tokens),
          statusMessage: !response ? 'vLLM request failed.'
            : truncated ? `The model reached max_tokens (${body.max_tokens}).` : undefined,
          output: assistantMessage(choice?.message),
        });
      }
      if (response.model && response.model !== config.model) {
        throw new Error('vLLM answered with a different model than ' + config.model + '.');
      }
      const choice = response.choices?.[0];
      const message = choice?.message;
      if (!message) throw new Error('The local model response had no message.');
      if (choice.finish_reason === 'length') {
        if (tools.length && isQwen3(config.model) && messages.some(message => message.role === 'tool')) {
          tools = [];
          messages.push({ role: 'user', content: 'Using the browser observations above, return only the final result requested in the original task.' });
          continue;
        }
        throw new Error('The local model reached its output limit. Raise VLLM_MAX_TOKENS or shorten the task.');
      }
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      if (!calls.length) {
        const result = finalText(message.content);
        if (!result) throw new Error('The local model returned an empty result.');
        if (browser && !navigated) {
          if (++refusals > limits.browserRefusals) {
            throw new Error('The local model answered without opening the page in the browser, so its answer could not be checked.');
          }
          onTool('answer', 'rejected', { detail: 'Answered without using the browser.' });
          messages.push({ role: 'assistant', content: message.content || '' },
            { role: 'user', content: 'You answered without using the browser, so nothing in that answer was checked on the live page. '
              + 'Start now: call browser_navigate with the URL from the task, do the steps with the browser tools, '
              + 'and give your final answer only after that.' });
          continue;
        }
        return result;
      }
      if (!tools.length) throw new Error('The local model requested tools for a text-only response.');
      if (calls.length > limits.callsPerResponse) {
        throw new Error(`The local model requested more than ${limits.callsPerResponse} actions in one response.`);
      }
      if (calls.some(call => typeof call?.id !== 'string' || !call.id)) {
        throw new Error('The local model returned a tool call without an id.');
      }
      messages.push({ role: 'assistant', content: message.content || '', tool_calls: calls });
      for (const call of calls) {
        const checked = checkToolCall(call, schemas, run);
        const requested = call.function?.name;
        // Tool observations sit beside the generation that requested them.
        const action = stage?.startObservation(modelTools.includes(requested) ? requested : 'unavailable-tool', {
          input: traced(checked.args ?? parseArguments(call) ?? call.function?.arguments),
          metadata: { tool_call_id: call.id, ...(modelTools.includes(requested) ? {} : { requested: String(requested).slice(0, 60) }) },
        }, { asType: 'tool' });
        if (checked.error) {
          endObservation(action, 'rejected', { statusMessage: checked.error, output: 'Error: ' + checked.error + ' No action was taken.' });
          onTool(call.function?.name || 'unknown tool', 'rejected', { detail: checked.error });
          if (++invalid > limits.invalidCalls) {
            throw new Error('The local model sent too many invalid tool calls. Last problem: ' + checked.error);
          }
          messages.push({ role: 'tool', tool_call_id: call.id, content: 'Error: ' + checked.error + ' No action was taken.' });
          continue;
        }
        onTool(checked.name, 'started');
        let outcome;
        try {
          outcome = await client.callTool({ name: checked.name, arguments: checked.args }, undefined,
            { signal, timeout: limits.toolMs });
          timeouts = 0;
        } catch (error) {
          endObservation(action, 'failed', { statusMessage: error.message });
          // A browser action that hangs (a busy meeting page, a slow load) is one failed step, not a failed run.
          if (signal.aborted || error.code !== ErrorCode.RequestTimeout || ++timeouts > limits.toolTimeouts) {
            throw timeouts > limits.toolTimeouts
              ? new Error(`The browser stopped answering: ${timeouts} actions in a row took longer than ${limits.toolMs / 1000} s.`)
              : error;
          }
          const detail = `The browser did not finish this action within ${limits.toolMs / 1000} s. Take a snapshot to see the page before you go on.`;
          onTool(checked.name, 'failed', { detail });
          messages.push({ role: 'tool', tool_call_id: call.id, content: 'Error: ' + detail });
          continue;
        }
        const fullText = (outcome.content || []).filter(item => item.type === 'text').map(item => item.text).join('\n');
        // The model sees the recorded code of each action in Python, the language of the test it writes.
        const text = pythonRecording(fullText).slice(0, limits.toolText);
        onTool(checked.name, outcome.isError ? 'failed' : 'completed', { text: fullText, detail: outcome.isError ? text : undefined });
        if (checked.name === 'browser_navigate' && !outcome.isError) navigated = true;
        // Small local models can loop on an action that has no effect. Say so instead of capping requests.
        const key = checked.name + JSON.stringify(checked.args);
        const count = (repeats.get(key) || 0) + 1;
        repeats.set(key, count);
        // Checks are repeated on purpose, after each step that should leave the element in place.
        const note = count > 1 && !['browser_snapshot', 'browser_wait_for'].includes(checked.name) && !checked.name.startsWith('browser_verify_')
          ? `\n\nNote: you have now run this exact action ${count} times. If the page did not change, it will not change by repeating it. Try a different element or route, or finish and list this step under "Blocked or unverified".`
          : '';
        messages.push({ role: 'tool', tool_call_id: call.id, content: (text || 'Done.') + note });
        endObservation(action, outcome.isError ? 'failed' : 'completed',
          { statusMessage: outcome.isError ? text : undefined, output: messages.at(-1).content });
        compactHistory(messages);
        if (!outcome.isError && pageChanges.has(checked.name)) {
          await client.callTool({ name: 'browser_take_screenshot', arguments: { type: 'png', filename: 'preview.png' } },
            undefined, { signal, timeout: limits.toolMs }).catch(() => {});
        }
      }
    }
  } finally {
    if (client) {
      // Closing the page first lets Playwright finish the recording.
      await client.callTool({ name: 'browser_close', arguments: {} }, undefined, { timeout: 10_000 }).catch(() => {});
      await client.close().catch(() => {});
    }
  }
}
