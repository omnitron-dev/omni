import { pairCompilers } from '../shared/system-pair-compilers.js';
import { observeServiceFence } from '../daemon/system-guardian-cgroup.js';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { RuntimeApplicationChild, RuntimeUpdateIdentity, RuntimeUpdatePlan, RuntimeUpdateReceipt } from '../shared/dto/runtime-update.js';
import { runtimeUpdatePlanDigest } from '../daemon/runtime-update.js';
import { readOwnedServiceBytes } from './service-record.js';
import { inspectTransition, nativePairDigest, pairDriver, type NativePairSite, type PairJournal } from './systemd-pair-driver.js';
import { assertPairPlan, checkApplicationChildren, type PairPlan } from './systemd-pair-plan.js';
import { readPairReceipt, systemPairHost } from './systemd-pair.js';
import type { ResidentPairReview } from './service-resident-pair.js';
import type { NativeRequest, PairTask } from './systemd-pair-worker.js';

const root = '/var/lib/omnitron-system-pair';
const hash = (id: string) => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);

interface RecordFile {
  protocol: 1;
  site: NativePairSite;
  hostReview: string;
  review: string;
  token: string;
  applicationChildren?: RuntimeApplicationChild[];
  resident: ResidentPairReview;
  started?: Partial<Record<'target' | 'previous', {pid: number; lifetime: string}>>;
  effects: { intent: Parameters<PairJournal>[0]; completed: boolean }[];
}

function requirePairDirectory() {
  fs.mkdirSync(root, { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(root);
  if (stat.uid || (stat.mode & 0o077) || !stat.isDirectory() || fs.realpathSync(root) !== root)
    throw Error('Invalid system pair journal directory');
}

/** A transport error can hide the worker's refusal. Store only an allowlisted
 * source location, outside the namespace of usable transition reviews. */
export function recordPairRefusal(hostReview: string, revision: number, location: string) {
  if (!hash(hostReview) || !Number.isSafeInteger(revision) || revision < 1 ||
      !/^[a-zA-Z]{1,32}(?: [a-z-]{1,48}:[1-9]\d{0,5})?$/.test(location))
    throw Error('Invalid system pair diagnostic');
  requirePairDirectory();
  const file = path.join(root, 'refusal-' + hostReview + '-' + randomUUID() + '.json');
  const data = JSON.stringify({ operation: 'prepare', hostReview, revision, location });
  fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600, flush: true });
}

export function pairStore() {
  requirePairDirectory();
  const file = (id: string) => {
    if (!hash(id)) throw Error('Use the complete system pair review');
    return path.join(root, id + '.json');
  };
  return {
    load(id: string): RecordFile | undefined {
      try { return JSON.parse(readOwnedServiceBytes(file(id), 0, 1024 * 1024, true).toString('utf8')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
    },
    save(record: RecordFile) {
      const target = file(record.review);
      const tmp = path.join(root, '.' + randomUUID());
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, target);
        const dir = fs.openSync(root, 'r');
        try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
      } finally { fs.rmSync(tmp, { force: true }); }
    },
  };
}

/** A given direction/role/action is never dispatched twice, even if the controlling process disappeared. */
export function recordPairEffect(record: RecordFile, persist: (record: RecordFile) => void): PairJournal {
  return (intent, completed) => {
    if (completed) {
      const last = record.effects.at(-1);
      if (!last || last.completed || !isDeepStrictEqual(last.intent, intent)) throw Error('Unexpected system pair outcome');
      last.completed = true;
    } else {
      if (record.effects.some(item => isDeepStrictEqual(item.intent, intent))) throw Error('This native action was already issued');
      record.effects.push({ intent, completed });
    }
    persist(record);
  };
}

export function checkResident(data: ResidentPairReview, task: PairTask) {
  const { request } = task;
  if (!hash(data.review) || !hash(data.from.record) || !hash(data.to.record) || data.from.record === data.to.record ||
      request.owner !== data.from.owner || request.guardian !== data.from.guardian || request.backend !== data.from.backend ||
      [data.to.owner, data.to.guardian, data.to.backend].some(id => id !== request.target) ||
      !isDeepStrictEqual(data.active, data.from) || data.revision !== request.revision || data.selectionRevision !== data.revision)
    throw Error('Resident review does not match both sides of the qualified plan');
}

