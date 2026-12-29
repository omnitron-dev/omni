import { stackFixture, stackAppFixture } from '../helpers/stack-fixture.js';
import { expect, it } from 'vitest';
import { accountsForPartialStart } from '../../src/project/remote-release-deployment.js';
import { readReleaseDeploymentState, readSourcePublication, stackDeploymentHistory, readStackRelease } from '../../src/shared/release-reading.js';
import type { IStackInfo } from '../../src/shared/dto/project.js';
import type { ReleaseDeploymentDto } from '../../src/shared/dto/services.js';

const deployment: ReleaseDeploymentDto = { project: 'sample', stack: 'test', at: '2026-09-30T00:00:00Z',
  release: 'sample-old', releaseUnnamed: false, source: 'operator', actorId: null, projectCommit: null, omniCommit: null };
const stack = (name: string, status: 'running' | 'stopped', runtimeScope?: IStackInfo['runtimeScope']): IStackInfo => stackFixture(name, {
  type: name === 'dev' ? 'local' : 'remote', status, ...(runtimeScope && { runtimeScope }),
  apps: [stackAppFixture('main', { status: status === 'running' ? 'online' : 'stopped' })],
  nodes: [{ host: 'node', port: 9700, role: 'worker', label: null, daemonRole: 'slave', connected: true, lastSeen: null, syncStatus: null }],
});

it('keeps stopped local execution and running remote execution separate from recorded releases', async () => {
  const report = await readReleaseDeploymentState('sample', {
    stacks: async () => [stack('dev', 'stopped'), stack('test', 'running')],
    deployments: async () => ({ known: true, deployments: [deployment] }),
  });
  expect(report.stacks[0]).toMatchObject({ status: 'stopped', apps: { online: 0, total: 1 }, runningRelease: 'not-running', history: { known: true, last: null } });
  expect(report.stacks[1]).toMatchObject({ status: 'running', apps: { online: 1, total: 1 }, runningRelease: 'unreported', history: { known: true, last: deployment } });
  expect(report.stacks[1]).not.toHaveProperty('release', 'sample-old');
});

it('resolves imported configuration history through the retained runtime scope', () => {
  const info = stack('production', 'running', { project: 'sample-legacy', stack: 'default' });
  const old = { ...deployment, project: 'sample-legacy', stack: 'default' };
  const newer = { ...deployment, stack: 'production', at: '2026-10-01T00:00:00Z', release: 'sample-new' };
  expect(stackDeploymentHistory('sample', info, { known: true, deployments: [old, newer] })).toEqual({ known: true, last: newer });
  expect(stackDeploymentHistory('another', stack('production', 'running'), { known: true, deployments: [old, newer] })).toEqual({ known: true, last: null });
  expect(stackDeploymentHistory('sample', info, { known: true, deployments: [old, { ...newer, at: old.at }] })).toMatchObject({ known: false });
});

it('preserves inventory when history fails, and never treats a failed inventory read as no configured stacks', async () => {
  const missingHistory = await readReleaseDeploymentState('sample', { stacks: async () => [stack('test', 'running')], deployments: async () => { throw new Error('offline'); } });
  expect(missingHistory.inventory.known).toBe(true);
  expect(missingHistory.stacks[0]!.history.known).toBe(false);
  const missingInventory = await readReleaseDeploymentState('sample', { stacks: async () => { throw new Error('offline'); }, deployments: async () => ({ known: true, deployments: [deployment] }) });
  expect(missingInventory.inventory.known).toBe(false);
  expect(missingInventory.history.known).toBe(true);
});

it('describes Git publication as build-time evidence, never a localhost deployment', () => {
  const reading = readSourcePublication({ project: false, omni: true }, 'sample');
  expect(reading.label).toBe('Git: unpublished source');
  expect(reading.detail).toContain('separate from where applications are deployed');
  const unknown = readSourcePublication({ project: null, omni: true }, 'sample');
  expect(unknown.state).toBe('unknown');
  expect(unknown.detail).toContain('does not establish that the source is unpublished');
  expect(readSourcePublication({ project: true, omni: true }, 'sample').detail).toContain('does not check current availability');
});

