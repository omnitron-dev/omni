import { isDeepStrictEqual } from 'node:util';
import { assertOperationId } from '@xec-sh/core';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import {
  beforeStart, canReserve, commandFor, hash, migrationReviewDigest, sameAllocation, schema, successor, validateMigrationLayout,
  type MigrationCommand, type MigrationContext, type MigrationObservation, type MigrationReceipt,
  type MigrationStep, type PreservedMigrationOwner, type MigrationSettlement,
} from './preserved-migration.js';
import { PreservedMigrationJournal, type PreservedMigrationSnapshot } from './preserved-migration-journal.js';

function binding({ qualification, layout }: MigrationContext, { operationId, review }: MigrationCommand) {
  const { project, stack } = qualification, { databases, endpoints } = layout;
  return { project, stack, operationId, review, databases, endpoints };
}

/** The controller can pass either its review or the two fields transported
 * with a step. Never let a second digest or unreviewed RPC field reach the driver. */
function capture(input: MigrationContext): MigrationContext {
  const received = structuredClone(input);
  const context = { qualification: received.qualification, layout: received.layout };
  if (!isDeepStrictEqual(received, context) &&
      !isDeepStrictEqual(received, { ...context, digest: migrationReviewDigest(context) }))
    throw Error('Unexpected migration recipient context or review');
  return context;
}

/** The enrolled recipient has its own daemon store, independent of the
 * controller's. The driver owns each atomic compare-and-apply and its immutable
 * receipt. The recipient stores only the command/precondition and outcome hashes.
 * Authorization must bind the authenticated caller, enrollment, approved review
 * and exact receiver-side qualification. A caller-supplied digest is insufficient. */
export class PreservedMigrationRecipient implements PreservedMigrationOwner {
  private readonly journal: PreservedMigrationJournal;

  constructor(store: DaemonStateStore, private readonly driver: PreservedMigrationOwner,
    private readonly authorize: (context: MigrationContext, command: MigrationCommand) => Promise<void>) {
    this.journal = new PreservedMigrationJournal(store);
  }

  async layout(qualification: MigrationContext['qualification']) {
    qualification = structuredClone(qualification);
    const layout = structuredClone(await this.driver.layout(structuredClone(qualification)));
    validateMigrationLayout({ qualification, layout });
    return layout;
  }

  async observe(context: MigrationContext, previous?: MigrationObservation) {
    context = capture(context);
    previous = structuredClone(previous);
    if (!isDeepStrictEqual(context.layout, await this.layout(context.qualification)))
      throw Error('Migration recipient layout changed');
    const observed = structuredClone(await this.driver.observe(structuredClone(context), structuredClone(previous)));
    schema(context, observed);
    if (previous) {
      schema(context, previous);
      sameAllocation(previous, observed);
    }
    return observed;
  }

  private async inspect(context: MigrationContext, command: MigrationCommand) {
    const { operationId, review, step, previous } = command;
    assertOperationId(operationId);
    if (operationId !== operationId.toLowerCase() || review !== migrationReviewDigest(context) ||
        typeof step !== 'string' || typeof previous !== 'string' || !/^[a-f0-9]{64}$/.test(previous) ||
        !isDeepStrictEqual(command, commandFor(operationId, review, step, previous)))
      throw Error('Invalid migration recipient command or review');
    await this.authorize(structuredClone(context), structuredClone(command));
    if (!isDeepStrictEqual(context.layout, await this.layout(context.qualification)))
      throw Error('Migration recipient layout changed');
    const snapshot = this.journal.read(operationId);
    if (snapshot && !isDeepStrictEqual(snapshot, { ...binding(context, command), events: snapshot.events, revision: snapshot.revision }))
      throw Error('Migration recipient operation belongs to another review');
    return snapshot;
  }

  /** Rebuild the command from the retained predecessor. Historical status
   * remains readable after the live writer has advanced to a later epoch. */
  private async proof(context: MigrationContext, snapshot: PreservedMigrationSnapshot, index: number) {
    const issued = snapshot.events[index], saved = snapshot.events[index + 1];
    if (issued?.kind !== 'issued') throw Error('Missing recipient issuance');
    const command = commandFor(snapshot.operationId, snapshot.review, issued.step as MigrationStep,
      snapshot.events[index - 1]?.evidence ?? snapshot.review);
    const receipt = structuredClone(await this.driver.status(structuredClone(context), { ...command }));
    if (!receipt) return undefined;
    if (hash([command, receipt.before]) !== issued.evidence) throw Error('Migration recipient precondition changed');
    const next = successor(context, command, receipt);
    const resolved = { step: command.step, kind: receipt.outcome, evidence: hash(receipt) };
    if (saved && !isDeepStrictEqual(saved, resolved)) throw Error('Migration recipient receipt changed');
    return { next, receipt, resolved };
  }

