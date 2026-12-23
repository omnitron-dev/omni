import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const local = (file: string) => fileURLToPath(new URL(file, import.meta.url));

/** Exercise the actual fork entry, runtime, lifecycle and @OnShutdown discovery. */
async function runWorker(action: 'signal' | 'ipc' | 'exception' | 'rejection', foreign = false) {
  const root = mkdtempSync(join(tmpdir(), 'pm-'));
  try {
    const child = fork(local('../src/fork-worker.ts'), {
      silent: true,
      timeout: 20_000,
      killSignal: 'SIGKILL',
      execArgv: ['--import', 'tsx/esm'],
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: local('./fixtures/tsconfig.worker.json'),
        TITAN_WORKER_CONTEXT: JSON.stringify({
          processId: 'managed-application',
          processPath: local('./fixtures/managed-application.ts'),
          transport: { type: 'unix', path: join(root, 'pm.sock') },
          dependencies: { foreign, signalDuringStop: action === 'ipc' },
        }),
      },
    });
    let output = '';
    child.stdout!.on('data', (chunk) => { output += chunk; });
    child.stderr!.on('data', (chunk) => { output += chunk; });
    child.on('message', (message: { type: string; error?: { message: string; stack?: string } }) => {
      if (message.type === 'error') output += message.error?.stack ?? message.error?.message ?? 'Worker failed';
      if (message.type !== 'ready') return;
      if (action === 'signal') child.kill('SIGTERM');
      else child.send(action === 'ipc' ? { type: 'shutdown' } : action);
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    return { code, output };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('managed process shutdown', () => {
  it.each([
    ['signal', 0],
    ['ipc', 0],
    ['exception', 1],
    ['rejection', 1],
  ] as const)('runs one complete shutdown for %s', async (action, expected) => {
    const { code, output } = await runWorker(action);
    expect(code, output).toBe(expected);
    expect(output).not.toContain('existing process error-handlers');
    expect(output.match(/service-stopping|application-cleanup|service-stopped/g))
      .toEqual(['service-stopping', 'application-cleanup', 'service-stopped']);
  });

  it('keeps and reports an unrelated exception listener', async () => {
    const { code, output } = await runWorker('exception', true);
    expect(code, output).toBe(1);
    expect(output).toContain('existing process error-handlers');
    expect(output).toContain('foreign-listener');
    expect(output).toContain('service-stopped');
  });
});
