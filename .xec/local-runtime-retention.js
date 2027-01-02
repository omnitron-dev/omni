import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { parseStrict } from '../apps/omnitron/data/operations/recovery-observations.js';
import { parseBuildStamp } from '../apps/omnitron/src/shared/build-stamp.ts';
import { readRuntimeManifest } from '../apps/omnitron/src/shared/runtime-artifact.ts';
import { RUNTIME_UPDATE_TERMINAL_PHASES } from '../apps/omnitron/src/shared/dto/runtime-update.ts';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const policy = Object.freeze({ keepNewest: 5, minAgeDays: 7 });
const minimumAge = policy.minAgeDays * 86_400_000;

// Only fixed public labels may reach automatic receipts. Raw reasons can
// identify private files. Count a release once per label, even on overlap.
const labels = new Map([
  ['current', 'current'], ['previous', 'previous'], ['bootstrap', 'bootstrap'],
  ['owner', 'supervised'], ['backend', 'supervised'], ['active backend', 'activeBackend'],
  ['in use', 'inUse'], ['recovery', 'recovery'], ['registry history', 'registryHistory'],
  ['current.json', 'currentReview'], ['prepared.json', 'preparedReview'],
  ['runtime/local-updates', 'updateRecords'], ['runtime', 'runtimeRecords'],
  ['runtime/bin', 'launcher'], ['runtime/policy', 'runtimePolicy'], ['runtime/supervision-plan', 'supervisionPlan'],
  ['execution', 'executionRecords'], ['execution/owner-reconciliations', 'ownerReconciliations'],
  ['execution/state.db', 'executionState'], ['execution/recovery.db', 'recoveryState'],
  ['data/daemon-state.db', 'daemonState'], ['newest', 'newest'], ['recent', 'recent'],
]);
const publicLabels = new Set([...labels.values(), 'other']);

export function retentionSummary(rows) {
  const reasons = {};
  for (const row of rows) {
    const keys = new Set(row.reasons.map(reason => labels.get(reason) ?? 'other'));
    for (const key of keys) reasons[key] = (reasons[key] ?? 0) + 1;
  }
  return { policy, reasons };
}

// A progress file is not authority. Never expose its free-form fields, and
// never attribute today's policy to an older receipt without a breakdown.
export function readRetentionSummary(layer) {
  const { policy: saved, reasons, protected: count } = layer;
  if (layer.state !== 'complete' || !Number.isSafeInteger(count) || count < 0 ||
      !Number.isSafeInteger(saved?.keepNewest) || saved.keepNewest < 1 ||
      !Number.isSafeInteger(saved.minAgeDays) || saved.minAgeDays < 1 ||
      !reasons || typeof reasons !== 'object' || Array.isArray(reasons)) return;
  const entries = Object.entries(reasons);
  if (entries.some(([key, n]) => !publicLabels.has(key) || !Number.isSafeInteger(n) || n < 1 || n > count) ||
      entries.reduce((sum, [, n]) => sum + n, 0) < count) return;
  return { policy: { keepNewest: saved.keepNewest, minAgeDays: saved.minAgeDays }, reasons: Object.fromEntries(entries) };
}
const required = (ok, reason) => { if (!ok) throw Error('Cannot prove runtime retention: ' + reason); };
function decode(text, strict = false) {
  // Do not include fragments of private state in a SyntaxError.
  try { return strict ? parseStrict(text) : JSON.parse(text); } catch { throw Error('Invalid runtime retention record'); }
}

async function boundary(file, directory = false, mask = 0o077n) {
  const stat = await fs.lstat(file, { bigint: true });
  required((directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n) &&
    stat.uid === BigInt(process.getuid()) && !(stat.mode & mask) && await fs.realpath(file) === file,
    'unsafe entry ' + file);
  return stat;
}

// The same state_kv schema holds the installation, recovery evidence, saved
// launches and application state. Scan the live WAL view, never a database copy.
async function readState(file, observe) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try { await boundary(file + suffix); }
    catch (error) { if (!suffix || error.code !== 'ENOENT') throw error; }
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN');
    for (const { key, value } of db.prepare('SELECT key, value FROM state_kv').iterate()) observe(key, decode(value));
    for (const row of db.prepare('SELECT path FROM projects UNION ALL SELECT path FROM backups').iterate())
      observe('path', row.path);
  } finally { db.close(); }
}