it('scopes history to logical and retained namespaces and preserves unknown process state', async () => {
  const uncertain = stack('dev', 'stopped');
  uncertain.apps[0]!.status = 'unknown';
  const report = await readReleaseDeploymentState('sample', {
    stacks: async () => [uncertain, stack('prod', 'running', { project: 'sample-legacy', stack: 'default' })],
    deployments: async () => ({ known: true, deployments: [deployment,
      { ...deployment, project: 'unrelated' }, { ...deployment, project: 'sample-legacy', stack: 'default' }] }),
  });
  expect(report.history.known && report.history.deployments.map(row => row.project)).toEqual(['sample', 'sample-legacy']);
  expect(report.stacks[0]).toMatchObject({ runningRelease: 'unreported', apps: { unknown: 1 } });
});

const receipt = (releaseId = 'sample-current') => ({ state: 'confirmed' as const, releaseId,
  manifestSha256: 'a'.repeat(64), artifactSha256: 'b'.repeat(64), observedAt: '2026-11-02T00:00:00Z',
  launchId: 'launch-1', basis: 'verified-launch' as const });
const placement = (nodeKey: string, evidence: unknown = receipt()) => ({
  nodeKey, appsObserved: true,
  apps: [{ name: 'main', expected: true, process: { name: 'sample/deployed/main', status: 'online', pid: 123, release: evidence } }],
});

it('groups separately produced applications by their verified consumer selection without hiding producer identity', () => {
  const current = stack('dev', 'running');
  const consumer = { releaseId: 'consumer', manifestSha256: 'c'.repeat(64), app: 'main' };
  current.apps = [
    stackAppFixture('sample/dev/main', { pid: 123, status: 'online', release: { ...receipt('producer-a'), consumer } }),
    stackAppFixture('sample/dev/worker', { pid: 124, status: 'online', release: { ...receipt('producer-b'), consumer: { ...consumer, app: 'worker' } } }),
  ];
  expect(readStackRelease(current)).toMatchObject({ runningRelease: 'confirmed', releaseEvidence: {
    releases: [{ releaseId: 'consumer', manifestSha256: 'c'.repeat(64) }], verified: 2,
    observations: [{ releaseId: 'producer-a', consumer }, { releaseId: 'producer-b' }],
  } });
  current.apps[1]!.release = { ...receipt('producer-a'), manifestSha256: 'd'.repeat(64), consumer: { ...consumer, app: 'worker' } };
  expect(readStackRelease(current).runningRelease).toBe('modified');
});

it('never uses a malformed consumer claim or deployment history to manufacture launch confirmation', () => {
  const current = stack('dev', 'running');
  for (const consumer of [null, { releaseId: 'consumer', manifestSha256: 'c'.repeat(64), app: 'another' },
    { releaseId: 'consumer', manifestSha256: 'invalid', app: 'main' }]) {
    current.apps = [{ name: 'main', pid: 123, status: 'online', release: { ...receipt('producer'), consumer } }] as IStackInfo['apps'];
    expect(readStackRelease(current)).toMatchObject({ runningRelease: 'unreported', releaseEvidence: { verified: 0, releases: [] } });
  }
  current.apps = [stackAppFixture('main', { pid: 123, status: 'online', release: { state: 'unreported', reason: 'legacy owner' } })];
  expect(readStackRelease(current).runningRelease).toBe('unreported');
});

