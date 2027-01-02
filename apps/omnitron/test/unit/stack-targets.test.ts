import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { StackTargets } from '../../src/project/stack-targets.js';
import { validateRemotePlacement, type RemoteHandoffEvidence, type RemotePlacement, type RemotePlacementSource } from '../../src/project/remote-placement.js';
import type { StackLaunchConfirmation } from '../../src/shared/dto/project.js';

const scope = { project: 'sample', stack: 'prod' };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-stack-targets-'));
  const logger: any = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const store = new DaemonStateStore(logger, path.join(directory, 'state.db'));
  cleanups.push(async () => { await store.dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { store, targets: new StackTargets(store) };
}
describe('persistent deployment target obligations', () => {
  it('preserves pinned identities and refuses address or identity reuse until the old allocation is reconciled', () => {
    const { targets } = fixture();
    const node = { host: 'first.test', port: 9700, applications: true, nodeId: 'node-1' };
    targets.remember(scope, [node]);
    expect(targets.inspect(scope, [{ host: node.host, port: node.port, applications: false }]).nodes).toEqual([node]);
    expect(() => targets.remember(scope, [{ ...node, nodeId: 'node-2' }])).toThrow('identity changed');
    expect(() => targets.inspect(scope, [{ ...node, host: 'next.test' }])).toThrow('already pinned');
    expect(() => targets.remember(scope, [{ ...node, nodeId: 1 as never }])).toThrow('Corrupt');
    expect(targets.inspect(scope).revision).toBe(1);
  });
  it('retains old destinations after reopening and merging a changed declaration', async () => {
    const { targets, store } = fixture();
    const first = { host: 'first.test', port: 9700, applications: true };
    targets.remember(scope, [first]);
    await store.dispose();
    const reloaded = new StackTargets(store);
    reloaded.remember(scope, [{ host: 'next.test', port: 9700, applications: false }]);
    expect(reloaded.inspect(scope).nodes).toEqual([first, { host: 'next.test', port: 9700, applications: false }]);
    reloaded.remember(scope, [{ ...first, applications: false }]);
    expect(reloaded.inspect(scope).nodes[0]!.applications).toBe(true);
  });
  it('never clears destinations admitted after the stop snapshot', () => {
    const { targets } = fixture();
    targets.remember(scope, [{ host: 'first.test', port: 9700, applications: true }]);
    const before = targets.inspect(scope);
    targets.remember(scope, [{ host: 'next.test', port: 9700, applications: true }]);
    expect(() => targets.confirmStopped(scope, before.revision)).toThrow('changed during stop');
    expect(targets.inspect(scope).nodes).toHaveLength(2);
    targets.confirmStopped(scope, targets.inspect(scope).revision);
    expect(targets.inspect(scope).nodes).toEqual([]);
  });
  it('uses FULL durability and refuses a failed write or corrupt destination inventory', () => {
    const { targets, store } = fixture();
    const original = store.kvSetSync.bind(store);
    let synchronous = 0;
    const write = vi.spyOn(store, 'kvSetSync').mockImplementation((key, value) => {
      synchronous = Number(store.initSync().pragma('synchronous', { simple: true })); original(key, value);
    });
    targets.remember(scope, [{ host: 'first.test', port: 9700, applications: true }]);
    expect(synchronous).toBe(2);
    write.mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => targets.remember(scope, [{ host: 'next.test', port: 9700, applications: true }])).toThrow('disk full');
    expect(targets.inspect(scope).nodes).toHaveLength(1);
    write.mockRestore();
    store.kvSetSync('lifecycle:stack-targets:sample/prod', { version: 1, revision: 1, nodes: [{ host: 'bad\nhost', port: 9700, applications: true }] });
    expect(() => targets.inspect(scope)).toThrow('Corrupt');
  });
});