export function checkActiveReceipt(value: unknown, expected: string, phase: RuntimeUpdateReceipt['phase']) {
  const record = value as RuntimeUpdateReceipt;
  if (record?.protocol !== 1 || record.phase !== phase || !hash(expected) || record.digest !== expected ||
      runtimeUpdatePlanDigest(record.plan) !== expected || record.preflightHealth?.length)
    throw Error('The current instance receipt does not authorize this native action');
  return record;
}

/** An incomplete dispatch, an extra intent or any action in the reverse direction is outside this observation. */
function completedReplacement(entry: RecordFile) {
  const started = entry.started?.target;
  const forward = [
    { action: 'stop', role: 'backend', direction: 'previous' },
    { action: 'stop', role: 'owner', direction: 'previous' },
    { action: 'replace', role: 'owner', direction: 'target' },
    { action: 'replace', role: 'backend', direction: 'target' },
    { action: 'reload', role: 'owner', direction: 'target' },
    { action: 'start', role: 'owner', direction: 'target' },
    { action: 'start', role: 'backend', direction: 'target' },
  ] satisfies Parameters<PairJournal>[0][];
  if (!started || !Number.isSafeInteger(started.pid) || started.pid < 2 || !started.lifetime ||
      !isDeepStrictEqual(entry.started, { target: { pid: started.pid, lifetime: started.lifetime } }) ||
      !isDeepStrictEqual(entry.effects, forward.map(intent => ({ intent, completed: true }))))
    throw Error('Reconciliation requires exactly one completed forward system pair replacement');
  return started;
}

/** Re-read a clean acceptance without changing it. Only the specified refusal
 * may advance to accepted, retaining its original error and six timestamps. */
function checkReconciliationReceipt(receipt: RuntimeUpdateReceipt) {
  const accepted = receipt.phase === 'accepted';
  const clean = accepted && !Object.hasOwn(receipt, 'error');
  const phases = ['draining', 'stopping', 'starting', 'verifying', ...(clean ? [] : ['failed', 'recovery-required']),
    ...(accepted ? ['accepted'] : [])];
  const times = receipt.phaseEnteredAt;
  const expected = {
    protocol: 1, digest: receipt.digest, plan: receipt.plan, phase: accepted ? 'accepted' : 'recovery-required',
    phaseEnteredAt: times, updatedAt: times?.[receipt.phase],
    ...(!clean && { error: 'Retained infrastructure changed during replacement' }),
    ...(accepted ? { acceptance: receipt.acceptance } :
      { recoveryError: 'Infrastructure changed while preparing to retire the system pair' }),
  };
  if (!receipt.plan.configuration || !times || !isDeepStrictEqual(Object.keys(times), phases) ||
      Object.values(times).some((time, index, all) => !Number.isFinite(Date.parse(time)) ||
        new Date(time).toISOString() !== time || index > 0 && time < all[index - 1]!) ||
      !isDeepStrictEqual(receipt, expected) || (accepted && !receipt.acceptance))
    throw Error('Receipt is outside the reviewed infrastructure reconciliation');
}

function confirmReconciliation(prior: RuntimeUpdateReceipt, result: RuntimeUpdateReceipt, live: RuntimeUpdateIdentity) {
  checkReconciliationReceipt(result);
  const { recoveryError: _removed, ...previous } = prior;
  const accepted = result.acceptance;
  const expected = prior.phase === 'accepted' ? prior : { ...previous, phase: 'accepted', acceptance: accepted,
    updatedAt: result.updatedAt, phaseEnteredAt: { ...prior.phaseEnteredAt, accepted: result.updatedAt } };
  if (!isDeepStrictEqual(expected, result) || !accepted || accepted.ownerId !== live.ownerId ||
      accepted.stacks.length !== prior.plan.stacks.length || accepted.watches.length ||
      !isDeepStrictEqual(accepted.console, { artifact: null, commit: null }))
    throw Error('The replacement acceptance does not match the observed transition');
  for (const [index, stack] of prior.plan.stacks.entries()) {
    const current = accepted.stacks[index]!;
    if (current.project !== stack.project || current.stack !== stack.stack ||
        !isDeepStrictEqual(current.selection, stack.selection) || current.apps.length !== stack.apps.length ||
        stack.apps.some(app => {
          const next = current.apps.find(item => item.handleKey === app.handleKey);
          return !next?.generation || next.generation === app.generation || next.health !== 'healthy' ||
            !isDeepStrictEqual(next.release, app.release);
        }))
      throw Error('Reconciliation requires all reviewed stacks and healthy replacement generations');
  }
}

