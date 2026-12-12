import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createContainer, execInContainer, removeContainer, restartContainer, reviewedContainerState } from '../../src/infrastructure/container-runtime.js';
import { LONG_REQUEST_TIMEOUT } from '../../src/shared/dto/services.js';
import { waitForProvisionedContainers } from '../../src/infrastructure/provisioning-outcome.js';

// Explicit opt-in. The local image is never pulled. No host ports or shared data.
it.runIf(process.env['OMNITRON_NATIVE_DOCKER_TEST'] === '1')('keeps one real Redis generation through a negative probe and observes the next after restart', async ({ onTestFinished, signal }) => {
  const project = 'probe-' + randomUUID();
  const scope = { project, stack: 'isolated' };
  const name = project + '-cache';
  const data = await mkdtemp(join(tmpdir(), 'omnitron-probe-'));
  // Vitest can time out before Docker acknowledges create. Keep cleanup alive
  // until the in-flight allocation settles, including a lost reply.
  let allocation: Promise<string> | undefined;
  onTestFinished(async () => {
    const id = await allocation?.catch(() => undefined);
    const owned = await reviewedContainerState(id ?? name);
    if (owned) {
      expect(owned).toMatchObject({ ...scope, name, image: 'redis:7-alpine', containerId: expect.stringMatching(/^[a-f0-9]{64}$/) });
      await removeContainer(owned.containerId!, { graceful: true });
      expect(await reviewedContainerState(owned.containerId!)).toBeNull();
    }
    await rm(data, { force: true, recursive: true });
  }, LONG_REQUEST_TIMEOUT + 240_000);
  allocation = createContainer({
    name, image: 'redis:7-alpine', network: 'none', restart: 'no', stopTimeoutSeconds: 180, ports: [],
    labels: { 'omnitron.project': project, 'omnitron.stack': scope.stack }, environment: {},
    volumes: [{ source: data, target: '/data' }], command: ['redis-server', '--appendonly', 'yes'],
    healthCheck: { test: ['CMD-SHELL', 'redis-cli --raw get ready | grep -qx yes'], interval: '1s', timeout: '1s', retries: 1 },
  }, { fullId: true, pull: 'never' });
  const target = await allocation;
  signal.throwIfAborted();
  await expect.poll(async () => (await reviewedContainerState(target))?.health, { timeout: 25_000, interval: 500 }).toBe('unhealthy');
  const first = await reviewedContainerState(target);
  expect(first).toMatchObject({ ...scope, name, status: 'running', containerId: target, startedAt: expect.any(String) });
  const pending = { ready: false, missing: [], failed: [{ name, status: 'running', containerId: target,
    createdContainerStartedAt: first!.startedAt, startupRemainingMs: 30_000, error: 'container health probe is unhealthy' }] };
  signal.throwIfAborted();
  expect(await execInContainer(target, ['redis-cli', 'set', 'ready', 'yes'])).toBe('OK');
  const inspect = async () => [(await reviewedContainerState(target))!];
  expect(await waitForProvisionedContainers(pending, scope, inspect)).toBe(true);
  signal.throwIfAborted();
  await restartContainer(target);
  expect(await waitForProvisionedContainers(pending, scope, inspect)).toBe(false);
  await expect.poll(async () => (await reviewedContainerState(target))?.health, { timeout: 25_000, interval: 500 }).toBe('healthy');
  expect(await execInContainer(target, ['redis-cli', 'get', 'ready'])).toBe('yes');
}, 120_000);