async function registry(home, installation, pin, observe) {
  let selection, lease;
  await readState(path.join(home, 'runtime/state.db'), (key, value) => {
    required(key !== 'runtime.activation', 'pending activation');
    if (key === 'runtime.lease') {
      required(installation?.home === home && value?.pid === process.pid && typeof value.token === 'string' &&
        value.token && !value.stageFence,
        'unsettled installation lease');
      lease = value.token;
    } else if (key === 'runtime.selection') selection = value;
    else {
      required(/^runtime\.(recovery-history\.|interrupted-installation:|stage-fence:)[a-f0-9]{64}$/.test(key),
        'unknown installation record');
      observe(value, 'registry history');
    }
  });
  required(selection?.protocol === 1 && Number.isSafeInteger(selection.revision) && selection.revision > 0 &&
    Number.isFinite(Date.parse(selection.selectedAt)), 'invalid selection');
  if (installation) required(lease && isDeepStrictEqual(installation.selection(), selection) && !installation.activation(),
    'exclusive selection changed');
  for (const role of ['current', 'previous', 'bootstrap']) {
    if (role === 'current' || selection[role] !== null) pin(selection[role], role);
  }
  return { selection, lease };
}

// Recover and reconcile require current.json. A completed archived step may
// prove a handoff, but must never be mistaken for a live rollback authority.
function handoff(record, name, home) {
  const { plan, acceptance, phaseEnteredAt: times, consoleAllocation } = record;
  const { target, before, consolePublication: publication } = plan ?? {};
  const revision = before?.revision;
  const commit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
  const owner = value => typeof value === 'string' && !!value;
  if (record.protocol !== 1 || record.phase !== 'accepted' || plan?.protocol !== 1 || plan.stackAdmissionProtocol !== 1 || plan.instance !== home ||
      before?.scope !== 'user' || plan.systemPair || plan.retryAfter || !Number.isSafeInteger(revision) || revision < 1 ||
      record.digest !== createHash('sha256').update(JSON.stringify(plan)).digest('hex') ||
      (name !== 'current.json' && name !== record.digest + '.json') ||
      ['rollbackOwner', 'restoreAttempted', 'restoreGuardian', 'consoleCleanup', 'error', 'recoveryError'].some(k => Object.hasOwn(record, k)) ||
      !digest(before.backend) || !digest(target?.artifact) || before.backend === target.artifact ||
      !commit(before.backendCommit) || !commit(target.commit) || before.backendCommit !== before.ownerCommit ||
      !owner(before.ownerId) || !owner(acceptance?.ownerId) || before.ownerId === acceptance.ownerId ||
      before.owner !== before.backend || before.guardian !== before.backend ||
      ![acceptance.backend, acceptance.guardian, acceptance.owner].every(id => id === target.artifact) ||
      !Array.isArray(plan.stacks) || !Array.isArray(acceptance.stacks) || plan.stacks.length !== acceptance.stacks.length ||
      plan.stacks.some((stack, i) => {
        const result = acceptance.stacks[i];
        return !stack || !result || stack.project !== result.project || stack.stack !== result.stack ||
          !isDeepStrictEqual(stack.selection, result.selection) || !isDeepStrictEqual(stack.registrySdk, result.registrySdk) ||
          !Array.isArray(stack.apps) || !Array.isArray(result.apps) || stack.apps.length !== result.apps.length ||
          stack.apps.some(app => !app?.handleKey || !result.apps.some(a => a?.handleKey === app.handleKey &&
            a.generation && a.generation !== app.generation && a.health === 'healthy'));
      }) ||
      !Array.isArray(plan.watches) || !isDeepStrictEqual(plan.watches, acceptance.watches)) return;
  const web = acceptance.console;
  if (publication) {
    const allocation = consoleAllocation?.target;
    if (before.console !== before.backend || before.consoleCommit !== before.backendCommit ||
        web?.artifact !== target.artifact || web.commit !== target.commit || !digest(publication.containerId) ||
        !digest(web.containerId) || publication.containerId === web.containerId || !allocation?.readyAt ||
        consoleAllocation.previous || (plan.consoleReservation && (plan.consoleReservation.containerId !== web.containerId ||
          plan.consoleReservation.creation !== allocation.creation))) return;
  } else if (before.console !== null || before.consoleCommit !== null || web?.artifact !== null || web.commit !== null ||
      consoleAllocation || plan.consoleReservation || record.admissionRequestedAt) return;
  const timeline = [times?.draining, ...(publication ? [consoleAllocation.target.startedAt,
    consoleAllocation.target.readyAt, record.admissionRequestedAt] : []), times?.stopping, times?.starting, times?.verifying, times?.accepted];
  if (!times || Object.keys(times).length !== 5 || record.updatedAt !== times.accepted ||
      timeline.some((at, i) => typeof at !== 'string' || !Number.isFinite(Date.parse(at)) ||
        (i && Date.parse(at) < Date.parse(timeline[i - 1])))) return;
  return { revision, start: Date.parse(times.draining), end: Date.parse(times.accepted),
    review: record.digest, console: consoleLink(record),
    from: [before.backend, before.backendCommit, before.ownerId, publication?.containerId],
    to: [target.artifact, target.commit, acceptance.ownerId, web.containerId] };
}