  private async predecessor(context: MigrationContext, command: MigrationCommand,
    snapshot: PreservedMigrationSnapshot | undefined, index: number) {
    if (!index) {
      if (command.step !== 'fence' || command.previous !== command.review) throw Error('Migration must begin with the reviewed fence');
      return undefined;
    }
    const prior = snapshot?.events[index - 1];
    if (!snapshot || !prior || (prior.kind !== 'confirmed' && prior.kind !== 'refused') || command.previous !== prior.evidence)
      throw Error('Missing confirmed migration predecessor');
    const proof = await this.proof(context, snapshot, index - 2);
    if (!proof || proof.next === 'accepted' || proof.next === 'returned' || proof.next === 'cancelled' ||
        proof.next === 'held' || proof.next !== command.step) throw Error('Migration predecessor does not authorize this step');
    return proof.receipt.after;
  }

  async issue(context: MigrationContext, command: MigrationCommand, before: MigrationObservation) {
    context = capture(context);
    command = structuredClone(command);
    before = structuredClone(before);
    const snapshot = await this.inspect(context, command);
    if (snapshot?.events.some(event => event.kind === 'issued' && event.step === command.step))
      throw Error('Migration step already issued; inspect its status');
    const previous = await this.predecessor(context, command, snapshot, snapshot?.events.length ?? 0);
    const live = await this.observe(context, previous);
    if (!previous) beforeStart(context, live);
    if (!isDeepStrictEqual(live, before)) throw Error('Migration recipient precondition changed');
    if (!canReserve(live)) throw Error('Migration recipient still has active writers');
    // The reads above can outlast an enrollment or permission change.
    await this.authorize(structuredClone(context), structuredClone(command));
    const current = this.journal.open(binding(context, command));
    if (!isDeepStrictEqual(current.events, snapshot?.events ?? [])) throw Error('Migration recipient advanced concurrently');
    this.journal.append(current, { kind: 'issued', step: command.step, evidence: hash([command, before]) });
    // No retry, even if the process exits between the FULL-WAL commit and the call.
    await this.driver.issue(context, command, before);
  }

  async status(context: MigrationContext, command: MigrationCommand): Promise<MigrationReceipt | undefined> {
    context = capture(context);
    command = structuredClone(command);
    let snapshot = await this.inspect(context, command);
    if (!snapshot) return undefined;
    const index = snapshot.events.findIndex(event => event.kind === 'issued' && event.step === command.step);
    if (index < 0) return undefined;
    const previous = await this.predecessor(context, command, snapshot, index);
    const proof = await this.proof(context, snapshot, index);
    if (!proof) return undefined;
    const { next, receipt, resolved } = proof;
    if (previous) sameAllocation(previous, receipt.before);
    else beforeStart(context, receipt.before);
    if (!snapshot.events[index + 1]) {
      await this.authorize(structuredClone(context), structuredClone(command));
      snapshot = this.journal.append(snapshot, resolved);
    }
    // A positive check does not release the recipient. The controller must
    // first commit the new placement, even when the original reply is lost.
    if (next === 'cancelled') {
      if (snapshot.events[index + 2]) {
        const finished = { kind: 'finished', step: next, evidence: resolved.evidence };
        if (!isDeepStrictEqual(snapshot.events[index + 2], finished)) throw Error('Unexpected migration recipient outcome');
        this.journal.open(binding(context, command)); // Reconcile a crash during claim release.
      } else {
        await this.observe(context, receipt.after);
        await this.authorize(structuredClone(context), structuredClone(command));
        this.journal.append(snapshot, { kind: 'finished', step: next, evidence: resolved.evidence });
      }
    }
    return receipt;
  }

  /** Called only by the authorized controller after its SQLite selection CAS. */
  async settle(input: MigrationSettlement) {
    const { project, stack, operationId, review, step, evidence } = input;
    let snapshot = this.journal.read(operationId);
    if (!snapshot || snapshot.project !== project || snapshot.stack !== stack || snapshot.review !== review ||
        snapshot.operationId !== operationId || !['accepted', 'returned'].includes(step) ||
        !isDeepStrictEqual(input, { project, stack, operationId, review, step, evidence }))
      throw Error('Settlement differs from the reserved migration');
    const last = snapshot.events.at(-1);
    if (last?.kind === 'finished') {
      if (last.step !== step || last.evidence !== evidence || snapshot.events.at(-2)?.kind !== 'selected')
        throw Error('Conflicting migration settlement');
      this.journal.open(snapshot);
      return hash(input);
    }
    if (last?.kind === 'confirmed') {
      if (last.evidence !== evidence || !(step === 'accepted' ? last.step === 'check-candidate' :
        ['check-recovery', 'check-incumbent'].includes(last.step))) throw Error('Unverified migration settlement');
      snapshot = this.journal.append(snapshot, { kind: 'selected', step, evidence });
    } else if (last?.kind !== 'selected' || last.evidence !== evidence || last.step !== step) {
      throw Error('Unknown migration settlement');
    }
    this.journal.append(snapshot, { kind: 'finished', step, evidence });
    return hash(input);
  }
}
