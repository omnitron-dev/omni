import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { expect, it, vi } from 'vitest';
import { ReadinessMonitor } from '../../src/health/readiness.js';
import { observeStackHealth, type HealthAnswers } from '../../src/project/stack-health.js';
import { nodePlacement, observeStack } from '../../src/project/stack-observation.js';
import { ProjectService } from '../../src/services/project.service.js';
import { stackHealthReading } from '../../src/shared/stack-reading.js';
import type { IStackInfo } from '../../src/shared/dto/project.js';
const info = { type: 'local', status: 'running', apps: [
  { name: 'api', handleKey: 'sample/dev/api', status: 'online' },
  { name: 'worker', handleKey: 'sample/dev/worker', status: 'online' },
] } as IStackInfo;
const good = { status: 'healthy', checks: [] };
const at = '2026-11-04T00:00:00.000Z';
it('keeps online lifecycle separate from a failing application', () => {
  const result = observeStackHealth(info, new Map([['local', {
    'sample/dev/api': good, 'sample/dev/worker': { status: 'unhealthy', checks: [{ name: 'source', status: 'fail', message: 'Source contract rejected' }] },
  }]]), at);
  expect(result.status).toBe('running');
  expect(result.health?.status).toBe('unhealthy');
  expect(result.apps.map(app => app.health)).toEqual(['healthy', 'unhealthy']);
  expect(stackHealthReading(result.health).findings[0]?.checks[0]?.message).toBe('Source contract rejected');
});
it('does not promote missing, foreign or unreadable health to healthy', () => {
  for (const answers of [null, {}, { 'different/dev/api': good, 'sample/dev/worker': good }]) {
    expect(observeStackHealth(info, new Map([['local', answers]]), at).health?.status).toBe('unknown');
  }
});

it('retains HTTP failure times across cached reads only for the current local generation and excludes transport errors', async () => {
  const requests: number[] = [];
  const server = createServer((_request, response) => {
    requests.push(Date.now());
    response.writeHead(503, { connection: 'close' });
    response.end();
  });
  const close = async () => {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    await closed;
  };
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected a loopback TCP listener');
    const app = { ...info.apps[0]!, generation: 'current' };
    const current = { ...info, apps: [app] };
    const monitor = new ReadinessMonitor();
    const entry = { name: app.handleKey, readiness: { intervalMs: 1000, probes: [
      { type: 'http' as const, name: 'ready', url: `http://127.0.0.1:${address.port}/ready` },
    ] } };
    const measure = () => monitor.check(app, entry, app.generation);
    const observe = (answer: HealthAnswers[string], inventory: IStackInfo = current) =>
      observeStackHealth(inventory, new Map([['local', { [app.handleKey]: answer }]]), new Date().toISOString()).health!.apps[0]!;

    const first = await measure();
    const sample = observe({ ...first, generation: app.generation });
    expect(sample.status).toBe('unhealthy');
    expect(sample.checks[0]?.message).toContain('returned 503');
    expect(first.failedProbes).toEqual([{ probe: 'ready', measuredAt: expect.any(Number) }]);
    const measuredAt = first.failedProbes![0]!.measuredAt;
    expect(measuredAt).toBeGreaterThanOrEqual(requests[0]!);
    expect(measuredAt).toBeLessThanOrEqual(first.timestamp);
    expect(sample.failedProbes).toEqual([{ probe: 'ready', measuredAt }]);
    const cached = await measure();
    expect(requests).toHaveLength(1);
    expect(observe({ ...cached, generation: app.generation }).failedProbes).toEqual([{ probe: 'ready', measuredAt }]);

    expect(observe({ ...first, generation: 'previous' }).failedProbes).toBeUndefined();
    expect(observe(first).failedProbes).toBeUndefined();
    expect(observe({ ...first, generation: app.generation }, info).failedProbes).toBeUndefined();
    expect(observe({ generation: app.generation, status: first.status, checks: first.checks }).failedProbes).toBeUndefined();

    await delay(1050);
    const second = await measure();
    expect(requests).toHaveLength(2);
    expect(second.failedProbes?.[0]?.measuredAt).toBeGreaterThan(measuredAt);
    expect(second.failedProbes?.[0]?.measuredAt).toBeGreaterThanOrEqual(requests[1]!);
    expect(observe({ ...second, generation: app.generation }).failedProbes).toEqual(second.failedProbes);

    await close();
    await delay(1050);
    const disconnected = await measure();
    expect(disconnected.failedProbes).toBeUndefined();
    const unavailable = observe({ ...disconnected, generation: app.generation });
    expect(unavailable.status).toBe('unhealthy');
    expect(unavailable.checks[0]?.message).toContain('http_unavailable');
    expect(unavailable.failedProbes).toBeUndefined();
    expect(requests).toHaveLength(2);
  } finally {
    await close();
  }
}, 10_000);