export interface TransitionResult {
  review: string;
  hostReview: string;
  nativeReview: string;
  residentReview: string;
  phase: string;
  stacks: string[];
  applications: number;
  containers: number;
}

export function transitionSession(binding: PairPlan, site: NativePairSite, task: PairTask, store = pairStore(),
  lifetime = readProcessLifetime) {
  const { hostReview, review, operation } = task;
  const entry = review && hash(review) ? store.load(review) : undefined;
  if (operation !== 'prepare') {
    if (!entry || entry.protocol !== 1 || entry.hostReview !== hostReview || entry.review !== review ||
        !isDeepStrictEqual(entry.site, site) || !hash(entry.token) || !Array.isArray(entry.effects) ||
        operation === 'apply' && entry.effects.length) throw Error('Use the original host, site and unconsumed system pair review');
    task.resident = entry.resident;
  }
  const reconcile = operation === 'reconcile';
  const replacement = reconcile ? completedReplacement(entry!) : undefined;
  let initial: RuntimeUpdateReceipt | undefined;
  let live: RuntimeUpdateIdentity | undefined;
  let observations = 0;
  let driver: ReturnType<typeof pairDriver> | undefined;
  let token = '', nativeReview = '';
  let original: ResidentPairReview;
  let outcome: TransitionResult | undefined;
  let checked = false;
  let attestedChildren: RuntimeApplicationChild[] | undefined;
  const validate = (plan: RuntimeUpdatePlan) => {
    assertPairPlan(binding, plan);
    if (!isDeepStrictEqual(plan.before.applicationChildren, entry ? entry.applicationChildren : attestedChildren))
      throw Error('Application children differ from native attestation');
    if (plan.instance !== site.home || plan.before.revision !== task.request.revision ||
        plan.systemPair?.nativeReview !== nativeReview || plan.systemPair.hostReview !== hostReview ||
        plan.systemPair.residentReview !== original.review || review && runtimeUpdatePlanDigest(plan) !== review)
      throw Error('The active plan, service selection or native binding changed');
  };
  const readActive = () => readPairReceipt({ ...site, record: original.to.record,
    from: { owner: original.from.owner, backend: original.from.guardian },
    to: { owner: original.to.owner, backend: original.to.guardian } }, task.uid) as RuntimeUpdateReceipt;
  const unchanged = () => {
    if (!initial || !isDeepStrictEqual(initial, readActive()) || !isDeepStrictEqual(store.load(review!), entry))
      throw Error('Original reconciliation records changed during observation');
  };
  const admitted = (phase: RuntimeUpdateReceipt['phase'] | 'incomplete-start') => {
    if (!entry || !review || !checked || operation === 'prepare' || reconcile ||
        operation === 'recover' && ['stopping', 'starting'].includes(phase)) throw Error('Missing live system pair admission');
    const observed = readActive();
    if (phase === 'incomplete-start' && !['failed', 'recovery-required', 'starting'].includes(observed?.phase))
      throw Error('Not an incomplete start');
    const receipt = checkActiveReceipt(observed, review, phase === 'incomplete-start' ? observed.phase : phase);
    validate(receipt.plan);
    return receipt;
  };
  const unclaimed = () => {
    if (!entry?.started?.target || !review || !checked || operation === 'prepare') return false;
    const { pid, lifetime: life } = entry.started.target;
    // A lost guardian start response is not proof that the service stayed inactive.
    if (entry.effects.some(item => item.intent.direction === 'target' &&
        item.intent.action === 'start' && item.intent.role === 'backend')) return false;
    const retired = entry.effects.some(item => item.completed && item.intent.action === 'retire-empty');
    if (!retired) {
      const now = lifetime(pid);
      if (now.state !== 'alive' || now.identity !== life) return false;
    }
    return { pid, lifetime: life, retired };
  };
  const handle = (request: NativeRequest) => {
    if (outcome) throw Error('The system pair operation is complete');
    if (reconcile && request.method !== (!driver ? 'bind' : !checked ? 'validate' : observations < 2 ? 'attest' : 'result'))
      throw Error('Reconciliation only permits validating and observing the replacement');
    if (request.method === 'bind') {
      if (driver) throw Error('System pair already bound');
      checkResident(request.resident, task);
      original = request.resident;
      if (entry && !isDeepStrictEqual(entry.resident, original)) throw Error('Different resident receipt');
      token = operation === 'recover' || reconcile ? entry!.token : inspectTransition(site, original).token;
      if (entry && token !== entry.token) throw Error('Unit definitions, mount policy or physical instance changed');
      nativeReview = nativePairDigest(token, original, hostReview);
      driver = pairDriver(site, original, token, (effect, done) => {
        if (!entry) throw Error('A stored review is required before changing systemd');
        const phase = effect.action === 'stop' ? (effect.direction === 'previous' ? 'stopping' : 'stopping-candidate')
          : (effect.direction === 'target' ? 'starting' : 'restoring');
        admitted(effect.action === 'retire-empty' ? 'incomplete-start' : phase);
        recordPairEffect(entry, store.save)(effect, done);
      }, systemPairHost);
      return nativeReview;
    }
    if (!driver) throw Error('No resident binding');
    switch (request.method) {
      case 'validate':
        validate(request.plan);
        if (reconcile) {
          const observed = readActive();
          checkActiveReceipt(observed, review!, observed.phase);
          checkReconciliationReceipt(observed);
          if (!isDeepStrictEqual(request.plan, observed.plan)) throw Error('Different reconciliation plan');
          initial = observed;
          unchanged();
        }
        checked = true;
        return true;
      case 'attest': {
        // Only observation can wait out an extra process. Stop intents and
        // native operations are never part of a retry.
        const { ownerPid, guardianPid, backendPid, retiredPids } = request.current;
        if (replacement) {
          unchanged();
          const current = request.current;
          if (current.ownerPid !== replacement.pid || current.ownerLifetime !== replacement.lifetime ||
              !current.ownerId || current.ownerId === binding.ownerId || current.revision !== original.revision ||
              current.owner !== original.to.owner || current.backend !== original.to.backend || current.guardian !== original.to.guardian ||
              current.ownerCommit !== binding.targetCommit || current.backendCommit !== binding.targetCommit ||
              (current.applicationChildren?.length ?? 0) !== (entry!.applicationChildren?.length ?? 0) ||
              (live && !isDeepStrictEqual(current, live)))
            throw Error('Reconciliation requires the same reviewed replacement owner and inventory');
        }
        if (!Array.isArray(retiredPids) || !retiredPids.includes(guardianPid) ||
            !retiredPids.includes(backendPid) || guardianPid === backendPid)
          throw Error('Incomplete service attestation');
        const inspect = driver.attest;
        checkApplicationChildren(binding, site.home, request.current, entry && (entry.applicationChildren ?? []));
        const children = request.current.applicationChildren;
        const pids = [ownerPid, ...retiredPids, ...pairCompilers(request.current).map(item => item.pid),
          ...(children ?? []).map(item => item.pid)];
        return observeServiceFence(pids, () => inspect(request.current)).then(() => {
          if (reconcile) {
            unchanged();
            live = request.current;
            observations++;
          }
          attestedChildren = children;
          return true;
        });
      }
      case 'stop': {
        checkApplicationChildren(binding, site.home, request.current, entry?.applicationChildren ?? []);
        const rollback = request.current.owner === original.to.owner;
        const revalidate = () => {
          const receipt = admitted(rollback ? 'stopping-candidate' : 'stopping');
          const expected = rollback ? receipt.rollbackOwner : receipt.plan.before;
          if (!expected || !isDeepStrictEqual({ ...expected, ...request.current }, expected) ||
              Object.keys(expected).some(key => !['console', 'consoleCommit'].includes(key) && !Object.hasOwn(request.current, key)))
            throw Error('Unreviewed process retirement');
        };
        revalidate();
        return driver.stop(request.current, revalidate).then(() => true);
      }
      case 'stopped':
        return driver.stopped();
      case 'unclaimed':
        return unclaimed();
      case 'retireEmpty': {
        const proof = unclaimed();
        if (!proof || proof.retired || proof.pid !== request.pid || proof.lifetime !== request.lifetime)
          throw Error('Unknown partial owner startup');
        const receipt = admitted('incomplete-start');
        if (receipt.restoreAttempted || receipt.rollbackOwner || !receipt.phaseEnteredAt?.stopping ||
            !receipt.phaseEnteredAt.starting || receipt.phaseEnteredAt.verifying || receipt.phaseEnteredAt.accepted ||
            receipt.phaseEnteredAt['stopping-candidate'] || receipt.phaseEnteredAt.restoring || receipt.acceptance)
          throw Error('Only the first incomplete startup can retire an unclaimed owner');
        driver.retireEmpty(proof.pid, proof.lifetime);
        return true;
      }
      case 'cold':
      case 'startOwner':
      case 'startGuardian': {
        if (!['target', 'previous'].includes(request.direction)) throw Error('Unknown transition direction');
        admitted(request.direction === 'target' ? 'starting' : 'restoring');
        if (!entry) throw Error('Missing system pair entry');
        if (request.method === 'startGuardian') {
          const prior = entry.started?.[request.direction];
          const observed = prior && lifetime(prior.pid);
          if (!prior || observed?.state !== 'alive' || observed.identity !== prior.lifetime)
            throw Error('The execution owner changed between native starts');
          driver.startGuardian(request.direction, prior.pid);
          return true;
        }
        if (!driver.stopped()) throw Error('The native pair is still running');
        if (request.method === 'cold') return true;
        const pid = driver.startOwner(request.direction);
        const now = lifetime(pid);
        if (now.state !== 'alive') throw Error('Missing owner lifetime after startup');
        entry.started = { ...entry.started, [request.direction]: { pid, lifetime: now.identity } };
        store.save(entry);
        return pid;
      }
      case 'result': {
        const { digest, phase, plan } = request;
        validate(plan);
        if (!hash(digest) || digest !== runtimeUpdatePlanDigest(plan) ||
            (operation === 'prepare' ? phase !== 'prepared' || !checked :
              !['accepted', 'rolled-back', 'aborted'].includes(phase) || digest !== review))
          throw Error('Unexpected system pair result');
        if (operation === 'prepare') {
          const prepared: RecordFile = { protocol: 1, site, hostReview, review: digest, resident: original, token, effects: [],
            ...(attestedChildren && { applicationChildren: attestedChildren }) };
          const previous = store.load(digest);
          if (previous && !isDeepStrictEqual(previous, prepared)) throw Error('Prior native dispatch exists for this review');
          if (!previous) store.save(prepared);
        } else {
          const receipt = checkActiveReceipt(readActive(), digest, phase as RuntimeUpdateReceipt['phase']);
          if (reconcile) {
            if (phase !== 'accepted' || !initial || !live || observations !== 2 || !isDeepStrictEqual(store.load(digest), entry))
              throw Error('Missing final reconciliation evidence');
            confirmReconciliation(initial, receipt, live);
          }
          if (phase !== 'aborted') {
            const expected = phase === 'accepted' ? original.to : original.from;
            const accept = receipt.acceptance;
            if (!accept || expected.backend !== accept.backend || expected.owner !== accept.owner ||
                expected.guardian !== accept.guardian || !accept.ownerId || accept.ownerId === binding.ownerId)
              throw Error('Missing acceptance by the reviewed replacement');
          }
        }
        outcome = { review: digest, hostReview, nativeReview, residentReview: original.review, phase,
          stacks: plan.stacks.map(stack => stack.project + '/' + stack.stack),
          applications: plan.stacks.reduce((sum, stack) => sum + stack.apps.length, 0),
          containers: plan.infrastructure.containers.length };
        return true;
      }
      default: throw Error('Unsupported system pair request');
    }
  };
  return { handle, result: () => outcome };
}
