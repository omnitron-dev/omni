import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';

import { BACKEND_ACTIVITY_COUNTERS } from '../shared/dto/backend.js';
import type { RuntimeUpdateReceipt } from '../shared/dto/runtime-update.js';
import { checkedPairPreview, pairPreviewSource, evidenceHash, originalPrepare, sealBinding, sealDigest, sealEvidence,
  sealRequest, sealResult, type SealEvidence, type SealRequest } from '../shared/system-preview.js';
import { knownPairLocation, pairJournalRoot as root } from '../shared/system-pair-diagnostic.js';
import { readOwnedServiceBytes, serviceReadFlags } from './service-record.js';
import { adminDirectory, deliveryRoot, sha256 } from './system-delivery-site.js';
import { claimSystemPairLock, inspectSystemPair, lockSystemPair, readPairUpdates, systemPairHost } from './systemd-pair.js';
import { completedReplacement, directTerminalRecord, pairStore, preparationKey, preparations, requireNoNativePreparation } from './systemd-pair-session.js';
import { parsePairPlan, type PairPlan } from './systemd-pair-plan.js';
import type { NativePairSite } from './systemd-pair-driver.js';
import { systemPreview } from './systemd-preview.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const build = z.object({ commit: z.string(), dirty: z.literal(false) });
const backend = z.object({
  inventoryError: z.never().optional(), pid: z.int().positive(), build,
  execution: z.object({
    mode: z.literal('resident'), handoffSupported: z.literal(true), phase: z.literal('active'),
    connection: z.object({ status: z.literal('connected') }), recovery: z.object({ status: z.literal('ready') }),
    owner: z.object({ id: z.guid(), pid: z.int().positive() }), ownerBuild: build, epoch: z.int().positive(),
    supervision: z.object({ type: z.literal('independent'), guardianPid: z.int().positive(), guardianBuild: build,
      ownerUnit: z.literal('omnitron-owner.service'), backendUnit: z.literal('omnitron-daemon.service') }),
    observedAgeMs: z.number().min(0).max(5000), blockers: z.record(z.string(), z.literal(0)),
  }),
});
export function checkSealRoles(binding: PairPlan, status: unknown) {
  const { execution, pid, build: activeBuild } = backend.parse(status);
  const { owner, ownerBuild, supervision } = execution;
  if (owner.id !== binding.ownerId || owner.pid !== binding.ownerPid || execution.epoch !== binding.epoch ||
      pid !== binding.backendPid || supervision.guardianPid !== binding.guardianPid ||
      [ownerBuild.commit, supervision.guardianBuild.commit, activeBuild.commit].some(commit => commit !== binding.ownerCommit) ||
      [...BACKEND_ACTIVITY_COUNTERS, 'backupOperations'].some(key => execution.blockers[key] !== 0))
    throw Error('The registered runtime changed or has active operations');
}

type Pin = z.infer<typeof sealBinding>;
const pinFor = (q: SealRequest, raw: { rollout: string }, binding: PairPlan): Pin => {
  const { operation: _operation, sealReview: _review, ...pin } = q;
  return sealBinding.parse({ requestId: raw.rollout, nodeId: binding.nodeId, ...pin,
    attemptSha256: evidenceHash(originalPrepare(q)) });
};
export function sealSource(plan: unknown, q: SealRequest) {
  const binding = parsePairPlan(plan, q.hostReview);
  const raw = plan as { schema: number; rollout: string; pair: { stackReviews: { windowMinutes: number } }; host: { apps: unknown[] } };
  if (raw.schema !== 5 || binding.stacks.length !== 1 || binding.projects || binding.previousBackend ||
      binding.ownerCommit !== binding.backendCommit || binding.apps.some(app => !app.release))
    throw Error('Expected a direct, single release registration');
  const [project, stack] = binding.stacks[0]!.split('/') as [string, string];
  const scope = { project, stack };
  return { binding, pin: pinFor(q, raw, binding), scope, source: pairPreviewSource(scope, raw.host.apps).source,
    minutes: raw.pair.stackReviews.windowMinutes };
}

export function boundSealPreview({ binding, pin, scope, source, minutes }: ReturnType<typeof sealSource>, value: unknown) {
  const { revision, reports, boot } = checkedPairPreview(value, scope, [binding.request.owner, binding.request.target]);
  const stop = binding.stackReviews[0]!;
  if (!boot || revision !== pin.revision || boot.source !== source || boot.mode !== 'preserve')
    throw Error('Different retained release or registration');
  const intent = reports[0].backupWindow.infrastructure.digest;
  for (const report of reports) {
    const { schemaScope, database, containers, digest: retained } = report.backupWindow.infrastructure;
    const target = report.targets[0];
    if (report.digest !== stop.digest || target.definitionSha256 !== stop.definitionSha256 ||
        target.runtime.revision !== stop.revision || report.backupWindow.minutes !== minutes ||
        retained !== intent || !same({ schemaScope, database, containers: [...containers].sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0) }, binding.resources))
      throw Error('The original stack, selection or retained resources changed');
  }
  return { boot, intent, names: reports[0].targets[0].containers };
}