it('accepts legacy readings but never joins a remote sample to an unverified generation', () => {
  const remote = { ...info, type: 'cluster', placements: [{ nodeKey: 'a', appsObserved: true,
    apps: [{ name: 'api', expected: true, process: { name: 'sample/dev/api', status: 'online', generation: 'new' } },
      { name: 'worker', expected: true, process: { name: 'sample/dev/worker', status: 'online' } }] }] } as IStackInfo;
  const observe = (api: typeof good & { generation?: string }, worker = good) =>
    observeStackHealth(remote, new Map([['a', { 'sample/dev/api': api, 'sample/dev/worker': worker }]]), at);
  expect(observe(good).health?.status).toBe('healthy');
  const matched = { ...good, generation: 'new' };
  expect(observe(matched).health?.status).toBe('healthy');
  expect(observe(matched, matched).apps[1]?.health).toBe('unknown');
  for (const generation of ['old', '']) {
    const result = observe({ ...good, generation });
    expect(result.health?.status).toBe('unknown');
    expect(result.health?.apps[0]?.checks[0]?.message).toContain('generation');
  }
});

it('preserves the original failure time through owner, daemon RPC and the selected remote slot on cached reads', async () => {
  const { DaemonRpcService } = await import('../../src/daemon/daemon.rpc-service.js');
  const { OrchestratorService } = await import('../../src/orchestrator/orchestrator.service.js');
  const { AppHandle } = await import('../../src/orchestrator/app-handle.js');
  const cwd = await mkdtemp(join(tmpdir(), 'remote-health-'));
  try {
    const name = 'sample/deployed/api', runId = 'current', file = 'health.json';
    const measuredAt = Date.now() - 1000;
    const handle = new AppHandle({ name, cwd, readiness: { intervalMs: 60_000,
      probes: [{ type: 'heartbeat', name: 'cycle', file, maxAgeMs: 60_000 }] } }, 'classic');
    handle.healthRunId = runId;
    handle.status = 'online';
    await writeFile(join(cwd, file), JSON.stringify({ schemaVersion: 1, timestamp: measuredAt, runId,
      status: 'unhealthy', checks: [{ name: 'work', status: 'fail' }] }));
    const owner = new OrchestratorService(createNullLogger(), {} as never, {} as never, cwd);
    Object.assign(owner, { handles: new Map([[name, handle]]) });
    const rpc = new DaemonRpcService(owner, {} as never, {} as never, {} as never, {} as never);
    const host = { host: 'example.invalid', role: 'app' as const };
    const remote: IStackInfo = { ...info, type: 'remote', name: 'test', apps: [info.apps[0]!], nodes: [],
      config: { type: 'remote', apps: ['api'], nodes: [host] } };
    const evidence = [{ probe: 'cycle', measuredAt }];
    for (const poll of [1, 2]) {
      const time = new Date(measuredAt + 1000 * poll).toISOString();
      const placement = nodePlacement('sample', remote, host, owner.list(), null, time, 'deployed');
      const { apps } = await rpc.getHealth({ name });
      expect(apps[name]).toMatchObject({ generation: handle.generation, failedProbes: evidence });
      const view = observeStackHealth(observeStack(remote, [placement]), new Map([[placement.nodeKey, apps]]), time);
      expect(view.health?.apps[0]?.failedProbes).toEqual(evidence);
      if (poll === 1) await rm(join(cwd, file));
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it('accepts only generation-bound, unambiguous remote failures and exposes no extra probe fields', () => {
  const name = 'sample/deployed/api';
  const remote = { ...info, type: 'remote', placements: [{ nodeKey: 'a', appsObserved: true,
    apps: [{ name: 'api', expected: true, process: { name, status: 'online', generation: 'current' } }] }] } as IStackInfo;
  const observe = (answer: HealthAnswers[string]) =>
    observeStackHealth(remote, new Map([['a', { [name]: answer }]]), at).health!.apps[0]!;
  const failure = { probe: 'ready', measuredAt: Date.parse(at) - 100, url: 'sensitive', debug: 'private' };
  const legacy = { status: 'unhealthy', checks: [{ name: 'ready', status: 'fail' }] };
  const current = { ...legacy, generation: 'current', failedProbes: [failure] };
  expect(observe(current).failedProbes).toEqual([{ probe: 'ready', measuredAt: failure.measuredAt }]);
  expect(observe({ ...current, generation: 'old' }).status).toBe('unknown');
  for (const answer of [null, legacy, { ...legacy, generation: 'current' }, { ...legacy, failedProbes: [failure] },
    { ...current, status: 'healthy' }, { ...current, generation: 'old' }, { ...current, failedProbes: [failure, failure] },
    { ...current, failedProbes: [{ ...failure, measuredAt: NaN }] }, { ...current, failedProbes: [{ ...failure, probe: ' ' }] }])
    expect(observe(answer).failedProbes).toBeUndefined();
});
it('rejects stale local owner samples when the process inventory itself looks stable', async () => {
  const current = { ...info, apps: info.apps.map(app => ({ ...app, generation: 'new' })) };
  const service: ProjectService = Object.assign(Object.create(ProjectService.prototype), {
    orchestrator: { getHealth: async () => ({
      'sample/dev/api': { ...good, generation: 'old' }, 'sample/dev/worker': { ...good, generation: 'new' },
    }) },
    getStack: () => current,
  });
  const result = await service.withRemoteAppStatuses('sample', current);
  expect(result.apps.map(app => app.health)).toEqual(['unknown', 'healthy']);
});
it('preserves every physical replica and identifies a missing node observation', () => {
  const remote = { ...info, type: 'cluster', placements: ['a', 'b'].map(nodeKey => ({ nodeKey, appsObserved: true,
    apps: [{ name: 'api', expected: true, process: { name: 'sample/dev/api', status: 'online' } }] })) } as IStackInfo;
  const result = observeStackHealth(remote, new Map([['a', { 'sample/dev/api': good }], ['b', null]]), at);
  expect(result.health?.apps).toHaveLength(2);
  expect(result.health?.apps[1]).toMatchObject({ node: 'b', status: 'unknown' });
  expect(result.health?.status).toBe('unknown');
  expect(result.apps[0]?.health).toBe('unknown');
});

it('coalesces concurrent owner reads and refuses pre-restart health for a replacement process', async () => {
  let finish!: (value: Record<string, typeof good>) => void;
  const getHealth = vi.fn(() => new Promise<Record<string, typeof good>>(resolve => { finish = resolve; }));
  let current = { ...info, apps: info.apps.map(app => ({ ...app, pid: 10, restarts: 0 })) };
  const service: ProjectService = Object.assign(Object.create(ProjectService.prototype), {
    orchestrator: { getHealth }, getStack: () => current,
  });
  const first = service.withRemoteAppStatuses('sample', current);
  const second = service.withRemoteAppStatuses('sample', current);
  await Promise.resolve();
  expect(getHealth).toHaveBeenCalledTimes(1);
  current = { ...current, apps: current.apps.map(app => app.name === 'api' ? { ...app, pid: 11, restarts: 1 } : app) };
  finish({ 'sample/dev/api': good, 'sample/dev/worker': good });
  for (const result of await Promise.all([first, second])) {
    expect(result.apps[0]).toMatchObject({ pid: 11, health: 'unknown' });
    expect(result.apps[1]?.health).toBe('healthy');
  }
  getHealth.mockRejectedValueOnce(new Error('Owner disconnected'));
  expect((await service.withRemoteAppStatuses('sample', current)).health?.status).toBe('unknown');
  expect(getHealth).toHaveBeenCalledTimes(2);
});
it('a deliberately stopped stack is not an unhealthy application', () => {
  const stopped = { ...info, status: 'stopped', apps: info.apps.map(app => ({ ...app, status: 'stopped' })) } as IStackInfo;
  expect(observeStackHealth(stopped, new Map(), at).health?.status).toBe('not-running');
});

it('does not transfer health between pool generations with no main PID or restart counter change', async () => {
  const previous = { ...info, apps: info.apps.map(app => ({ ...app, generation: 'old', pid: null, restarts: 0 })) };
  const current = { ...previous, apps: previous.apps.map(app => ({ ...app, generation: 'current' })) };
  const service: ProjectService = Object.assign(Object.create(ProjectService.prototype), {
    orchestrator: { getHealth: async () => ({ 'sample/dev/api': good, 'sample/dev/worker': good }) },
    getStack: () => current,
  });
  const result = await service.withRemoteAppStatuses('sample', previous);
  expect(result.health?.status).toBe('unknown');
  expect(result.apps.map(app => app.health)).toEqual(['unknown', 'unknown']);
});
