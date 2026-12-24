import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual, types } from 'node:util';
import { compareProcessLifetimes } from '@omnitron-dev/common/process-identity';
import { parseStrict } from '../../data/operations/recovery-observations.js';
import { ProjectRegistry } from '../project/registry.js';
import type { ReviewedRuntimeUpdateStack, RuntimeUpdateOwner, RuntimeUpdatePlan } from '../shared/dto/runtime-update.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import { runtimeUpdatePlanDigest } from './runtime-update.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const prefix = 'lifecycle:cold-start:';

function parse(value: string): unknown {
  try { return parseStrict(value); }
  catch { throw Error('Unreadable system pair lifecycle evidence'); }
}

function assertSavedStart(stack: ReviewedRuntimeUpdateStack, policy: unknown, selected: unknown) {
  if (stack.infrastructureMode === 'preserve') {
    if (stack.infrastructureReview !== stack.startReview ||
        !isDeepStrictEqual(policy, { mode: 'preserve', review: stack.startReview }))
      throw Error('System pair infrastructure policy changed');
  } else if (stack.infrastructureMode !== 'reconcile' || stack.infrastructureReview !== null || policy !== null) {
    throw Error('System pair infrastructure policy changed');
  }
  const selection = stack.savedSelection;
  if (!isDeepStrictEqual(selection, stack.selection) || !['release', 'working-tree'].includes(selection.kind))
    throw Error('Unverified system pair selection');
  const release = selection.kind === 'release' ? { id: selection.id, manifestSha256: selection.manifestSha256 } : null;
  if (release === null && selected === null) return;
  if (!selected || typeof selected !== 'object' || !('revision' in selected) || typeof selected.revision !== 'number' ||
      !Number.isSafeInteger(selected.revision) || selected.revision < 1 ||
      !isDeepStrictEqual(selected, { revision: selected.revision, release }))
    throw Error('System pair local release selection changed');
}

/** The native journal records the original PID and lifetime. Only the complete
 * set of forward claims may supply its missing owner ID. The replacement must
 * also match its independently observed ID. Hold the SQLite writer fence until
 * the caller has synchronously recorded the decision, without updating any KV. */
export function withPairClaims<T>(plan: RuntimeUpdatePlan, owner: Omit<RuntimeUpdateOwner, 'ownerId'> & { ownerId?: string },
  digest: string, registryDigest: string, use: (lifecycleDigest: string, ownerId: string) => T): T {
  if (!plan.systemPair || plan.stackAdmissionProtocol !== 1 || !plan.stacks.length || !sha(registryDigest) ||
      runtimeUpdatePlanDigest(plan) !== digest || !Number.isSafeInteger(owner.ownerPid) || owner.ownerPid < 2 ||
      typeof owner.ownerLifetime !== 'string' || owner.ownerLifetime[36] !== ':' ||
      compareProcessLifetimes(owner.ownerLifetime, owner.ownerLifetime) !== 'same' || types.isAsyncFunction(use))
    throw Error('Invalid system pair claim request');
  const forward = plan.systemPair.forwardBoot;
  if (forward && (!owner.ownerId || owner.ownerId !== forward.ownerId || owner.ownerPid !== forward.ownerPid ||
      owner.ownerLifetime !== forward.ownerLifetime || owner.ownerId === forward.priorOwner.ownerId ||
      forward.registrySha256 !== registryDigest))
    throw Error('Unexpected system pair forward owner or registry');
  return ProjectRegistry.withRecoveryCatalogue(path.join(plan.instance, 'data/daemon-state.db'),
    { lifecycle: true, lockWriters: true, operationsCertifiedAt: new Date().toISOString() }, (catalogue, projects, rows) => {
      const { lifecycleDigest, operationDigest } = catalogue;
      const byName = new Map(projects.map(project => [project.name, project]));
      if (catalogue.registryDigest !== registryDigest || !sha(lifecycleDigest) || !sha(operationDigest) || byName.size !== projects.length)
        throw Error('System pair registry changed');
      const lifecycle = new Map(rows.map(({ key, value }) => [key, value]));
      const read = (key: string) => lifecycle.has(key) ? parse(lifecycle.get(key)!) : null;
      const expected = new Set<string>();
      for (const stack of plan.stacks) {
        const scope = stack.runtimeScope;
        const key = stackExecutionKey(scope);
        const registration = byName.get(scope.project);
        if (key !== stackExecutionKey(stack) || expected.has(key) || !stack.enabled || !sha(stack.startReview) ||
            !registration?.registeredAt || registration.path !== stack.path || !registration.enabledStacks?.includes(scope.stack))
          throw Error('Missing, duplicate or disabled system pair registration');
        expected.add(key);
        const suffix = key + ':' + registration.registeredAt;
        assertSavedStart(stack, read('lifecycle:infrastructure:' + suffix), read('lifecycle:local-release:' + suffix));
      }

      let ownerId = owner.ownerId;
      for (const { key, value } of rows) {
        if (!key.startsWith(prefix)) continue;
        const claim = parse(value);
        if (!claim || typeof claim !== 'object' || !('digest' in claim) || !sha(claim.digest))
          throw Error('Malformed system pair cold claim');
        if (claim.digest !== digest) continue;
        const target = 'target' in claim && claim.target;
        const id = target && typeof target === 'object' && 'ownerId' in target && target.ownerId;
        if (typeof id !== 'string' || !uuid.test(id) || id === plan.before.ownerId || !expected.delete(key.slice(prefix.length)) ||
            (ownerId !== undefined && ownerId !== id) || !isDeepStrictEqual(claim, { digest,
              target: { ownerId: id, ownerPid: owner.ownerPid, ownerLifetime: owner.ownerLifetime } }))
          throw Error('Unexpected system pair cold claim or owner');
        ownerId = id;
      }
      if (expected.size || !ownerId) throw Error('Incomplete system pair cold claims');
      const bound = createHash('sha256').update(JSON.stringify([lifecycleDigest, operationDigest])).digest('hex');
      const result = use(bound, ownerId);
      if (types.isPromise(result)) throw Error('System pair claim decisions must be synchronous');
      return result;
    });
}
