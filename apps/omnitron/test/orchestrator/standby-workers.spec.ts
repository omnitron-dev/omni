import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import type { IWorkerHandle } from '@omnitron-dev/titan-pm';
import { StateStore } from '../../src/daemon/state-store.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { captureMembers, StandbyWorkers, startStandbyWorkers, type WorkerActivation } from '../../src/orchestrator/standby-workers.js';
import type { StandbyPermit } from '../../src/orchestrator/standby-topology.js';

const permit: StandbyPermit = {
  source: 'sample/deployed/catalog', generation: 'incumbent', sourceManifest: 'a'.repeat(64),
  installed: { releaseId: 'next', artifactSha256: 'b'.repeat(64), entrySha256: 'c'.repeat(64),
    manifestSha256: 'd'.repeat(64), treeSha256: 'e'.repeat(64) },
  expiresAt: Number.MAX_SAFE_INTEGER, portOffset: 1000,
  processes: ['http', 'jobs'].map(name => ({ name, module: name + '.js', provides: [], instances: 1, sideEffects: 'deferred',
    tasks: [{ label: 'refresh', order: 'service' }] })),
};

function prior(alive: boolean, pid?: number) {
  return { isAlive: () => alive, pid } as IWorkerHandle;
}

function handback() {
  const a = { project: 'sample', stack: 'deployed' as const };
  const b = { project: 'sample', stack: 'deployed-b' as const };
  const held = { phase: 'stopped' as const, revision: 3, operationId: randomUUID(), fingerprint: 'a'.repeat(64) };
  const stop = { ...held, revision: 1, operationId: randomUUID(), fingerprint: 'b'.repeat(64) };
  const prior = { stack: b.stack, revision: 0, fingerprint: 'c'.repeat(64),
    requiredStop: stop.fingerprint, pids: [process.pid, process.pid + 1] };
  const grant = { stack: a.stack, revision: 4, fingerprint: 'd'.repeat(64),
    requiredStop: 'e'.repeat(64), pids: [process.pid + 2] };
  const standby = { ...a, phase: 'standby' as const, revision: 3,
    apps: [{ name: 'sample/deployed/catalog', generation: randomUUID() }] };
  const receipt = { ...b, operationId: stop.operationId, revision: 1, observedAt: new Date().toISOString(),
    stopped: ['sample/deployed-b/catalog'] };
  return { a, b, held, stop, prior, grant, standby, receipt };
}

function exited(): never {
  throw Object.assign(Error(), { code: 'ESRCH' });
}

