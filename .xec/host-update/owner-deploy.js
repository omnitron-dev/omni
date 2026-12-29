import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { saveEvidence } from '../evidence.js';
import { privateFile } from '../release/stack-auto.js';
import { verifyQualifiedPairs } from '../release/qualified-pair.js';
import { digest, uuid } from './inventory.js';
import { confirmHeldIngress, confirmRestoredIngress, holdIngress, planIngressHold, planRehold, restoreIngress } from './ingress-maintenance.js';
import { interrupted } from './auto.js';
import { ingressOwner } from '../../apps/omnitron/src/infrastructure/host-ingress-config.ts';
import { parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';

const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) &&
  same(Object.keys(v).sort(), keys.split(' ').sort());
async function read(file) {
  await privateFile(file);
  const stat = await lstat(file);
  if (stat.nlink !== 1 || stat.size > 1024 * 1024) throw Error('Expected private deployment evidence');
  return parseStrict(await readFile(file));
}
const optional = file => read(file).catch(error => { if (error.code !== 'ENOENT') throw error; });

// The authorizer stores this digest independently, with qualified=true.
// Compute it from the original reviewed inputs, never from an incoming RPC.
// The two positions are significant even when both releases pass the gates.
export function ownerReleaseApproval(p) {
  return sha(['owner-qualified-pair@1', p.requestId, p.nodeId, p.owner, p.directory,
    p.expectedGeneration, p.expectedOwnerRevision, p.candidate, p.recovery,
    p.releases.candidate, p.releases.recovery]);
}

function validate(p) {
  if (!exact(p, 'schema kind requestId nodeId directory owner expectedGeneration expectedOwnerRevision candidate recovery approval' +
      (p?.releases === undefined ? '' : ' releases')) ||
      (p.releases !== undefined && !exact(p.releases, 'candidate recovery')) ||
      p.kind !== 'owner' || p.schema !== 1 || !uuid(p.requestId) || !uuid(p.nodeId) ||
      !isAbsolute(p.directory) || !same(ingressOwner(p.owner), p.owner) ||
      typeof p.expectedGeneration !== 'string' || !/^[1-9]\d*-[a-f0-9]{16}$/.test(p.expectedGeneration) ||
      ![p.expectedOwnerRevision, p.candidate, p.recovery, p.approval].every(digest) || p.candidate === p.recovery)
    throw Error('Expected an exact owner, ingress and independently qualified forward and recovery reviews');
  if (p.releases && p.approval !== ownerReleaseApproval(p))
    throw Error('Qualified release selection differs from the owner approval');
}