export function checkSealPreview(source: ReturnType<typeof sealSource>, value: unknown) {
  const { boot, intent } = boundSealPreview(source, value);
  if (intent !== source.binding.infrastructureDigest || boot.savedStart === boot.currentStart)
    throw Error('No independently confirmed mismatch for this exact retained release');
  return boot;
}

// The legacy writer obtains the same advisory lock before the first native
// attestation and keeps it across prepared.json publication. A queued worker
// cannot pass that attestation without the supervisor holding lockSystemPair.
function lockUpdates(site: NativePairSite, uid: number) {
  const fd = readPairUpdates(site, uid, dir => fs.openSync(dir + '/update.lock', serviceReadFlags));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const check = () => readPairUpdates(site, uid, dir => {
      const current = fs.lstatSync(dir + '/update.lock', { bigint: true });
      if (!current.isFile() || current.dev !== opened.dev || current.ino !== opened.ino ||
          current.uid !== BigInt(uid) || current.nlink !== 1n || (current.mode & 0o077n) || current.ctimeNs !== opened.ctimeNs)
        throw Error('Unconfirmed local update lock');
      return [opened.dev, opened.ino, opened.ctimeNs].join(':');
    });
    check();
    claimSystemPairLock(fd);
    return { check, release: () => fs.closeSync(fd) };
  } catch (error) { fs.closeSync(fd); throw error; }
}

function stable(file: string, uid: number) {
  const stamp = () => {
    const stat = fs.lstatSync(file, { bigint: true });
    return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':');
  };
  const identity = stamp();
  const bytes = readOwnedServiceBytes(file, uid, 4 * 1024 * 1024, true);
  if (identity !== stamp()) throw Error('Review evidence changed while reading');
  return { identity, sha256: sha256(bytes), value: JSON.parse(bytes.toString('utf8')) };
}

const generation = (pid: number) => {
  const live = readProcessLifetime(pid);
  if (live.state !== 'alive') throw Error('A reviewed process disappeared');
  return live.identity;
};

type History = {
  entry: NonNullable<ReturnType<ReturnType<typeof pairStore>['load']>>;
  current: RuntimeUpdateReceipt;
  prepared: unknown;
  resident: { protocol: number; phase: string; review: string; record: string;
    initial: { current: string; revision: number }; selection: { current: string; revision: number } };
  terminal: ReturnType<typeof directTerminalRecord>;
  prior: { schema: number; operator: string[]; site: NativePairSite; result: ReturnType<typeof directTerminalRecord>['result'];
    nativeSha256: string; taskSha256: string; instanceSha256: string; liveSha256: string };
};

/** Match the incumbent direct replacement with both administrator records,
 * not just a service account's assertion that the previous plan succeeded. */
export function checkSealHistory(site: NativePairSite, binding: PairPlan, revision: number, identity: { uid: number; gid: number },
  { entry, current, prepared, resident, prior, terminal }: History) {
  const { review, hostReview, nativeReview, residentReview, phase } = terminal.result;
  const request = terminal.request;
  const accepted = current.acceptance;
  const active = entry.resident.to;
  const { started: _started, ...initial } = entry;
  if (phase !== 'accepted' || hostReview === binding.hostReview || request.revision + 1 !== revision ||
      request.target !== binding.request.owner || request.guardian !== request.owner || !digest.safeParse(review).success ||
      !same(terminal, directTerminalRecord(site, { operation: 'apply', request, review, hostReview, instance: site.home,
        uid: identity.uid, gid: identity.gid, stackReviews: [] }, terminal.operator, entry, current, terminal.result)) ||
      !same(prepared, { protocol: 1, digest: review, plan: current.plan }) ||
      !same(prior.result, { ...terminal.result, phase: 'prepared' }) || prior.schema !== 1 ||
      !same(prior.operator, terminal.operator) || !same(prior.site, site) ||
      prior.nativeSha256 !== evidenceHash({ ...initial, effects: [] }) ||
      ![prior.liveSha256, prior.instanceSha256, prior.taskSha256].every(value => digest.safeParse(value).success) ||
      current.plan.target.commit !== binding.ownerCommit || current.plan.target.artifact !== binding.request.owner ||
      accepted?.ownerId !== binding.ownerId || accepted.stacks.length !== 1 ||
      accepted.owner !== binding.request.owner || accepted.guardian !== binding.request.guardian || accepted.backend !== binding.request.backend ||
      resident.protocol !== 1 || resident.phase !== 'applied' || resident.review !== residentReview || resident.record !== active.record ||
      resident.initial.revision !== request.revision || resident.initial.current !== request.backend ||
      resident.selection.revision !== revision || resident.selection.current !== request.target)
    throw Error('Unconfirmed predecessor, service preparation or native terminal record');
  const stack = accepted.stacks[0]!;
  if (stack.project + '/' + stack.stack !== binding.stacks[0] || stack.apps.length !== binding.apps.length ||
      binding.apps.some(app => !stack.apps.some(member => app.handleKey === member.handleKey &&
        app.generation === member.generation && member.health === 'healthy' && same(app.release, member.release))))
    throw Error('Accepted release generations differ from the original request');
  return { priorReview: review, priorHostReview: hostReview, priorNativeReview: nativeReview, priorResidentReview: residentReview };
}

