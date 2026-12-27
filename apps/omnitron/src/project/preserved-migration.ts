import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertOperationId } from '@xec-sh/core';
import { stableJson } from '../shared/canonical-json.js';
import { assertPreservedMigrationQualification, type PreservedMigrationQualification } from './preserved-qualification.js';
import { assertPreservedMigrationBindings, type PreservedMigrationJournal, type PreservedMigrationSnapshot } from './preserved-migration-journal.js';

/** A data owner, never a deploy caller, supplies the measured layout and its
 * independently established schema and physical-object fingerprints. */
export interface MigrationLayout {
  owner: string;
  inventory: string;
  infrastructure: string;
  dataIdentity: string;
  /** Same names as the retained resources in the ordinary migration journal. */
  databases: string[];
  endpoints: string[];
  /** All writers, including background consumers and independent integrations. */
  writers: string[];
  applications: string[];
  /** History (including checksums) AND physical schema, at each committed prefix. */
  schemas: Array<{ applied: string[]; history: string; physical: string;
    /** Separately rehearsed interrupted builds at the same committed prefix. */
    repairs?: Array<{ physical: string; rehearsal: string }> }>;
  /** Digests of the three reviewable, application-only launch / route plans. */
  launches: Record<MigrationRole, string>;
  /** Exact receipt for the backup and tested restore procedure. */
  restoreProof: string;
}

export type MigrationRole = 'incumbent' | 'candidate' | 'recovery';
export type MigrationStep =
  | 'fence' | 'migrate' | 'complete' | 'open-incumbent' | 'open-candidate'
  | 'check-candidate' | 'refence' | 'open-recovery' | 'check-recovery' | 'check-incumbent';

export interface MigrationCommand {
  operationId: string;
  review: string;
  step: MigrationStep;
  /** Stable idempotency key, including the previous receipt, for this effect only. */
  key: string;
  previous: string;
  target: MigrationRole;
}

export interface MigrationObservation {
  owner: string;
  inventory: string;
  infrastructure: string;
  dataIdentity: string;
  history: string;
  physical: string;
  /** Independent strict verification. Exit zero from up is never a substitute. */
  verification: 'passed' | 'incomplete';
  /** A durable barrier covers the entire closed set. No stopped process counts as a fence. */
  barrier: {
    state: 'closed' | 'open'; writers: string[]; inFlight: number; epoch: string;
    /** Subset of inFlight independently proved idle, outside a transaction,
     * under continuous external admission control. Omission proves none. */
    idleSessions?: number;
  };
  /** Digest of each protected record set. Do not send rows across the management connection. */
  records: Record<string, string>;
  /** Application-owned continuity proof over the durable replay ledger, including outstanding outbox entries. */
  ledger: string;
  /** Required after live activity between commands. Recomputed over the previous committed prefix. */
  retained?: { records: Record<string, string>; ledger: string };
  /** Explicitly absent while stopped. A launch includes every expected app and the selected route. */
  serving: null | {
    manifestSha256: string;
    launch: string;
    generations: Record<string, string>;
  };
}

export interface MigrationReceipt {
  key: string;
  outcome: 'confirmed' | 'refused';
  /** Sealed precondition, checked atomically by the recipient before the operation. */
  before: MigrationObservation;
  after: MigrationObservation;
  /** Re-read the protected prefix after the effect, from independent committed data. */
  retained: Pick<MigrationObservation, 'records' | 'ledger'>;
  /** On fence/refence the owner must attest a restorable point inside this exact barrier. */
  checkpoint?: { epoch: string; restoreProof: string; point: string };
  /** Three or more independent readings, at least five seconds apart, for the same generation. */
  samples?: Array<{ at: number; generations: Record<string, string>; unhealthy: string[] }>;
}

export interface MigrationContext {
  qualification: Omit<PreservedMigrationQualification, symbol>;
  layout: MigrationLayout;
}

/** All operations belong to one enrolled owner. The owner durably reserves
 * each key and compares the live precondition before acting. A missing
 * receipt is uncertainty, never permission to repeat the operation. */
export interface PreservedMigrationOwner {
  layout(qualification: MigrationContext['qualification']): Promise<MigrationLayout>;
  observe(context: MigrationContext, previous?: MigrationObservation): Promise<MigrationObservation>;
  issue(context: MigrationContext, command: MigrationCommand, before: MigrationObservation): Promise<void>;
  status(context: MigrationContext, command: MigrationCommand): Promise<MigrationReceipt | undefined>;
}

