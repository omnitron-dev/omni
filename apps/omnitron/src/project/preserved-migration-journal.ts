import { createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { assertOperationId } from '@xec-sh/core';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import { recoveryState } from '../daemon/recovery-state.js';
import { OperationJournal } from '../execution/operation-journal.js';
import { stableJson } from '../shared/canonical-json.js';
import type { OperationIntent, OperationReceipt } from '../shared/dto/execution-operations.js';

export interface PreservedMigrationInput {
  readonly operationId: string;
  readonly project: string;
  readonly stack: string;
  readonly review: string;
  readonly databases: readonly string[];
  /** The same credential-free endpoint keys used by backups and stopped-stack migrations. */
  readonly endpoints: readonly string[];
}

export interface PreservedMigrationEvent {
  readonly kind: 'issued' | 'confirmed' | 'refused' | 'selected' | 'finished';
  readonly step: string;
  readonly evidence: string;
}

export interface PreservedMigrationSnapshot extends PreservedMigrationInput {
  readonly revision: number;
  readonly events: readonly PreservedMigrationEvent[];
}

const key = (id: string) => 'preserved-migration:v1:' + id;
const digest = (value: unknown) => createHash('sha256').update(stableJson(value)).digest('hex');
const sha = (value: unknown): boolean => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const name = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);

function endpoint(value: unknown, databases: readonly string[], index: number): boolean {
  if (typeof value !== 'string' || value.length > 512) return false;
  let pair: unknown;
  try { pair = JSON.parse(value); } catch { return false; }
  if (!Array.isArray(pair) || pair.length !== 2 || JSON.stringify(pair) !== value) return false;
  const [target, db] = pair;
  if (typeof target !== 'string' || !name(db) || (index < databases.length ? db !== databases[index] : !databases.includes(db))) return false;
  if (sha(target)) return true;
  const separator = target.lastIndexOf(':');
  const host = target.slice(0, separator), port = target.slice(separator + 1);
  return separator > 0 && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535 &&
    (/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}$/.test(host) || isIPv6(host) ||
      (host.startsWith('[') && host.endsWith(']') && isIPv6(host.slice(1, -1))));
}

/** The first endpoint for each database follows declaration order. Extra
 * aliases (for example, the retained container ID) must refer to that set. */
export function assertPreservedMigrationBindings(databases: readonly string[], endpoints: readonly string[]): void {
  if (!Array.isArray(databases) || !Array.isArray(endpoints) ||
      !databases.length || databases.length > endpoints.length || databases.length + endpoints.length > 30 ||
      new Set(databases).size !== databases.length || new Set(endpoints).size !== endpoints.length ||
      ![...databases].every(name) || ![...endpoints].every((value, i) => endpoint(value, databases, i)))
    throw Error('Invalid preserved migration database bindings');
}

function identity(input: PreservedMigrationInput): PreservedMigrationInput {
  const { operationId, project, stack, review, databases, endpoints } = input;
  assertOperationId(operationId);
  if (!name(project) || !name(stack) || !sha(review)) throw Error('Invalid preserved migration identity');
  assertPreservedMigrationBindings(databases, endpoints);
  return { operationId: operationId.toLowerCase(), project, stack, review, databases: [...databases], endpoints: [...endpoints] };
}

function intent(input: PreservedMigrationInput): OperationIntent {
  const { operationId: id, project, stack, review: inputDigest, databases, endpoints } = input;
  const order = (values: readonly string[]) => {
    const sorted = [...values].sort();
    return values.map(value => sorted.indexOf(value));
  };
  return { id, kind: 'migration', inputDigest, resources: [
    { kind: 'stack-migration', name: 'migrations', project, stack },
    // Retain the ordered binding even though OperationJournal sorts resource sets.
    { kind: 'preserved-migration', name: JSON.stringify([digest(input), order(databases), order(endpoints)]) },
    ...databases.map(database => ({ kind: 'database', name: database, project, stack })),
    ...endpoints.map(endpointName => ({ kind: 'database-endpoint', name: endpointName })),
  ] };
}

/** A crash immediately after prepare leaves a real stack claim without a
 * step log. Reconstruct the exact initial review so the controller can resume
 * that claim instead of attempting to enter through its idle-only path. */
