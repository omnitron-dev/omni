import { fork } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expect, it, vi } from 'vitest';
import { reservedHostBytes } from '../../src/infrastructure/storage-admission.js';
import { openStorageJournal, storageSuccessor, storageTopology, type StorageJobKey } from '../../src/shared/storage-batch.js';
import { originalJournal, ownerStore, scope, type Attempt, type Receiver } from '../fixtures/storage-owner.js';

const supported = typeof process.getuid === 'function' &&
  typeof process.getBuiltinModule('node:sqlite')?.DatabaseSync.prototype.enableDefensive === 'function';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const id = 'page-1';

it('compares observed execution grants across executor restarts without weakening the root or epoch checks', () => {
  const instance = randomUUID(), executor = randomUUID(), roots = hash('roots');
  const previous = [instance, executor, 7, roots].join('/');
  const successor = [randomUUID(), randomUUID(), 8, roots].join('/');
  expect(storageSuccessor(previous, successor)).toBe(8);
  expect(storageSuccessor(previous, [randomUUID(), executor, 9, roots].join('/'))).toBe(9);
  for (const invalid of [
    [instance, randomUUID(), 8, roots].join('/'),
    [randomUUID(), executor, 8, hash('different')].join('/'),
    [randomUUID(), executor, 7, roots].join('/'),
    [randomUUID(), executor, '08', roots].join('/'),
    successor + '/extra', randomUUID(),
  ]) expect(storageSuccessor(previous, invalid)).toBeUndefined();
  expect(storageSuccessor(successor, previous)).toBeUndefined();
  expect(storageSuccessor(instance, successor)).toBeUndefined();
});

