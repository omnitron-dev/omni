import { fileURLToPath } from 'node:url';
import type { UserPairBinding, UserPairInvocation } from '../services/user-pair-binding.js';
import type { PreparationInvocation } from '../services/user-pair-files.js';
import type { UserPairProposal } from './user-pair-preparation.js';

type Input = UserPairInvocation | PreparationInvocation |
  { operation: 'retire'; history: import('../shared/runtime-retention.js').RuntimeRetention };
type Scope = UserPairBinding | UserPairProposal;

// The operator starts its own sealed module with an empty loader environment.
// Set the actual service identity before importing the SDK or resolving HOME.
async function serve(input: Input, binding: Scope) {
  if (!process.send || !process.connected || process.platform !== 'linux' ||
      process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw Error('Missing administrative user pair parent');
  const { enterManagedInstance } = await import(new URL('../../data/operations/managed-account.mjs', import.meta.url).href);
  const { account } = enterManagedInstance('/root/.omnitron');
  if (!account || account.uid !== binding.account.uid || account.gid !== binding.account.gid)
    throw Error('Different enrolled user manager');
  process.env['PATH'] = '/usr/bin:/bin';
  const value = await run(input, binding);
  if (!process.connected) throw Error('Lost user pair controller');
  process.send(value);
}

async function run(input: Input, binding: Scope) {
  const { runUserPairWorker, withUserWorkerLease } = await import('../services/user-pair-worker.js');
  if (input.operation === 'prepare') {
    const { preparationPurpose } = await import('../services/user-pair-files.js');
    const { userPairProposal, userPairPreparationReview, prepareReviewedUserPair } = await import('./user-pair-preparation.js');
    const proposal = userPairProposal.parse(binding);
    if (userPairPreparationReview(proposal) !== input.commandId) throw Error('Different preparation input');
    return withUserWorkerLease(proposal.account, preparationPurpose(input), lease => prepareReviewedUserPair(proposal, lease));
  }
  if (!binding.activationAuthorized) throw Error('Missing approved command');
  const { runUserPairUpdate, readUserPairUpdate } = await import('./user-pair-update.js');
  if (input.operation === 'retire') {
    const { history } = input;
    const { retentionPurpose } = await import('../shared/runtime-retention.js');
    const { retireSupersededRuntime } = await import('./controller-retention.js');
    const { OMNITRON_HOME } = await import('../config/defaults.js');
    const { userLifecycleJournal } = await import('./user-pair-journal.js');
    return withUserWorkerLease(binding.account, retentionPurpose(history), async ({ signal, check }) => {
      const lease = { signal, current(fresh?: boolean) { check(fresh); return binding.intent; } };
      const journal = userLifecycleJournal(lease, binding.request);
      return journal.locked(() => retireSupersededRuntime(OMNITRON_HOME, history, async () => {
        await readUserPairUpdate(lease, binding.request);
      }, async () => { journal.terminal(); check(true); }));
    });
  }
  const { checkUserMaintenanceWorkload } = await import('./user-pair-maintenance.js');
  return runUserPairWorker(input, binding, {
    async execute(lease, request) {
      lease.current(true);
      await checkUserMaintenanceWorkload(binding);
      lease.current(true);
      return runUserPairUpdate(lease, request);
    },
    observe: readUserPairUpdate,
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.send) {
  process.once('message', (data: { input: Input; binding: Scope }) => {
    void serve(data.input, data.binding).catch(() => { process.exitCode = 1; })
      .finally(() => { if (process.connected) process.disconnect?.(); });
  });
}
