import { pairCompilers } from '../shared/system-pair-compilers.js';
import { observeServiceFence } from '../daemon/system-guardian-cgroup.js';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { RuntimeApplicationChild, RuntimeUpdateIdentity, RuntimeUpdatePlan, RuntimeUpdateReceipt } from '../shared/dto/runtime-update.js';
import { runtimeUpdatePlanDigest } from '../daemon/runtime-update.js';
import { knownPairLocation, pairJournalRoot as root } from '../shared/system-pair-diagnostic.js';
import { checkForwardReceipt, forwardHash, forwardPlan } from '../daemon/system-pair-forward.js';
import { readOwnedServiceBytes } from './service-record.js';
import { assertTargetGeneration, inspectTransition, nativePairDigest, pairDriver, type NativePairSite, type PairJournal } from './systemd-pair-driver.js';
import { assertPairPlan, checkApplicationChildren, type PairPlan } from './systemd-pair-plan.js';
import { readPairPreparation, readPairReceipt, systemPairHost } from './systemd-pair.js';
import type { ResidentPairReview } from './service-resident-pair.js';
import type { IdleEvidence, NativeRequest, PairTask } from './systemd-pair-worker.js';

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

function requirePairDirectory(create = true) {
  if (create) fs.mkdirSync(root, { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(root);
  if (stat.uid || (stat.mode & 0o077) || !stat.isDirectory() || fs.realpathSync(root) !== root)
    throw Error('Invalid system pair journal directory');
}

/** A transport error can hide the worker's refusal. Store only an allowlisted
 * source location, outside the namespace of usable transition reviews. */
export function recordPairRefusal(hostReview: string, revision: number, location: string) {
  if (!hash(hostReview) || !Number.isSafeInteger(revision) || revision < 1 || !knownPairLocation(location))
    throw Error('Invalid system pair diagnostic');
  requirePairDirectory();
  const file = path.join(root, 'refusal-' + hostReview + '-' + randomUUID() + '.json');
  const data = JSON.stringify({ operation: 'prepare', hostReview, revision, location });
  fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600, flush: true });
}

/** Separate append-only administrator journal. Never replace or amend a native effect. */
export function forwardMarker(digest: string, stage: 'prepared' | 'authorized' | 'accepted', body: string, write: boolean) {
  if (!hash(digest) || !hash(body)) throw Error('Invalid forward journal identity');
  requirePairDirectory();
  const file = path.join(root, digest + '.forward-' + stage + '.json');
  const bytes = JSON.stringify({ protocol: 1, digest, stage, body });
  if (write) {
    try {
      fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
      const dir = fs.openSync(root, 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || stage === 'authorized') throw error;
    }
  }
  if (readOwnedServiceBytes(file, 0, 1024, true).toString('utf8') !== bytes)
    throw Error('The administrator forward journal does not match the observed evidence');
}