function retainHistory(history, head, selection, observe) {
  // Match backwards from the live selection, one unique revision at a time.
  // Do not skip a gap or release the unknown incumbent before the first step.
  if (!head || head.revision + 1 !== selection.revision || head.to[0] !== selection.current ||
      head.from[0] !== selection.previous || [...history.keys()].some(revision => revision >= head.revision)) head = undefined;
  const replaced = new Map();
  while (head) {
    const prior = history.get(head.revision - 1);
    if (!prior || !isDeepStrictEqual(prior.to, head.from) || prior.end > head.start) break;
    replaced.set(prior, head);
    head = prior;
  }
  for (const row of history.values()) {
    if (!row) continue;
    if (!replaced.has(row)) observe(row.to, 'runtime/local-updates');
    if (!replaced.has(row) || row === head) observe(row.from, 'runtime/local-updates');
  }
  return replaced;
}

const exact = (record, keys) => record && typeof record === 'object' && !Array.isArray(record) &&
  Object.keys(record).length === keys.length && keys.every(k => Object.hasOwn(record, k));

function consoleLink(record) {
  const { plan, consoleAllocation, acceptance } = record;
  const p = plan.consolePublication, a = consoleAllocation?.target;
  if (!exact(plan, ['protocol', 'stackAdmissionProtocol', 'instance', 'target', 'before', 'consolePublication',
        'configuration', 'backupOperations', 'stacks', 'excluded', 'watches', 'infrastructure']) ||
      Object.keys(plan.before).some(k => !['scope', 'owner', 'ownerId', 'ownerCommit', 'ownerLifetime', 'ownerPid',
        'guardian', 'guardianPid', 'backend', 'backendCommit', 'backendPid', 'console', 'consoleCommit',
        'processInventory', 'retiredPids', 'revision'].includes(k)) ||
      !exact(acceptance, ['ownerId', 'owner', 'backend', 'guardian', 'console', 'stacks', 'watches']) ||
      !exact(record, ['protocol', 'digest', 'plan', 'phase', 'phaseEnteredAt', 'updatedAt',
        'admissionRequestedAt', 'consoleAllocation', 'acceptance']) ||
      !exact(plan.target, ['artifact', 'commit']) || !exact(acceptance.console, ['artifact', 'commit', 'containerId']) ||
      !exact(consoleAllocation, ['target']) || !exact(a, ['startedAt', 'readyAt', 'creation']) ||
      typeof a.creation !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(a.creation) ||
      !exact(p, ['address', 'port', 'configuration', 'containerId']) || typeof p.address !== 'string' ||
      !isIP(p.address) || !Number.isInteger(p.port) || p.port < 1 || p.port > 65533 ||
      !exact(p.configuration, ['device', 'inode', 'sha256']) || !digest(p.configuration.sha256) ||
      ![p.configuration.device, p.configuration.inode].every(v => typeof v === 'string' && /^[0-9]+$/.test(v))) return;
  return { publication: p, timing: a };
}

