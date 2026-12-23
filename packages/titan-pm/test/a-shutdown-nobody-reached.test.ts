/**
 * Before the runtime takes ownership, Node must still reach other startup
 * listeners. A synchronous exit from the fork's first listener would skip
 * every cleanup handler registered after it.
 */

import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FIXTURE = fileURLToPath(new URL('./fixtures/a-shutdown-owner-after-the-last-resort.ts', import.meta.url));

interface Run {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Run the fixture in a real process — the ordering under test is Node's. */
function run(mode: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', FIXTURE, mode], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b) => (stdout += String(b)));
    child.stderr.on('data', (b) => (stderr += String(b)));
    child.on('close', (code) => resolve({ stdout, stderr, code }));
  });
}

describe('a shutdown nobody reached', () => {
  it('a programming error still reaches the handlers that close things down', async () => {
    const { stdout, stderr } = await run('programming-error');

    expect(stdout, 'the application was never told to shut down').toContain('application-shutdown');
    expect(stdout, "the service's own __shutdown never ran").toContain('service-shutdown');
    // The fatal line is still written: yielding is not going quiet.
    expect(stderr).toMatch(/Uncaught exception in fork-worker/);
  }, 30_000);

  it('an operational error leaves the process running, as it always did', async () => {
    // Control: a database blip must not end the worker — its clients
    // reconnect. This is the branch that must not change.
    const { stdout, code } = await run('operational-error');

    expect(stdout).toContain('still-running');
    expect(code, 'the worker finished on its own terms').toBe(0);
  }, 30_000);

  it('an owner that never finishes does not keep the process alive', async () => {
    // Control the other way: yielding must not become hanging. When nothing
    // completes the shutdown, the window is enforced.
    const { stdout, stderr, code } = await run('owner-hangs');

    expect(stdout).toContain('owner-started');
    expect(stderr).toMatch(/No shutdown owner finished/);
    expect(code).toBe(1);
  }, 30_000);
});
