import { isDeepStrictEqual } from 'node:util';
import type { MigrationCommand, MigrationContext, MigrationLayout, MigrationObservation, MigrationReceipt, PreservedMigrationOwner } from './preserved-migration.js';
import type { NodeStackStopInventory } from './node-stack-stop.js';
import type { StackStopProgress } from '../shared/dto/project.js';
import { PreservedMigrationRecipient } from './preserved-recipient.js';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';

/** Native evidence for the retained stop is independently checked by the controller
 * against the source selection and the enrolled process owner's live confirmation. */
export interface RetainedStop {
  stop: StackStopProgress;
  observed: NodeStackStopInventory;
  infrastructure: string;
}

export interface InstalledMigrationOwner extends PreservedMigrationOwner {
  retainedStop(context: MigrationContext, command: MigrationCommand): Promise<RetainedStop>;
}

export type OwnerCall =
  | { kind: 'settle'; settlement: import('./preserved-migration.js').MigrationSettlement }
  | { kind: 'layout'; qualification: MigrationContext['qualification'] }
  | { kind: 'observe'; context: MigrationContext; previous?: MigrationObservation }
  | { kind: 'issue'; context: MigrationContext; command: MigrationCommand; before: MigrationObservation }
  | { kind: 'status' | 'retained-stop'; context: MigrationContext; command: MigrationCommand };

export interface OwnerBinding {
  /** Check authenticated controller, local project and immutable approvals on each call. */
  authorize(call: OwnerCall): Promise<void>;
  receiver: PreservedMigrationRecipient;
  retainedStop(context: MigrationContext, command: MigrationCommand): Promise<RetainedStop>;
}

export interface DataOwnerRegistration {
  driver: InstalledMigrationOwner;
  /** The enrolled authority must verify the caller, scope, immutable plan and
   * local admission, including the native QA evidence and physical restore. */
  authorize(call: OwnerCall): Promise<void>;
  /** Recheck independent write and route authority immediately before the local CAS. */
  admit(context: MigrationContext, command: MigrationCommand): Promise<void>;
}

export function installMigrationOwner(store: DaemonStateStore, registration: DataOwnerRegistration): OwnerBinding {
  const { driver } = registration;
  return {
    authorize: call => registration.authorize(call),
    receiver: new PreservedMigrationRecipient(store, driver, (context, command) => registration.admit(context, command)),
    retainedStop: (context, command) => driver.retainedStop(context, command),
  };
}

export async function receiveOwnerCall(binding: OwnerBinding | undefined, call: OwnerCall) {
  if (!binding) throw Error('No enrolled data owner for preserved migration');
  const input = structuredClone(call);
  await binding.authorize(structuredClone(input));
  const owner: PreservedMigrationOwner = binding.receiver;
  switch (input.kind) {
    case 'settle': return binding.receiver.settle(input.settlement);
    case 'layout': return owner.layout(input.qualification);
    case 'observe': return owner.observe(input.context, input.previous);
    case 'status': return (await owner.status(input.context, input.command)) ?? null;
    case 'retained-stop': return binding.retainedStop(input.context, input.command);
    case 'issue': {
      await owner.issue(input.context, input.command, input.before);
      return null;
    }
    default: throw Error('Unknown preserved migration operation');
  }
}

export function remoteMigrationOwner(call: (input: OwnerCall) => Promise<unknown>):
  InstalledMigrationOwner & import('./preserved-migration.js').SettlementPort {
  return {
    settle: settlement => call({ kind: 'settle', settlement }) as Promise<string>,
    layout: qualification => call({ kind: 'layout', qualification }) as Promise<MigrationLayout>,
    observe: (context, previous) => call({ kind: 'observe', context, ...(previous && { previous }) }) as Promise<MigrationObservation>,
    async issue(context, command, before) { await call({ kind: 'issue', context, command, before }); },
    async status(context, command) {
      const result = await call({ kind: 'status', context, command }) as MigrationReceipt | null;
      return result ?? undefined;
    },
    retainedStop: (context, command) => call({ kind: 'retained-stop', context, command }) as Promise<RetainedStop>,
  };
}

export function assertOwnerLaunch(context: MigrationContext, observation: MigrationObservation,
  inventory: string | null, apps: ReadonlyArray<{ name: string; generation: string }>) {
  const live = Object.fromEntries(apps.map(a => [a.name, a.generation]));
  if (inventory !== context.layout.inventory || !apps.length || apps.length !== Object.keys(live).length ||
      !isDeepStrictEqual(live, observation.serving?.generations))
    throw Error('The migration owner and the enrolled process supervisor disagree about the launch');
}
