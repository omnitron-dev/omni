import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { IWorkerHandle } from '@omnitron-dev/titan-pm';
import type { RollbackInspection, RollbackProbe } from '../../src/runtime/rollback.js';
import { verifyRollbackWorkers } from '../../src/orchestrator/rollback-workers.js';

const error = 'Unconfirmed rollback facts';
const answer = ({ requiredFacts, ...query }: RollbackProbe) => ({ ...query, facts: [...requiredFacts] });

function fixture() {
  const input: RollbackInspection = {
    app: 'sample/deployed/catalog', generation: randomUUID(), challenge: randomUUID(),
    manifestSha256: 'a'.repeat(64), requiredFacts: ['read-only', 'isolated'],
    workers: [{ id: 'second', pid: 102 }, { id: 'first', pid: 101 }],
  };
  const members = [...input.workers].reverse().map(({ id, pid }) => {
    const inspect = vi.fn(async (request: RollbackProbe): Promise<unknown> => answer(request));
    const worker: IWorkerHandle = {
      id, pid, isAlive: () => true, terminate: async () => {}, transportUrl: 'fixture://worker',
      serviceName: 'worker', serviceVersion: '1', proxy: { __processId: id, __inspectRollback: inspect },
    };
    return { id, worker, inspect };
  });
  const confirm = vi.fn(() => {});
  const run = () => verifyRollbackWorkers(input, members, confirm);
  return { input, members, first: members[0]!, second: members[1]!, confirm, run };
}

describe('private worker rollback observations', () => {
  it('binds each PM channel to its PID and transmits only the local probe under a generation fence', async () => {
    const { input, members, confirm, run } = fixture();
    await run();
    const { manifestSha256, challenge, requiredFacts } = input;
    expect(confirm).toHaveBeenCalledTimes(2);
    for (const { worker, inspect } of members) {
      expect(inspect.mock.calls).toEqual([[{ app: 'catalog', pid: worker.pid, manifestSha256, challenge, requiredFacts }]]);
      expect(confirm.mock.invocationCallOrder[0]!).toBeLessThan(inspect.mock.invocationCallOrder[0]!);
      expect(confirm.mock.invocationCallOrder[1]!).toBeGreaterThan(inspect.mock.invocationCallOrder[0]!);
    }
  });

  it('rejects invalid input and untrusted membership before dispatching any request', async () => {
    const cases: ((f: ReturnType<typeof fixture>) => void)[] = [
      f => { f.input.requiredFacts = []; },
      f => { f.input.requiredFacts = ['a', 'a']; },
      f => { f.input.generation = ''; },
      f => { f.input.challenge = 'not-a-challenge'; },
      f => { f.input.manifestSha256 = 'unconfirmed'; },
      f => { f.input.app = 'sample/requests/catalog'; },
      f => { f.input.app += '/extra'; },
      f => { Object.assign(f.input, { extra: true }); },
      f => { Object.assign(f.input.workers[0]!, { extra: true }); },
      f => { f.input.workers = []; f.members.length = 0; },
      f => { f.members.pop(); },
      f => { f.members[1] = f.first; },
      f => { f.input.workers = [{ id: 'second', pid: 102 }, { id: 'second', pid: 101 }]; },
      f => { f.input.workers = [{ id: 'second', pid: 101 }, { id: 'first', pid: 101 }]; f.second.worker.pid = 101; },
      f => { f.second.worker.pid = 100; },
      f => { f.second.worker.id = 'other'; },
      f => { f.second.worker.proxy = f.first.worker.proxy; },
      f => { f.second.worker.proxy = { __processId: f.second.id }; },
      f => { f.second.worker.isAlive = () => false; },
    ];
    for (const mutate of cases) {
      const f = fixture();
      mutate(f);
      await expect(f.run()).rejects.toThrow(error);
      expect(f.first.inspect).not.toHaveBeenCalled();
      expect(f.second.inspect).not.toHaveBeenCalled();
    }
  });

  it('requires the exact challenge, identity and ordered facts in every response', async () => {
    for (const patch of [
      { challenge: randomUUID() }, { pid: 101 }, { app: 'sample/deployed/catalog' },
      { manifestSha256: 'b'.repeat(64) }, { extra: true }, { facts: undefined }, { facts: [] },
      { facts: ['read-only'] }, { facts: ['read-only', 'read-only'] }, { facts: ['isolated', 'read-only'] },
      { facts: ['read-only', 'isolated', 'other'] },
    ]) {
      const { run, second } = fixture();
      second.inspect.mockImplementationOnce(async query => ({ ...answer(query), ...patch }));
      await expect(run()).rejects.toThrow(error);
    }
  });

  it('rejects replaced, disconnected or dead replicas even after a valid answer', async () => {
    const cases: ((f: ReturnType<typeof fixture>) => void)[] = [
      f => { f.first.worker = { ...f.first.worker }; },
      f => { f.first.worker.pid = 103; },
      f => { f.first.worker.proxy = { __processId: f.first.id, __inspectRollback: f.first.inspect }; },
      f => { f.first.worker.isAlive = () => false; },
      f => { f.input.generation = randomUUID(); },
      f => { f.members.pop(); },
    ];
    for (const mutate of cases) {
      const f = fixture();
      f.second.inspect.mockImplementationOnce(async query => { mutate(f); return answer(query); });
      await expect(f.run()).rejects.toThrow(error);
    }
  });

  it('does not relay provider or owner errors, even as a cause', async () => {
    for (const source of ['worker', 'confirm']) {
      const { run, second, confirm } = fixture();
      const failure = Error('private diagnostic');
      if (source === 'worker') second.inspect.mockRejectedValueOnce(failure);
      else confirm.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw failure; });
      const result: unknown = await run().catch((reason: unknown) => reason);
      expect(result).toBeInstanceOf(Error);
      expect(result).toHaveProperty('message', error);
      expect(result).not.toHaveProperty('cause');
    }
  });

  it('uses one deadline across concurrent replicas and never retries an unanswered call', async () => {
    vi.useFakeTimers();
    try {
      const { run, first, second } = fixture();
      first.inspect.mockImplementationOnce(query => new Promise(resolve => setTimeout(() => resolve(answer(query)), 2500)));
      second.inspect.mockImplementationOnce(() => new Promise(() => {}));
      const failure = expect(run()).rejects.toThrow(error);
      expect(first.inspect).toHaveBeenCalledTimes(1);
      expect(second.inspect).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3000);
      await failure;
      expect(vi.getTimerCount()).toBe(0);
      expect(second.inspect).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});
