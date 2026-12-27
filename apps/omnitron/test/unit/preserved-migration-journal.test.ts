import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { RecoveryState, recoveryState } from '../../src/daemon/recovery-state.js';
import { OperationJournal } from '../../src/execution/operation-journal.js';
import {
  assertPreservedMigrationBindings, PreservedMigrationJournal, type PreservedMigrationEvent, type PreservedMigrationInput,
  type PreservedMigrationSnapshot,
} from '../../src/project/preserved-migration-journal.js';

const scope = { project: 'sample', stack: 'staging' };
const destination = (id: string, database = 'ledger') => JSON.stringify([id, database]);
const request = (): PreservedMigrationInput => ({
  ...scope, operationId: randomUUID(), review: 'a'.repeat(64), databases: ['ledger'],
  endpoints: [destination('db.example:5432'), destination('b'.repeat(64))],
});
const issued: PreservedMigrationEvent = { kind: 'issued', step: 'apply-schema', evidence: 'c'.repeat(64) };
const confirmed: PreservedMigrationEvent = { ...issued, kind: 'confirmed', evidence: 'd'.repeat(64) };
const finished = (step: string): PreservedMigrationEvent => ({ kind: 'finished', step, evidence: confirmed.evidence });
const selected = (step: string): PreservedMigrationEvent => ({ kind: 'selected', step, evidence: confirmed.evidence });
const key = (id: string) => 'preserved-migration:v1:' + id;
function refuseFence(journal: PreservedMigrationJournal, start: PreservedMigrationSnapshot) {
  const pending = journal.append(start, { ...issued, step: 'fence' });
  return journal.append(pending, { ...confirmed, kind: 'refused', step: 'fence' });
}
function checkCandidate(journal: PreservedMigrationJournal, start: PreservedMigrationSnapshot) {
  const pending = journal.append(start, { ...issued, step: 'check-candidate' });
  return journal.append(pending, { ...confirmed, step: 'check-candidate' });
}

