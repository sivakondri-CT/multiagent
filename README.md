# PlaywrightPRO

Local workbench for functional browser QA. It runs separate Codex sessions with the local CLI's ChatGPT sign-in.

```sh
cd PlaywrightPRO
codex login status
npm install
npm run browser
npm start
```

Open http://127.0.0.1:4173. If the CLI is signed out, run `codex login` and select the ChatGPT account you want to use.

To watch Planner and Healer live, start the server with `PLAYWRIGHT_PRO_LIVE=1 npm start` from a terminal with access to your desktop. Live mode opens a separate browser window and skips video recording. To launch an installed Chrome or Edge, also set `PLAYWRIGHT_PRO_BROWSER_PATH` to the absolute path of its executable on the machine running the server.

The Browser activity panel shows Playwright MCP calls as they happen. When MCP saves a recording, the panel links to the browser replay. Recordings are stored in `runs/<id>/videos/`. A blocked Planner still saves its plan and explains the missing verification.

| Stage | Input | Output |
| --- | --- | --- |
| Planner | HTTP or HTTPS URL and requirements | Markdown with observed UI evidence and coverage gaps |
| Generator | URL and verified cases with locator evidence | Downloadable Python Playwright pytest module |
| Healer | Current spec and pasted Playwright failure | Revised spec for another verification run |

The server sends concise, stage-specific prompts. Planner and Healer use isolated Playwright MCP browsers. Generator receives the verified cases and locator evidence, and the workbench skips generation when the Planner verifies no cases.

Downloads are saved under `runs/<id>/`. The UI tracks runs for the lifetime of the server. In your Python environment, run `python -m pip install pytest-playwright` and `python -m playwright install chromium` once. After reviewing the generated test, run `python -m pytest runs/<id>/test_generated.py --headed` from this directory. Paste a failure back into the workbench for a repair attempt. This version uses guest flows and operator-run validation.

The Token usage panel shows reported input, cached input, and output counts for each agent attempt. Cached input is included in input. Select a saved run to view usage after a restart. Usage is stored locally in `runs/<id>/usage.json`.

Standalone Python scripts are under `generated/`. Run one from the repository root with a Python environment that has Playwright installed, for example `python generated/flipkart_iphone.py`.

The neighboring YouTube and browser clients separate named actions and browser lifecycle from reporting, and the Teams, Zoom, VLC, and Ookla scripts also keep run diagnostics separate from their application-specific actions. PlaywrightPRO applies that convention through stage-specific prompts, bounded worker runtime, and per-run artifacts.

References: [Playwright Test Agents](https://playwright.dev/docs/test-agents), [Playwright MCP](https://github.com/microsoft/playwright-mcp), [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode).