// Only the exact forward publication may outlive its release without pinning
// the bytes. No older shapes, reservations, timeouts or unknown properties.
function published(link, record, specification) {
  if (!link.console || !exact(record, ['protocol', 'digest', 'direction', 'artifact', 'commit', 'specHash',
    'creation', 'originalConfig', 'sourceHash', 'desiredHash', 'phase', 'id', 'acknowledgedId',
    'createIssuedAt', 'createAcknowledgedAt', 'firstObservedAt'])) return false;
  const { publication, timing } = link.console;
  const times = [Date.parse(timing.startedAt), record.createIssuedAt, record.createAcknowledgedAt,
    record.firstObservedAt, Date.parse(timing.readyAt)];
  return record.protocol === 1 && record.direction === 'target' && record.phase === 'published' &&
    record.digest === link.review && record.artifact === link.to[0] && record.commit === link.to[1] &&
    record.id === link.to[3] && record.acknowledgedId === record.id && record.creation === timing.creation &&
    times.every((n, i) => Number.isSafeInteger(n) && n > 0 && (!i || n >= times[i - 1])) &&
    typeof record.originalConfig === 'string' && record.sourceHash === publication.configuration.sha256 &&
    createHash('sha256').update(record.originalConfig).digest('hex') === record.sourceHash &&
    digest(record.desiredHash) && record.specHash === specification(record.artifact, publication);
}

async function retainConsoles(home, targets, removals, replaced, usage, observe) {
  if (!targets.size) return;
  const released = new Set();
  if (replaced.size && typeof usage?.containsContainer === 'function' && typeof usage.mountsConsole === 'function') {
    const { tsImport } = await import('tsx/esm/api');
    const { consoleSpecification } = await tsImport('../apps/omnitron/src/webapp/console-allocation.ts', import.meta.url);
    const { containerSpecHash } = await tsImport('../apps/omnitron/src/infrastructure/container-runtime.ts', import.meta.url);
    const specification = (artifact, p) => containerSpecHash(consoleSpecification(home,
      path.join(home, 'runtime/releases', artifact, 'packages/0/webapp/dist'), p.port, p.address));
    const seen = new Set(), duplicates = new Set();
    for (const record of targets.values()) {
      for (const key of [record.id, record.creation]) {
        if (seen.has(key)) duplicates.add(key);
        seen.add(key);
      }
    }
    const confirmed = (link, record) => published(link, record, specification) && !duplicates.has(record.id) &&
      !duplicates.has(record.creation) &&
      isDeepStrictEqual(removals.get(link.review), { digest: link.review, id: link.from[3], state: 'issued' });
    // Follow only the unique, already reviewed suffix. The removal journal
    // ends at 'issued'. It proves neither absence nor success by itself.
    for (const [prior, next] of replaced) {
      const old = targets.get(prior.review), newer = targets.get(next.review);
      if (!confirmed(prior, old) || !confirmed(next, newer) ||
          old.creation === newer.creation || old.id === newer.id || old.desiredHash !== newer.sourceHash ||
          !isDeepStrictEqual({ ...prior.console.publication.configuration, sha256: old.desiredHash },
            next.console.publication.configuration) ||
          prior.console.publication.port !== next.console.publication.port ||
          prior.console.publication.address !== next.console.publication.address ||
          (!released.size && (usage.containsContainer(newer.id) !== true ||
            usage.mountsConsole(newer.id, newer.artifact) !== true)) ||
          usage.containsContainer(old.id) !== false) break;
      released.add(prior.review);
    }
  }
  for (const prior of replaced.keys()) {
    // Even a missing allocation or one naming the wrong artifact retains the
    // expected target of the accepted parent until the evidence is coherent.
    if (prior.to[3] && !released.has(prior.review)) observe(prior.to[0], 'runtime/local-updates');
  }
  for (const [review, record] of targets) {
    // Discard one field from the private copy only. Observe even hashes inside
    // stored configuration text. Explicit current/previous pins always win.
    if (released.has(review)) delete record.artifact;
    observe(record, 'runtime/local-updates');
  }
}