it('retains different selected consumers as mixed even when their producer archive is identical', () => {
  const current = stack('test', 'running');
  current.placements = [placement('a', { ...receipt(), consumer: { releaseId: 'consumer-a', manifestSha256: 'c'.repeat(64), app: 'main' } }),
    placement('b', { ...receipt(), consumer: { releaseId: 'consumer-b', manifestSha256: 'd'.repeat(64), app: 'main' } })] as NonNullable<IStackInfo['placements']>;
  expect(readStackRelease(current).runningRelease).toBe('mixed');
});

it('reads verified current launch provenance independently from an older deployment audit', async () => {
  const current = stack('test', 'running');
  current.placements = [placement('node-a:9700')] as NonNullable<IStackInfo['placements']>;
  const report = await readReleaseDeploymentState('sample', { stacks: async () => [current], deployments: async () => ({ known: true, deployments: [deployment] }) });
  expect(report.stacks[0]).toMatchObject({ runningRelease: 'confirmed', releaseEvidence: { verified: 1, total: 1,
    releases: [{ releaseId: 'sample-current', manifestSha256: 'a'.repeat(64) }] }, history: { known: true, last: deployment } });
});

it('retains mixed release replicas instead of trusting one aggregate application row', () => {
  const current = stack('test', 'running');
  current.placements = [placement('node-a:9700'), placement('node-b:9700', receipt('sample-next'))] as NonNullable<IStackInfo['placements']>;
  expect(readStackRelease(current)).toMatchObject({ runningRelease: 'mixed', releaseEvidence: { verified: 2, total: 2 } });
});

it('does not let a known replica cover an unavailable node or missing launch receipt', () => {
  const current = stack('test', 'running');
  current.placements = [placement('node-a:9700'), { nodeKey: 'node-b:9700', appsObserved: false,
    apps: [{ name: 'main', expected: true, process: null }] }] as NonNullable<IStackInfo['placements']>;
  expect(readStackRelease(current)).toMatchObject({ runningRelease: 'unreported', releaseEvidence: { verified: 1, total: 2,
    observations: [{ state: 'confirmed' }, { state: 'unavailable', node: 'node-b:9700' }] } });
  current.placements = [placement('node-a:9700'), placement('node-b:9700', undefined)] as NonNullable<IStackInfo['placements']>;
  delete current.placements![1]!.apps[0]!.process!.release;
  expect(readStackRelease(current).runningRelease).toBe('unreported');
});

it('rejects conflicting manifests under one release name and preserves modified evidence', () => {
  const current = stack('test', 'running');
  current.placements = [placement('node-a:9700'), placement('node-b:9700', { ...receipt(), manifestSha256: 'c'.repeat(64) })] as NonNullable<IStackInfo['placements']>;
  expect(readStackRelease(current).runningRelease).toBe('modified');
  current.placements = [placement('node-a:9700', { state: 'modified', releaseId: 'sample-current', reason: 'Artifact digest changed' })] as NonNullable<IStackInfo['placements']>;
  expect(readStackRelease(current)).toMatchObject({ runningRelease: 'modified', releaseEvidence: {
    observations: [{ reason: 'Artifact digest changed', state: 'modified' }] } });
});

it('requires a live PID for legacy owners and complete launch proof, without calling a stopped receipt current', () => {
  const current = stack('dev', 'running');
  current.apps[0] = { ...current.apps[0]!, pid: 123, release: receipt() };
  expect(readStackRelease(current).runningRelease).toBe('confirmed');
  current.apps[0].pid = null;
  expect(readStackRelease(current).runningRelease).toBe('unreported');
  current.apps[0].pid = 123;
  current.apps[0].release = { ...receipt(), observedAt: 'invalid' };
  expect(readStackRelease(current).runningRelease).toBe('unreported');
  current.status = 'stopped'; current.apps[0].status = 'stopped';
  expect(readStackRelease(current)).toMatchObject({ runningRelease: 'not-running', releaseEvidence: { total: 0, releases: [] } });
});

