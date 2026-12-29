import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import type { DeploymentDispatch } from '../shared/dto/project.js';

type Journal = Pick<DaemonStateStore, 'kvGetSync' | 'kvUpdateSync'>;

function counter(value: unknown) {
  if (value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value >= Number.MAX_SAFE_INTEGER)
    throw Error('Invalid deployment dispatch counter');
  return value;
}

function registered(store: Journal, scope: string, review: string) {
  if (store.kvGetSync('release:deployment:' + scope + ':' + review, { strict: true }) !== null) return true;
  const handoff = store.kvGetSync<{ execution: { review: string } }>('release:handoff:' + scope, { strict: true });
  if (handoff && !handoff.execution?.review) throw Error('Invalid handoff reservation');
  return handoff?.execution.review === review;
}

// A planned check is not itself a reservation. The first request to consume
// this exact counter wins, even if an older copy of the RPC arrives late.
export function inspectDispatch(store: Journal, scope: string, review: string): DeploymentDispatch | undefined {
  if (registered(store, scope, review)) return undefined;
  const attempt = counter(store.kvGetSync('release:dispatch:' + scope + ':' + review, { strict: true }));
  return { protocol: 1, review, attempt };
}

// Called under the controller's single-flight guard, before running any
// admission that can persist an operation. The durable counter survives
// rejection or a crash before registration. A recorded operation must use
// the existing owner reconciliation path, never a new dispatch.
export function claimDispatch(store: Journal, scope: string, review: string, dispatch: DeploymentDispatch) {
  if (!dispatch || dispatch.protocol !== 1 || dispatch.review !== review || !/^[a-f0-9]{64}$/.test(review))
    throw Error('Dispatch differs from the reviewed deployment');
  store.kvUpdateSync<number>('release:dispatch:' + scope + ':' + review, current => {
    if (counter(current) !== dispatch.attempt || registered(store, scope, review))
      throw Error('Deployment dispatch already consumed or registered');
    return dispatch.attempt + 1;
  });
}

// Recheck inside the journal's own IMMEDIATE transaction. A caller which
// outlived a controller failover cannot register behind a newer attempt.
export function assertDispatchOwner(store: Journal, scope: string, dispatch: DeploymentDispatch) {
  const current = inspectDispatch(store, scope, dispatch.review);
  if (current?.attempt !== dispatch.attempt + 1)
    throw Error('Deployment dispatch changed before registration');
}