export interface PreservedMigrationReview extends MigrationContext {
  digest: string;
}
export type MigrationResult = {
  operationId: string; review: string;
  state: 'accepted' | 'returned' | 'cancelled' | 'held';
  step: MigrationStep;
  release?: string;
};

export function hash(value: unknown) {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}
const sha = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
function names(v: string[]) {
  return Array.isArray(v) && v.length > 0 && v.length <= 1024 && new Set(v).size === v.length &&
    [...v].every(x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/.test(x));
}
function exact(a: unknown, b: unknown, reason: string) {
  if (!isDeepStrictEqual(a, b)) throw Error('Preserved migration: ' + reason);
}
function requireProof(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error('Preserved migration: ' + reason);
}
function covers(keys: readonly string[], map: Record<string, string>, valid: (v: string) => boolean) {
  return map && Object.keys(map).length === keys.length && keys.every(k => Object.hasOwn(map, k) && valid(map[k]!));
}

export function schema(context: MigrationContext, state: MigrationObservation) {
  const { qualification: q, layout: l } = context;
  const { owner, inventory, dataIdentity, barrier, records, serving } = state;
  requireProof(owner === l.owner && inventory === l.inventory && dataIdentity === l.dataIdentity &&
    state.infrastructure === l.infrastructure &&
    covers(q.recordSets, records, sha) && sha(state.ledger), 'retained resources or protected sets changed');
  const position = l.schemas.findIndex(row => row.history === state.history);
  const entry = l.schemas[position];
  const complete = entry?.physical === state.physical && (position === 0 || position === l.schemas.length - 1);
  requireProof(entry && (entry.physical === state.physical || entry.repairs?.some(row => row.physical === state.physical)) &&
    state.verification === (complete ? 'passed' : 'incomplete'), 'unrecognized schema, history or physical object state');
  exact(barrier.writers, l.writers, 'incomplete writer coverage');
  requireProof(sha(barrier.epoch) && Number.isSafeInteger(barrier.inFlight) && barrier.inFlight >= 0, 'invalid writer observation');
  if ('idleSessions' in barrier) {
    const idle = barrier.idleSessions;
    requireProof(typeof idle === 'number' && Number.isSafeInteger(idle) && idle >= 0 && idle <= barrier.inFlight,
      'invalid idle session count');
  }
  if (barrier.state === 'closed') {
    requireProof(serving === null && barrier.inFlight === 0, 'writer or application still active');
  } else {
    requireProof(barrier.state === 'open' && serving && covers(l.applications, serving.generations,
      id => typeof id === 'string' && !!id && id.length <= 256), 'unconfirmed application membership');
  }
  return position;
}

// Only new reservations need a quiet snapshot. Never reinterpret a durable
// receipt, retry an issued effect or discount idle sessions in a closed fence.
export function canReserve({ barrier }: MigrationObservation) {
  return barrier.inFlight === 0 || (barrier.state === 'open' && barrier.idleSessions === barrier.inFlight);
}

function servingAs(context: MigrationContext, state: MigrationObservation, role: MigrationRole) {
  requireProof(state.serving?.manifestSha256 === context.qualification[role].manifestSha256 &&
    state.serving.launch === context.layout.launches[role] && state.barrier.state === 'open',
  'serving release or route differs');
}

export function beforeStart(context: MigrationContext, state: MigrationObservation) {
  requireProof(schema(context, state) === 0, 'expected incumbent history');
  servingAs(context, state, 'incumbent');
  exact(context.qualification.generations, state.serving?.generations, 'incumbent generation changed');
}

export function migrationReviewDigest(context: MigrationContext) {
  return hash(['omnitron/preserved-migration/v1', { qualification: context.qualification, layout: context.layout }]);
}

export function validateMigrationLayout({ qualification, layout }: MigrationContext): void {
  const { schemas, launches } = layout;
  requireProof([layout.owner, layout.inventory, layout.infrastructure, layout.dataIdentity, layout.restoreProof].every(sha) &&
    names(layout.writers) && names(layout.applications) && names(layout.databases) &&
    Array.isArray(layout.endpoints) && layout.endpoints.length >= layout.databases.length &&
    covers(['incumbent', 'candidate', 'recovery'], launches, sha) &&
    new Set(Object.values(launches)).size === 3, 'missing physical identities, restore or launch plans');
  const additions = qualification.addedMigrations;
  requireProof(Array.isArray(schemas) && schemas.length === additions.length + 1 &&
    new Set(schemas.map(s => s.history)).size === schemas.length, 'missing migration prefix');
  for (const [i, item] of schemas.entries()) {
    requireProof(sha(item.history) && sha(item.physical), 'missing history or physical proof');
    exact(item.applied, additions.slice(0, i), 'unqualified migration order');
    if (item.repairs !== undefined) {
      requireProof(i !== 0 && Array.isArray(item.repairs) && item.repairs.length <= 64 &&
        item.repairs.every(r => sha(r.rehearsal) && sha(r.physical) && r.physical !== item.physical) &&
        new Set(item.repairs.map(r => r.physical)).size === item.repairs.length, 'unverified repair state');
    }
  }
  assertPreservedMigrationBindings(layout.databases, layout.endpoints);
}