export function pairStore(create = true) {
  requirePairDirectory(create);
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
export function completedReplacement(entry: RecordFile) {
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
  if (!isDeepStrictEqual(expected, result)) throw Error('The replacement acceptance does not match the original system pair receipt');
  confirmMembers(prior.plan, accepted, live);
}

function confirmMembers(plan: RuntimeUpdatePlan, accepted: RuntimeUpdateReceipt['acceptance'], live: RuntimeUpdateIdentity) {
  if (!accepted || accepted.ownerId !== live.ownerId ||
      accepted.stacks.length !== plan.stacks.length || accepted.watches.length ||
      !isDeepStrictEqual(accepted.console, { artifact: null, commit: null }))
    throw Error('The replacement acceptance does not match the observed transition');
  for (const [index, stack] of plan.stacks.entries()) {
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

const evidenceHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const preparations = {
  read(id: string) {
    const file = path.join(root, 'prepared-' + id + '.json');
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return undefined;
    requirePairDirectory(false);
    return readOwnedServiceBytes(file, 0, 1024 * 1024, true);
  },
  load(review: string) {
    if (fs.lstatSync(path.join(root, 'completed-' + review + '.json'), { throwIfNoEntry: false }))
      throw Error('The direct preparation already has an outcome');
    return pairStore(false).load(review);
  },
  append(id: string, bytes: Buffer) {
    requirePairDirectory(false);
    fs.writeFileSync(path.join(root, 'prepared-' + id + '.json'), bytes, { flag: 'wx', mode: 0o600, flush: true });
    const dir = fs.openSync(root, 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  },
};

export const preparationKey = (task: Pick<PairTask, 'hostReview'> & { request: { revision: number } }) =>
  evidenceHash([task.hostReview, task.request.revision]);

/** Check before a second worker could replace the original prepared.json. */
export function requireFreshDirectPreparation(task: PairTask, journal = preparations) {
  if (journal.read(preparationKey(task))) throw Error('This direct preparation is already acknowledged');
}

/** Recovery only, under lockSystemPair. Older operators saved the native review
 * before acknowledging preparation, with no index by host review and revision. */
export function requireUnusedDirectPreparation(task: PairTask, journal = preparations,
  native = () => fs.lstatSync(root, { throwIfNoEntry: false }) && { load: pairStore(false).load, files: fs.readdirSync(root) }) {
  requireFreshDirectPreparation(task, journal);
  requireNoNativePreparation(task.hostReview, task.request.revision, native());
}

export function requireNoNativePreparation(hostReview: string, revision: number,
  store: { load(id: string): Pick<RecordFile, 'protocol' | 'review' | 'hostReview'> &
    { resident: Pick<ResidentPairReview, 'revision'> } | undefined; files: string[] } | undefined) {
  if (!store) return;
  for (const file of store.files) {
    const review = /^([0-9a-f]{64})\.json$/.exec(file)?.[1];
    if (!review) continue;
    const entry = store.load(review);
    if (entry?.protocol !== 1 || entry.review !== review || !hash(entry.hostReview) ||
        !Number.isSafeInteger(entry.resident?.revision) || entry.resident.revision < 1)
      throw Error('Unconfirmed native preparation record');
    if (entry.hostReview === hostReview && entry.resident.revision === revision)
      throw Error('A native preparation already exists for this host review and revision');
  }
}

/** A native entry alone is written before the worker exits. Only a successful
 * supervisor may acknowledge it. Reconstruct that exact acknowledgement
 * under the same operator lock, without invoking the worker or its database. */
export async function directPreparation(binding: PairPlan, site: NativePairSite, task: PairTask, operator: string[],
  completed?: TransitionResult, journal = preparations) {
  const { hostReview, request } = task;
  if (task.operation !== 'prepare' || task.review !== undefined || task.recoveryReview !== undefined || task.resident ||
      request.previousBackend || request.owner !== request.backend || request.guardian !== request.owner ||
      task.instance !== site.home || hostReview !== binding.hostReview || !hash(hostReview))
    throw Error('Expected an unconsumed direct preparation request');
  const id = preparationKey(task);
  const saved = journal.read(id);
  // Only lock contention indicates an operator still in flight. Once we
  // own its lock, an absent acknowledgement gives no authority to proceed.
  if (!saved && !completed) throw Error('No confirmed preparation under the exclusive system pair lock');
  if (saved && completed) throw Error('This direct preparation is already acknowledged');
  const result: TransitionResult = completed ?? JSON.parse(saved!.toString('utf8')).result;
  if (!hash(result?.review)) throw Error('Invalid direct preparation result');
  const entry = journal.load(result.review);
  if (!entry || entry.protocol !== 1 || entry.hostReview !== hostReview || entry.review !== result.review ||
      !isDeepStrictEqual(entry.site, site) || !hash(entry.token) || !isDeepStrictEqual(entry.effects, []) || Object.hasOwn(entry, 'started'))
    throw Error('Missing or consumed direct preparation entry');
  checkResident(entry.resident, task);
  const read = () => readPairPreparation(site, task.uid, entry.review, entry.resident.review);
  const snapshot = read();
  const { prepared } = snapshot;
  const plan = prepared?.plan;
  const nativeReview = nativePairDigest(entry.token, entry.resident, hostReview);
  if (!plan || !isDeepStrictEqual(prepared, { protocol: 1, digest: entry.review, plan }) ||
      runtimeUpdatePlanDigest(plan) !== entry.review || plan.instance !== site.home ||
      plan.before.revision !== request.revision || plan.systemPair?.nativeReview !== nativeReview ||
      plan.systemPair.residentReview !== entry.resident.review || !isDeepStrictEqual(plan.before.applicationChildren, entry.applicationChildren))
    throw Error('The instance no longer has this prepared direct plan');
  assertPairPlan(binding, plan);
  const expected = { review: entry.review, hostReview, nativeReview, residentReview: entry.resident.review, phase: 'prepared',
    stacks: plan.stacks.map(stack => stack.project + '/' + stack.stack),
    applications: plan.stacks.reduce((sum, stack) => sum + stack.apps.length, 0),
    containers: plan.infrastructure.containers.length };
  if (!isDeepStrictEqual(result, expected)) throw Error('The direct preparation summary changed');
  const driver = pairDriver(site, entry.resident, entry.token, () => { throw Error('Observation cannot dispatch'); });
  const before = plan.before;
  const pids = [before.ownerPid, ...before.retiredPids, ...pairCompilers(before).map(item => item.pid),
    ...(before.applicationChildren ?? []).map(item => item.pid)];
  const live = await observeServiceFence(pids, () => driver.attest(before));
  if (!isDeepStrictEqual(journal.load(entry.review), entry) || !isDeepStrictEqual(snapshot, read()))
    throw Error('Direct preparation changed during observation');
  const bytes = Buffer.from(JSON.stringify({ schema: 1, operator, site, taskSha256: evidenceHash(task), result: expected,
    nativeSha256: evidenceHash(entry), instanceSha256: snapshot.identity, liveSha256: evidenceHash(live) }));
  if (saved) {
    if (!saved.equals(bytes)) throw Error('Direct preparation evidence changed');
  } else journal.append(id, bytes);
  return expected;
}

/** A terminal receipt is independent of SSH stdout. Bind it to the original
 * administrator journal AND the current instance receipt. A new selection,
 * recovery or even one extra native intent invalidates the old response. */
export function directTerminalRecord(site: NativePairSite, task: PairTask, operator: string[], entry: RecordFile,
  active: unknown, result: TransitionResult) {
  const { review, hostReview, request } = task;
  if (!review || !hash(review) || request.owner !== request.backend || request.previousBackend ||
      entry.protocol !== 1 || !isDeepStrictEqual(entry.site, site) || entry.review !== review ||
      entry.hostReview !== hostReview || entry.resident.revision !== request.revision ||
      !['accepted', 'rolled-back', 'aborted'].includes(result.phase) ||
      result.review !== review || result.hostReview !== hostReview || result.residentReview !== entry.resident.review)
    throw Error('The operator result differs from the direct system pair journal');
  checkResident(entry.resident, task);
  if (nativePairDigest(entry.token, entry.resident, hostReview) !== result.nativeReview)
    throw Error('Direct receipt does not match the administrative review');
  const receipt = checkActiveReceipt(active, review, result.phase as RuntimeUpdateReceipt['phase']);
  if (result.phase !== 'aborted') {
    const expected = result.phase === 'accepted' ? entry.resident.to : entry.resident.from;
    const live = receipt.acceptance;
    if (!live?.ownerId || live.ownerId === receipt.plan.before.ownerId ||
        live.owner !== expected.owner || live.guardian !== expected.guardian || live.backend !== expected.backend)
      throw Error('Direct receipt has no acceptance by the reviewed replacement');
  }
  if (!receipt.plan.systemPair?.direct || receipt.plan.systemPair.nativeReview !== result.nativeReview ||
      receipt.plan.systemPair.hostReview !== hostReview || receipt.plan.systemPair.residentReview !== result.residentReview ||
      receipt.plan.instance !== site.home || receipt.plan.before.revision !== request.revision)
    throw Error('Direct result does not describe the current instance');
  return { schema: 1, operator, request, site, uid: task.uid, gid: task.gid, result,
    nativeSha256: evidenceHash(entry), instanceSha256: evidenceHash(receipt) };
}

/** Called under lockSystemPair. Only the independent supervisor can create a
 * record, and only after the instance helper has exited successfully. */
export function directTerminal(site: NativePairSite, task: PairTask, operator: string[], completed?: TransitionResult) {
  const id = task.review;
  if (!id || !hash(id)) throw Error('Missing direct transition review');
  const entry = pairStore().load(id);
  if (!entry) throw Error('No prepared direct transition');
  const file = path.join(root, 'completed-' + id + '.json');
  if (!completed && !fs.lstatSync(file, { throwIfNoEntry: false })) return { phase: 'pending' as const };
  const saved = completed ? undefined : readOwnedServiceBytes(file, 0, 1024 * 1024, true);
  const result: TransitionResult = completed ?? JSON.parse(saved!.toString('utf8')).result;
  const { from, to } = entry.resident;
  const current = readPairReceipt({ ...site, record: to.record, from: { owner: from.owner, backend: from.guardian },
    to: { owner: to.owner, backend: to.guardian } }, task.uid);
  const bytes = Buffer.from(JSON.stringify(directTerminalRecord(site, task, operator, entry, current, result)));
  if (saved) {
    if (!saved.equals(bytes)) throw Error('The direct operator evidence changed');
  } else {
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
    const dir = fs.openSync(root, 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
  return result;
}

export function transitionSession(binding: PairPlan, site: NativePairSite, task: PairTask, store = pairStore(),
  lifetime = readProcessLifetime, marker = forwardMarker) {
  const { hostReview, review, operation } = task;
  const entry = review && hash(review) ? store.load(review) : undefined;
  if (operation !== 'prepare') {
    if (!entry || entry.protocol !== 1 || entry.hostReview !== hostReview || entry.review !== review ||
        !isDeepStrictEqual(entry.site, site) || !hash(entry.token) || !Array.isArray(entry.effects) ||
        operation === 'apply' && entry.effects.length) throw Error('Use the original host, site and unconsumed system pair review');
    task.resident = entry.resident;
  }
  const reconcile = operation === 'reconcile';
  const forward = operation === 'review-forward' || operation === 'resume-forward' || operation === 'verify-forward';
  const replacement = reconcile || forward ? completedReplacement(entry!) : undefined;
  let idle: IdleEvidence | undefined;
  let successor: RuntimeUpdatePlan | undefined;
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
  const readActive = (archive?: string) => readPairReceipt({ ...site, record: original.to.record,
    from: { owner: original.from.owner, backend: original.from.guardian },
    to: { owner: original.to.owner, backend: original.to.guardian } }, task.uid, archive) as RuntimeUpdateReceipt;
  const unchanged = () => {
    if (!initial || !isDeepStrictEqual(initial, readActive()) || !isDeepStrictEqual(store.load(review!), entry))
      throw Error('Original reconciliation records changed during observation');
  };
  const admitted = (phase: RuntimeUpdateReceipt['phase'] | 'incomplete-start') => {
    if (!entry || !review || !checked || operation === 'prepare' || reconcile || forward ||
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
    if (forward && request.method !== (!driver ? 'bind' : !successor
      ? !idle && operation !== 'verify-forward' ? 'idle' : 'forward'
      : operation === 'review-forward' || request.method === 'result' ? 'result' : 'attest'))
      throw Error('Forward recovery cannot dispatch a native effect');
    if (reconcile && request.method !== (!driver ? 'bind' : !checked ? 'validate' : observations < 2 ? 'attest' : 'result'))
      throw Error('Reconciliation only permits validating and observing the replacement');
    if (request.method === 'bind') {
      if (driver) throw Error('System pair already bound');
      checkResident(request.resident, task);
      original = request.resident;
      if (entry && !isDeepStrictEqual(entry.resident, original)) throw Error('Different resident receipt');
      token = operation === 'recover' || reconcile || forward ? entry!.token : inspectTransition(site, original).token;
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
      case 'idle': {
        if (!forward || !entry || !replacement || !review || operation === 'verify-forward' || idle)
          throw Error('No authority for empty pair inspection');
        initial = checkActiveReceipt(readActive(), review, 'recovery-required');
        checkReconciliationReceipt(initial);
        validate(initial.plan);
        unchanged();
        idle = { ...driver.idleTarget(replacement), replaced: replacement, operatorSha256: forwardHash(entry) };
        return idle;
      }
      case 'forward': {
        const proof = request.plan.systemPair?.forwardBoot;
        if (!forward || !entry || !replacement || !review || !proof || successor ||
            !isDeepStrictEqual(store.load(review), entry) || forwardHash(entry) !== proof.operatorSha256 ||
            proof.priorOwner.ownerPid !== replacement.pid || proof.priorOwner.ownerLifetime !== replacement.lifetime)
          throw Error('Missing original forward evidence');
        const verify = operation === 'verify-forward';
        const source = checkActiveReceipt(readActive(verify ? review : undefined), review, 'recovery-required');
        checkReconciliationReceipt(source);
        validate(source.plan);
        const next = forwardPlan(source, proof);
        const digest = runtimeUpdatePlanDigest(next);
        if (!isDeepStrictEqual(next, request.plan) || digest !== runtimeUpdatePlanDigest(request.plan) ||
            (operation === 'review-forward' ? task.recoveryReview !== undefined : task.recoveryReview !== digest))
          throw Error('Forward boot is not the reviewed successor');
        if (verify) checkForwardReceipt(readActive(), next);
        else {
          unchanged();
          const now = driver.idleTarget(replacement);
          if (!idle || !isDeepStrictEqual({ ...now, replaced: replacement, operatorSha256: forwardHash(entry) }, idle) ||
              Object.entries(now).some(([key, value]) => proof[key as keyof typeof now] !== value))
            throw Error('The empty service pair changed before admission');
        }
        const body = forwardHash([site, review, nativeReview, digest, proof]);
        marker(digest, 'prepared', body, operation === 'review-forward');
        if (operation !== 'review-forward') {
          if (!isDeepStrictEqual(readActive(review), source)) throw Error('Unconfirmed archived predecessor');
          marker(digest, 'authorized', body, !verify);
        }
        initial = source;
        successor = next;
        return digest;
      }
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
        if (forward) {
          const proof = successor?.systemPair?.forwardBoot;
          if (!proof || !successor || request.current.ownerId !== proof.ownerId ||
              request.current.processInventory?.epoch !== proof.unclaimedEpoch + 1 ||
              request.current.revision !== original.revision || request.current.owner !== original.to.owner ||
              request.current.ownerCommit !== binding.targetCommit || request.current.backendCommit !== binding.targetCommit ||
              !isDeepStrictEqual(initial, readActive(review)) || !isDeepStrictEqual(entry, store.load(review!)))
            throw Error('Different replacement generation or predecessor');
          checkForwardReceipt(readActive(), successor);
          assertTargetGeneration(proof, request.current);
        } else if (replacement) {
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
          if (forward) {
            assertTargetGeneration(successor!.systemPair!.forwardBoot!, request.current);
            observations = live && isDeepStrictEqual(live, request.current) ? observations + 1 : 1;
            live = request.current;
          }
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
        if (forward) {
          if (!successor || !initial || !isDeepStrictEqual(successor, plan) || runtimeUpdatePlanDigest(successor) !== digest ||
              runtimeUpdatePlanDigest(plan) !== digest || !isDeepStrictEqual(store.load(review!), entry))
            throw Error('Unexpected forward recovery result');
          if (operation === 'review-forward') {
            if (phase !== 'forward-prepared') throw Error('A review cannot authorize a boot');
            unchanged();
          } else {
            const record = readActive();
            checkForwardReceipt(record, successor);
            if (!live || observations < 2 || phase !== 'accepted' || record.phase !== phase ||
                (live.applicationChildren?.length ?? 0) !== (entry?.applicationChildren?.length ?? 0) ||
                !isDeepStrictEqual(initial, readActive(review!)) || record.acceptance?.owner !== original.to.owner ||
                record.acceptance.guardian !== original.to.guardian || record.acceptance.backend !== original.to.backend)
              throw Error('Forward recovery has not established healthy, stable membership');
            assertTargetGeneration(successor.systemPair!.forwardBoot!, live);
            confirmMembers(successor, record.acceptance, live);
            for (const child of live.applicationChildren ?? []) {
              const members = record.acceptance.stacks.flatMap(stack => stack.apps).filter(app => app.handleKey === child.handleKey);
              if (members.length !== 1 || members[0]!.generation !== child.generation)
                throw Error('Attested child does not belong to the accepted generation');
            }
            marker(digest, 'accepted', forwardHash(record), true);
          }
          outcome = { review: digest, hostReview, nativeReview, residentReview: original.review, phase,
            stacks: plan.stacks.map(stack => stack.project + '/' + stack.stack),
            applications: plan.stacks.reduce((sum, stack) => sum + stack.apps.length, 0),
            containers: plan.infrastructure.containers.length };
          return true;
        }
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