describe('preserved migration claims and evidence', () => {
  let directory: string;
  let store: DaemonStateStore;
  let journal: PreservedMigrationJournal;
  let input: PreservedMigrationInput;
  const opened: DaemonStateStore[] = [];
  function connection() {
    const db = new DaemonStateStore(createNullLogger(), path.join(directory, 'state.db'));
    opened.push(db);
    return db;
  }
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'preserved-migration-'));
    input = request();
    store = connection();
    journal = new PreservedMigrationJournal(store);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const db of opened.splice(0)) await db.dispose();
    recoveryState.release('execution.operation.' + input.operationId);
    await rm(directory, { recursive: true, force: true });
  });

  it('uses the existing protocol and excludes competing stacks, databases and physical destinations', () => {
    const operations = new OperationJournal(connection(), new RecoveryState());
    const second = new PreservedMigrationJournal(connection());
    const snapshot = journal.open(input);
    expect(store.kvGetSync('execution.operation.active')).toMatchObject({ protocol: 3 });
    expect(operations.pending()).toMatchObject([{ id: input.operationId, kind: 'migration', state: 'running' }]);
    expect(recoveryState.token()).toBeNull();
    expect(() => second.open({ ...request(), databases: ['logs'], endpoints: [destination('other:5432', 'logs')] })).toThrow('held');
    expect(() => second.open({ ...request(), project: 'other' })).toThrow('held');
    for (const resource of [
      { kind: 'stack-migration', name: 'migrations', ...scope },
      { kind: 'database', name: 'ledger', ...scope },
      ...input.endpoints.map(name => ({ kind: 'database-endpoint', name })),
    ]) expect(() => operations.prepare({
      id: randomUUID(), kind: 'backup', inputDigest: input.review, resources: [resource],
    })).toThrow('held');
    const other = second.open({ ...request(), project: 'other', endpoints: [destination('[::1]:5433')] });
    second.append(refuseFence(second, other), finished('cancelled'));
    expect(store.kvGetSync('execution.operation.active')).toMatchObject({ protocol: 3 });
    journal.append(refuseFence(journal, snapshot), finished('cancelled'));
    expect(operations.pending()).toEqual([]);
    expect(store.kvGetSync('execution.operation.active')).toEqual({ protocol: 1, claims: {} });
    expect(recoveryState.token()).not.toBeNull();
  });

  it('commits issuance with FULL WAL and rejects stale writers after losing an acknowledgement and reopening', async () => {
    const first = journal.open(input);
    const second = new PreservedMigrationJournal(connection());
    const before = second.open({ ...input, operationId: input.operationId.toUpperCase() });
    expect(before).toEqual(first);
    const write = store.kvSetSync.bind(store);
    let writes = 0;
    vi.spyOn(store, 'kvSetSync').mockImplementation((name, value) => {
      expect(store.initSync().inTransaction).toBe(true);
      expect(store.initSync().pragma('synchronous', { simple: true })).toBe(2);
      writes++;
      write(name, value);
    });
    const pending = journal.append(first, issued);
    expect(writes).toBeGreaterThan(0);
    expect(() => second.append(before, issued)).toThrow('changed');
    expect(() => second.append({ ...pending, review: 'e'.repeat(64) }, confirmed)).toThrow('changed');
    expect(() => second.append({ ...pending, events: [] }, confirmed)).toThrow('changed');
    expect(second.read(input.operationId)).toEqual(pending);
    for (const db of opened.splice(0)) await db.dispose();
    const restarted = new PreservedMigrationJournal(connection());
    const retained = restarted.open(input);
    expect(retained).toEqual(pending);
    expect(() => restarted.append(retained, issued)).toThrow('Unresolved');
    expect(() => restarted.append(retained, { ...issued, step: 'start-candidate' })).toThrow('Unresolved');
    expect(() => restarted.append(retained, finished('cancelled'))).toThrow('completion');
    expect(() => restarted.append(retained, { ...confirmed, step: 'another-step' })).toThrow('matching');
    expect(() => restarted.open(request())).toThrow('held');
    const resolved = restarted.append(retained, confirmed);
    expect(() => restarted.append(resolved, issued)).toThrow('repeated');
    expect(() => restarted.append(resolved, finished('cancelled'))).toThrow('completion');
    expect(() => restarted.append(resolved, { ...finished('accepted'), evidence: 'e'.repeat(64) })).toThrow('completion');
    const waiting = restarted.append(checkCandidate(restarted, resolved), selected('accepted'));
    const done = restarted.append(waiting, finished('accepted'));
    expect(done.revision).toBe(first.revision + 6);
    expect(restarted.open(input)).toEqual(done);
    expect(() => restarted.append(done, issued)).toThrow();
    expect(new OperationJournal(connection(), new RecoveryState()).read(input.operationId)).toMatchObject({ state: 'succeeded' });
  });

  it('requires canonical scoped bindings with one unique primary endpoint per declared database', () => {
    const primary = [destination('db:5432'), destination('db:5432', 'logs')];
    const databases = ['ledger', 'logs'];
    assertPreservedMigrationBindings(databases, [...primary, destination('f'.repeat(64), 'logs')]);
    expect(() => assertPreservedMigrationBindings(databases, primary.slice(0, 1))).toThrow('bindings');
    expect(() => assertPreservedMigrationBindings(databases, [...primary].reverse())).toThrow('bindings');
    expect(() => assertPreservedMigrationBindings(databases, [...primary, destination('another:5432', 'other')])).toThrow('bindings');
    expect(() => assertPreservedMigrationBindings(databases, [...primary, ...primary])).toThrow('bindings');
    expect(() => assertPreservedMigrationBindings([], [])).toThrow('bindings');
    expect(() => assertPreservedMigrationBindings(['ledger'], Array.from({ length: 30 }, (_, n) => destination('db' + n + ':5432'))))
      .toThrow('bindings');
  });

  it('retains a refusal through a separately confirmed return, never cancelling a changed stack', () => {
    let current = journal.open(input);
    expect(() => journal.append(current, confirmed)).toThrow('matching');
    for (const event of [issued, confirmed, { ...issued, step: 'start-candidate' },
      { ...confirmed, step: 'start-candidate', kind: 'refused' } as const]) current = journal.append(current, event);
    expect(() => journal.append(current, finished('returned'))).toThrow('completion');
    expect(() => journal.append(current, finished('cancelled'))).toThrow('completion');
    expect(() => journal.open(request())).toThrow('held');
    current = journal.append(current, { ...issued, step: 'check-recovery' });
    current = journal.append(current, { ...confirmed, step: 'check-recovery' });
    current = journal.append(current, selected('returned'));
    journal.append(current, finished('returned'));
    expect(new OperationJournal(connection(), new RecoveryState()).read(input.operationId))
      .toMatchObject({ state: 'failed', code: 'PRESERVED_MIGRATION_RETURNED' });
  });

  it('persists no raw evidence, extra fields, credentials, malformed identities or reordered input', () => {
    expect(journal.read(input.operationId)).toBeUndefined();
    for (const endpoint of ['raw password', destination('user:secret@host:5432'), destination('localhost:0'),
      destination('host:65536'), destination('host:5432', 'other'), '["host:1234", "ledger"]']) {
      expect(() => journal.open({ ...input, endpoints: [endpoint] })).toThrow('database bindings');
    }
    expect(() => journal.open({ ...input, review: 'bad' })).toThrow('identity');
    expect(() => journal.open({ ...input, operationId: 'invalid' })).toThrow('UUID');
    expect(() => journal.open({ ...input, endpoints: [...input.endpoints, ...input.endpoints] })).toThrow('bindings');
    expect(journal.read(input.operationId)).toBeUndefined();
    const snapshot = journal.open(input);
    expect(() => journal.open({ ...input, endpoints: [...input.endpoints].reverse() })).toThrow('different inputs');
    expect(() => journal.open({ ...input, review: 'f'.repeat(64) })).toThrow('different inputs');
    for (const invalid of [{ ...issued, evidence: 'password' }, { ...issued, secret: 'password' },
      { ...issued, step: 'step-with-credentials:password' }, { ...issued, step: 'a'.repeat(65) }])
      expect(() => journal.append(snapshot, invalid)).toThrow('Invalid');
    expect(journal.read(input.operationId)).toEqual(snapshot);
    journal.append(refuseFence(journal, snapshot), finished('cancelled'));
    expect(store.initSync().prepare("SELECT 1 FROM state_kv WHERE value LIKE '%password%'").get()).toBeUndefined();
  });

  it('does not grant another attempt after loss or mutation of the retained log or claims', () => {
    const start = journal.open(input);
    const current = journal.append(start, issued);
    store.kvSetSync(key(input.operationId), start);
    expect(() => journal.open(input)).toThrow('Invalid preserved');
    store.kvDeleteSync(key(input.operationId));
    expect(() => journal.open(input)).toThrow('Missing retained');
    expect(() => journal.open(request())).toThrow('held');
    store.kvSetSync(key(input.operationId), current);
    store.kvSetSync('execution.operation.active', { protocol: 3, claims: {} });
    expect(() => journal.append(current, confirmed)).toThrow('Missing active');
  });

  it('retains claims on failed initialization or issue and resumes only from committed evidence', () => {
    const write = store.kvSetSync.bind(store);
    function failLog() {
      return vi.spyOn(store, 'kvSetSync').mockImplementation((name, value) => {
        if (name === key(input.operationId)) throw Error('disk full');
        write(name, value);
      });
    }
    const initial = failLog();
    expect(() => journal.open(input)).toThrow('disk full');
    expect(journal.read(input.operationId)).toEqual({ ...input, revision: 1, events: [] });
    expect(() => journal.open(request())).toThrow('held');
    initial.mockRestore();
    const snapshot = journal.open(input);
    const issue = failLog();
    expect(() => journal.append(snapshot, issued)).toThrow('disk full');
    expect(journal.read(input.operationId)).toEqual(snapshot);
    issue.mockRestore();
    const pending = journal.append(snapshot, issued);
    const reply = failLog();
    expect(() => journal.append(pending, confirmed)).toThrow('disk full');
    expect(journal.read(input.operationId)).toEqual(pending);
    reply.mockRestore();
    expect(() => journal.append(pending, issued)).toThrow('Unresolved');
  });

  it('commits placement and selection atomically and cannot publish on another step', () => {
    const first = journal.open(input);
    const publish = vi.fn(() => {
      expect(store.initSync().inTransaction).toBe(true);
      expect(store.initSync().pragma('synchronous', { simple: true })).toBe(2);
      store.kvSetSync('fixture-placement', { revision: 2 });
    });
    expect(() => journal.append(first, issued, publish)).toThrow('selection');
    expect(() => journal.append(first, finished('cancelled'), publish)).toThrow('completion');
    expect(publish).not.toHaveBeenCalled();
    const current = checkCandidate(journal, first);
    expect(() => journal.append(current, selected('accepted'), () => {
      publish();
      throw Error('placement changed');
    })).toThrow('placement changed');
    expect(store.kvGetSync('fixture-placement')).toBeNull();
    expect(journal.read(input.operationId)).toEqual(current);
    const write = store.kvSetSync.bind(store);
    const fault = vi.spyOn(store, 'kvSetSync').mockImplementation((name, value) => {
      if (name === key(input.operationId)) throw Error('disk full');
      write(name, value);
    });
    expect(() => journal.append(current, selected('accepted'), publish)).toThrow('disk full');
    fault.mockRestore();
    expect(store.kvGetSync('fixture-placement')).toBeNull();
    expect(journal.read(input.operationId)).toEqual(current);
    expect(() => journal.open(request())).toThrow('held');
    const waiting = journal.append(current, selected('accepted'), publish);
    expect(store.kvGetSync('fixture-placement')).toEqual({ revision: 2 });
    expect(journal.read(input.operationId)).toEqual(waiting);
    expect(() => journal.append(current, selected('accepted'), publish)).toThrow('changed');
    journal.append(waiting, finished('accepted'));
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['check-candidate', 'accepted', 'succeeded'],
    ['check-incumbent', 'returned', 'failed'],
    ['check-recovery', 'returned', 'failed'],
  ] as const)('retains all claims across a restart after selecting %s until the exact acknowledgement', async (step, decision, state) => {
    const first = journal.open(input);
    const pending = journal.append(first, { ...issued, step });
    const checked = journal.append(pending, { ...confirmed, step });
    const other = decision === 'accepted' ? 'returned' : 'accepted';
    const publish = vi.fn(() => {
      expect(store.initSync().inTransaction).toBe(true);
      expect(store.initSync().pragma('synchronous', { simple: true })).toBe(2);
      store.kvSetSync('fixture-placement', { decision });
    });
    expect(() => journal.append(checked, selected(other), publish)).toThrow('readiness');
    expect(() => journal.append(checked, selected('cancelled'), publish)).toThrow('readiness');
    expect(() => journal.append(checked, { ...selected(decision), evidence: issued.evidence }, publish)).toThrow('readiness');
    // A matching readiness digest cannot substitute for a committed selection.
    expect(() => journal.append(checked, finished(decision))).toThrow('completion');
    expect(() => journal.append(checked, finished(decision), publish)).toThrow('completion');
    expect(publish).not.toHaveBeenCalled();
    expect(journal.read(input.operationId)).toEqual(checked);
    expect(() => journal.open(request())).toThrow('held');
    const waiting = journal.append(checked, selected(decision), publish);
    expect(recoveryState.token()).toBeNull();
    await store.dispose();
    opened.splice(opened.indexOf(store), 1);
    const db = connection(), resumed = new PreservedMigrationJournal(db);
    expect(db.kvGetSync('fixture-placement')).toEqual({ decision });
    expect(resumed.open(input)).toEqual(waiting);
    expect(() => resumed.open(request())).toThrow('held');
    const ordinary = new OperationJournal(db, new RecoveryState());
    expect(ordinary.pending()).toMatchObject([{ id: input.operationId, state: 'running' }]);
    for (const resource of [
      { kind: 'stack-migration', name: 'migrations', ...scope },
      { kind: 'database', name: 'ledger', ...scope },
      ...input.endpoints.map(name => ({ kind: 'database-endpoint', name })),
    ]) expect(() => ordinary.prepare({
      id: randomUUID(), kind: 'restore', inputDigest: input.review, resources: [resource],
    })).toThrow('held');
    expect(() => resumed.append(checked, selected(decision), publish)).toThrow('changed');
    expect(() => resumed.append(waiting, selected(decision), publish)).toThrow('selected');
    expect(() => resumed.append(waiting, issued)).toThrow('selected');
    expect(() => resumed.append(waiting, finished(other))).toThrow('selected');
    expect(() => resumed.append(waiting, { ...finished(decision), evidence: issued.evidence })).toThrow('selected');
    expect(() => resumed.append(waiting, finished(decision), publish)).toThrow('selection');
    expect(publish).toHaveBeenCalledTimes(1);
    expect(resumed.read(input.operationId)).toEqual(waiting);
    const terminal = resumed.append(waiting, finished(decision));
    expect(resumed.open(input)).toEqual(terminal);
    expect(ordinary.pending()).toEqual([]);
    expect(ordinary.read(input.operationId)?.state).toBe(state);
    expect(recoveryState.token()).not.toBeNull();
  });

  it('rejects a premature selection and rolls back placement if selected evidence cannot be written', () => {
    const first = journal.open(input);
    const pending = journal.append(first, issued);
    const changed = journal.append(pending, confirmed);
    const refused = journal.append(journal.append(changed, { ...issued, step: 'check-candidate' }),
      { ...confirmed, kind: 'refused', step: 'check-candidate' });
    const publish = vi.fn(() => store.kvSetSync('fixture-placement', 'returned'));
    expect(() => journal.append(refused, selected('accepted'), publish)).toThrow('readiness');
    const reopening = journal.append(refused, { ...issued, step: 'open-recovery' });
    expect(() => journal.append(reopening, selected('returned'), publish)).toThrow('readiness');
    const running = journal.append(reopening, { ...confirmed, step: 'open-recovery' });
    expect(() => journal.append(running, selected('returned'), publish)).toThrow('readiness');
    expect(publish).not.toHaveBeenCalled();
    const step = 'check-recovery';
    const checked = journal.append(journal.append(running, { ...issued, step }), { ...confirmed, step });
    const write = store.kvSetSync.bind(store);
    const fault = vi.spyOn(store, 'kvSetSync').mockImplementation((name, value) => {
      if (name === key(input.operationId)) throw Error('disk full');
      write(name, value);
    });
    expect(() => journal.append(checked, selected('returned'), publish)).toThrow('disk full');
    fault.mockRestore();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(store.kvGetSync('fixture-placement')).toBeNull();
    expect(journal.read(input.operationId)).toEqual(checked);
    expect(() => journal.open(request())).toThrow('held');
  });

  it('rejects cancellation without the first fence refusal or after a different refused step', () => {
    const start = journal.open(input);
    expect(() => journal.append(start, finished('cancelled'))).toThrow('completion');
    const refused = journal.append(journal.append(start, issued), { ...confirmed, kind: 'refused' });
    expect(() => journal.append(refused, finished('cancelled'))).toThrow('completion');
    const late = refuseFence(journal, refused);
    expect(() => journal.append(late, finished('cancelled'))).toThrow('completion');
    expect(() => journal.open(request())).toThrow('held');
  });

  it('keeps the stack fenced if cancellation was committed only up to cancelling', () => {
    const start = refuseFence(journal, journal.open(input));
    const publish = vi.fn();
    expect(() => journal.append(start, finished('cancelled'), publish)).toThrow('selection');
    expect(publish).not.toHaveBeenCalled();
    expect(() => journal.append(start, { ...finished('cancelled'), evidence: issued.evidence })).toThrow('refusal');
    expect(() => journal.append(start, finished('accepted'))).toThrow('refusal');
    expect(() => journal.append(start, finished('returned'))).toThrow('refusal');
    expect(() => journal.append(start, issued)).toThrow('refusal');
    const write = store.kvSetSync.bind(store);
    vi.spyOn(store, 'kvSetSync').mockImplementation((name, value) => {
      if (name === 'execution.operation.active') throw Error('disk full');
      write(name, value);
    });
    expect(() => journal.append(start, finished('cancelled'))).toThrow('disk full');
    const reopened = new PreservedMigrationJournal(connection());
    expect(() => reopened.open(request())).toThrow('held');
    expect(new OperationJournal(connection(), new RecoveryState()).read(input.operationId)?.state).toBe('cancelling');
    expect(reopened.open(input).events).toEqual([...start.events, finished('cancelled')]);
    expect(new OperationJournal(connection(), new RecoveryState()).read(input.operationId)?.state).toBe('cancelled');
  });

  it('reconciles a finished log after an interrupted claim release without replay', () => {
    const current = journal.append(checkCandidate(journal, journal.open(input)), selected('accepted'));
    const write = store.kvSetSync.bind(store);
    vi.spyOn(store, 'kvSetSync').mockImplementation((name, value) => {
      if (name === 'execution.operation.active') throw Error('disk full');
      write(name, value);
    });
    expect(() => journal.append(current, finished('accepted'))).toThrow('disk full');
    expect(recoveryState.token()).toBeNull();
    const reopened = new PreservedMigrationJournal(connection());
    expect(() => reopened.open(request())).toThrow('held');
    const terminal = reopened.read(input.operationId)!;
    expect(terminal.events.at(-1)).toEqual(finished('accepted'));
    expect(() => reopened.append(terminal, issued)).toThrow('finished');
    expect(reopened.open(input)).toEqual(terminal);
    expect(recoveryState.token()).not.toBeNull();
  });
});
