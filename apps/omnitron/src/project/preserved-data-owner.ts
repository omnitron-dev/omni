import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { assertOperationId } from '@xec-sh/core';
import {
  commandFor, migrationReviewDigest, schema, validateMigrationLayout,
  type MigrationCommand, type MigrationContext, type MigrationObservation, type MigrationReceipt,
} from './preserved-migration.js';
import type { DataOwnerRegistration, RetainedStop } from './preserved-owner.js';
import type { PostgresMigrationStore } from './preserved-postgres-store.js';

type Result = MigrationReceipt['outcome'];
type Sample = NonNullable<MigrationReceipt['samples']>[number];

/** Implemented by the deployment's trusted supervisor and domain adapters.
 * Each write must compare the supplied epoch and precondition at the point
 * of mutation. A timeout is an exception, never a definitive refusal. */
export interface MigrationDataHost {
  /** Independent, live checks of the writer set, external leases, native
   * execution authority and approval. Must throw on disagreement. */
  assertAuthority(): Promise<void>;
  /** Verify history, physical state, pinned CLI, live membership and durable prefixes. */
  observe(previous?: MigrationObservation): Promise<MigrationObservation>;
  fence(command: MigrationCommand, before: MigrationObservation): Promise<Pick<MigrationReceipt, 'outcome' | 'checkpoint'>>;
  migrate(command: MigrationCommand, before: MigrationObservation): Promise<Result>;
  launch(command: MigrationCommand, before: MigrationObservation): Promise<Result>;
  health(command: MigrationCommand): Promise<Omit<Sample, 'at'>>;
  retainedStop(command: MigrationCommand): Promise<RetainedStop>;
  /** Read an independently committed receipt by key, without reissuing the command. */
  recover?(command: MigrationCommand): Promise<MigrationReceipt | undefined>;
}

export interface PostgresDataOwnerOptions {
  /** Independently approved at the host. Never load from an incoming RPC. */
  context: MigrationContext;
  operationId: string;
  host: MigrationDataHost;
  store: PostgresMigrationStore;
}

function equal(actual: unknown, expected: unknown) {
  if (!isDeepStrictEqual(actual, expected)) throw Error('Data owner approval or measured precondition changed');
}

const steps = new Set(['fence', 'migrate', 'complete', 'open-incumbent', 'open-candidate', 'open-recovery',
  'refence', 'check-candidate', 'check-recovery', 'check-incumbent']);

async function readiness(host: MigrationDataHost, command: MigrationCommand, before: MigrationObservation) {
  const samples: Sample[] = [];
  for (let index = 0; index < 6; index++) {
    if (index) await sleep(5001);
    await host.assertAuthority();
    const { generations, unhealthy } = structuredClone(await host.health({ ...command }));
    const at = Date.now();
    // A discarded early sample must not conceal a different generation or
    // an invalid response even if the final three readings happen to agree.
    equal(generations, before.serving?.generations);
    if (!Array.isArray(unhealthy) || unhealthy.some(app => typeof app !== 'string' || !Object.hasOwn(generations, app)) ||
        (index && at - samples[index - 1]!.at < 5000)) throw Error('Invalid owner readiness sample');
    samples.push({ generations, unhealthy, at });
    if (samples.length < 3) continue;
    const window = samples.slice(-3);
    if (window.every(reading => !reading.unhealthy.length))
      return { samples: window, outcome: 'confirmed' as const };
    if (unhealthy.some(app => window.every(reading => reading.unhealthy.includes(app))))
      return { samples: window, outcome: 'refused' as const };
  }
  return undefined;
}

/** An enrollment is scoped to a single immutable QA result, layout and UUID.
 * The node journal and the PostgreSQL owner both enforce the predecessor.
 * PostgreSQL reserves the effect before invoking any deployment hook. */