for (const phase of ['commit', 'decline'] as const) it.runIf(supported)(
  `fences the original process and recovers one ${phase} after losing both acknowledgements`,
  { timeout: 20_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'storage-owner-'));
    const executor = randomUUID();
    const grant = (epoch: number) => [randomUUID(), executor, epoch, hash('roots')].join('/');
    const previous = grant(7), successor = grant(8);
    const approval = { id, revision: 0, scratchBytes: 125, volumes: [],
      subjectHash: hash('subject'), cursorHash: hash('cursor'), intentHash: hash('intent'), sourceHash: hash('input'),
      evidence: { proofSha256: hash('proof'), review: hash('review') } };
    const attempt: Attempt = { directory, phase, previous, secret: randomBytes(32).toString('hex'), approval,
      attemptId: randomUUID() };
    const next = ownerStore(directory, successor);
    const { rpc, receiver, admission } = next;
    const read = () => receiver.kvGetSync<Receiver>('work', { strict: true });
    const execute = vi.fn(async () => { throw Error('Recovery cannot execute'); });
    const open = () => openStorageJournal({ ...originalJournal(attempt), execute, readReceipt: async () => {
      const decision = read()?.decision;
      return decision && 'outcome' in decision ? decision : undefined;
    } });
    let journal: ReturnType<typeof open> | undefined;
    const writer = fork(new URL('../fixtures/storage-owner.ts', import.meta.url), {
      execArgv: ['--import', import.meta.resolve('tsx/esm')],
      env: { HOME: directory, TMPDIR: directory, TSX_DISABLE_CACHE: '1' }, timeout: 15_000,
    });
    const exited = once(writer, 'exit');
    try {
      receiver.kvInsertOnceSync('work', { writer: previous, writes: 0 });
      const reported = once(writer, 'message');
      writer.send(attempt);
      expect((await Promise.race([reported, exited]))[0]).toBe('committed');
      expect(writer.pid).not.toBe(process.pid);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
      journal = open();
      const saved = read()!;
      const decision = saved.decision!;
      expect(saved).toEqual({ writer: previous, writes: 1, decision: expect.any(Object) });
      const held = await rpc.storageStatus(scope);
      expect(() => admission.assertDrained()).toThrow();

      // A successor grant and an expired ticket alone cannot establish a
      // receiver fence. The trusted reader checks the original decision too.
      const transferred = { ...saved, writer: successor };
      const readFence = async (key: Readonly<StorageJobKey>) =>
        'outcome' in decision && isDeepStrictEqual({ ...key, outcome: 'committed' }, decision) &&
        isDeepStrictEqual(read(), transferred)
          ? { ...decision, outcome: 'committed' as const, successor, fenceDigest: hash(JSON.stringify(transferred)) }
          : undefined;
      if ('outcome' in decision) {
        expect(phase).toBe('commit');
        const { outcome, ...key } = decision;
        expect(outcome).toBe('committed');
        expect(journal.readClaim(key, approval)).toEqual({
          dispatched: true, deadlineMs: Date.parse(held.outstanding!.expiresAt),
        });
        expect(await journal.readObligation(id, rpc)).toBeUndefined();
        expect(await journal.recoverCommitted({ authority: rpc, key, successor, approval, readFence })).toBe(false);
        expect(reservedHostBytes(next.ledger, Date.now())).toBe(125);
      } else {
        expect(phase).toBe('decline');
        expect(decision.guard).toEqual(held.declineGuard);
        expect(decision.guard.attemptId).toBe(attempt.attemptId);
        expect(decision.refusal).toEqual(journal.readUnapprovedDecline(approval));
        expect(decision.guard.versionDigest).toBe(hash(decision.refusal.key.version));
        expect(decision.guard.topology).toBe(storageTopology({ ...await rpc.observeStorage(), owner: previous }));
      }

      receiver.kvUpdateSync<Receiver>('work', current => {
        if (!isDeepStrictEqual(current, saved)) throw Error('Receiver changed');
        return transferred;
      });
      writer.send('fenced');
      expect(await exited).toEqual([81, null]);
      expect(read()).toEqual(transferred);
      expect(await rpc.storageStatus(scope)).toEqual(held);
      const sendSettlement = rpc.settleStorage.bind(rpc);
      const sendGuard = rpc.guardStorageDecline.bind(rpc);
      const settle = vi.spyOn(rpc, 'settleStorage');
      const guard = vi.spyOn(rpc, 'guardStorageDecline');
      if ('outcome' in decision) {
        const { outcome: _, ...key } = decision;
        const options = { authority: rpc, key, approval, successor, readFence };
        expect(await journal.recoverCommitted({ ...options, approval: { ...approval,
          evidence: { ...approval.evidence, review: hash('changed') } } })).toBe(false);
        settle.mockImplementationOnce(async input => {
          await sendSettlement(input);
          throw Error('Lost recovery reply');
        });
        await expect(journal.recoverCommitted(options)).rejects.toThrow('Lost recovery reply');
        journal.close();
        await next.close();
        journal = open();
        expect(await journal.recoverCommitted(options)).toBe(true);
        expect(await rpc.storageStatus(scope)).toEqual({ revision: 1, submitted: false,
          lastCommitted: id, recovered: await readFence(key) });
        expect(settle).toHaveBeenCalledOnce();
        expect(guard).not.toHaveBeenCalled();
      } else {
        const { guardId, attemptId } = decision.guard;
        const release = { action: 'release' as const, key: decision.refusal.key, attemptId, guardId,
          snapshot: (await rpc.observeStorage()).id, result: decision.refusal.state,
          receiptDigest: hash(JSON.stringify(decision)), recovery: { successor, fenceDigest: hash(JSON.stringify(read())) } };
        guard.mockImplementationOnce(async input => {
          await sendGuard(input);
          throw Error('Lost release reply');
        });
        await expect(rpc.guardStorageDecline(release)).rejects.toThrow('Lost release reply');
        journal.close();
        await next.close();
        journal = open();
        expect(journal.readUnapprovedDecline(approval)).toEqual(decision.refusal);
        expect(await rpc.storageStatus(scope)).toEqual({ revision: 0, submitted: false, declineAfterMs: Date.now(),
          lastDeclineGuard: { ...decision.guard, result: release.result, receiptDigest: release.receiptDigest } });
        expect(guard).toHaveBeenCalledOnce();
        expect(settle).not.toHaveBeenCalled();
      }
      vi.advanceTimersByTime(1);
      admission.assertDrained();
      expect(reservedHostBytes(next.ledger, Date.now())).toBe(0);
      expect(execute).not.toHaveBeenCalled();
      expect(read()).toEqual(transferred);
      const stale = ownerStore(directory, previous);
      try {
        const another = { ...scope, job: 'other', volumes: [], scratchBytes: 1, revision: 0, batch: 'other' };
        expect(await stale.rpc.reserveStorage({ ...another, expectedOwner: previous,
          snapshot: (await stale.rpc.observeStorage()).id }))
          .toEqual({ state: 'paused_capacity', reason: 'changed', resource: 'owner' });
        const allowed = await rpc.reserveStorage({ ...another, expectedOwner: successor, snapshot: (await rpc.observeStorage()).id });
        expect(allowed.state).toBe('reserved');
        if (allowed.state === 'reserved') admission.settle(allowed.reservation, 'cancel-unsubmitted');
        admission.assertDrained();
      } finally { await stale.close(); }
    } finally {
      vi.useRealTimers();
      if (writer.exitCode === null && writer.signalCode === null) writer.kill();
      await exited;
      journal?.close();
      await next.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