it('requires a genuine absence and proof of every survivor for a pending preserved return', () => {
  const current = stack('test', 'running');
  const key = 'node:9700';
  const identity = { id: receipt().releaseId, manifestSha256: receipt().manifestSha256 };
  const node = { ...placement(key), apps: [
    { name: 'main', expected: true, process: { name: 'sample/deployed/main', status: 'online', pid: null,
      generation: 'launch-1', release: receipt() } },
    { name: 'worker', expected: true, process: null },
  ] };
  current.placements = [node] as NonNullable<IStackInfo['placements']>;
  const eligible = () => accountsForPartialStart(current, identity, key, true);
  expect(eligible()).toBe(true);
  node.appsObserved = false;
  expect(eligible()).toBe(false);
  node.appsObserved = true;
  const active = node.apps[0]!.process!;
  active.release = receipt('foreign');
  expect(eligible()).toBe(false);
  active.release = receipt();
  active.generation = 'stale';
  expect(eligible()).toBe(false);
  active.generation = 'launch-1';
  node.apps[1]!.process = { ...active, name: 'sample/deployed/worker' };
  expect(eligible()).toBe(false);
});

it('binds PID-less worker applications to their owner generation on every physical replica', () => {
  const current = stack('test', 'running');
  current.placements = ['node-a:9700', 'node-b:9700'].map((nodeKey, i) => ({
    ...placement(nodeKey),
    apps: [{ name: 'main', expected: true, process: { name: 'sample/test/main', status: 'online', pid: null,
      generation: `launch-${i + 1}`, release: { ...receipt(), launchId: `launch-${i + 1}` } } }],
  })) as NonNullable<IStackInfo['placements']>;
  expect(readStackRelease(current)).toMatchObject({ runningRelease: 'confirmed', releaseEvidence: {
    verified: 2, total: 2, observations: [
      { node: 'node-a:9700', pid: null, generation: 'launch-1', state: 'confirmed' },
      { node: 'node-b:9700', pid: null, generation: 'launch-2', state: 'confirmed' },
    ],
  } });
  current.placements![1]!.apps[0]!.process!.generation = 'restarted';
  expect(readStackRelease(current)).toMatchObject({ runningRelease: 'unreported', releaseEvidence: { verified: 1, total: 2 } });
  current.placements![1]!.appsObserved = false;
  expect(readStackRelease(current).releaseEvidence.observations[1]!.state).toBe('unavailable');
});

it.each([null, 123])('rejects malformed or stale generations even with PID %s', pid => {
  const current = stack('dev', 'running');
  for (const generation of ['', null, 123, 'older-launch']) {
    current.apps = [stackAppFixture('main', { status: 'online', pid, release: receipt(), generation: generation as string })];
    expect(readStackRelease(current)).toMatchObject({ runningRelease: 'unreported', releaseEvidence: {
      verified: 0, releases: [], observations: [{ state: 'unreported', reason: expect.stringContaining('generation') }],
    } });
  }
});

it('does not turn a generation into launch proof for missing receipts, invalid PIDs or inactive applications', () => {
  const current = stack('dev', 'running');
  current.apps = [stackAppFixture('main', { status: 'online', pid: null, generation: 'launch-1', release: receipt() })];
  expect(readStackRelease(current).runningRelease).toBe('confirmed');
  delete current.apps[0]!.release;
  expect(readStackRelease(current).runningRelease).toBe('unreported');
  current.apps[0]!.release = receipt();
  for (const pid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    current.apps[0]!.pid = pid;
    expect(readStackRelease(current).runningRelease).toBe('unreported');
  }
  current.apps[0]!.pid = null;
  for (const status of ['starting', 'stopping', 'crashed', 'unknown'] as const) {
    current.apps[0]!.status = status;
    expect(readStackRelease(current).runningRelease).toBe('unreported');
  }
  current.apps[0]!.status = 'stopped';
  expect(readStackRelease(current).runningRelease).toBe('unreported');
  current.status = 'stopped';
  expect(readStackRelease(current).runningRelease).toBe('not-running');
});