describe('standby worker delegation', () => {
  it('does not issue a second grant after a replaced child or PID reuse inside one generation', () => {
    const worker = prior(true, 101);
    const original = [{ id: 'stable', worker }];
    const confirm = captureMembers(original);
    confirm(original);
    expect(() => confirm([{ id: 'stable', worker: prior(true, 101) }])).toThrow(/membership/);
    expect(() => confirm([{ id: 'new', worker }])).toThrow(/membership/);
    worker.pid = 103;
    expect(() => confirm(original)).toThrow(/membership/);
    expect(() => confirm([])).toThrow(/membership/);
    expect(() => captureMembers([{ id: 'dead', worker: prior(false, 101) }])).toThrow(/Missing/);
  });
  it('does not trust a disconnected transport, a missing pid or a live predecessor', () => {
    for (const worker of [prior(true, process.pid), prior(false), prior(false, process.pid)]) {
      expect(() => new StandbyWorkers(permit, [worker]).assertRetired()).toThrow(/Predecessor/);
    }
    expect(() => new StandbyWorkers(permit, [])).toThrow(/Empty/);
  });

  it('binds grants to each process and only shares verifiers in child dependencies', async () => {
    const workers = new StandbyWorkers(permit, [prior(true, process.pid)]);
    const verify = workers.dependency('http');
    expect(verify).not.toEqual(workers.dependency('jobs'));
    expect(workers.dependency('unknown')).toEqual({});
    const channel = { __activateStandby: vi.fn(async (grant: string) => {
      expect(createHash('sha256').update(grant).digest('hex')).toBe(verify.capabilitySha256);
      expect(JSON.stringify([workers, verify])).not.toContain(grant);
      return { state: 'active', process: 'http' };
    }) };
    expect(() => workers.activation('unknown', 'background', channel)).toThrow();
    const listener = workers.activation('http', 'listener', channel);
    await startStandbyWorkers([listener], () => {});
    expect(channel.__activateStandby).toHaveBeenCalledTimes(1);
  });

  it('checks the entire cohort between acknowledgements and never advances past an uncertain result', async () => {
    const seen: string[] = [];
    const tasks: WorkerActivation[] = (['listener', 'background', 'provider'] as const).map(group => ({
      process: group, group, call: async () => { seen.push(group); return { state: 'active', process: group }; },
    }));
    await startStandbyWorkers(tasks, () => {});
    expect(seen).toEqual(['provider', 'background', 'listener']);
    seen.length = 0;
    await expect(startStandbyWorkers(tasks, () => {
      if (seen.length) throw Error('generation changed');
    })).rejects.toThrow('generation changed');
    expect(seen).toEqual(['provider']);
    seen.length = 0;
    tasks[2]!.call = async () => ({ state: 'active', process: 'other' });
    await expect(startStandbyWorkers(tasks, () => {})).rejects.toThrow('Unconfirmed');
    expect(seen).toEqual([]);
  });

  it('retains the predecessor fence across a restart and demands the full successor stop', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'standby-store-'));
    const open = () => new DaemonStateStore(createNullLogger(), join(dir, 'owner.db'));
    const source = { project: 'sample', stack: 'deployed' };
    const target = { ...source, stack: 'deployed-b' };
    const stopped = { phase: 'stopped' as const, revision: 1, operationId: randomUUID(), fingerprint: 'a'.repeat(64) };
    const delegate = { stack: 'deployed-b' as const, revision: 0, fingerprint: 'c'.repeat(64),
      requiredStop: stopped.fingerprint, pids: [process.pid] };
    let db = open();
    try {
      const original = new StateStore(db);
      expect(() => original.updateExecutionIntent({ ...source, application: 'catalog' },
        () => ({ ...stopped, delegated: delegate }))).toThrow('Invalid delegation scope');
      original.updateStackIntent(source, () => stopped);
      for (const pids of [[], [0], [1, 1]]) {
        expect(() => original.updateStackIntent(source, current => ({ ...current, delegated: { ...delegate, pids } })))
          .toThrow('Corrupt');
      }
      original.updateStackIntent(source, current => ({ ...current, delegated: delegate }));
      await db.dispose();
      db = open();
      const recovered = new StateStore(db);
      expect(recovered.getStackIntent(source).delegated).toEqual(delegate);
      const resume = () => recovered.updateStackIntent(source, () => ({ phase: 'running', revision: 2 }));
      expect(resume).toThrow('Successor stop');
      recovered.updateExecutionIntent({ ...target, application: 'catalog' }, () => stopped);
      expect(resume).toThrow('Successor stop');
      recovered.updateStackIntent(target, () => ({ ...stopped, phase: 'stopping' }));
      expect(resume).toThrow('Successor stop');
      recovered.updateStackIntent(target, () => ({ ...stopped, fingerprint: 'b'.repeat(64) }));
      expect(resume).toThrow('Successor stop');
      recovered.updateStackIntent(target, () => stopped);
      expect(resume).toThrow('Successor process still present');
      const probe = vi.spyOn(process, 'kill');
      try {
        probe.mockImplementationOnce(() => { throw Object.assign(Error(), { code: 'EPERM' }); });
        expect(resume).toThrow('Successor process still present');
        probe.mockImplementationOnce(() => { throw Object.assign(Error(), { code: 'ESRCH' }); });
        expect(resume().phase).toBe('running');
        expect(probe).toHaveBeenLastCalledWith(process.pid, 0);
      } finally { probe.mockRestore(); }
    } finally {
      await db.dispose();
      await rm(dir, { force: true, recursive: true });
    }
  });

  it('binds each handback to the exact project, stop, standby revision and all former workers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'standby-store-'));
    const db = new DaemonStateStore(createNullLogger(), join(dir, 'owner.db'));
    try {
      const store = new StateStore(db);
      const { a, b, held, stop, prior, grant, standby, receipt } = handback();
      const resume = () => store.updateStackIntent(a, () => ({ phase: 'running', revision: 4 }));
      const rotate = () => store.rotateInstalledDelegation(receipt, standby, grant);
      expect(() => store.updateStackIntent(a, () => ({ ...held, delegated: prior }))).toThrow('Standby changed');
      const child = { ...a, application: 'catalog' };
      expect(() => store.updateStackIntent(child, () => held)).toThrow('Invalid stack intent scope');
      db.kvSetSync('execution:stack:sample/old', { phase: 'standby', revision: 1 });
      expect(() => store.getStackIntent({ ...a, stack: 'old' })).toThrow('Corrupt');
      store.updateStackIntent(a, () => held);
      expect(() => store.updateStackIntent(a, () => ({ ...held, delegated: grant }))).toThrow('Invalid delegation scope');
      expect(() => store.updateStackIntent(a, current => {
        current.operationId = randomUUID();
        return { ...current, delegated: prior };
      })).toThrow('Standby changed');
      store.updateStackIntent(a, () => ({ ...held, delegated: prior }));
      expect(rotate).toThrow('changed before rotation');
      store.updateStackIntent(b, () => ({ ...stop, fingerprint: 'f'.repeat(64) }));
      expect(rotate).toThrow('Successor stop');
      expect(resume).toThrow('Successor stop');
      store.updateStackIntent(b, () => stop);
      expect(() => store.rotateInstalledDelegation({ ...receipt, operationId: randomUUID() }, standby, grant))
        .toThrow('changed before rotation');
      expect(() => store.rotateInstalledDelegation(receipt, { ...standby, project: 'other' }, grant)).toThrow('Invalid');
      expect(() => store.rotateInstalledDelegation(receipt, { ...standby, stack: b.stack }, grant)).toThrow('Invalid');
      expect(() => store.rotateInstalledDelegation(receipt, { ...standby, phase: 'running' }, grant)).toThrow('Invalid');
      expect(() => store.rotateInstalledDelegation(receipt, standby, { ...grant, revision: 5 })).toThrow('Invalid');
      expect(() => store.rotateInstalledDelegation(receipt, { ...standby, revision: 2 }, { ...grant, revision: 3 }))
        .toThrow('changed before rotation');
      const probe = vi.spyOn(process, 'kill');
      try {
        probe.mockImplementationOnce(exited).mockReturnValueOnce(true);
        expect(rotate).toThrow('Successor process still present');
        expect(probe.mock.calls).toEqual(prior.pids.map(pid => [pid, 0]));
        expect(store.getStackIntent(a)).toEqual({ ...held, delegated: prior });
        expect(store.getStackIntent(b)).toEqual(stop);
        probe.mockImplementationOnce(exited).mockImplementationOnce(exited);
        rotate();
        expect(store.getStackIntent(a)).toEqual({ phase: 'running', revision: grant.revision });
        expect(store.getStackIntent(b)).toEqual({ ...stop, delegated: grant });
        expect(rotate).toThrow('changed before rotation');
        expect(() => store.updateStackIntent(b, () => ({ phase: 'running', revision: 2 }))).toThrow('Successor stop');
        expect(() => store.updateStackIntent(b, current => {
          delete current.delegated;
          return current;
        })).toThrow('Successor stop');
        const operationId = randomUUID();
        store.updateStackIntent(a, () => ({ ...held, revision: 5, operationId, fingerprint: grant.requiredStop }));
        probe.mockImplementationOnce(exited);
        store.rotateInstalledDelegation(
          { ...receipt, ...a, operationId, revision: 5, stopped: ['sample/deployed/catalog'] },
          { ...standby, ...b, revision: stop.revision, apps: [{ name: 'sample/deployed-b/catalog', generation: randomUUID() }] },
          { ...prior, fingerprint: 'f'.repeat(64), revision: 2 },
        );
        expect(store.getStackIntent(b)).toEqual({ phase: 'running', revision: 2 });
        expect(store.getStackIntent(a).delegated).toMatchObject({ stack: b.stack, revision: 2 });
        expect(resume).toThrow('Successor stop');
      } finally { probe.mockRestore(); }
    } finally {
      await db.dispose();
      await rm(dir, { force: true, recursive: true });
    }
  });

  it('rolls back both rows when a write fails midway through a handback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'standby-store-'));
    const open = () => new DaemonStateStore(createNullLogger(), join(dir, 'owner.db'));
    let db = open();
    try {
      const store = new StateStore(db);
      const { a, b, held, stop, prior, grant, standby, receipt } = handback();
      store.updateStackIntent(a, () => held);
      store.updateStackIntent(a, () => ({ ...held, delegated: prior }));
      store.updateStackIntent(b, () => stop);
      const probe = vi.spyOn(process, 'kill').mockImplementationOnce(exited).mockImplementationOnce(exited);
      const write = db.kvSetSync.bind(db);
      const writes = vi.spyOn(db, 'kvSetSync').mockImplementationOnce(write)
        .mockImplementationOnce(() => { throw Error('second write failed'); });
      try {
        expect(() => store.rotateInstalledDelegation(receipt, standby, grant)).toThrow('second write failed');
        expect(writes).toHaveBeenCalledTimes(2);
      } finally {
        writes.mockRestore();
        probe.mockRestore();
      }
      await db.dispose();
      db = open();
      const restored = new StateStore(db);
      expect(restored.getStackIntent(a)).toEqual({ ...held, delegated: prior });
      expect(restored.getStackIntent(b)).toEqual(stop);
    } finally {
      await db.dispose();
      await rm(dir, { force: true, recursive: true });
    }
  });
});
