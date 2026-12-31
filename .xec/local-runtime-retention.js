import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseBuildStamp } from '../apps/omnitron/src/shared/build-stamp.ts';
import { readRuntimeManifest } from '../apps/omnitron/src/shared/runtime-artifact.ts';
import { RUNTIME_UPDATE_TERMINAL_PHASES } from '../apps/omnitron/src/shared/dto/runtime-update.ts';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const week = 7 * 24 * 60 * 60 * 1000;
const required = (ok, reason) => { if (!ok) throw Error('Cannot prove runtime retention: ' + reason); };
function decode(text) {
  // Do not include fragments of private state in a SyntaxError.
  try { return JSON.parse(text); } catch { throw Error('Invalid runtime retention record'); }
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

async function journals(home, pin, observe, signal) {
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
      const record = json ? decode(text) : text;
      required(json ? record && typeof record === 'object' : text.trim(), 'empty ' + key);
      requiredRecords.delete(key);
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
      observe(record, relative);
    }
  }
  required(!requiredRecords.size, 'missing ' + [...requiredRecords].join(', '));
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
  const used = await inspectUsage(root);
  required(Array.isArray(used), 'incomplete usage inspection');
  for (const artifact of used) pin(artifact, 'in use');
  const stamps = await journals(instance, pin, observe, signal);
  const rows = [...releases.values()].sort((a, b) => b.time - a.time);
  const result = { selection: before.selection, protected: [], candidates: [] };
  for (const [index, row] of rows.entries()) {
    signal?.throwIfAborted();
    if (index < 5) row.reasons.add('newest');
    if (row.time >= now - week) row.reasons.add('recent');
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