export async function reviewPreservedMigration(qualification: PreservedMigrationQualification,
  owner: PreservedMigrationOwner): Promise<PreservedMigrationReview> {
  assertPreservedMigrationQualification(qualification);
  const layout = structuredClone(await owner.layout(qualification));
  const context = { qualification, layout };
  validateMigrationLayout(context);
  const digest = migrationReviewDigest(context);
  return { ...context, digest };
}

function stableBarrier(before: MigrationObservation, after: MigrationObservation) {
  exact(after.barrier, before.barrier, 'closed writer barrier changed');
  requireProof(after.barrier.state === 'closed', 'writer barrier missing');
  exact(after.records, before.records, 'protected records changed under the fence');
  exact(after.ledger, before.ledger, 'idempotency ledger changed under the fence');
}

function checkHealth(receipt: MigrationReceipt) {
  const { samples, before, after, outcome } = receipt;
  const failed = outcome === 'refused';
  requireProof(Array.isArray(samples) && samples.length >= 3 && samples.length <= 32 && after.serving, 'missing readiness evidence');
  exact(after.serving, before.serving, 'application generation changed during readiness checks');
  exact(after.barrier.epoch, before.barrier.epoch, 'writer epoch changed during readiness checks');
  let previous = 0;
  let common = Object.keys(after.serving.generations);
  for (const sample of samples) {
    requireProof(Number.isSafeInteger(sample.at) && sample.at > 0 && (!previous || sample.at - previous >= 5000),
      'stale readiness sample');
    previous = sample.at;
    exact(sample.generations, after.serving.generations, 'sample for another launch');
    requireProof(Array.isArray(sample.unhealthy) && sample.unhealthy.every(a => Object.hasOwn(sample.generations, a)) &&
      (failed ? sample.unhealthy.length > 0 : !sample.unhealthy.length), 'ambiguous readiness');
    common = common.filter(app => sample.unhealthy.includes(app));
  }
  if (failed) requireProof(common.length, 'no consecutive failure of one application');
}

type Next = MigrationStep | MigrationResult['state'];
export function successor(context: MigrationContext, command: MigrationCommand, r: MigrationReceipt): Next {
  const { before, after, outcome } = r, { step, target } = command;
  const from = schema(context, before), to = schema(context, after);
  const end = context.qualification.addedMigrations.length;
  const ok = outcome === 'confirmed';
  exact(r.retained, { records: before.records, ledger: before.ledger }, 'data or replay history lost during transition');
  requireProof(command.key === r.key && (ok || outcome === 'refused'), 'unbound owner outcome');
  if (step === 'fence' || step === 'refence') {
    if (step === 'fence') beforeStart(context, before);
    else servingAs(context, before, 'candidate');
    requireProof(from === (step === 'fence' ? 0 : end) && from === to && before.verification === 'passed' &&
      after.verification === 'passed', 'unexpected history at writer fence');
    if (!ok) {
      exact(after, before, 'refusal did not prove no effect');
      return step === 'fence' ? 'cancelled' : 'held';
    }
    requireProof(after.barrier.state === 'closed' && before.barrier.epoch !== after.barrier.epoch &&
      r.checkpoint?.epoch === after.barrier.epoch && r.checkpoint.restoreProof === context.layout.restoreProof &&
      sha(r.checkpoint.point), 'missing fenced return point');
    return step === 'fence' ? 'migrate' : 'open-recovery';
  }
  if (step === 'migrate' || step === 'complete') {
    stableBarrier(before, after);
    const repair = context.layout.schemas[from]?.repairs?.some(item => item.physical === before.physical);
    requireProof((step === 'migrate' ? from === 0 : before.verification === 'incomplete' && (from === 1 || repair)) &&
      to >= from, 'history moved backwards');
    if (ok) {
      requireProof(to === end && after.verification === 'passed', 'incomplete verified migration');
      return step === 'migrate' ? 'open-candidate' : 'open-recovery';
    }
    if (step === 'complete') return 'held';
    if (to === 0) return 'open-incumbent';
    if (to === end && after.verification === 'passed') return 'open-recovery';
    if (context.layout.schemas[to]?.repairs?.some(item => item.physical === after.physical)) return 'complete';
    // The native partial rehearsal currently exercises exactly the first prefix.
    return to === 1 ? 'complete' : 'held';
  }
  const expected = target === 'incumbent' ? 0 : end;
  requireProof(from === expected && to === expected && before.verification === 'passed' &&
    after.verification === 'passed', 'launch outside qualified history');
  if (step.startsWith('open-')) {
    requireProof(before.barrier.state === 'closed', 'launch lacked a writer fence');
    if (!ok) {
      stableBarrier(before, after);
      return target === 'candidate' ? 'open-recovery' : 'held';
    }
    servingAs(context, after, target);
    const generations = Object.values(after.serving!.generations);
    const prior = new Set(Object.values(context.qualification.generations));
    requireProof(new Set(generations).size === generations.length && !generations.some(g => prior.has(g)),
      'launch reused a prior application generation');
    requireProof(before.barrier.epoch !== after.barrier.epoch, 'writer epoch was not transferred');
    return target === 'candidate' ? 'check-candidate' : target === 'recovery' ? 'check-recovery' : 'check-incumbent';
  }
  servingAs(context, before, target);
  servingAs(context, after, target);
  checkHealth(r);
  if (!ok) return target === 'candidate' ? 'refence' : 'held';
  return target === 'candidate' ? 'accepted' : 'returned';
}