function preparedSnapshot(receipt: OperationReceipt): PreservedMigrationSnapshot {
  const scope = receipt.resources.find(item => item.kind === 'stack-migration');
  const marker = receipt.resources.find(item => item.kind === 'preserved-migration');
  if (receipt.state !== 'prepared' || !scope?.project || !scope.stack || !marker)
    throw Error('Missing retained migration journal');
  let positions: unknown;
  try { positions = JSON.parse(marker.name); } catch { throw Error('Invalid migration resource order'); }
  if (!Array.isArray(positions) || positions.length !== 3) throw Error('Invalid migration resource order');
  const restore = (kind: string, order: unknown) => {
    const names = receipt.resources.filter(item => item.kind === kind).map(item => item.name).sort();
    if (!Array.isArray(order) || order.length !== names.length ||
        order.some(index => !Number.isInteger(index) || index < 0 || index >= names.length))
      throw Error('Invalid migration resource order');
    return order.map(index => names[index]!);
  };
  const input = identity({ operationId: receipt.id, project: scope.project, stack: scope.stack, review: receipt.inputDigest,
    databases: restore('database', positions[1]), endpoints: restore('database-endpoint', positions[2]) });
  return { ...input, revision: 1, events: [] };
}

function validateEvents(events: readonly PreservedMigrationEvent[]) {
  const issued = new Set<string>();
  let previous: PreservedMigrationEvent | undefined;
  for (const event of events) {
    if (!event || typeof event.step !== 'string' || event.step.length > 64 ||
        !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(event.step) || !sha(event.evidence) ||
        !isDeepStrictEqual(event, { kind: event.kind, step: event.step, evidence: event.evidence }))
      throw Error('Invalid preserved migration event');
    if (previous?.kind === 'finished') throw Error('Preserved migration is already finished');
    if (previous?.kind === 'selected') {
      // The selection is committed, but no resource can be released until
      // the recipient acknowledges this exact decision.
      if (event.kind !== 'finished' || event.step !== previous.step || event.evidence !== previous.evidence)
        throw Error('Expected completion of the exact selected migration');
    } else if (issued.size === 1 && previous?.kind === 'refused' && previous.step === 'fence') {
      // Only a proven no-effect refusal of the initial writer fence permits
      // completion without a selected release. No subsequent command is valid.
      if (event.kind !== 'finished' || event.step !== 'cancelled' || event.evidence !== previous.evidence)
        throw Error('Expected cancellation with the exact fence refusal');
    } else if (event.kind === 'issued') {
      if (previous?.kind === 'issued' || issued.has(event.step)) throw Error('Unresolved or repeated migration step');
      issued.add(event.step);
    } else if (event.kind === 'confirmed' || event.kind === 'refused') {
      if (previous?.kind !== 'issued' || previous.step !== event.step) throw Error('No matching issued migration step');
    } else if (event.kind === 'selected') {
      const accepted = event.step === 'accepted' && previous?.step === 'check-candidate';
      const returned = event.step === 'returned' && (previous?.step === 'check-recovery' || previous?.step === 'check-incumbent');
      if (previous?.kind !== 'confirmed' || previous.evidence !== event.evidence || !(accepted || returned))
        throw Error('Migration selection requires matching confirmed readiness');
    } else if (event.kind === 'finished') {
      throw Error('Missing completion evidence for preserved migration');
    } else throw Error('Invalid preserved migration event kind');
    previous = event;
  }
}

const outcomes = {
  accepted: { state: 'succeeded', code: 'PRESERVED_MIGRATION_ACCEPTED' },
  returned: { state: 'failed', code: 'PRESERVED_MIGRATION_RETURNED' },
  cancelled: { state: 'cancelled', code: 'PRESERVED_MIGRATION_UNCHANGED' },
} as const;
function outcome(snapshot: PreservedMigrationSnapshot) {
  const last = snapshot.events.at(-1);
  return last?.kind === 'finished' ? outcomes[last.step as keyof typeof outcomes] : undefined;
}

/** OperationJournal owns resource exclusion and the recovery fence. The step
 * log has its own namespace, outside the execution receipt format. Claim first,
 * release last. Reopening the same inputs closes either crash window without
 * issuing any application, migration or recovery command. */
export class PreservedMigrationJournal {
  private readonly operations: OperationJournal;
  constructor(private readonly store: DaemonStateStore, recovery = recoveryState) {
    this.operations = new OperationJournal(store, recovery);
  }

  open(input: PreservedMigrationInput): PreservedMigrationSnapshot {
    const request = identity(input), id = request.operationId;
    const { receipt } = this.operations.prepare(intent(request));
    if (receipt.state === 'prepared') {
      this.store.kvUpdateSync<PreservedMigrationSnapshot>(key(id), prior => {
        if (prior) { this.check(id, prior); return prior; }
        if (this.operations.read(id)?.state !== 'prepared' || this.store.kvUpdatedAtSync(key(id)) ||
            this.store.kvUpdatedAtSync(key(id) + ':digest'))
          throw Error('Missing retained migration journal');
        const initial = { ...request, revision: 1, events: [] };
        this.store.kvSetSync(key(id) + ':digest', digest(initial));
        return initial;
      });
      this.operations.transition(id, receipt.revision, 'running');
    }
    const snapshot = this.read(id);
    if (!snapshot) throw Error('Missing retained migration journal');
    this.releaseFinished(snapshot);
    return snapshot;
  }

