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
});