export function commandFor(operationId: string, review: string, step: MigrationStep, previous: string): MigrationCommand {
  const target = step === 'fence' || step.endsWith('-incumbent') ? 'incumbent'
    : step === 'complete' || step.endsWith('-recovery') ? 'recovery' : 'candidate';
  const key = hash(['omnitron/preserved-step/v1', operationId, review, step, previous]);
  return { operationId, review, step, previous, key, target };
}

export function sameAllocation(previous: MigrationObservation, current: MigrationObservation) {
  if (previous.barrier.state === 'closed') exact(previous, current, 'fenced state changed');
  else {
    exact(previous.serving, current.serving, 'serving allocation changed');
    exact(previous.barrier.epoch, current.barrier.epoch, 'writer admission changed');
    exact(previous.history, current.history, 'history changed during service');
    exact(previous.physical, current.physical, 'schema changed during service');
    if (previous.ledger !== current.ledger || !isDeepStrictEqual(previous.records, current.records))
      exact(current.retained, { records: previous.records, ledger: previous.ledger }, 'unverified writes between checks');
  }
}

function terminal(next: Next): next is MigrationResult['state'] {
  return next === 'accepted' || next === 'returned' || next === 'cancelled' || next === 'held';
}

export interface MigrationSettlement {
  project: string;
  stack: string;
  operationId: string;
  review: string;
  step: 'accepted' | 'returned';
  evidence: string;
}

export interface SettlementPort {
  /** Idempotent acknowledgement of a committed placement. Never reissues the launch. */
  settle(settlement: MigrationSettlement): Promise<string>;
}

export async function settleMigration(journal: PreservedMigrationJournal, snapshot: PreservedMigrationSnapshot,
  owner: SettlementPort, release: string): Promise<MigrationResult> {
  const decision = snapshot.events.at(-1), proof = snapshot.events.at(-2);
  if (decision?.kind !== 'selected' || (decision.step !== 'accepted' && decision.step !== 'returned') ||
      proof?.kind !== 'confirmed' || decision.evidence !== proof.evidence)
    throw Error('Missing committed migration selection');
  const { project, stack, operationId, review } = snapshot;
  const step = proof.step as MigrationStep;
  const settlement: MigrationSettlement = { project, stack, operationId, review, step: decision.step, evidence: decision.evidence };
  let acknowledgement: string | undefined;
  try { acknowledgement = await owner.settle({ ...settlement }); } catch { /* Leave the claim for reconciliation. */ }
  if (acknowledgement !== hash(settlement)) return { operationId, review, state: 'held', step };
  journal.append(snapshot, { ...decision, kind: 'finished' });
  return { operationId, review, state: decision.step, step, release };
}

export interface MigrationExecution {
  readonly journal: PreservedMigrationJournal;
  readonly owner: PreservedMigrationOwner & SettlementPort;
  /** Rechecks the pinned placement, owner and prepared sources before every new effect. */
  readonly guard: () => Promise<void>;
  /** Controller compare-and-swap, idempotent for this exact operation and observed launch. */
  readonly publish: (command: MigrationCommand, receipt: MigrationReceipt) => Promise<void | (() => void)>;
}