async function journals(home, pin, observe, signal, selection, usage) {
  const history = new Map();
  const targets = new Map(), removals = new Map();
  let head, ownerId;
  const requiredRecords = new Set(['runtime/bin/omnitron', 'runtime/supervision.json',
    'runtime/local-updates/current.json', 'runtime/local-updates/prepared.json',
    'execution/active-backend.json', 'execution/supervisor-state.json', 'execution/managed-owner.json']);
  // Include old transition, rollback, allocation and reservation records,
  // even when their writers predate the current local-update schema.
  const directories = ['runtime', 'runtime/bin', 'runtime/policy', 'runtime/supervision-plan',
    'runtime/local-updates', 'execution', 'execution/owner-reconciliations'];
  const stamps = new Map();
  for (const relative of directories) {
    const directory = path.join(home, relative);
    stamps.set(directory, await boundary(directory, true));
    for (const name of await fs.readdir(directory)) {
      signal?.throwIfAborted();
      const key = relative + '/' + name;
      if (directories.includes(key) || key === 'runtime/releases' || key === 'runtime/.runtime-workspaces' ||
          key === 'execution/topology' ||
          /^(state|recovery)\.db(?:-(?:wal|shm|journal))?$/.test(name) || name.endsWith('.lock') ||
          relative === 'execution' && /\.(log|sock|pid)$/.test(name)) continue;
      const json = name.endsWith('.json');
      required(json || name.endsWith('.unit') || key === 'runtime/bin/omnitron', 'unexpected journal entry ' + key);
      const file = path.join(directory, name);
      await boundary(file);
      const text = await fs.readFile(file, 'utf8');
      const updates = relative === 'runtime/local-updates';
      const record = json ? decode(text, updates) : text;
      required(json ? record && typeof record === 'object' : text.trim(), 'empty ' + key);
      requiredRecords.delete(key);
      if (key === 'execution/controller.json' && record.protocol === 1 && record.owner?.id === record.grant?.ownerId &&
          Number.isSafeInteger(record.grant?.epoch) && record.grant.epoch > 0 && record.grant.controllerId) ownerId = record.owner.id;
      if (key === 'execution/active-backend.json') pin(record.artifact?.runtimeHash, 'active backend');
      if (key === 'execution/supervisor-state.json')
        required(record.state === 'ready' && !record.persistenceError, 'supervisor not ready');
      if (key === 'runtime/supervision.json') {
        required(record.protocol === 1 && record.scope === 'user' && record.instanceHome === home &&
          record.directory === path.join(home, 'execution'), 'not a local user installation');
        for (const role of ['owner', 'backend']) pin(record[role]?.artifact, role);
      }
      if (key === 'runtime/local-updates/current.json' || key === 'runtime/local-updates/prepared.json') {
        const { plan, phase } = record;
        required(record.protocol === 1 && plan?.protocol === 1 && plan.instance === home && plan.before?.scope === 'user' &&
          record.digest === createHash('sha256').update(JSON.stringify(plan)).digest('hex') &&
          (name === 'prepared.json' || RUNTIME_UPDATE_TERMINAL_PHASES.includes(phase)), 'invalid or pending local update');
        pin(plan.target?.artifact, name);
        for (const role of ['owner', 'backend', 'guardian', 'console']) {
          if (role !== 'console' || plan.before.console !== null) pin(plan.before[role], name);
        }
      }
      if (key === 'runtime/local-updates/current.json') head = handoff(record, name, home);
      if (updates && /^[a-f0-9]{64}-console-target\.json$/.test(name)) {
        targets.set(name.slice(0, 64), record);
        continue;
      }
      if (updates && /^[a-f0-9]{64}-console-/.test(name)) {
        const review = name.slice(0, 64);
        // A reverse allocation, extra retirement or unrecognised sibling
        // cannot serve as an unambiguous forward handoff.
        removals.set(review, !removals.has(review) && digest(record.id) &&
          name === review + '-console-retire-' + record.id + '.json' ? record : null);
      }
      if (updates && /^[a-f0-9]{64}\.json$/.test(name)) {
        const link = handoff(record, name, home);
        const revision = record.plan?.before?.revision;
        const other = history.get(revision);
        if (history.has(revision)) {
          if (other) observe([other.from, other.to], relative);
          history.set(revision, null);
        } else {
          history.set(revision, link);
          if (link) {
            // Only the role references above are conditional. Preserve all
            // other pins (including paths) in this private in-memory copy.
            const { plan, acceptance } = record;
            for (const role of ['owner', 'guardian', 'backend']) {
              delete plan.before[role];
              delete acceptance[role];
            }
            delete plan.before.console;
            delete plan.target.artifact;
            delete acceptance.console.artifact;
          }
        }
      }
      observe(record, relative);
    }
  }
  required(!requiredRecords.size, 'missing ' + [...requiredRecords].join(', '));
  const replaced = retainHistory(history, head?.to[2] === ownerId ? head : undefined, selection, observe);
  await retainConsoles(home, targets, removals, replaced, usage, observe);
  await boundary(path.join(home, 'data'), true);
  let recovery;
  for (const name of ['execution/state.db', 'execution/recovery.db', 'data/daemon-state.db']) {
    await readState(path.join(home, name), (key, value) => {
      if (name === 'execution/recovery.db' && key === 'backend.recovery') recovery = value;
      observe([key, value], name);
    });
  }
  required(recovery?.status === 'ready', 'backend recovery unavailable');
  pin(recovery.record?.runtimeHash, 'recovery');
  return stamps;
}

