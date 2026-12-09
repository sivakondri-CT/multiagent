import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Browser actions available to Planner and Healer. Code-running MCP tools stay unavailable.
// The browser_verify_* tools check an element in the live page and record the expect() line for it, so a test's
// checks are copied from the browser the same way its steps are.
export const browserTools = ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type',
  'browser_press_key', 'browser_wait_for', 'browser_take_screenshot',
  'browser_verify_element_visible', 'browser_verify_text_visible', 'browser_verify_value',
  // Added by browser-mcp.mjs: the stable CSS selectors of an element, for elements whose text changes between runs.
  'browser_inspect_element'];

// Playwright MCP caps each timed browser wait at 30 seconds.
export const meetingWaitSeconds = 30;
export const meetingAdmissionTimeoutMs = 180_000;

const teamsPages = ['https://teams.microsoft.com', 'https://teams.cloud.microsoft', 'https://teams.live.com'];
const zoomOrigin = /^https:\/\/(?:[a-z0-9-]+\.)*zoom\.us$/;
const speedtestOrigins = ['https://speedtest.net', 'https://www.speedtest.net'];

export function meetingProvider(origin) {
  if (teamsPages.includes(origin)) return 'Teams';
  if (zoomOrigin.test(origin)) return 'Zoom';
  return null;
}

// Pages that turn the browser away as a bot. Retrying from there only adds automated attempts and makes the block
// last longer, so the run stops at the first one.
const blockPages = [
  [/Automated bots aren.t allowed to join this meeting/i, 'Zoom refused the guest as an automated bot ("Automated bots aren\'t allowed to join this meeting").'],
  [/verify (?:that )?you(?: are|'re) (?:a )?human|unusual traffic from your computer network/i, 'The site asked the browser to prove it is human.'],
];
export function siteBlock(text) {
  return blockPages.find(([pattern]) => pattern.test(text || ''))?.[1] ?? null;
}

// What a guest sees while waiting to be admitted. A test that fails there needs a person, not a repair.
const lobbyText = /Someone will let you in (?:shortly|when the meeting starts)|We['’]ve let them know you['’]re here|the meeting host will let you in soon|Waiting for the host to start/i;
export function meetingLobby(text) {
  return lobbyText.test(text || '') ? 'pytest\'s guest was left waiting to be admitted, so the in-call steps could not run. '
    + 'Let guests skip the lobby (Teams: Meeting options → Who can bypass the lobby → Everyone; Zoom: turn off the Waiting Room) '
    + 'or admit each test guest, then run the Healer again.' : null;
}

export function observeMeetingAdmission(state, evidence, steps) {
  const leaveButton = /^internal:role=button\[name="(?:Leave(?: (?:meeting|call))?|End(?: (?:meeting|call))?)"\]/i;
  state.lobbySeen ||= lobbyText.test(evidence);
  state.admitted ||= steps.some(step => ['click', 'expect'].includes(step.kind) && leaveButton.test(step.target));
}

export function meetingAdmissionBlock(origin, requirements, state, role) {
  const requested = /\b(?:call health|in[- ]call|(?:join|leave) (?:the |a |this )?(?:meeting|call))\b/i;
  if (!meetingProvider(origin) || !requested.test(requirements) || !state?.lobbySeen || state.admitted) return null;
  const agent = role === 'generator' ? 'Generator' : 'Planner';
  return `The ${agent} reached the meeting lobby but could not verify admission. An organizer must admit the guest before the requested in-call steps can be tested.`;
}

export function canNavigateTo(run, origin) {
  const provider = meetingProvider(run.origin);
  return origin === run.origin || (provider !== null && provider === meetingProvider(origin));
}

export function allowedOrigins(run) {
  // Both launcher pages load their browser client from other provider-operated hosts.
  const provider = meetingProvider(run.origin);
  if (provider === 'Teams') return [...teamsPages, 'https://*.teams.microsoft.com', 'https://*.teams.cloud.microsoft',
    'https://teams.public.onecdn.static.microsoft', 'https://login.microsoftonline.com', 'https://aadcdn.msftauth.net'];
  // Zoom's web client runs an invisible Google reCAPTCHA check before it admits a guest.
  if (provider === 'Zoom') return ['https://zoom.us', 'https://*.zoom.us', 'https://www.google.com', 'https://www.gstatic.com'];
  if (speedtestOrigins.includes(run.origin)) {
    // Ookla serves the client separately and selects a measurement host near the browser.
    return [...speedtestOrigins, 'https://r.cdnst.net', 'https://cdn.ziffstatic.com',
      'https://*.prod.hosts.ooklaserver.net:8080'];
  }
  const origins = [run.origin];
  if (run.origin === 'https://www.flipkart.com') origins.push('https://rukminim2.flixcart.com');
  return origins;
}

// Zoom's /j/ launcher tries to open the desktop app, which an automated browser cannot do.
// A meeting link is rewritten to the web client's join page, keeping the passcode.
export function zoomWebClient(url) {
  const id = /^\/(?:j|w|s|wc\/join)\/(\d{9,12})\/?$/.exec(url.pathname)?.[1];
  if (meetingProvider(url.origin) !== 'Zoom' || !id) return url;
  const web = new URL(`https://app.zoom.us/wc/${id}/join`);
  const pwd = url.searchParams.get('pwd');
  if (pwd) web.searchParams.set('pwd', pwd);
  return web;
}

// One browser setup for the agents' MCP browser and for pytest, so a step that works for an agent works in the test.
// Meeting pages get a fake camera and microphone that are already allowed, so no permission prompt appears.
export function browserProfile(run) {
  const meeting = meetingProvider(run.origin) !== null;
  const speedtest = speedtestOrigins.includes(run.origin);
  return {
    viewport: { width: 1280, height: 720 }, locale: 'en-US',
    permissions: meeting ? ['camera', 'microphone'] : [],
    args: meeting ? ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] : [],
    actionTimeoutMs: speedtest ? 30_000 : 10_000, navigationTimeoutMs: 60_000,
  };
}

export function playwrightMcp(run, { root, liveBrowser = false, browserExecutable } = {}) {
  const profile = browserProfile(run);
  const config = join(run.directory, 'mcp-config.json');
  mkdirSync(run.directory, { recursive: true });
  writeFileSync(config, JSON.stringify({ browser: {
    launchOptions: { args: profile.args },
    contextOptions: { viewport: profile.viewport, locale: profile.locale, permissions: profile.permissions },
  } }));
  // Playwright MCP records the Playwright code of each action (codegen), which becomes the test's steps.
  // The testing capability adds the browser_verify_* tools.
  const args = ['--config', config, '--browser', 'chromium', '--isolated', '--image-responses', 'omit', '--caps', 'testing',
    '--timeout-action', String(profile.actionTimeoutMs), '--timeout-navigation', String(profile.navigationTimeoutMs),
    '--allowed-origins', allowedOrigins(run).join(';'), '--output-dir', run.directory];
  if (!liveBrowser) args.push('--headless', '--save-video=800x600');
  if (browserExecutable) args.push('--executable-path', browserExecutable);
  // browser-mcp.mjs runs Playwright MCP and adds browser_inspect_element.
  return { command: process.execPath, args: [join(root, 'browser-mcp.mjs'), join(root, 'node_modules', '.bin', 'playwright-mcp'), ...args] };
}
