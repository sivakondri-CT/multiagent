# Playwright Multi Agents

Local workbench for functional browser QA. It runs separate Planner, Generator, and Healer sessions on Codex (with the local CLI's ChatGPT sign-in) or entirely on your own vLLM server.

```sh
cd multiagent
codex login status
npm install
npm run browser
npm start
```

Open http://127.0.0.1:4173. If the CLI is signed out, run `codex login` and select the ChatGPT account you want to use.

To watch Planner, Generator and Healer live, start the server with `PLAYWRIGHT_PRO_LIVE=1 npm start` from a terminal with access to your desktop. Live mode opens a separate browser window and skips video recording. To launch an installed Chrome or Edge, also set `PLAYWRIGHT_PRO_BROWSER_PATH` to the absolute path of its executable on the machine running the server.

The dashboard updates live (Server-Sent Events, with polling as a fallback). A progress bar shows Planner → Generator → Tester → Healer → Verified with the current repair and pytest run, and **Cancel run** stops the agents, the browser and pytest. **Recent runs** lists the last 50 runs with their result; their state is kept in `runs/<id>/run.json`, so it survives a restart. The Browser activity panel shows Playwright MCP calls as they happen. When MCP saves a recording, the panel links to the browser replay. Recordings are stored in `runs/<id>/videos/`. A blocked Planner still saves its plan and explains the missing verification.

| Stage | Input | Output |
| --- | --- | --- |
| Planner | HTTP or HTTPS URL and requirements | Markdown with observed UI evidence and coverage gaps |
| Generator | URL and verified cases with locator evidence | Python Playwright pytest module, written after replaying each case in the browser |
| Tester | The module | Per-test pytest results, a screenshot and page snapshot for each failure |
| Healer | The module and the real pytest failure, or a pasted one | Repaired module, which the Tester runs again |

The server sends concise, stage-specific prompts. Planner and Healer use isolated Playwright MCP browsers. Generator receives the verified cases and locator evidence, and the workbench skips generation when the Planner verifies no cases.

A run is **Verified** only when pytest passes twice in a row on the same module. How the pipeline keeps generated code honest:

- **One browser setup.** The agents' Playwright MCP browser and pytest share a profile: 1280×720 viewport, `en-US`, 10 s action and 60 s navigation timeouts, and for Teams or Zoom a fake camera and microphone that are already allowed. The server writes it to `mcp-config.json` for MCP and appends the same settings to the end of the test file, so the downloaded or copied file runs the same way with plain `pytest file.py` in any folder. `pytest/conftest.py`, copied next to the module, only collects failure evidence.
- **A Generator that sees the page.** Like Playwright's own generator, it replays each verified case in the browser before it writes the test. The loop refuses an answer from a Generator or Healer that has not opened the page, because some vLLM servers ignore `tool_choice`.
- **Steps from the recording.** Playwright MCP records the Playwright code of every action an agent completes. The server converts it to Python with Playwright's own locator parser and generator, shows the model the Python, and keeps the list in `run.json`. Every `goto`, click, fill, press, check, select, hover and keyboard step in the test must be one of these recorded steps; a step no agent performed is rejected before pytest runs.
- **Checks from the recording.** The agents confirm results with Playwright MCP's verify tools (`browser_verify_element_visible`, `browser_verify_text_visible`, `browser_verify_value`, enabled with `--caps testing`), which record an `expect()` line just as actions record steps; a `browser_wait_for` on text counts too. Each recorded check is stored with the step it followed. Every `expect()` on an element in the test must match a check an agent confirmed right after the same step (by accessible name or text, or by role when it has none), so a heading seen on the pre-join screen cannot be asserted after joining. Checks at the start of a test or after `goto`, patterns, checks that an element is absent, and page-level checks are exempt.
- **Elements, not values.** A check is there to find the right element. Agents identify elements by what stays the same between runs: a test id, a role with a fixed name, a label, or a stable CSS selector. The agents see only the accessibility tree, so `browser-mcp.mjs` runs Playwright MCP with one more tool, `browser_inspect_element`. It runs one fixed function on an element, lists its id, test id, classes and parents, picks a CSS selector that finds only that element (leaving out generated-looking class names), and records a visibility check with it. A test that finds or checks an element by a measured value such as `"335.80"`, `"4"`, `"01:25"` or `"12 ms"` is rejected before pytest runs, unless the test typed that value itself.
- **Checks before running.** The module must define tests that each assert with `expect()`. Every `get_by_role`, `get_by_label`, `get_by_placeholder`, `get_by_text` and `get_by_title` locator must appear in a snapshot an agent saw; the pages are kept in `evidence.txt`. A repair may not remove assertions, may not change steps before a failing line or tests that passed, and may not turn a test into a copy of another. `expect()` on a plain value, exact clock or timer values, ARIA roles used as CSS selectors, `locator("title")` and `expect()` inside `try`/`except` (a check that can never fail) are rejected. A string `to_have_title()` must equal a page title the agents saw. All guesses found are reported to the Healer together, so one repair can fix them all.
- **Failure evidence.** For each failed test, the conftest saves a screenshot, the URL and the page's accessibility snapshot. The Healer gets these with the error, reproduces the failure in the browser and changes only the failing tests. A pass followed by a fail is reported as flaky and repaired the same way.

After `PLAYWRIGHT_PRO_REPAIR_ATTEMPTS` repairs (default 3) that still fail, or when the Healer cannot finish a repair (for example, it reaches its time limit), the run ends as **Not verified** with per-test results and the last pytest output. Only a version pytest passed twice is offered as a normal download; anything else is labelled **Not verified** and downloads as **Download unverified test**. **Repair history** shows each round and the Healer's changes as a diff. Tests run headless in Chromium with `.venv/bin/python` (or `PLAYWRIGHT_PRO_PYTHON`), a `PLAYWRIGHT_PRO_TEST_TIMEOUT_MS` limit per pytest run (default 600000), and no Langfuse, vLLM or OpenAI variables in their environment. Because the module runs on this machine, it may only import `playwright.sync_api`, `pytest`, `re`, `time`, `datetime`, `json`, `typing` and `urllib.parse`, and may not use `eval`, `exec`, `open`, dynamic attribute access or double-underscore names. A module that breaks these rules is not run and goes back to the Healer. This is a guard against accidental damage, not a sandbox.

For Teams or Zoom, enter the full HTTPS invitation URL and describe the flow in **Test requirements**. The Planner can explore the provider's browser join pages. Guest access and lobby admission depend on the organizer's settings. Zoom meeting links are opened in Zoom's web client (`app.zoom.us/wc/<id>/join`), because the `/j/` launcher tries to start the desktop app. Each test the Tester runs joins the meeting as a guest, so the host sees it in the participant list.

Downloads are saved under `runs/<id>/`. Set up the Python environment from the repository root with `python3 -m venv .venv`, `.venv/bin/python -m pip install pytest-playwright`, and `.venv/bin/python -m playwright install chromium`. The Tester needs this environment. To watch a verified test, run `.venv/bin/python -m pytest runs/<id>/test_generated.py --headed`. To repair a failure you see elsewhere, paste it into the workbench; the repair is tested the same way.

## Providers

Choose **Codex** or **vLLM** under *Model provider* when you start a run. Planner, Generator, and Healer use the same plan, Python download, browser activity, and repair interface with either provider.

**Codex** uses the local CLI's sign-in. The default model is `gpt-6.1-sol`. Set `PLAYWRIGHT_PRO_CODEX_MODEL` to use a different model. Codex stages have a 10-minute time limit, doubled for Teams and Zoom. Set `PLAYWRIGHT_PRO_CODEX_TIMEOUT_MS` to change the base limit.

**vLLM** runs every agent directly against your server. It needs no Codex executable or OpenAI credentials, and has no cloud fallback. Configure it with server environment variables:

```sh
VLLM_BASE_URL=http://gpu-host:8000/v1 VLLM_MODEL=your-served-model npm start
```

Export `VLLM_API_KEY` in the server environment if authentication is required. Start vLLM with tool calling enabled, for example `vllm serve <model> --enable-auto-tool-choice --tool-call-parser <parser>`. Add `--enable-prompt-tokens-details` to get cached-input counts. Optional: `VLLM_AGENT_TIMEOUT_MS` (default 600000; doubled for Teams and Zoom, where each agent joins and waits for admission) and `VLLM_MAX_TOKENS` (default 16384).

Before a vLLM run, the dashboard checks the endpoint in order: model discovery (`/models`, skipped if the server does not support it), a completion, and a tool call followed by its result. Each check shows passed, failed, or skipped, and vLLM runs stay blocked until all of them pass. Planner, Generator and Healer get a bounded set of Playwright MCP actions (navigate, snapshot, click, type, press key, wait, and the three verify tools). Navigation stays on the target origin or the same meeting provider's browser join pages. Each tool call's arguments are validated against the tool schema. The model gets an error back for each invalid call, and the attempt ends after the fourth. An agent has no request cap: it runs until it answers or reaches `VLLM_AGENT_TIMEOUT_MS`. Only the two latest page snapshots stay in full in the conversation, so long flows fit the context window. The readiness check caps each API request at 25 seconds and the full check at 90 seconds. Agent requests retry network errors, timeouts and 5xx answers twice with backoff. When a request gets no answer, the app reads vLLM's own counters (`/metrics`) for 10 seconds: if requests are running and not one token is produced, the engine is stuck, and the run or readiness check stops at once with a message to restart the vLLM server instead of retrying. A stuck engine still answers `/models` and `/health`, so only a completion shows it. When the model repeats the same action, the tool result tells it so and suggests another route or reporting the step as blocked. The browser is closed on success and on failure.

## Langfuse Cloud

Create a project and put its keys in a `.env` file at the project root, which is git-ignored, or export them in the server's shell. Shell variables take precedence.

```
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_BASE_URL=https://cloud.langfuse.com   # your project's region URL
LANGFUSE_TRACING_ENVIRONMENT=development       # optional, keeps test runs apart
LANGFUSE_CAPTURE_CONTENT=false                 # optional, see below
```

The dashboard shows whether tracing is on. Codex and vLLM runs produce the same trace shape:

- A trace per run (`plan-and-generate-test`) or repair (`repair-test`). Its input is the URL with the requirements or the failure; its output is the final stage, any error, and the generated test. The run ID is the session ID, so a run and its repairs are grouped under Sessions. Traces are tagged `codex` or `vllm` and `run` or `repair`.
- An `agent` observation per role (`planner`, `generator`, `healer`) with its prompt and result, and an `evaluator` observation (`run-tests`) for each pytest run with its result and output.
- `generation` observations with the model, model parameters and token usage. vLLM records one generation per request (`call-local-model`) with the message history it was sent and the reply, including tool calls and reasoning. Codex CLI reports only whole turns, so each Codex turn is one generation (`call-codex`) with the prompt, final answer and reasoning summaries.
- `tool` observations beside the generation that requested them: each browser action with its arguments and the page text the model received, and for Codex any shell command. Rejected tool calls and truncated vLLM turns are WARNING; failed work is ERROR with a short status message.

Meeting passcodes and tokens in URL parameters, bearer tokens and Langfuse keys are masked before export. Traced content includes the text of the pages the browser visited. Set `LANGFUSE_CAPTURE_CONTENT=false` to send only structure, timing, outcomes and usage. Self-hosted vLLM models have no price in Langfuse, so their traces show tokens without cost unless you add a model definition.

## Tests

`npm test` covers Langfuse export, the Tester's checks, and the vLLM workflow against a scripted OpenAI-compatible endpoint using Playwright MCP and pytest: a guessed module repaired to Verified, a flaky test, Cancel, live updates and run history. Use `npm run fixture` to start the local catalog for a manual run. Deployments using the Langfuse SDK require Node.js 22 or newer.

Standalone Python scripts are under `generated/`. Run one from the repository root with a Python environment that has Playwright installed, for example `python generated/flipkart_iphone.py`.

The neighboring YouTube and browser clients separate named actions and browser lifecycle from reporting, and the Teams, Zoom, VLC, and Ookla scripts also keep run diagnostics separate from their application-specific actions. Playwright Multi Agents applies that convention through stage-specific prompts, bounded worker runtime, and per-run artifacts.

References: [Playwright Test Agents](https://playwright.dev/docs/test-agents), [Playwright MCP](https://github.com/microsoft/playwright-mcp), [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode).
