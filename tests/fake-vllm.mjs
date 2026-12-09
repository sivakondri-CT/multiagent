// A scripted OpenAI-compatible server standing in for vLLM in tests. It drives the
// search-and-open fixture through real Playwright MCP tool calls by reading snapshot refs.
import { createServer } from 'node:http';

export const healedMarker = '# Healed: locator verified against the live page.';

// guessed: the heading text is assumed instead of taken from the verified case, so pytest fails.
// unperformed: it clicks a Search button no agent clicked, instead of the recorded Enter key.
// The Healer's module needs no browser checks of its own: the Generator confirmed the same checks after the same step.
export function pythonModule(url, healed = false, guessed = false, unperformed = false) {
  return `${healed ? healedMarker + '\n' : ''}from playwright.sync_api import Page, expect

URL = ${JSON.stringify(url)}


def test_so1_search_and_open_field_guide(page: Page) -> None:
    """SO-1: a guest searches for aurora and opens the field guide."""
    page.goto(URL)
    page.get_by_role("searchbox", name="Search catalog").fill("aurora")
    ${unperformed ? 'page.get_by_role("button", name="Search").click()' : 'page.get_by_role("searchbox", name="Search catalog").press("Enter")'}
    page.get_by_role("link", name="Aurora Borealis Field Guide").click()
    expect(page.get_by_role("heading", level=1)).to_have_text("${guessed ? 'Aurora Field Guide' : 'Aurora Borealis Field Guide'}")
    expect(page.get_by_text("FN-1042")).to_be_visible()
`;
}

const plan = `## Verified cases
- **SO-1** Search and open the field guide
  - Steps: open the home page, fill searchbox "Search catalog" with "aurora", press Search, click link "Aurora Borealis Field Guide".
  - Locator evidence: searchbox "Search catalog", button "Search", link "Aurora Borealis Field Guide", heading level 1.
  - Expected: heading "Aurora Borealis Field Guide" and text "FN-1042".

## Blocked or unverified
- None.`;

const estimate = value => Math.max(1, Math.ceil(JSON.stringify(value).length / 4));

