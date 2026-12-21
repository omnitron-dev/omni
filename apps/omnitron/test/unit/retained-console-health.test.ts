import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContainerState } from '../../src/infrastructure/types.js';
import type { RuntimeUpdatePlan } from '../../src/shared/dto/runtime-update.js';
import { runtimeUpdatePlanDigest } from '../../src/daemon/runtime-update.js';
import { consoleContainerName } from '../../src/webapp/console-container.js';
import { DockerHealthIndicator } from '../../src/monitoring/docker-health.indicator.js';

const instance = vi.hoisted(() => ({ home: '' }));
vi.mock('../../src/config/defaults.js', async original => {
  const defaults = await original<typeof import('../../src/config/defaults.js')>();
  return { ...defaults, get OMNITRON_HOME() { return instance.home || defaults.OMNITRON_HOME; } };
});

const id = (n: number) => n.toString(16).repeat(64);
const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const previous = { artifact: id(3), commit: 'c'.repeat(40) };
const target = { artifact: id(4), commit: 'd'.repeat(40) };

async function fixture() {
  const { home } = instance;
  const folder = path.join(home, 'runtime/local-updates');
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const write = (file: string, data: unknown) => fs.writeFile(path.join(folder, file), JSON.stringify(data), { mode: 0o600 });
  const publication = (containerId: string) => {
    const plan = { protocol: 1, instance: home, before: { console: previous.artifact, consoleCommit: previous.commit },
      consolePublication: { containerId }, target } as RuntimeUpdatePlan;
    return { protocol: 1, plan, digest: runtimeUpdatePlanDigest(plan) };
  };
  const old = { ...publication(id(1)), phase: 'rolled-back', restoreAttempted: true, updatedAt: time(5),
    consoleAllocation: { previous: { readyAt: time(4) } }, acceptance: { console: previous },
    phaseEnteredAt: { draining: time(1), stopping: time(2), 'rolled-back': time(5) } };
  const current = { ...publication(id(5)), phase: 'accepted', updatedAt: time(9),
    consoleAllocation: { target: { creation: 'second' } }, acceptance: { console: { ...target, containerId: id(2) } } };
  const archive = old.digest + '.json';
  await write(archive, old);
  await write('current.json', current);
  const name = consoleContainerName(home);
  const labels = { 'omnitron.managed': 'true', 'omnitron.internal': 'true', 'omnitron.service': 'omnitron-nginx', 'omnitron.instance-home': home };
  const mounts = [{ source: path.join(home, 'webapp/nginx/nginx.conf'), target: '/etc/nginx/nginx.conf', type: 'bind', readOnly: true }];
  const live: ContainerState = { name, containerId: id(2), status: 'running', health: 'healthy', image: 'proxy',
    labels: { ...labels, 'omnitron.creation': 'second' }, mounts };
  const stopped: ContainerState = { name: name + '-retained-' + old.digest.slice(0, 12), containerId: id(1), image: 'proxy',
    status: 'exited', startedAt: time(0), error: 'exit code 137', exit: { finishedAt: time(3), code: 137, oomKilled: false, engineError: false },
    labels, mounts };
  const check = (services = [live, stopped], requiredContainers: string[] = []) => new DockerHealthIndicator(
    () => null, async () => services, () => ({ stacks: [], unresolvedStacks: [], requiredContainers })).check();
  return { check, live, stopped, old, current, write, archive };
}

describe('Console retained during a completed local rollback', () => {
  beforeEach(async () => { instance.home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'console-check-'))); });
  afterEach(async () => { await fs.rm(instance.home, { recursive: true, force: true }); });

  it('reports historical exit data separately from current failures without exposing private labels or mounts', async () => {
    const { check, stopped } = await fixture();
    const out = await check();
    expect(out.status).toBe('healthy');
    expect(out.details).toMatchObject({ retained: [stopped.name], running: 1, services: [{}, { intent: 'retained', exit: { code: 137 } }] });
    expect(JSON.stringify(out)).not.toContain(instance.home);
    expect(JSON.stringify(out)).not.toContain('omnitron.creation');
  });

  it('requires an unambiguous validated archive and a later accepted publication', async () => {
    const { check, old, current, archive, write } = await fixture();
    for (const change of [{ phase: 'restoring' }, { acceptance: { console: target } }, { restoreAttempted: false },
      { phaseEnteredAt: { ...old.phaseEnteredAt, draining: time(4) } }, { updatedAt: time(3) },
      { plan: { ...old.plan, instance: '/' } }, { digest: id(9) }]) {
      await write(archive, { ...old, ...change });
      expect((await check()).status).toBe('degraded');
    }
    await write(archive, old);
    await write('current.json', { ...current, phase: 'starting' });
    expect((await check()).status).toBe('degraded');
    await write('current.json', current);
    await write(old.digest.slice(0, 12) + '0'.repeat(52) + '.json', old);
    expect((await check()).status).toBe('degraded');
  });

  it('does not excuse a missing, mismatched or unhealthy replacement or an explicit requirement', async () => {
    const { check, live, stopped } = await fixture();
    expect((await check([stopped])).status).toBe('degraded');
    for (const change of [{ health: 'unhealthy' as const }, { containerId: id(8) }, { labels: {} }, { mounts: [] }]) {
      expect((await check([{ ...live, ...change }, stopped])).status).toBe('degraded');
    }
    expect((await check([live, stopped], [stopped.name])).status).toBe('unhealthy');
  });

  it('never infers retirement from the name or labels alone', async () => {
    const { check, live, stopped } = await fixture();
    const changes: Partial<ContainerState>[] = [
      { containerId: id(7) }, { labels: { ...stopped.labels, 'omnitron.instance-home': '/other' } },
      { project: 'example' }, { name: stopped.name + '-copy' }, { mounts: [] }, { status: 'created' },
      { startedAt: time(7) }, { exit: { ...stopped.exit!, finishedAt: time(6) } },
      { exit: { ...stopped.exit!, oomKilled: true } }, { exit: { ...stopped.exit!, engineError: true } },
    ];
    for (const change of changes) expect((await check([live, { ...stopped, ...change }])).status).toBe('degraded');
  });
});
