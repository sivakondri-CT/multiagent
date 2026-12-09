import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function codexTimeoutMs(meeting, value = process.env.PLAYWRIGHT_PRO_CODEX_TIMEOUT_MS) {
  const requested = Number(value);
  const base = Number.isSafeInteger(requested) && requested > 0 && requested <= 1_000_000_000
    ? requested : 600_000;
  return meeting ? base * 2 : base;
}

export function runCodexProcess(program, args, { cwd, env, input, onEvent, signal, timeoutMs, role }) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, env, signal: stop, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let processError;
    let killTimer;
    // Codex sends large browser snapshots as JSONL. Drain the stream without accumulating the transcript.
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event?.type) onEvent(event);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
    child.on('error', error => {
      processError = error;
      if (error.name === 'AbortError') {
        // Give the CLI a chance to close its browser, then stop waiting for inherited output pipes.
        killTimer = setTimeout(() => {
          child.kill('SIGKILL');
          child.stdout.destroy();
          child.stderr.destroy();
        }, 2000);
        killTimer.unref();
      }
    });
    child.once('close', (code, exitSignal) => {
      clearTimeout(killTimer);
      if (signal?.aborted) reject(signal.reason);
      else if (deadline.aborted) reject(new Error(
        `The Codex ${role} reached its ${Math.ceil(timeoutMs / 1000)}-second time limit. Increase PLAYWRIGHT_PRO_CODEX_TIMEOUT_MS to allow a longer run.`,
        { cause: deadline.reason }));
      else if (processError) reject(processError);
      else if (code !== 0) reject(new Error(stderr.trim() || `Codex exited with ${exitSignal ?? 'status ' + code}.`));
      else resolve();
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