  read(operationId: string): PreservedMigrationSnapshot | undefined {
    assertOperationId(operationId);
    const id = operationId.toLowerCase();
    return this.store.initSync().transaction(() => {
      const current = this.store.kvGetSync<PreservedMigrationSnapshot>(key(id), { strict: true });
      if (current === null) {
        if (this.store.kvUpdatedAtSync(key(id)) || this.store.kvUpdatedAtSync(key(id) + ':digest'))
          throw Error('Missing retained migration journal');
        const receipt = this.operations.read(id);
        if (!receipt?.resources.some(item => item.kind === 'preserved-migration')) return undefined;
        const prepared = preparedSnapshot(receipt);
        this.checkOwner(id, prepared);
        return prepared;
      }
      this.check(id, current);
      return current;
    }).deferred();
  }

  /** Commit the placement synchronously on the same handle. After selection,
   * completion only acknowledges the receipt and cannot publish a second time. */
  append(snapshot: PreservedMigrationSnapshot, event: PreservedMigrationEvent,
    applyInTransaction?: () => void): PreservedMigrationSnapshot {
    const id = snapshot.operationId;
    assertOperationId(id);
    const next = this.store.kvUpdateSync<PreservedMigrationSnapshot>(key(id), current => {
      if (!current || !isDeepStrictEqual(snapshot, current)) throw Error('Preserved migration changed; inspect the recorded outcome');
      const receipt = this.check(id, current);
      if (receipt.state !== 'running') throw Error('Preserved migration is not running');
      const captured = structuredClone(event);
      const events = [...current.events, captured];
      validateEvents(events);
      if (applyInTransaction !== undefined) {
        if (captured.kind !== 'selected') throw Error('Placement requires a verified migration selection');
        const result: unknown = applyInTransaction();
        if (result instanceof Promise) throw Error('Placement confirmation must be synchronous');
      }
      const updated = { ...current, revision: current.revision + 1, events };
      this.store.kvSetSync(key(id) + ':digest', digest(updated));
      return updated;
    });
    this.releaseFinished(next);
    return next;
  }

  /** Run within the same read snapshot or immediate write transaction as the log. */
  private check(id: string, snapshot: PreservedMigrationSnapshot): OperationReceipt {
    if (this.store.kvGetSync(key(id) + ':digest', { strict: true }) !== digest(snapshot) ||
        !Array.isArray(snapshot.events) || snapshot.revision !== snapshot.events.length + 1 || snapshot.operationId !== id)
      throw Error('Invalid preserved migration journal');
    validateEvents(snapshot.events);
    return this.checkOwner(id, snapshot);
  }

  private checkOwner(id: string, snapshot: PreservedMigrationSnapshot): OperationReceipt {
    const expected = intent(identity(snapshot)), receipt = this.operations.read(id);
    if (!receipt || receipt.kind !== expected.kind || receipt.inputDigest !== expected.inputDigest ||
        receipt.resources.length !== expected.resources.length ||
        expected.resources.some(resource => !receipt.resources.some(actual => isDeepStrictEqual(resource, actual))))
      throw Error('Preserved migration ownership changed');
    const result = outcome(snapshot);
    if (receipt.state === 'running' || (receipt.state === 'prepared' && !snapshot.events.length) ||
        (receipt.state === 'cancelling' && result?.state === 'cancelled')) {
      if (!this.operations.pending().some(active => active.id === id)) throw Error('Missing active migration claim');
    } else if (!result || receipt.state !== result.state || receipt.code !== result.code)
      throw Error('Preserved migration outcome disagrees with its operation');
    return receipt;
  }

  private releaseFinished(snapshot: PreservedMigrationSnapshot) {
    const result = outcome(snapshot);
    if (!result) return;
    const id = snapshot.operationId;
    let receipt = this.store.initSync().transaction(() => {
      if (!isDeepStrictEqual(snapshot, this.store.kvGetSync(key(id), { strict: true })))
        throw Error('Finished migration changed before releasing its claims');
      return this.check(id, snapshot);
    }).deferred();
    if (receipt.state === result.state && receipt.code === result.code) return;
    if (result.state === 'cancelled' && receipt.state === 'running')
      receipt = this.operations.transition(id, receipt.revision, 'cancelling');
    this.operations.transition(id, receipt.revision, result.state, { code: result.code });
  }
}
