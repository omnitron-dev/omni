import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProcessSpawner, type IWorkerHandle } from '@omnitron-dev/titan-pm';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import { expect, it, vi } from 'vitest';
import type { InternalGroupObservation } from '../../src/infrastructure/container-runtime.js';
import type { InternalGroupPin } from '../../src/shared/dto/internal-service.js';
import { internalNetworkSpec } from '../../src/infrastructure/internal-network.js';
import { internalServiceObserver, internalServicePlan } from '../../src/orchestrator/internal-service-observer.js';

it('binds the runtime reader to this fork before readiness and revokes it on disconnect', async () => {
  const labels = { 'omnitron.managed': 'true', 'omnitron.service': 'db', 'omnitron.project': 'catalog', 'omnitron.stack': 'test' };
  const network = { name: 'ledger', internal: true } as const;
  const plan = internalServicePlan({ project: 'catalog', stack: 'test' }, { project: 'catalog', stack: 'deployed' },
    'reports', { name: 'reports', version: '1', processes: [],
      omnitronConfig: { infrastructure: { db: { ports: {}, env: {}, docker: { network } } } } }, [{
      name: 'ledger-db', image: 'example:1', labels, ...internalNetworkSpec(network, labels),
      volumes: [], ports: [], environment: { PRIVATE: 'owner-only' }, restart: 'no',
    }])!;
  expect(JSON.stringify(plan)).not.toContain('owner-only');
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  const inspect = vi.fn(async (pins: readonly InternalGroupPin[]): Promise<InternalGroupObservation> => {
    expect(pins).toEqual(plan.pins);
    if (++reads === 7) { blocked.resolve(); await release.promise; }
    return { group: 'ledger', networkId: 'd'.repeat(64), containers: [{
      id: (reads === 3 ? 'c' : 'b').repeat(64), name: pins[0]!.name, status: 'running',
      imageId: 'sha256:' + 'e'.repeat(64), startedAt: '2025-01-01T00:00:00.000Z', volumes: [], ports: [],
    }] };
  });
  let handle: IWorkerHandle | undefined;
  const observeInternalServices = vi.fn((await internalServiceObserver({
    name: 'catalog/deployed/reports', bootstrap: './bootstrap.js', releaseRoot: '/fixture', internalServices: plan,
  }, {
    entrySha256: '1'.repeat(64), treeSha256: '2'.repeat(64), artifactSha256: '3'.repeat(64),
    releaseId: 'producer', manifestSha256: '4'.repeat(64),
    consumer: { app: 'reports', releaseId: 'installed', manifestSha256: 'a'.repeat(64) },
  }, () => () => {}, inspect, (id, pid) => {
    const fork = handle;
    return fork && (() => fork.id === id && fork.pid === pid && fork.isAlive());
  }))!);

  // As in Titan PM's startup tests, use its real fork without a Netron
  // listener. The fixture loads the runtime source through tsx.
  const directory = await mkdtemp(join(tmpdir(), 'internal-group-'));
  const logger = { trace: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as ILogger;
  const spawner = new ProcessSpawner(logger, { isolation: 'none', forwardChildLogs: false, advanced: { tempDir: directory } });
  const file = fileURLToPath(new URL('../fixtures/internal-group-reader.ts', import.meta.url));
  Object.assign(spawner, { forkWorkerPath: file });
  try {
    handle = await spawner.spawn(file, { startupTimeout: 8000, execArgv: ['--import', import.meta.resolve('tsx/esm')],
      env: { OMNITRON_PROJECT: 'untrusted', OMNITRON_STACK: 'untrusted', TSX_DISABLE_CACHE: '1' }, observeInternalServices });
    expect(inspect).toHaveBeenCalledTimes(2);
    const exited = once(handle.worker, 'exit');
    const forwarded = vi.fn();
    handle.onMessage!(forwarded);
    await handle.send!({ type: 'check' });
    await Promise.race([blocked.promise, exited.then(() => { throw Error('Reader exited before the final request'); })]);
    expect(observeInternalServices).toHaveBeenCalledTimes(6);
    for (const [input] of observeInternalServices.mock.calls)
      expect(input).toEqual({ pid: handle.pid, processId: handle.id, signal: expect.any(AbortSignal) });
    const signal = observeInternalServices.mock.lastCall![0].signal;
    expect(signal.aborted).toBe(false);
    handle.worker.disconnect();
    expect(await exited).toEqual([0, null]);
    expect(signal.aborted).toBe(true);
    expect(forwarded).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    if (handle?.isAlive()) await handle.terminate();
    await spawner.cleanup();
    await rm(directory, { recursive: true, force: true });
  }
});