async function candidate(root, row) {
  const { artifact, stat } = row, directory = path.join(root, artifact);
  const manifest = await readRuntimeManifest(directory);
  required(manifest.sha256 === artifact && manifest.platform === process.platform && manifest.arch === process.arch &&
    Number.isSafeInteger(manifest.packages) && manifest.packages > 0, 'invalid installed manifest');
  required((await boundary(path.join(directory, 'node'), false, 0o022n)).mode & 0o100n, 'missing executable');
  let revision;
  for (const segment of ['dist', 'webapp/dist']) {
    const file = path.join(directory, 'packages/0', segment, 'BUILD.json');
    await boundary(file, false, 0o022n);
    const stamp = parseBuildStamp(decode(await fs.readFile(file, 'utf8')));
    required(stamp && !stamp.dirty && stamp.commit.length === 40 && (!revision || stamp.commit === revision),
      'unverified source revision');
    revision = stamp.commit;
  }
  const after = await boundary(directory, true, 0o022n);
  required(after.dev === stat.dev && after.ino === stat.ino && after.ctimeNs === stat.ctimeNs, 'release changed');
  return { artifact, revision, device: String(stat.dev), inode: String(stat.ino) };
}

/** Selection only. Apply must recheck under the update, installation and reader
 * locks and verify the seal before retiring the exact reviewed filesystem object. */
export async function runtimeRetention(instance, { inspectUsage, installation, now = Date.now(), signal } = {}) {
  signal?.throwIfAborted();
  required(typeof inspectUsage === 'function' && Number.isSafeInteger(now), 'usage inspection required');
  await boundary(instance, true, 0o022n);
  const root = path.join(instance, 'runtime/releases');
  const base = await boundary(root, true);
  const releases = new Map();
  for (const artifact of (await fs.readdir(root)).sort()) {
    signal?.throwIfAborted();
    required(digest(artifact), 'unknown or pending installation');
    const stat = await boundary(path.join(root, artifact), true, 0o022n);
    required(stat.dev === base.dev, 'mounted release');
    const time = Math.max(Number(stat.birthtimeMs), Number(stat.ctimeMs), Number(stat.mtimeMs));
    releases.set(artifact, { artifact, stat, time, reasons: new Set() });
  }
  const pin = (artifact, reason) => {
    required(releases.has(artifact), 'missing release for ' + reason);
    releases.get(artifact).reasons.add(reason);
  };
  const observe = (value, reason) => {
    for (const [hash] of JSON.stringify(value).matchAll(/[a-f0-9]{64}/gi))
      releases.get(hash.toLowerCase())?.reasons.add(reason);
  };
  const before = await registry(instance, installation, pin, observe);
  const usage = await inspectUsage(root);
  const used = Array.isArray(usage) ? usage : usage?.artifacts;
  required(Array.isArray(used), 'incomplete usage inspection');
  for (const artifact of used) pin(artifact, 'in use');
  const stamps = await journals(instance, pin, observe, signal, before.selection, usage);
  const rows = [...releases.values()].sort((a, b) => b.time - a.time);
  const result = { selection: before.selection, protected: [], candidates: [] };
  for (const [index, row] of rows.entries()) {
    signal?.throwIfAborted();
    if (index < policy.keepNewest) row.reasons.add('newest');
    if (row.time >= now - minimumAge) row.reasons.add('recent');
    if (row.reasons.size) result.protected.push({ artifact: row.artifact, reasons: [...row.reasons].sort() });
    else result.candidates.push(await candidate(root, row));
  }
  required(isDeepStrictEqual(before, await registry(instance, installation, pin, observe)) &&
    result.candidates.every(row => !releases.get(row.artifact).reasons.size), 'installation changed during review');
  // Journal writers publish by atomic rename. Refuse a partial snapshot.
  stamps.set(root, base);
  for (const [directory, original] of stamps) {
    const after = await boundary(directory, true);
    required(after.dev === original.dev && after.ino === original.ino && after.ctimeNs === original.ctimeNs,
      'journal directory changed during review');
  }
  signal?.throwIfAborted();
  return result;
}