// Only a trusted project entry point can install an adapter. Policies cannot
// provide code, executable names or addresses. The adapter verifies project
// registration, both releases, backup, schema compatibility and asset proofs.
export async function deployOwner(file, { dryRun }, adapter) {
  const p = await read(file);
  validate(p);
  if (!adapter) throw Error('Use the registered project Xec command with its owner adapter');
  for (const key of ['authority', 'preflight', 'invoke', 'probe', 'dispatch', 'observe', 'ready', 'external',
    ...(p.releases ? ['recipient'] : [])])
    if (typeof adapter[key] !== 'function') throw Error('Incomplete owner adapter');
  const { directory, requestId, nodeId, owner, expectedGeneration, expectedOwnerRevision } = p;
  const stat = await lstat(directory);
  if (await realpath(directory) !== directory || !stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid())
    throw Error('Private physical owner journal directory required');
  const signal = getExecutionSignal() ?? new AbortController().signal;
  const policy = sha(p);
  const state = join(directory, sha(['owner', nodeId, owner.project, owner.stack]) + '.json');
  const closed = id => join(directory, sha([state, id]) + '.closed.json');
  const scope = { requestId, nodeId, owner, approval: p.approval, ...(p.releases && { qualified: true }) };
  const run = async () => {
    let journal = await optional(state);
    const resuming = journal?.requestId === requestId;
    if (journal && (journal.schema !== 1 || journal.nodeId !== nodeId || !same(journal.owner, owner) ||
        (resuming ? journal.policy !== policy : !['accepted', 'rolled-back'].includes(journal.terminal))))
      throw Error('A different or incomplete update owns this placement');
    if (!resuming && await optional(closed(requestId))) throw Error('Request ID already closed');
    const check = async (refresh = false) => {
      signal.throwIfAborted();
      if (sha(await read(file)) !== policy || !same(await optional(state), journal))
        throw Error('Owner policy or journal changed during deployment');
      if (!same(await adapter.authority(structuredClone(scope), signal), scope))
        throw Error('Registered owner, machine or approval changed');
      // ownerSha256 identifies the registered machine and execution owner.
      // It excludes mutable ingress state and the rolling application generation.
      if (refresh && p.releases) {
        const observed = await adapter.recipient(structuredClone(scope), signal);
        signal.throwIfAborted();
        if (observed?.nodeId !== nodeId || observed.project !== owner.project || observed.stack !== owner.stack ||
            !same(observed, p.releases.candidate?.recipient) || !same(observed, p.releases.recovery?.recipient))
          throw Error('The active release recipient is not the registered owner');
        return observed;
      }
      signal.throwIfAborted();
    };
    const save = async next => {
      await check();
      await saveEvidence(state, next);
      journal = next;
    };
    // Retry only read operations after a classified transport interruption.
    // A public readiness probe can also return false during propagation.
    const inspect = async (read, { before = () => check(), retryFalse = false } = {}) => {
      const deadline = performance.now() + 15_000;
      for (let attempt = 0; ; attempt++) {
        await before(attempt);
        const pause = 500 * 2 ** attempt;
        const retry = () => attempt < 4 && performance.now() + pause < deadline;
        try {
          const result = await read();
          if (!retryFalse || result !== false || !retry()) return result;
        } catch (error) {
          if (!interrupted(error) || !retry()) throw error;
        }
        await (adapter.wait ?? delay)(pause, undefined, { signal });
      }
    };
    const invoke = async (operation, data) => {
      if (operation === 'status') return inspect(() => adapter.invoke(operation, data, signal));
      await check(true);
      return adapter.invoke(operation, data, signal);
    };
    const observed = await check(true);
    if (!resuming || !journal.claims.apply) {
      let verified;
      if (p.releases) {
        const { candidate, recovery } = p.releases;
        verified = await verifyQualifiedPairs([candidate, recovery], observed, { signal });
      }
      const admission = await adapter.preflight(structuredClone(p), signal, verified);
      if (!same(admission, { ...scope, candidate: p.candidate, recovery: p.recovery, verified: true }))
        throw Error('Owner preparation or compatible recovery is unconfirmed');
      const plan = await planIngressHold({ invoke, owner, expectedGeneration, expectedOwnerRevision });
      await check();
      if (resuming && !same(plan, journal.plan)) throw Error('Ingress plan changed after preparation');
      if (dryRun) return { ...scope, state: 'reviewed', plan };
      if (journal && !resuming) {
        const archive = closed(journal.requestId);
        const prior = await optional(archive);
        if (!prior) await saveEvidence(archive, journal);
        else if (!same(prior, journal)) throw Error('Closed request evidence changed');
      }
      if (!resuming) await save({ schema: 1, ...scope, policy, plan, claims: {} });
    }
    const { plan } = journal;
    if (!same(plan.owner, owner) || plan.expectedGeneration !== expectedGeneration ||
        plan.expectedOwnerRevision !== expectedOwnerRevision || journal.approval !== p.approval ||
        journal.qualified !== scope.qualified)
      throw Error('Owner ingress plan changed');
    if (dryRun) return { ...scope, state: journal.terminal ?? 'pending', plan };
    const claim = async (intent, create, prefix = '') => {
      await check(create);
      const key = prefix + intent.operation;
      const existing = journal.claims[key];
      if (existing !== undefined) {
        if (!same(existing, intent)) throw Error('Different intent owns this phase');
        return 'existing';
      }
      if (!create) return 'absent';
      if (journal.terminal) throw Error('Cannot reopen a terminal owner operation');
      await save({ ...journal, claims: { ...journal.claims, [key]: intent } });
      return 'new';
    };
    const ingress = { plan, invoke, claim, probe: query => inspect(() => adapter.probe(query, signal)) };
    const protectedRoute = operation => ({ ...ingress, plan: journal.publicFailures[operation].plan,
      claim: (intent, create) => claim(intent, create, operation + '-') });
    const routeFor = operation => operation === 'recovery' && journal.publicFailures?.candidate
      ? protectedRoute('candidate') : ingress;
    const intentFor = operation => ({ ...scope, operation, review: p[operation], ingress: routeFor(operation).plan.review,
      ...(operation === 'recovery' && { failure: journal.publicFailures?.candidate?.proof.evidence ?? journal.candidate.evidence }) });
    // Preserve the last positive observation separately from a fresh read.
    // Neither fact authorizes an application dispatch or an ingress change.
    const lostProof = async (error, route, held) => {
      signal.throwIfAborted();
      const lastConfirmed = held ? { state: 'held', generation: route.plan.holdGeneration }
        : { state: 'open', generation: route.plan.restoredGeneration };
      let current = lastConfirmed;
      try {
        await check(true);
        if (held) await confirmHeldIngress(route);
        else await confirmRestoredIngress(route);
      } catch {
        signal.throwIfAborted();
        current = { state: 'unknown', generation: null };
      }
      const cause = error instanceof Error ? error : Error('Public owner verification failed');
      throw Object.assign(cause, { ingress: { ...current, lastConfirmed, reconciliationRequired: true } });
    };
    const verifyFailure = async (outcome, proof) => {
      const route = routeFor(outcome.operation).plan;
      if (!digest(proof?.evidence) || proof.evidence === outcome.evidence ||
          !same(proof, { ...outcome, phase: 'failed', acceptedEvidence: outcome.evidence, evidence: proof.evidence,
            observedGeneration: route.restoredGeneration, ownerRevision: route.expectedOwnerRevision,
            ...(outcome.operation === 'candidate' && { returnReview: p.recovery }) }) ||
          typeof adapter.observeFailure !== 'function' ||
          !same(await inspect(() => adapter.observeFailure(structuredClone(proof), signal),
            { before: () => check(true) }), proof))
        throw Error('Public owner failure is not independently confirmed');
    };
    const verify = (intent, result) => {
      const failed = result?.phase === 'failed' && intent.operation === 'candidate';
      if ((!failed && !['pending', 'accepted'].includes(result?.phase)) || !digest(result.evidence) ||
          !same(result, { ...intent, phase: result.phase, evidence: result.evidence,
            ...(failed && { returnReview: p.recovery }) }))
        throw Error('Unknown outcome or unqualified owner return');
      return result;
    };
    const execute = async operation => {
      const intent = intentFor(operation);
      if (journal[operation]) {
        if (!same(journal.claims[operation], intent) || journal[operation].phase === 'pending')
          throw Error('Unconfirmed owner operation');
        return verify(intent, journal[operation]);
      }
      await holdIngress(routeFor(operation));
      if (operation === 'recovery' && !journal.claims.recovery &&
          !same(await adapter.observe(structuredClone(intentFor('candidate')), signal), journal.candidate))
        throw Error('Candidate failure changed before the first recovery');
      if (operation === 'recovery' && !journal.claims.recovery && journal.publicFailures?.candidate)
        await verifyFailure(journal.candidate, journal.publicFailures.candidate.proof)
          .catch(error => lostProof(error, routeFor(operation), true));
      if (await claim(intent, true) === 'new') {
        await check(true);
        try { await adapter.dispatch(structuredClone(intent), signal); }
        catch {
          // A nonzero command exit can follow a committed failure receipt.
          // Only the independent observation below may authorize a return.
          signal.throwIfAborted();
        }
      }
      // The recipient owns the operation, even when the original call timed out.
      // A missing receipt or a transport error is never permission to reverse.
      const deadline = performance.now() + 900_000;
      for (let n = 0; n < 180 && performance.now() < deadline; ++n) {
        await check();
        let result;
        try { result = verify(intent, await adapter.observe(structuredClone(intent), signal)); }
        catch (error) { if (!interrupted(error)) throw error; }
        if (result && result.phase !== 'pending') {
          await save({ ...journal, [operation]: result });
          return result;
        }
        await (adapter.wait ?? delay)(5000, undefined, { signal });
      }
      throw Error('Owner operation is still unconfirmed');
    };
    const report = (message, state, generation) => Object.assign(Error(message + ' (ingress ' + state + ')'),
      { ingress: { state, generation } });
    const acceptPublic = async outcome => {
      const { operation } = outcome;
      const route = routeFor(operation);
      const generation = route.plan.restoredGeneration;
      if (!journal.publicFailures?.[operation]) {
        const verifyReady = () => inspect(async () =>
          same(await adapter.observe(structuredClone(intentFor(operation)), signal), outcome) &&
          await adapter.ready(structuredClone(outcome), signal) === true, { before: () => check(true) });
        await restoreIngress({ ...route, verifyReady });
        const before = async attempt => {
          if (attempt) await confirmRestoredIngress(route);
          if (!await verifyReady()) throw Error('Private application and static readiness is unconfirmed');
        };
        try {
          const proof = await inspect(() => adapter.external(structuredClone(outcome), signal), { before, retryFalse: true });
          await confirmRestoredIngress(route);
          if (proof === true) return true;
          if (journal.terminal || !proof || proof.phase !== 'failed')
            throw Error('Public owner acceptance is unconfirmed');
          await verifyFailure(outcome, proof);
          const next = await planRehold({ invoke, plan: route.plan });
          await save({ ...journal, publicFailures: { ...journal.publicFailures, [operation]: { proof, plan: next } } });
        } catch (error) {
          return lostProof(error, route, false);
        }
      }
      const held = protectedRoute(operation);
      const previous = route.plan;
      if (held.plan.expectedGeneration !== generation || held.plan.fence !== previous.fence ||
          held.plan.expectedOwnerRevision !== previous.expectedOwnerRevision || !same(held.plan.owner, owner))
        throw Error('Rehold no longer matches the restored owner');
      if (operation === 'candidate' && journal.claims.recovery) return false;
      if (!journal.claims[operation + '-apply']) {
        // A resumed journal may be older than the last observation of the route.
        await confirmRestoredIngress(route);
        try {
          await verifyFailure(outcome, journal.publicFailures[operation].proof);
          if (!same(await adapter.observe(structuredClone(intentFor(operation)), signal), outcome))
            throw Error('Application changed before re-entering maintenance');
        } catch (error) { return lostProof(error, route, false); }
      }
      const receipt = await holdIngress(held);
      if (operation === 'recovery')
        throw report('Public recovery failed, maintenance confirmed', 'held', receipt.generation);
      return false;
    };
    const candidate = await execute('candidate');
    const restored = candidate.phase === 'failed' || !await acceptPublic(candidate);
    const outcome = restored ? await execute('recovery') : candidate;
    const terminal = restored ? 'rolled-back' : 'accepted';
    if (journal.terminal && journal.terminal !== terminal) throw Error('Owner result changed');
    if (restored) await acceptPublic(outcome);
    const generation = routeFor(outcome.operation).plan.restoredGeneration;
    if (!journal.terminal) await save({ ...journal, terminal });
    if (restored) throw report('Automatic rollback confirmed by the registered owner', 'open', generation);
    return { ...scope, state: terminal, evidence: outcome.evidence, ingress: { state: 'open', generation } };
  };
  return dryRun ? run() : withKernelFileLock(state + '.lock', run);
}