export function createPostgresDataOwner(options: PostgresDataOwnerOptions): DataOwnerRegistration {
  const { host, store, operationId } = options;
  assertOperationId(operationId);
  if (operationId !== operationId.toLowerCase()) throw Error('Expected canonical migration operation ID');
  const { qualification, layout } = structuredClone(options.context);
  const pin = { qualification, layout };
  validateMigrationLayout(pin);
  const review = migrationReviewDigest(pin);

  function bound(context: MigrationContext, command?: MigrationCommand) {
    equal(context.qualification, qualification);
    equal(context.layout, layout);
    if ('digest' in context) equal(context.digest, review);
    if (!command) return;
    if (!steps.has(command.step) || !/^[0-9a-f]{64}$/.test(command.previous))
      throw Error('Invalid data owner command');
    equal(command, commandFor(operationId, review, command.step, command.previous));
  }

  async function observe(context: MigrationContext, previous?: MigrationObservation): Promise<MigrationObservation> {
    bound(context);
    if (previous) schema(pin, previous);
    await host.assertAuthority();
    const state = structuredClone(await host.observe(structuredClone(previous)));
    schema(pin, state);
    if (previous) equal(state.retained, { records: previous.records, ledger: previous.ledger });
    // Retention is evidence about a transition, not a property of a snapshot.
    // Only changing prefixes between live observations need the extra witness.
    const { retained, ...snapshot } = state;
    return previous && retained && (!isDeepStrictEqual(previous.records, snapshot.records) || previous.ledger !== snapshot.ledger)
      ? { ...snapshot, retained } : snapshot;
  }

  async function issue(context: MigrationContext, command: MigrationCommand, before: MigrationObservation) {
    bound(context, command);
    await host.assertAuthority();
    await store.issue(pin, command, before, async () => {
      const live = await observe(pin, before);
      const { retained: _prefix, ...expected } = before;
      equal(live, expected);
      await host.assertAuthority();
      const args: [MigrationCommand, MigrationObservation] = [{ ...command }, structuredClone(before)];
      let evidence: Pick<MigrationReceipt, 'outcome' | 'checkpoint' | 'samples'>;
      switch (command.step) {
        case 'fence': case 'refence': {
          const result = await host.fence(...args);
          evidence = { outcome: result.outcome, ...(result.checkpoint && { checkpoint: structuredClone(result.checkpoint) }) };
          break;
        }
        case 'migrate': case 'complete':
          evidence = { outcome: await host.migrate(...args) };
          break;
        case 'open-incumbent': case 'open-candidate': case 'open-recovery':
          evidence = { outcome: await host.launch(...args) };
          break;
        case 'check-candidate': case 'check-recovery': case 'check-incumbent': {
          const result = await readiness(host, command, before);
          if (!result) throw Error('No conclusive owner readiness window');
          evidence = result;
          break;
        }
        default: throw Error('Unsupported migration action');
      }
      const { retained, ...after } = await observe(pin, before);
      // observe verified the original membership even when no rows changed.
      const prefix = retained ?? { records: after.records, ledger: after.ledger };
      return { key: command.key, ...evidence, before, after, retained: prefix };
    });
  }

  async function status(context: MigrationContext, command: MigrationCommand) {
    bound(context, command);
    await host.assertAuthority();
    const saved = await store.status(pin, command);
    if (saved) return saved;
    if (command.step === 'check-' + command.target) {
      const before = await store.resumeHealth(pin, command);
      if (!before) return undefined;
      const { retained: _prefix, ...expected } = before;
      equal(await observe(pin, before), expected);
      const evidence = await readiness(host, command, before);
      if (!evidence) return undefined;
      const { retained, ...after } = await observe(pin, before);
      await host.assertAuthority();
      await store.reconcile(pin, command, { key: command.key, ...evidence, before, after,
        retained: retained ?? { records: after.records, ledger: after.ledger } });
      return store.status(pin, command);
    }
    if (!host.recover) return undefined;
    const receipt = await host.recover({ ...command });
    if (!receipt) return undefined;
    await host.assertAuthority();
    await store.reconcile(pin, command, receipt);
    return store.status(pin, command);
  }

  return {
    async authorize(call) {
      if (call.kind === 'layout') equal(call.qualification, qualification);
      else if (call.kind === 'settle') {
        const result = call.settlement;
        equal([result.operationId, result.review, result.project, result.stack],
          [operationId, review, qualification.project, qualification.stack]);
      } else bound(call.context, 'command' in call ? call.command : undefined);
      await host.assertAuthority();
    },
    async admit(context, command) {
      bound(context, command);
      await host.assertAuthority();
    },
    driver: {
      async layout(request) {
        equal(request, qualification);
        await host.assertAuthority();
        return structuredClone(layout);
      },
      observe, issue, status,
      async retainedStop(context, command) {
        const receipt = await status(context, command);
        if (command.step !== 'check-' + command.target || receipt?.outcome !== 'confirmed')
          throw Error('No confirmed launch for retained stop');
        const fence = await status(context, commandFor(operationId, review, 'fence', review));
        if (fence?.outcome !== 'confirmed' || fence.after.barrier.state !== 'closed' || !fence.checkpoint)
          throw Error('No confirmed writer fence for retained stop');
        return host.retainedStop({ ...command });
      },
    },
  };
}