/** Resume by reading the receiver's immutable outcomes in order, never by
 * repeating an issued command. A crash between reserving and sending also
 * leaves the operation held until the receiver can prove its disposition. */
export async function runPreservedMigration(qualification: PreservedMigrationQualification, execution: MigrationExecution,
  approval: { operationId: string; review: string }): Promise<MigrationResult> {
  const { journal, owner, guard, publish } = execution;
  const { review, operationId } = approval;
  assertOperationId(operationId);
  requireProof(sha(review) && operationId === operationId.toLowerCase(), 'expected canonical operation ID and review');
  const plan = await reviewPreservedMigration(qualification, owner);
  requireProof(plan.digest === review, 'migration review changed');
  const { project, stack } = qualification;
  const { databases, endpoints } = plan.layout;
  const context = { qualification, layout: plan.layout };
  const observe = async (prior?: MigrationObservation) => {
    const state = structuredClone(await owner.observe(structuredClone(context), structuredClone(prior)));
    schema(context, state);
    return state;
  };
  const result = (state: MigrationResult['state'], step: MigrationStep, role?: MigrationRole): MigrationResult =>
    ({ operationId, review, state, step, ...(role && { release: qualification[role].id }) });
  const existing = journal.read(operationId);
  if (!existing) {
    await guard();
    const initial = await observe();
    beforeStart(context, initial);
    if (!canReserve(initial)) return result('held', 'fence');
  }
  let snapshot: PreservedMigrationSnapshot = journal.open({ project, stack, operationId, review, databases, endpoints });
  const finished = snapshot.events.at(-1);
  if (finished?.kind === 'selected') {
    const prior = snapshot.events.at(-2)!;
    const role = commandFor(operationId, review, prior.step as MigrationStep, '').target;
    return settleMigration(journal, snapshot, owner, qualification[role].id);
  }
  if (finished?.kind === 'finished') {
    const prior = snapshot.events.at(snapshot.events.at(-2)?.kind === 'selected' ? -3 : -2);
    requireProof(prior && ['accepted', 'returned', 'cancelled'].includes(finished.step), 'unknown terminal state');
    const step = prior.step as MigrationStep;
    return result(finished.step as MigrationResult['state'], step, commandFor(operationId, review, step, '').target);
  }
  let step: MigrationStep = 'fence', previous = review;
  let last: MigrationObservation | undefined;
  // Each directed edge is taken at most once, including on the recovery path.
  for (let index = 0; index < 20; index += 2) {
    const command = commandFor(operationId, review, step, previous);
    let issued = snapshot.events[index];
    if (!issued) {
      await guard();
      const state = await observe(last);
      if (last) sameAllocation(last, state);
      else beforeStart(context, state);
      if (!canReserve(state)) return result('held', step);
      const evidence = hash([command, state]);
      snapshot = journal.append(snapshot, { kind: 'issued', step, evidence });
      issued = snapshot.events[index]!;
      try {
        await owner.issue(structuredClone(context), { ...command }, state);
      } catch {
        // A failed transport can follow a committed migration or admission.
        // Only an independent, matching durable status settles it.
      }
    }
    requireProof(issued.kind === 'issued' && issued.step === step, 'contradictory operation history');
    const observed = await owner.status(structuredClone(context), { ...command });
    if (!observed) return result('held', step);
    const receipt = structuredClone(observed);
    requireProof(issued.evidence === hash([command, receipt.before]), 'changed operation precondition');
    if (last) sameAllocation(last, receipt.before);
    const next = successor(context, command, receipt);
    const resolved = { kind: receipt.outcome, step, evidence: hash(receipt) };
    const saved = snapshot.events[index + 1];
    if (saved) exact(saved, resolved, 'receiver receipt changed');
    else snapshot = journal.append(snapshot, resolved);
    previous = resolved.evidence;
    last = receipt.after;
    if (terminal(next)) {
      if (next === 'held') return result('held', step);
      requireProof(snapshot.events.length === index + 2, 'unexpected events after terminal observation');
      const commit = next === 'cancelled' ? undefined : await publish(command, receipt);
      const live = await observe(last);
      sameAllocation(last, live);
      if (next === 'cancelled') {
        journal.append(snapshot, { kind: 'finished', step: next, evidence: previous });
        return result(next, step, command.target);
      }
      const selected = journal.append(snapshot, { kind: 'selected', step: next, evidence: previous }, commit || undefined);
      return settleMigration(journal, selected, owner, qualification[command.target].id);
    }
    step = next;
  }
  throw Error('Unexpected preserved migration sequence');
}