describe('confirmed traffic and worker transfer', () => {
  const at = '2026-10-02T11:43:00.000Z';
  const node = { host: 'sample.test', port: 9700, nodeId: 'node-1', pin: '1'.repeat(64) };
  const first = { ...node, release: 'r1', manifestSha256: '2'.repeat(64), prepared: '3'.repeat(64) };
  const second = { ...node, release: 'r2', manifestSha256: '4'.repeat(64), prepared: '5'.repeat(64) };
  function launch(selected: RemotePlacementSource, stack: string, pid: number): StackLaunchConfirmation {
    return { id: selected.release, manifestSha256: selected.manifestSha256, node: 'sample.test:9700', nodeId: node.nodeId,
      confirmedAt: at, observedAt: at, apps: ['api', 'files'].map((name, i) => ({
        name, handle: 'sample/' + stack + '/' + name, generation: 'gen-' + (pid + i), pid: pid + i, health: 'healthy',
      })) };
  }
  function evidence(prior: RemotePlacement, revision: number, back = false): RemoteHandoffEvidence {
    const target = back ? first : second;
    const stack = back ? 'deployed' : 'deployed-b';
    const confirmation = launch(target, stack, back ? 108 : 104);
    return { revision, registration: prior.registration, source: prior.selected!, target, confirmation,
      operationId: back ? 'edc22c9b-9fd8-4e85-9095-c455e236eb64' : '747dddb1-b751-4820-9756-71731ae5eed4',
      review: (back ? 'c' : 'd').repeat(64), route: (back ? 'e' : 'f').repeat(64),
      execution: { project: scope.project, stack, phase: 'running', revision: back ? 2 : 0,
        apps: confirmation.apps.map(app => ({ name: app.handle, generation: app.generation })) },
      overlap: { mode: 'overlap', continuity: 'uninterrupted', sourcePlacement: prior.receipt.digest,
        owner: 'a'.repeat(64), inventory: 'b'.repeat(64), infrastructure: 'c'.repeat(64),
        forward: target.prepared, rollback: prior.selected!.prepared, workerFence: 'd'.repeat(64),
        sourceSelection: prior.handoff?.route ?? '6'.repeat(64),
        previousRoute: (back ? '8' : '7').repeat(64), nextRoute: (back ? '7' : '8').repeat(64) } };
  }
  function serving() {
    const { store, targets } = fixture();
    const prior: RemotePlacement = {
      registration: '9'.repeat(64), origin: node, originCommit: null, from: node, selected: first, activated: false,
      sourceStop: { phase: 'stopped', id: 'original-stop', startedAt: at, completedAt: at, intentCommitted: true,
        nodes: [{ node: 'sample.test:9700', outcome: 'stopped', operationId: 'old-op', observedAt: at, definition: 'a'.repeat(64),
          execution: { project: 'sample', stack: 'deployed', revision: 0 } }] },
      receipt: { ...scope, generation: 1, stopId: 'original-stop', release: first.release, digest: '0'.repeat(64),
        fromNodeId: node.nodeId, toNodeId: node.nodeId },
    };
    targets.select(scope, 0, prior, vi.fn());
    targets.remember(scope, [{ host: node.host, nodeId: node.nodeId, port: node.port, applications: true }]);
    targets.activated(scope, prior.receipt.digest, launch(first, 'deployed', 100));
    const before = targets.inspect(scope);
    return { store, targets, before, forward: evidence(before.placement!, before.revision) };
  }

  it('keeps migration and declaration revisions in the original project Git format', () => {
    const record = structuredClone(serving().before.placement!);
    record.originCommit = 'b'.repeat(64);
    record.receipt.migrationBaseline = { registeredCommit: record.originCommit };
    const change = record.receipt.registrationChange = { previous: 'c'.repeat(64), current: record.registration,
      previousDeclarationCommit: '1'.repeat(64), currentDeclarationCommit: '2'.repeat(64) };
    validateRemotePlacement(record, scope);
    change.currentDeclarationCommit = '2'.repeat(40);
    expect(() => validateRemotePlacement(record, scope)).toThrow(/registration change/);
    change.previousDeclarationCommit = '1'.repeat(40);
    expect(() => validateRemotePlacement(record, scope)).toThrow(/registration change/);
    record.receipt.migrationBaseline = { registeredCommit: record.originCommit.slice(0, 40) };
    expect(() => validateRemotePlacement(record, scope)).toThrow(/migration baseline/);
  });

  it('persists the actual launch atomically and returns through a new generation while preserving the historical stop', async () => {
    const { store, targets, before, forward } = serving();
    const live = targets.confirmHandoff(scope, forward, () => {
      expect(store.initSync().inTransaction).toBe(true);
      expect(targets.inspect(scope)).toEqual(before);
    });
    expect(live).toMatchObject({ selected: second, activated: true, confirmation: forward.confirmation,
      sourceStop: before.placement!.sourceStop, handoff: { route: forward.route, operationId: forward.operationId },
      receipt: { generation: before.revision + 1, stopId: 'original-stop', migrationBaseline: { release: first.release } } });
    expect(live.receipt.preservation).toBeUndefined();
    expect(() => targets.select(scope, before.revision, live, vi.fn())).toThrow(/confirmed handoff/);
    await store.dispose();
    const reopened = new StackTargets(store);
    expect(reopened.inspect(scope)).toEqual({ version: 3, revision: before.revision + 1, nodes: before.nodes, placement: live });
    expect(() => reopened.confirmHandoff(scope, forward, vi.fn())).toThrow(/changed/);
    reopened.activated(scope, live.receipt.digest, { ...forward.confirmation, journalRuns: ['run-1'] });
    const current = reopened.inspect(scope);
    const back = evidence(current.placement!, current.revision, true);
    expect(() => reopened.confirmHandoff(scope, { ...back, operationId: forward.operationId }, vi.fn())).toThrow(/source/);
    expect(() => reopened.confirmHandoff(scope, { ...back, overlap: { ...back.overlap, previousRoute: '6'.repeat(64) } }, vi.fn())).toThrow(/source/);
    const restored = reopened.confirmHandoff(scope, back, vi.fn());
    expect(restored.selected).toEqual(first);
    expect(restored.confirmation).toEqual(back.confirmation);
    expect(restored.receipt.digest).not.toBe(before.placement!.receipt.digest);
    expect(restored.sourceStop).toEqual(before.placement!.sourceStop);
    expect(reopened.inspect(scope).nodes).toEqual(before.nodes);
  });

  it.each(['degraded', 'unhealthy'] as const)('records an observed %s launch so a return can use its actual identity', health => {
    const { targets, forward } = serving();
    forward.confirmation.apps[0]!.health = health;
    targets.confirmHandoff(scope, forward, vi.fn());
    const state = targets.inspect(scope);
    expect(state.placement!.confirmation).toEqual(forward.confirmation);
    const back = evidence(state.placement!, state.revision, true);
    expect(targets.confirmHandoff(scope, back, vi.fn()).selected).toEqual(first);
  });

  it('requires the same pinned sources, reviewed swap, observed runtime and complete launch', () => {
    const { targets, before, forward } = serving();
    const recheck = vi.fn();
    const reject = (alter: (e: RemoteHandoffEvidence) => void) => {
      const changed = structuredClone(forward);
      alter(changed);
      expect(() => targets.confirmHandoff(scope, changed, recheck)).toThrow();
    };
    reject(e => { e.registration = '7'.repeat(64); });
    reject(e => { e.source.prepared = '7'.repeat(64); });
    reject(e => { e.target.pin = '7'.repeat(64); });
    reject(e => { e.overlap.sourcePlacement = '7'.repeat(64); });
    reject(e => { e.overlap.workerFence = ''; });
    reject(e => { e.route = e.overlap.sourceSelection; });
    reject(e => { e.execution.phase = 'standby'; });
    reject(e => { e.execution.stack = 'deployed'; });
    reject(e => { e.execution.apps[0]!.generation = 'stale'; });
    reject(e => { e.execution.apps.pop(); e.confirmation.apps.pop(); });
    reject(e => { e.confirmation.apps[0]!.health = 'unknown'; });
    reject(e => { e.confirmation.apps[0]!.health = 'not-running'; });
    reject(e => { e.confirmation.apps[0]!.pid = e.confirmation.apps[1]!.pid; });
    reject(e => { e.confirmation.apps[0]!.handle = 'other/deployed-b/api'; });
    reject(e => { e.confirmation.manifestSha256 = first.manifestSha256; });
    expect(recheck).not.toHaveBeenCalled();
    expect(targets.inspect(scope)).toEqual(before);
  });

  it('keeps source authority on failed recheck or SQLite commit and rejects new obligations', () => {
    const { targets, store, before, forward } = serving();
    expect(() => targets.confirmHandoff(scope, forward, () => { throw Error('source changed'); })).toThrow('source changed');
    expect(targets.inspect(scope)).toEqual(before);
    vi.spyOn(store, 'kvSetSync').mockImplementationOnce(() => { throw Error('disk full'); });
    expect(() => targets.confirmHandoff(scope, forward, vi.fn())).toThrow('disk full');
    expect(targets.inspect(scope)).toEqual(before);
    targets.remember(scope, [{ host: 'other.test', port: 9700, applications: true }]);
    expect(() => targets.confirmHandoff(scope, { ...forward, revision: before.revision + 1 }, vi.fn())).toThrow(/changed/);
  });

  it('rejects modified or removed evidence on the next read', () => {
    const { targets, store, forward } = serving();
    targets.confirmHandoff(scope, forward, vi.fn());
    const state = targets.inspect(scope);
    const corrupt = (mutate: (placement: RemotePlacement) => void) => {
      const changed = structuredClone(state);
      mutate(changed.placement!);
      store.kvSetSync('lifecycle:stack-targets:sample/prod', changed);
      expect(() => targets.inspect(scope)).toThrow(/Corrupt/);
    };
    corrupt(p => { p.handoff!.route = '0'.repeat(64); });
    corrupt(p => { p.confirmation!.apps[0]!.pid = 1000; });
    corrupt(p => { p.sourceStop.nodes[0]!.operationId = 'new-stop'; });
    corrupt(p => { delete p.handoff; });
  });
});