function snapshot(site: NativePairSite, binding: PairPlan, revision: number, check: () => string) {
  const { hostReview, request } = binding;
  const identity = systemPairHost.identity(site.account);
  const store = pairStore(false);
  const files = fs.readdirSync(root);
  requireNoNativePreparation(hostReview, revision, { load: store.load, files });
  // A diagnostic does not identify a dispatch. Require the exact unambiguous
  // diagnostic as corroboration only. The actual fence is the occupied slot.
  const prefix = 'refusal-' + hostReview + '-';
  const candidates = files.filter(file => file.startsWith(prefix));
  const file = candidates[0];
  if (candidates.length !== 1 || !file?.endsWith('.json') || !z.uuidv4().safeParse(file.slice(prefix.length, -5)).success)
    throw Error('Missing or ambiguous prepare diagnostic');
  const refusal = stable(path.join(root, file), 0);
  const location = refusal.value?.location;
  if (!knownPairLocation(location) || !/^worker runtime-update-host:[1-9]\d*$/.test(location) ||
      !same(refusal.value, { operation: 'prepare', hostReview, revision, location }))
    throw Error('Unexpected native diagnostic');

  const { current, prepared, resident } = readPairUpdates(site, identity.uid, (dir, runtime) => ({
    current: stable(dir + '/current.json', identity.uid), prepared: stable(dir + '/prepared.json', identity.uid),
    resident: stable(runtime + '/resident-pair.json', identity.uid),
  }));
  const previous = digest.parse(current.value?.digest);
  const entry = store.load(previous);
  if (!entry) throw Error('Missing native predecessor');
  const terminal = stable(path.join(root, 'completed-' + previous + '.json'), 0);
  const previousKey = preparationKey({ hostReview: entry.hostReview, request: { revision: entry.resident.revision } });
  const prior = stable(path.join(root, 'prepared-' + previousKey + '.json'), 0);
  const predecessor = checkSealHistory(site, binding, revision, identity, {
    entry, current: current.value, prepared: prepared.value, resident: resident.value, terminal: terminal.value, prior: prior.value,
  });
  const started = completedReplacement(entry);
  const from = { owner: entry.resident.from.owner, backend: entry.resident.from.guardian };
  const to = { owner: request.owner, backend: request.guardian };
  const record = entry.resident.to.record;
  const observed = inspectSystemPair({ ...site, from, to, record }, systemPairHost, { record, pair: to }, false, true, entry.token);
  const [owner, guardian] = observed.jobs;
  if (!owner || !guardian || owner.pid !== binding.ownerPid || guardian.pid !== binding.guardianPid ||
      started.pid !== owner.pid || started.lifetime !== generation(owner.pid) ||
      observed.jobs.some(job => job.dirty || job.stopped || job.body !== job.after))
    throw Error('Native owner, guardian or service policy changed');
  const sourceUnits = { ownerUnitSha256: observed.bindings[0]!.after, guardianUnitSha256: observed.bindings[1]!.after };
  const registry = readPairUpdates(site, identity.uid, (_dir, runtime) => {
    const stat = fs.lstatSync(runtime + '/state.db', { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(identity.uid) || stat.mode & 0o077n ||
        sha256(readOwnedServiceBytes(runtime + '/resident-pair-' + predecessor.priorResidentReview + '.original',
          identity.uid, 1024 * 1024, true)) !== entry.resident.from.record)
      throw Error('Unconfirmed predecessor retention or registry identity');
    return [stat.dev, stat.ino].join(':');
  });
  const stateSha256 = evidenceHash([check(), registry, observed.token, file, ...[prior, terminal, current, prepared, resident, refusal]
    .map(item => [item.identity, item.sha256]), binding.pids.map(generation), started]);
  return { evidence: { ...predecessor, sourceUnits, stateSha256 }, selection: resident.value.selection as unknown };
}

// Called with both locks held. Exclusive creation in the very same slot is
// intentionally unreadable as a prepared result, including by older writers.
export function sealSlot(q: SealRequest, evidence: SealEvidence,
  journal: Pick<typeof preparations, 'read' | 'append'> = preparations) {
  const sealReview = sealDigest(evidence);
  const { operation, sealReview: approved, ...pin } = q;
  if (!same(evidence, { ...evidence, ...pin }) || (operation === 'review' ? approved !== undefined : approved !== sealReview))
    throw Error('Unconfirmed or stale system seal review');
  const key = preparationKey({ hostReview: q.hostReview, request: q });
  const result = sealResult.parse({ schema: 1, phase: operation === 'review' ? 'reviewed' : 'sealed', evidence, sealReview });
  const bytes = Buffer.from(JSON.stringify({ schema: 1, kind: 'sealed-before-preparation', receipt: result }));
  if (operation !== 'observe') {
    if (journal.read(key)) throw Error('The reviewed preparation slot is already occupied');
    if (operation === 'review') return result;
    journal.append(key, bytes);
  }
  if (!journal.read(key)?.equals(bytes)) throw Error('Unconfirmed preparation seal');
  return result;
}

export const systemSealOptions = z.strictObject({
  account: z.string(), instance: z.string(), state: z.string(), planReview: digest,
  request: z.string().regex(/^[a-zA-Z0-9_-]{1,4096}$/),
});

/** The root lock is the same directory flock used before starting a worker.
 * A service command that survived its caller still has to relinquish the
 * update lock. Never create either lock while resolving a missing receipt. */
export async function underSealLocks<T>(site: NativePairSite, work: (check: () => string) => Promise<T>,
  platform = { lockSystemPair, lockUpdates, identity: systemPairHost.identity }) {
  const unlock = platform.lockSystemPair(site.account, true);
  try {
    const lease = platform.lockUpdates(site, platform.identity(site.account).uid);
    try { return await work(lease.check); }
    finally { lease.release(); }
  } finally { unlock(); }
}

type SealBoundary = {
  source: ReturnType<typeof sealSource>;
  evidence: ReturnType<typeof snapshot>['evidence'];
  input: { account: string; instance: string; state: string; project: string; stack: string; baseline: string; target: string };
  original: { selection: unknown; verifyRoles(input: unknown): void };
  verify(): void;
};
export async function withSealBoundary<T>({ account, instance, state, planReview }: z.infer<typeof systemSealOptions>,
  q: SealRequest, operator: string, work: (boundary: SealBoundary) => Promise<T>) {
  if (process.execPath !== deliveryRoot + '/operator-' + operator + '/node' ||
      ![instance, state].every(item => /^\/[a-zA-Z0-9._/-]+$/.test(item) && path.resolve(item) === item))
    throw Error('Use the independently verified operator and physical service paths');
  const site = { account, home: instance, state };
  return underSealLocks(site, async check => {
    const directory = deliveryRoot + '/plan-' + q.recipientReview + '-' + planReview;
    const read = () => {
      adminDirectory(directory);
      return readOwnedServiceBytes(directory + '/host.json', 0, 4 * 1024 * 1024);
    };
    const bytes = read();
    const source = sealSource(JSON.parse(bytes.toString('utf8')), q);
    const { binding, scope } = source;
    const current = () => snapshot(site, binding, q.revision, check);
    const before = current();
    return work({ source, evidence: before.evidence,
      input: { account, instance, state, ...scope, baseline: binding.request.owner, target: binding.request.target },
      original: { selection: before.selection, verifyRoles: status => checkSealRoles(binding, status) },
      verify() {
        if (!bytes.equals(read()) || !same(before, current())) throw Error('The preparation boundary changed during verification');
      },
    });
  });
}

export async function systemSealCommand(options: unknown) {
  const args = systemSealOptions.parse(options);
  const q = sealRequest.parse(JSON.parse(Buffer.from(args.request, 'base64url').toString('utf8')));
  return withSealBoundary(args, q, q.operatorRecipient, async ({ source, evidence, input, original, verify }) => {
    const boot = checkSealPreview(source, await systemPreview(input, original));
    verify();
    return sealSlot(q, sealEvidence.parse({ ...source.pin, ...evidence, boot }));
  });
}
