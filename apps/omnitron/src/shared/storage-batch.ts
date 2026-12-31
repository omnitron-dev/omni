import type { IOmnitronInfraService } from './dto/services.js';
import type { StorageBatch, StoragePressure } from './dto/storage.js';

type Owner = Pick<IOmnitronInfraService, 'storageStatus' | 'observeStorage' | 'reserveStorage' | 'submitStorage' | 'settleStorage'>;
type Outcome = 'committed' | 'rolled-back';
export type StorageBatchResult = StoragePressure | { state: Outcome | 'reconcile'; batch: string };

/** The trusted scheduler invokes this before each bounded page. Record the
 * unique batch ID and cursor with the business transaction. Never replay
 * a callback or acknowledge an uncertain effect on the application's behalf. */
export async function runStorageBatch(
  owner: Owner, request: Omit<StorageBatch, 'snapshot'>,
  write: (batch: string, expiresAt: string) => Promise<Outcome | 'unknown'>,
): Promise<StorageBatchResult> {
  const { project, stack, job, batch } = request;
  const status = await owner.storageStatus({ project, stack, job });
  if (status.outstanding) return { state: 'reconcile', batch: status.outstanding.batch };
  if (status.lastCommitted === batch) return { state: 'committed', batch };
  if (status.revision !== request.revision) return { state: 'paused_capacity', reason: 'changed', resource: job };
  const snapshot = await owner.observeStorage();
  const decision = await owner.reserveStorage({ ...request, snapshot: snapshot.id });
  if (decision.state === 'paused_capacity') return decision;
  if (decision.state !== 'reserved') throw Error('Expected a fresh storage reservation');
  const ticket = decision.reservation;
  if (ticket.project !== project || ticket.stack !== stack || ticket.job !== job || ticket.batch !== batch ||
      ticket.revision !== request.revision || ticket.owner !== snapshot.owner || !ticket.token)
    throw Error('Unexpected storage reservation');
  const admission = await owner.submitStorage(ticket);
  if (admission.state === 'paused_capacity') {
    // A changed owner, inventory or ticket cannot attest the previous
    // handoff. Keep the original debt until the scheduler reconciles it.
    if (admission.reason !== 'insufficient' && admission.reason !== 'expired')
      return { state: 'reconcile', batch: ticket.batch };
    await owner.settleStorage({ ticket, outcome: 'cancel-unsubmitted' });
    return admission;
  }
  if (admission.state !== 'admitted' || admission.reservation.token !== ticket.token ||
      admission.reservation.batch !== batch || admission.reservation.owner !== snapshot.owner ||
      admission.reservation.expiresAt !== ticket.expiresAt)
    throw Error('Unexpected storage admission');
  if (!(Date.now() < Date.parse(ticket.expiresAt))) {
    await owner.settleStorage({ ticket, outcome: 'rolled-back' });
    return { state: 'paused_capacity', reason: 'expired', resource: job };
  }
  const outcome = await write(batch, ticket.expiresAt);
  if (outcome !== 'committed' && outcome !== 'rolled-back') return { state: 'reconcile', batch };
  await owner.settleStorage({ ticket, outcome });
  return { state: outcome, batch };
}
