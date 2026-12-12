import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createContainer, execInContainer, removeContainer, restartContainer, reviewedContainerState } from '../../src/infrastructure/container-runtime.js';
import { waitForProvisionedContainers } from '../../src/infrastructure/provisioning-outcome.js';

// Explicit opt-in. The local image is never pulled. No host ports or shared data.
it.runIf(process.env['OMNITRON_NATIVE_DOCKER_TEST'] === '1')('keeps one real Redis generation through a negative probe and observes the next after restart', async () => {
  const project = 'probe-' + randomUUID();
  const scope = { project, stack: 'isolated' };
  const name = project + '-cache';
  const data = await mkdtemp(join(tmpdir(), 'omnitron-probe-'));
  let id: string | undefined;
  try {
    id = await createContainer({
      name, image: 'redis:7-alpine', network: 'none', restart: 'no', stopTimeoutSeconds: 180, ports: [],
      labels: { 'omnitron.project': project, 'omnitron.stack': scope.stack }, environment: {},
      volumes: [{ source: data, target: '/data' }], command: ['redis-server', '--appendonly', 'yes'],
      healthCheck: { test: ['CMD-SHELL', 'redis-cli --raw get ready | grep -qx yes'], interval: '1s', timeout: '1s', retries: 1 },
    }, { fullId: true, pull: 'never' });
    const target = id;
    await expect.poll(async () => (await reviewedContainerState(target))?.health, { timeout: 25_000, interval: 500 }).toBe('unhealthy');
    const first = await reviewedContainerState(target);
    expect(first).toMatchObject({ ...scope, name, status: 'running', containerId: id, startedAt: expect.any(String) });
    const pending = { ready: false, missing: [], failed: [{ name, status: 'running', containerId: id,
      createdContainerStartedAt: first!.startedAt, startupRemainingMs: 30_000, error: 'container health probe is unhealthy' }] };
    expect(await execInContainer(target, ['redis-cli', 'set', 'ready', 'yes'])).toBe('OK');
    const inspect = async () => [(await reviewedContainerState(target))!];
    expect(await waitForProvisionedContainers(pending, scope, inspect)).toBe(true);
    await restartContainer(target);
    expect(await waitForProvisionedContainers(pending, scope, inspect)).toBe(false);
    await expect.poll(async () => (await reviewedContainerState(target))?.health, { timeout: 25_000, interval: 500 }).toBe('healthy');
    expect(await execInContainer(target, ['redis-cli', 'get', 'ready'])).toBe('yes');
  } finally {
    if (id) {
      await removeContainer(id, { graceful: true });
      expect(await reviewedContainerState(id)).toBeNull();
    }
    await rm(data, { force: true, recursive: true });
  }
}, 120_000);
