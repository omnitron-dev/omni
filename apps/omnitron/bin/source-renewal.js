import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const sum = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const ordered = entries => [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);

export const renewalRegistration = (directory, registeredAt) => sum([directory, registeredAt]);
export const renewalMembers = apps => sum(ordered(apps.map(a => [a.handleKey, a.generation, a.pid])));
export const renewalDigest = r => sum(['omnitron/watch-renewal/v1', r.project, r.stack, r.registration, r.stop,
  r.savedStart, r.currentStart, r.previous, r.current, r.parent, r.ownerId, r.epoch, r.members, r.group, r.attempts]);

// The backend carries only the decisions. The accepted update plan, if supplied,
// anchors earlier owners. Every subsequent decision must belong to this owner.
export function sourceRenewalBase(chain, scope, start, { stop, registration, ownerId, epoch, apps, accepted } = {}) {
  if (chain === undefined && !accepted) return start;
  if (!Array.isArray(chain) || !chain.length || !hash(start) || chain.at(-1)?.currentStart !== start ||
      (accepted && !isDeepStrictEqual(accepted, chain.slice(0, accepted.length))))
    throw Error('Incomplete source renewal history');
  const names = apps?.map(a => a.handleKey).sort();
  const members = apps && renewalMembers(apps);
  let prior;
  for (const [index, link] of chain.entries()) {
    if (!link || link.project !== scope.project || link.stack !== scope.stack ||
        link.parent !== (prior?.digest ?? null) || !link.ownerId || !Number.isSafeInteger(link.epoch) || link.epoch < 1 ||
        ![link.registration, link.savedStart, link.currentStart, link.previous, link.current, link.group, link.members].every(hash) ||
        link.savedStart === link.currentStart || link.previous === link.current ||
        (stop !== undefined && link.stop !== stop) || (registration !== undefined && link.registration !== registration) ||
        (prior && (prior.registration !== link.registration || prior.stop !== link.stop ||
          prior.currentStart !== link.savedStart || prior.current !== link.previous)) ||
        (index >= (accepted?.length ?? 0) && ((ownerId && link.ownerId !== ownerId) ||
          (epoch !== undefined && epoch !== link.epoch) || (members && link.members !== members))) ||
        !Array.isArray(link.attempts) || !link.attempts.length ||
        link.attempts.some(([name, attempt]) => !name || (attempt !== null && (!Number.isSafeInteger(attempt) || attempt < 1))) ||
        (names && !isDeepStrictEqual(names, link.attempts.map(([name]) => name))) ||
        renewalDigest(link) !== link.digest)
      throw Error('Source renewal does not match the registered launch or its owner');
    prior = link;
  }
  return chain[0].savedStart;
}