export async function startFakeVllm({ model = 'local-test-model', mode = {} } = {}) {
  const requests = [];
  let seq = 0;
  const call = (name, args, raw) => ({ id: 'call_' + ++seq, type: 'function',
    function: { name, arguments: raw ?? JSON.stringify(args) } });

  function decide(body) {
    const messages = body.messages || [];
    const user = messages.find(message => message.role === 'user')?.content || '';
    const last = messages.at(-1);
    const tools = (body.tools || []).map(tool => tool.function.name);
    if (tools.includes('lookup_status')) {
      if (mode.noToolCalls) return { content: 'I cannot call tools.' };
      if (last.role === 'tool') return { content: 'The code is ' + last.content };
      return { tool_calls: [call('lookup_status', { system: /system set to "([^"]+)"/.exec(user)?.[1] })] };
    }
    if (/Reply with the single word/.test(user)) return { content: 'ready' };
    const url = JSON.parse(/(?:explore|URL:) ("[^"]+")/.exec(user)?.[1] || '""');
    const toolText = messages.filter(message => message.role === 'tool').map(message => message.content);
    const latest = toolText.at(-1) || '';
    const healer = /repaired Python pytest module/.test(user);
    const generator = /Replay each verified case/.test(user);
    if (mode.malformed) return { tool_calls: [call('browser_navigate', null, '{"url": ')] };
    if (mode.offsite && !toolText.length) return { tool_calls: [call('browser_navigate', { url: 'https://example.org/' })] };
    if (mode.forbiddenTool && !toolText.length) return { tool_calls: [call('browser_run_code', { code: 'process.exit()' })] };
    // Like a vLLM server that ignores tool_choice, the Generator and Healer first answer without the browser.
    // neverBrowse: they never use it.
    const refused = messages.some(message => message.role === 'user' && /answered without using the browser/.test(message.content));
    if ((generator || healer) && !toolText.length && (!refused || mode.neverBrowse)) {
      return { content: '```python\n' + pythonModule(url, healer, generator && mode.guessedFirst, generator && mode.unperformedFirst) + '```' };
    }
    if (!toolText.length || toolText.every(text => text.startsWith('Error:'))) {
      return { tool_calls: [call('browser_navigate', { url })] };
    }
    // The Generator replays the case in the browser and confirms its checks on the result page before it writes the
    // module. uncheckedFirst: it writes the module without confirming them, and the Healer, told so, confirms them.
    const replays = generator || (healer && /No agent confirmed these checks/.test(user));
    if (healer && !replays) return { content: 'The repaired locator uses observed text.\n\n' + '```python\n' + pythonModule(url, true) + '```' };
    if (replays && toolText.some(text => /FN-1042/.test(text))) {
      const confirms = healer || !mode.uncheckedFirst;
      if (confirms && !toolText.some(text => /expect\(page\.get_by_role\("heading"/.test(text))) {
        return { tool_calls: [call('browser_verify_element_visible', { role: 'heading', accessibleName: 'Aurora Borealis Field Guide' })] };
      }
      if (confirms && !toolText.some(text => /expect\(page\.get_by_text\("FN-1042"\)/.test(text))) {
        return { tool_calls: [call('browser_verify_text_visible', { text: 'FN-1042' })] };
      }
      return { content: '```python\n' + pythonModule(url, healer, generator && mode.guessedFirst, generator && mode.unperformedFirst) + '```' };
    }
    if (/FN-1042/.test(latest)) return { content: mode.singleHash ? plan.replace(/^## /gm, '# ') : plan };
    const link = /link "Aurora Borealis Field Guide"[^\n]*?\[ref=(e\d+)\]/.exec(latest);
    if (link) return { tool_calls: [call('browser_click', { element: 'Aurora Borealis Field Guide link', ref: link[1] })] };
    const search = /(?:searchbox|textbox) "Search catalog"[^\n]*?\[ref=(e\d+)\]/.exec(latest);
    if (search) {
      return { tool_calls: [call('browser_type', { element: 'Search catalog', ref: search[1], text: 'aurora', submit: true })] };
    }
    return { tool_calls: [call('browser_snapshot', {})] };
  }

  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const json = (status, data) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    if (mode.key && request.headers.authorization !== 'Bearer ' + mode.key) {
      return json(401, { error: { message: 'Unauthorized' } });
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      if (mode.noModels) return json(404, { error: { message: 'Not found' } });
      return json(200, { object: 'list', data: [{ id: model, object: 'model', max_model_len: 32768 }] });
    }
    if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      const body = JSON.parse(raw);
      requests.push(body);
      if (mode.stallCompletion) {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write('{"choices":');
        return;
      }
      if (mode.failAfter != null && requests.length > mode.failAfter) {
        return json(503, { error: { message: 'Service unavailable' } });
      }
      const message = { role: 'assistant', content: null, ...decide(body) };
      const truncated = mode.truncateAfterTools && body.tools?.length && !message.tool_calls;
      const prompt = estimate(body.messages);
      return json(200, {
        id: 'chatcmpl-' + requests.length, object: 'chat.completion', model: mode.otherModel ? 'other-model' : model,
        choices: [{ index: 0, message, finish_reason: truncated ? 'length' : message.tool_calls ? 'tool_calls' : 'stop' }],
        ...(mode.noUsage ? {} : { usage: {
          prompt_tokens: prompt, completion_tokens: estimate(message), total_tokens: prompt + estimate(message),
          ...(mode.cached ? { prompt_tokens_details: { cached_tokens: Math.floor(prompt / 2) } } : {}),
        } }),
      });
    }
    json(404, { error: { message: 'Not found' } });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${server.address().port}/v1`, model, requests,
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }) };
}
