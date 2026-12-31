// Byte-preserving SDK selection recovery. This is deliberately separate from
// source/build qualification: a restored legacy checkpoint gains no new proof.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import childProcess from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Worker } from 'node:worker_threads';
import { pLimit } from '@omnitron-dev/common';
import { measureEntry } from './sdk-measure.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const inside = (root, file) => file === root || file.startsWith(root + path.sep);
const state = root => path.join(root, '.omnitron/dev-sdk/transition.json');
const absent = error => { if (error.code === 'ENOENT') return null; throw error; };
const stat = file => fs.lstat(file, { bigint: true }).catch(absent);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const TREE_CONCURRENCY = 4;
const FILE_CONCURRENCY = 16;
const measureFile = pLimit(FILE_CONCURRENCY);
const measureTree = pLimit(TREE_CONCURRENCY);

// No shell, PATH lookup, inherited development hooks or caller-selected device.
function volumeCommand(file, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile(file, args, {
      cwd: '/', env: { LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024,
    }, (error, output, stderr) => {
      if (error || stderr) reject(Error('Cannot inspect the SDK directory volume'));
      else resolve(output);
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(input);
  });
}

async function apfsVolume(directory, dev) {
  const name = (await volumeCommand('/usr/bin/stat', ['-f', '%Sd', directory])).trim();
  // Virtual filesystems without a local disk keep the strict device binding.
  if (name === '???') return null;
  if (!/^disk\d+(?:s\d+)*$/.test(name)) throw Error('Invalid SDK volume device name');
  const node = '/dev/' + name;
  const device = await stat(node);
  if (!device?.isBlockDevice() || device.rdev !== dev) throw Error('SDK volume device changed');
  const plist = await volumeCommand('/usr/sbin/diskutil', ['info', '-plist', node]);
  const info = JSON.parse(await volumeCommand('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], plist));
  if (info?.DeviceIdentifier !== name || info.DeviceNode !== node ||
      typeof info.MountPoint !== 'string' || !path.isAbsolute(info.MountPoint))
    throw Error('SDK volume does not match the mounted device');
  if (info.FilesystemType !== 'apfs' || !Object.hasOwn(info, 'VolumeUUID')) return null;
  if (typeof info.VolumeUUID !== 'string' ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(info.VolumeUUID) ||
      !/[1-9a-f]/i.test(info.VolumeUUID)) throw Error('Invalid SDK volume UUID');
  return { node, device, volumeUUID: info.VolumeUUID.toUpperCase() };
}

// The block-device number can change when macOS reattaches the same APFS
// volume. Bind new receipts to the filesystem UUID even if the number did
// not change. Old receipts can only prove their original device and inode.
// Share probes per device within one inventory or verification pass only.
function directoryIdentities() {
  const volumes = new Map();
  return async (directory, recorded = undefined) => {
    const before = await stat(directory);
    if (!before?.isDirectory() || !path.isAbsolute(directory)) throw Error('Missing SDK directory: ' + directory);
    const inode = String(before.ino);
    const legacy = { device: String(before.dev), inode };
    if (os.platform() !== 'darwin' || (recorded && !Object.hasOwn(recorded, 'volumeUUID'))) return legacy;
    if (!volumes.has(before.dev)) volumes.set(before.dev, apfsVolume(directory, before.dev));
    const volume = await volumes.get(before.dev);
    const current = volume && await stat(volume.node);
    const after = await stat(directory);
    if (!after?.isDirectory() || after.dev !== before.dev || after.ino !== before.ino ||
        (volume && (!current?.isBlockDevice() || current.rdev !== before.dev ||
          current.ino !== volume.device.ino || current.ctimeNs !== volume.device.ctimeNs)))
      throw Error('SDK directory volume changed during inspection');
    return volume ? { volumeUUID: volume.volumeUUID, inode } : legacy;
  };
}

// Drain every admitted operation before reporting a failure. The caller may
// remove its private staging directory only after all writers have finished.
async function settledMap(items, concurrency, operation) {
  const limit = pLimit(concurrency);
  const results = await Promise.allSettled(items.map((item, index) => limit(operation, item, index)));
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results.map(result => result.value);
}
export const developmentCacheDirectory = override => path.resolve(override ??
  path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'omnitron', 'development'));
export const sdkTransitionSettled = phase => ['committed', 'restored', 'superseded'].includes(phase);

export async function sdkDirectory(directory) {
  let prefix = path.parse(directory).root;
  for (const component of path.relative(prefix, directory).split(path.sep)) {
    prefix = path.join(prefix, component);
    let entry = await stat(prefix);
    if (!entry) { await fs.mkdir(prefix, { mode: 0o700 }); entry = await stat(prefix); }
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw Error('SDK directory prefix is not physical: ' + prefix);
  }
}
async function owned(file, directory, privateMode = true) {
  const info = await stat(file);
  if (!info || info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()) ||
      typeof process.getuid === 'function' && (info.uid !== BigInt(process.getuid()) ||
        (Number(info.mode) & (privateMode ? 0o077 : 0o022)))) throw Error('SDK transition requires an owned, protected path: ' + file);
  if (await fs.realpath(file) !== file) throw Error('SDK transition path has a symbolic-link prefix: ' + file);
}
const copy = (from, to, filter) => fs.cp(from, to, { recursive: true, force: false, errorOnExist: true, filter,
  verbatimSymlinks: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE });
async function sync(file) {
  const fd = await fs.open(file, 'r');
  try { await fd.sync(); } finally { await fd.close(); }
}
async function atomicBytes(file, bytes) {
  const temporary = file + '.' + randomUUID();
  const fd = await fs.open(temporary, 'wx', 0o600);
  try { await fd.writeFile(bytes); await fd.sync(); }
  finally { await fd.close(); }
  await fs.rename(temporary, file);
  await sync(path.dirname(file));
}
const atomic = (file, value) => atomicBytes(file, JSON.stringify(value) + '\n');
async function physical(directory) {
  if (await fs.realpath(directory) !== directory || !(await fs.lstat(directory)).isDirectory())
    throw Error('SDK transition requires a physical directory: ' + directory);
}
// Pay worker startup only for nontrivial trees, including retained copies
// whose original directory names have been replaced by numeric indices.
async function needsWorker(file, signal, checkBin = false) {
  let count = 0;
  for await (const entry of await fs.opendir(file)) {
    signal?.throwIfAborted();
    if (++count >= 8 || entry.isDirectory() && entry.name !== '.bin') return true;
    if (checkBin && entry.isDirectory() && await needsWorker(path.join(file, entry.name), signal)) return true;
  }
  return false;
}

const measureWorker = new URL('./sdk-measure.js', import.meta.url);
async function measure(file, signal) {
  signal?.throwIfAborted();
  const before = await stat(file);
  if (!before?.isDirectory() || !await needsWorker(file, signal))
    return measureFile(() => measureEntry(file, before, signal));
  return measureTree(async () => {
    signal?.throwIfAborted();
    const shared = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const abort = () => Atomics.store(shared, 0, 1);
    const worker = new Worker(measureWorker, {
      workerData: { kind: 'sdk-measure', file, shared, before }, execArgv: [],
    });
    let result, failure;
    const exited = new Promise(resolve => {
      worker.once('message', value => { result = value; });
      worker.once('error', error => { failure = error; });
      worker.once('exit', resolve);
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
      // A result or error can arrive before the worker has dropped all
      // handles. Keep the concurrency slot until it has actually exited.
      const code = await exited;
      signal?.throwIfAborted();
      if (failure) throw failure;
      if (code !== 0 || !result) throw Error('SDK measurement stopped without a result: ' + file);
      return result;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  });
}
async function space(directory, bytes) {
  const available = await fs.statfs(directory);
  if (available.bavail * available.bsize < bytes + 64 * 1024 ** 2)
    throw Error('Insufficient free space for SDK transition in ' + directory);
}
async function rootIdentity(root, identify) {
  await physical(root.path);
  const current = await identify(root.path, root.identity);
  if (same(current, root.identity)) return 'match';
  if (root.identity?.device && current.device !== root.identity.device && current.inode === root.identity.inode)
    return 'device-changed-without-uuid';
  return 'changed';
}
async function verifyRoots(proof, identify = directoryIdentities()) {
  for (const root of proof.roots) {
    const state = await rootIdentity(root, identify);
    if (state === 'match') continue;
    if (state === 'device-changed-without-uuid')
      throw Error('SDK workspace device changed without a recorded volume UUID. The old receipt cannot identify the volume: ' + root.path);
    throw Error('SDK workspace directory was replaced: ' + root.path);
  }
}
async function verifyLocations(proof) {
  const identify = directoryIdentities();
  await verifyRoots(proof, identify);
  for (const entry of proof.entries) {
    const parent = path.dirname(entry.path); await physical(parent);
    if (!same(await identify(parent, entry.parent), entry.parent)) throw Error('SDK destination parent was replaced: ' + parent);
  }
}
async function verifyGuards(proof, signal) {
  await verifyLocations(proof);
  await settledMap(proof.guards, FILE_CONCURRENCY, async item => {
    if (!same(await measure(item.path, signal), item.before)) throw Error('SDK inputs changed outside the transition: ' + item.path);
  });
}
async function measurements(proof, signal) {
  return settledMap(proof.entries, TREE_CONCURRENCY, async item => {
    await physical(path.dirname(item.path)); return measure(item.path, signal);
  });
}
async function load(root) {
  if (!await stat(state(root))) return null;
  await owned(path.dirname(state(root)), true, false); await owned(state(root), false);
  const raw = await fs.readFile(state(root), 'utf8').catch(absent);
  if (raw === null) return null;
  const journal = JSON.parse(raw);
  if (journal.schema !== 1 || journal.root !== root || !/^[a-f0-9-]{36}$/.test(journal.id) ||
      !path.isAbsolute(journal.cache) || journal.snapshot !== path.join(journal.cache, 'sdk-transitions', journal.id) ||
      !['prepared', 'mutating', 'recoverable', 'committed', 'restoring', 'restored', 'superseded'].includes(journal.phase))
    throw Error('Invalid SDK transition receipt');
  return { journal, proof: await readProof(journal), raw };
}
async function readProof(journal) {
  const { root } = journal;
  await owned(path.dirname(journal.snapshot), true); await owned(journal.snapshot, true);
  const file = path.join(journal.snapshot, journal.bound ? 'bound.json' : 'proof.json');
  await owned(file, false);
  const bytes = await fs.readFile(file);
  if (hash(bytes) !== journal.proof) throw Error('SDK transition proof changed');
  const proof = JSON.parse(bytes);
  if (proof.schema !== 1 || proof.root !== root || proof.id !== journal.id || proof.source !== journal.source ||
      !same(proof.roots?.map(item => item.path), [root, journal.source]) ||
      !Array.isArray(proof.entries) || !Array.isArray(proof.guards) ||
      proof.entries.some(item => ![root, proof.source].some(base => inside(base, item.path)) ||
        item.path === root || item.path === proof.source || item.path.split(path.sep).includes('.git')))
    throw Error('SDK transition paths do not belong to the selected workspaces');
  return proof;
}

export async function sdkTransitionStatus(root, verify = false, includeDigest = false) {
  const selected = await load(root);
  if (selected && verify) await verifyGuards(selected.proof);
  if (selected?.journal.phase === 'superseded') await sdkAdoptionTransition(root);
  return transitionSummary(selected, includeDigest);
}

// Inspect the previous root independently. Never project a new APFS identity
// onto the old receipt, or imply that its retained files have been verified.
export async function describeSdkTransition(root) {
  const selected = await load(root);
  if (selected?.journal.phase !== 'committed') throw Error('No committed SDK transition');
  const identity = await rootIdentity(selected.proof.roots[1], directoryIdentities()).catch(() => 'unavailable');
  return { transition: transitionSummary(selected), previous: { identity } };
}

function transitionSummary(selected, includeDigest = false) {
  return selected && { id: selected.journal.id, phase: selected.journal.phase, source: selected.proof.source,
    ...(includeDigest && { receiptSha256: hash(selected.raw) }),
    ...(selected.journal.launch && { launch: selected.journal.launch, review: selected.proof.preparation?.intent }),
    ...(selected.journal.phase === 'superseded' && { adoption: { review: selected.journal.adoption.review,
      launch: 'unconfirmed', history: selected.journal.adoption.history } }) };
}

// Committing dependency bytes does not mean it is safe to replace them again.
// Keep this fence in the transition itself, independent of the mutable reply
// log and of whether the next process can discover an owner socket.
export async function fenceSdkLaunch(root, id, start, review) {
  const selected = await load(root);
  if (selected?.journal.phase !== 'committed' || selected.journal.id !== id || selected.journal.launch ||
      selected.journal.launchStop || !/^[a-f0-9]{64}$/.test(review ?? '') || selected.proof.preparation?.intent !== review)
    throw Error('Cannot fence an inactive or already launched SDK transition');
  const { target, stop, scope, applications, digest } = start;
  selected.journal.launch = { target, stop, scope, applications, digest };
  await atomic(state(root), selected.journal);
}

// Only the original start RPC can supply these identities. Neither polling
// the owner nor editing the independent attempt log can reconstruct its reply.
export async function acknowledgeSdkLaunch(root, id, review, generations) {
  const selected = await load(root);
  const launch = selected?.journal.launch;
  if (!launch || launch.generations || launch.stopIntent || selected.journal.id !== id ||
      selected.journal.phase !== 'committed' || selected.proof.preparation?.intent !== review ||
      !Array.isArray(generations) || generations.length !== launch.applications.length ||
      launch.applications.some(([key, [, prior]]) => !generations.some(([name, generation]) =>
        name === key && typeof generation === 'string' && generation && generation !== prior)))
    throw Error('Cannot acknowledge these SDK generations for the retained launch');
  launch.generations = generations;
  await atomic(state(root), selected.journal);
}

// The timestamp of a stack poll can advance while the owner serves the same
// cached probe. Keep only a continuous failure of the same generation and
// probe. Missing evidence, recovery or a backwards clock breaks the chain.
export function trackSdkFailures(generations, launchedAt) {
  let previous = new Map();
  return info => {
    const current = new Map(), observed = Date.parse(info.health?.observedAt);
    if (info.infrastructure?.ready && info.health?.status === 'unhealthy' && observed >= launchedAt) {
      for (const app of info.health.apps) {
        if (app.node !== 'local' || app.status !== 'unhealthy' || !app.checks.some(check => check.status === 'fail')) continue;
        const row = info.apps.find(candidate => candidate.name === app.name);
        if (!row?.generation || generations.get(row.handleKey) !== row.generation) continue;
        for (const { probe, measuredAt } of app.failedProbes ?? []) {
          if (typeof probe !== 'string' || !probe || !Number.isSafeInteger(measuredAt) ||
              measuredAt < launchedAt || measuredAt > observed) continue;
          const key = JSON.stringify([row.handleKey, row.generation, probe]);
          const prior = previous.get(key);
          if (current.has(key)) throw Error('Duplicate SDK probe identity');
          current.set(key, { measuredAt, confirmed: !!prior && (measuredAt > prior.measuredAt ||
            measuredAt === prior.measuredAt && prior.confirmed) });
        }
      }
    }
    previous = current;
    return [...current.values()].some(sample => sample.confirmed);
  };
}

export function reviewedSdkStop(target, review, launch) {
  const local = review.targets?.[0], runtime = local?.runtime;
  if (target.keepInfrastructure !== true || review.project !== target.project || review.stack !== target.stack ||
      review.keepInfrastructure !== true || review.targets?.length !== 1 || local.node !== 'local' || local.reason ||
      !/^[a-f0-9]{64}$/.test(review.digest ?? '') || runtime?.phase !== 'running' ||
      runtime.project !== launch.scope.project || runtime.stack !== launch.scope.stack ||
      !Array.isArray(local.applications) || local.applications.length !== launch.generations.size ||
      new Set(local.applications).size !== launch.generations.size ||
      local.applications.some(key => !launch.generations.get(key)))
    throw Error('Application-only stop review differs from the launched SDK consumers');
  return { target, digest: review.digest, generations: [...launch.generations] };
}

// The stop may have succeeded even when its RPC reply is lost. A previous
// copy of the start log must never be able to confirm those generations.
export async function fenceSdkStop(root, id, review, stopIntent) {
  const selected = await load(root);
  const launch = selected?.journal.launch;
  if (!launch || launch.stopIntent || selected.journal.id !== id || selected.journal.phase !== 'committed' ||
      selected.proof.preparation?.intent !== review || stopIntent.target.project !== launch.target.project ||
      stopIntent.target.stack !== launch.target.stack || stopIntent.target.keepInfrastructure !== true ||
      !/^[a-f0-9]{64}$/.test(stopIntent.digest ?? '') || !launch.generations ||
      !isDeepStrictEqual(stopIntent.generations, launch.generations))
    throw Error('The SDK stop intent does not match the current launch or was already issued');
  launch.stopIntent = stopIntent;
  await atomic(state(root), selected.journal);
}

// Caller holds the consumer lock and obtained a fresh completed stop from the
// execution owner. Never release on an offline app list or the pre-start stop.
export async function releaseSdkLaunch(root, id, launch, stopped) {
  const selected = await load(root);
  const { journal } = selected ?? {};
  if (journal?.phase !== 'committed' || journal.id !== id || !journal.launch || !isDeepStrictEqual(journal.launch, launch) ||
      !stopped?.stop || stopped.stop === launch.stop || stopped.stack !== launch.target.stack ||
      !isDeepStrictEqual(stopped.scope, launch.scope) || stopped.applications.size !== launch.applications.length ||
      launch.applications.some(([key, [name]]) => stopped.applications.get(key)?.[0] !== name))
    throw Error('A new confirmed stop of the same SDK consumers is required');
  journal.launchStop = stopped.stop;
  delete journal.launch;
  await atomic(state(root), journal);
}

function requireReleasedLaunch(selected) {
  if (selected?.journal.launch) throw Error('A new confirmed owner stop is required before changing SDK dependencies');
}

async function attemptsBytes(root) {
  const file = path.join(path.dirname(state(root)), 'start-attempts.json');
  if (!await stat(file)) return null;
  await owned(file, false);
  return fs.readFile(file, 'utf8');
}

/** Current-state admission never relies on or changes the former rollback guards. */
export async function sdkAdoptionTransition(root) {
  const selected = await load(root);
  if (!selected || !['recoverable', 'superseded'].includes(selected.journal.phase))
    throw Error('Only a recoverable SDK selection can be superseded; an interrupted writer or restoration must be resolved first');
  await verifyRoots(selected.proof);
  const { journal } = selected;
  let original = selected.raw;
  if (journal.phase === 'superseded') {
    const admission = journal.adoption;
    const history = path.join(path.dirname(state(root)), 'history', journal.id + '-' + admission?.review + '.json');
    if (admission?.protocol !== 1 || admission.history !== history || !/^[a-f0-9]{64}$/.test(admission.review) ||
        hash(JSON.stringify(admission.evidence)) !== admission.review || admission.launch !== 'unconfirmed' ||
        admission.evidence.protocol !== 1 || admission.evidence.root !== root || admission.evidence.source !== journal.source ||
        admission.evidence.transition?.id !== journal.id || admission.evidence.transition.source !== journal.source ||
        admission.evidence.transition.proofSha256 !== journal.proof) throw Error('Invalid SDK current-state admission');
    await owned(path.dirname(history), true);
    await owned(history, false);
    const bytes = await fs.readFile(history, 'utf8');
    if (hash(bytes) !== admission.historySha256) throw Error('Archived SDK transition history changed');
    const record = JSON.parse(bytes);
    original = record.journal;
    if (record.schema !== 1 || typeof original !== 'string' || (record.attempts !== null && typeof record.attempts !== 'string') ||
        hash(original) !== admission.evidence.transition.journalSha256 ||
        (record.attempts === null ? null : hash(record.attempts)) !== admission.evidence.startAttemptsSha256)
      throw Error('Archived SDK transition evidence changed');
    const prior = JSON.parse(original);
    if (prior.id !== journal.id || prior.root !== root || prior.source !== journal.source || prior.proof !== journal.proof || prior.phase !== 'recoverable')
      throw Error('Archived SDK transition belongs to another selection');
  }
  return { transition: { id: journal.id, source: journal.source, journalSha256: hash(original), proofSha256: journal.proof },
    startAttemptsSha256: await attemptsBytes(root).then(bytes => bytes === null ? null : hash(bytes)),
    ...(journal.phase === 'superseded' && { adoption: journal.adoption }) };
}

/** Caller holds both workspace locks, verifies the current graph and proves stopped consumers. */
export async function supersedeSdkTransition(root, evidence, review, revalidate) {
  if (!/^[a-f0-9]{64}$/.test(review) || hash(JSON.stringify(evidence)) !== review || evidence?.protocol !== 1 || evidence.root !== root)
    throw Error('Current SDK state requires its exact reviewed digest');
  if (typeof revalidate !== 'function') throw Error('Current SDK admission requires independent revalidation');
  const observed = await sdkAdoptionTransition(root);
  if (!same(observed.transition, evidence.transition) || observed.startAttemptsSha256 !== evidence.startAttemptsSha256)
    throw Error('SDK transition or launch attempts changed before current-state admission');
  if (observed.adoption) {
    if (observed.adoption.review !== review) throw Error('This SDK selection already has another current-state admission');
    return observed.adoption;
  }
  const selected = await load(root);
  if (hash(selected.raw) !== evidence.transition.journalSha256) throw Error('SDK transition changed before archiving');
  const attempts = await attemptsBytes(root);
  if ((attempts === null ? null : hash(attempts)) !== evidence.startAttemptsSha256) throw Error('SDK launch attempts changed before archiving');
  const directory = path.join(path.dirname(state(root)), 'history');
  await sdkDirectory(directory); await owned(directory, true);
  const history = path.join(directory, selected.journal.id + '-' + review + '.json');
  const bytes = JSON.stringify({ schema: 1, journal: selected.raw, attempts }) + '\n';
  const temporary = history + '.' + randomUUID();
  try {
    const fd = await fs.open(temporary, 'wx', 0o600);
    try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
    try { await fs.link(temporary, history); await sync(directory); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await owned(history, false);
      if (await fs.readFile(history, 'utf8') !== bytes) throw Error('SDK history already contains different evidence');
    }
  } finally { await fs.rm(temporary, { force: true }); }
  await revalidate();
  if (await fs.readFile(state(root), 'utf8') !== selected.raw || await attemptsBytes(root) !== attempts)
    throw Error('SDK selection changed during archival; current files were preserved');
  const adoption = { protocol: 1, review, evidence, history, historySha256: hash(bytes), launch: 'unconfirmed' };
  await atomic(state(root), { ...selected.journal, phase: 'superseded', adoption });
  return adoption;
}

async function transitionCache(root, source) {
  const cache = developmentCacheDirectory(process.env.OMNITRON_DEV_CACHE);
  if ([root, source].some(base => inside(base, cache) || inside(cache, base))) throw Error('SDK transition cache must be separate from both workspaces');
  if (cache.startsWith('/Volumes/')) {
    const volume = path.join('/Volumes', cache.split('/')[2]);
    const mounted = await stat(volume);
    if (!mounted || mounted.dev === (await stat('/Volumes')).dev) throw Error('SDK transition development volume is not mounted');
  }
  return cache;
}
const outerPaths = paths => [...new Set(paths)].filter(file => !paths.some(parent => parent !== file && inside(parent, file)));
async function predecessor(root, stopped, serving = undefined) {
  const prior = await load(root);
  // A detached development snapshot may retain the launch fence itself as
  // predecessor. It never releases it to an offline recovery command.
  if (serving) {
    // This authority only permits a detached copy. Claiming it still requires
    // the later owner stop, including a fresh check under both workspace locks.
    const launch = prior?.journal.launch;
    if (prior?.journal.phase !== 'committed' || prior.journal.id !== serving.id ||
        !launch?.generations || launch.stopIntent || !isDeepStrictEqual(launch, serving.launch))
      throw Error('The serving SDK launch changed during preparation');
  } else if (stopped) {
    const launch = prior?.journal.launch;
    if (prior?.journal.phase !== 'committed' || prior.journal.id !== stopped.id ||
        !launch?.generations || launch.stopIntent || !stopped.stop || stopped.stop === launch.stop ||
        stopped.stack !== launch.target.stack || !same(stopped.scope, launch.scope) ||
        !same(stopped.generations, launch.generations))
      throw Error('The confirmed SDK stop no longer matches the previous launch');
  } else requireReleasedLaunch(prior);
  if (prior && !sdkTransitionSettled(prior.journal.phase)) throw Error('SDK transition is unfinished; run sdk recover before another selection');
  if (prior?.journal.phase === 'superseded') await sdkAdoptionTransition(root);
  return prior;
}
const receiptDigest = prior => prior === null ? null : hash(prior.raw);

// Keep the clone-capable fast path for single entries and small, flat trees.
// One large dependency tree would otherwise occupy a single serial fs.cp lane.
async function retainCopy(from, to, pool) {
  const { signal, completed } = pool;
  const initial = await fs.lstat(from);
  signal?.throwIfAborted();
  if (!initial.isDirectory() || !await needsWorker(from, signal, true)) {
    let bytes = 0, files = 0, links = 0;
    await copy(from, to, signal || completed ? async file => {
      signal?.throwIfAborted();
      if (completed) {
        const info = file === from ? initial : await fs.lstat(file);
        if (info.isFile()) { bytes += info.size; files++; }
        if (info.isSymbolicLink()) links++;
      }
      return true;
    } : undefined);
    signal?.throwIfAborted();
    completed?.(bytes, files, links);
    return;
  }

  // Reserve one lane for the walker. Siblings borrow idle lanes and return
  // them on completion, even in a single deep .pnpm subtree. Never queue a
  // promise per file. Four concurrent roots share at most 16 active lanes.
  let failure;
  const failed = error => { failure ??= { error }; };
  const check = () => {
    signal?.throwIfAborted();
    if (failure) throw failure.error;
  };
  async function visit(source, destination, info) {
    check();
    info ??= await fs.lstat(source);
    check();
    if (info.isSymbolicLink()) {
      const target = await fs.readlink(source);
      check();
      await fs.symlink(target, destination);
      await fs.lutimes(destination, info.atime, info.mtime);
      completed?.(0, 0, 1);
      return;
    }
    if (info.isDirectory()) {
      await fs.mkdir(destination, { mode: 0o700 });
      const pending = new Set();
      try {
        for await (const { name } of await fs.opendir(source, { bufferSize: 128 })) {
          check();
          const src = path.join(source, name), dst = path.join(destination, name);
          if (!pool.available) { await visit(src, dst); continue; }
          pool.available--;
          const task = visit(src, dst).catch(failed).finally(() => {
            pool.available++;
            pending.delete(task);
          });
          pending.add(task);
        }
      } catch (error) { failed(error); }
      // Cancellation and errors must drain all writers before staging cleanup.
      await Promise.all(pending);
      check();
    } else if (info.isFile()) {
      await fs.copyFile(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    } else throw Error('Unsupported SDK transition entry: ' + source);
    await fs.utimes(destination, info.atime, info.mtime);
    await fs.chmod(destination, info.mode & 0o7777);
    if (info.isFile()) completed?.(info.size, 1, 0);
  }
  await visit(from, to, initial);
  check();
}

// A cross-volume copy cannot share blocks. Use the last settled snapshot on the
// cache volume as the clone source for unchanged dependencies. Each snapshot
// still has its own inodes, links and complete, independently checked contents.
async function retainEntry(entry, destination, previous, pool) {
  const { signal } = pool;
  if (previous && path.basename(entry.path) === 'node_modules' && !entry.before.absent) {
    const index = previous.proof.entries.findIndex(item => item.path === entry.path && same(item.before, entry.before));
    if (index >= 0) {
      const cached = path.join(previous.journal.snapshot, String(index));
      if ((await stat(cached))?.isDirectory()) {
        await retainCopy(cached, destination, pool);
        if (same(await measure(destination, signal), entry.before)) return;
        // A previous tree may have changed independently of its inventory.
        // Only discard our uncommitted copy, then verify against the live source.
        await fs.rm(destination, { recursive: true });
        signal?.throwIfAborted();
      }
    }
  }
  if (!entry.before.absent) await retainCopy(entry.path, destination, pool);
  if (!same(await measure(destination, signal), entry.before)) throw Error('SDK before-image copy verification failed: ' + entry.path);
}
function requireConsumerOutputs(previous, entries) {
  const recorded = new Map(previous.proof.entries.map((entry, i) => [entry.path, previous.journal.owned?.[i]]));
  if (recorded.size !== entries.length || entries.some(entry => !same(recorded.get(entry.path), entry.before)))
    throw Error('The serving SDK installation differs from the confirmed outputs');
}

// A former device number is not evidence for the new rollback image. The
// consumer still has to match every original parent, guard and owned byte.
// Only a separate, identified checkout can supply the new recovery roots.
async function verifyRegistrySnapshot(previous, root, source, retired, roots, signal) {
  const prior = previous.proof;
  if (inside(prior.source, source) || inside(source, prior.source) ||
      prior.entries.some(entry => !inside(root, path.resolve(entry.path))))
    throw Error('Registry replacement requires an independent checkout and consumer-only outputs');
  if (!retired) return verifyLocations({ roots: [prior.roots[0]], entries: prior.entries });
  if (retired !== prior.source || !roots[1].identity.volumeUUID ||
      await rootIdentity(prior.roots[1], directoryIdentities()) !== 'device-changed-without-uuid')
    throw Error('Expected an independent APFS recovery checkout and a legacy proof volume');
  await verifyRuntimeRegistryInstallation(root, previous.journal.id, signal);
}

/**
 * @typedef {{ phase: 'inventory' | 'retain' | 'verify' | 'prepared', paths: number, bytes?: number,
 * copiedFiles?: number, copiedLinks?: number, copiedBytes?: number }} SdkSnapshotProgress
 */
/**
 * @param {{ root: string, source: string, paths: string[], guards: string[], detached?: boolean, intent?: string, signal?: AbortSignal, stopped?: object, serving?: object, retired?: string,
 * validate?: () => Promise<void>, progress?: (event: SdkSnapshotProgress) => void }} options
 */
export async function prepareSdkTransition({ root, source, paths, guards, progress, detached = false, intent, signal, stopped, serving, retired, validate }) {
  signal?.throwIfAborted();
  const previous = await predecessor(root, detached && intent && stopped, detached && intent && serving);
  const cache = await transitionCache(root, source);
  await sdkDirectory(cache); await owned(cache, true, false);
  await owned(path.dirname(state(root)), true, false);
  const id = randomUUID(), roots = [];
  const identify = directoryIdentities();
  for (const directory of [root, source]) {
    await physical(directory); roots.push({ path: directory, identity: await identify(directory) });
  }
  if (serving && (stopped || retired)) await verifyRegistrySnapshot(previous, root, source, retired, roots, signal);
  // Parents are never created by recovery. Reject unknown installation layouts
  // before any build or package-manager repair rather than guessing ownership.
  const unique = outerPaths(paths);
  progress?.({ phase: 'inventory', paths: unique.length });
  for (const file of unique)
    if (![root, source].some(base => inside(base, file)) || [root, source].includes(file) || file.split(path.sep).includes('.git'))
      throw Error('SDK transition path escapes its workspace: ' + file);
  const entries = await settledMap(unique, TREE_CONCURRENCY, async file => {
    const parent = path.dirname(file);
    await physical(parent);
    return { path: file, parent: await identify(parent), before: await measure(file, signal) };
  });
  if (serving) requireConsumerOutputs(previous, entries);
  const measuredGuards = await settledMap([...new Set(guards)], FILE_CONCURRENCY, async file =>
    ({ path: file, before: await measure(file, signal) }));
  const proof = { schema: 1, id, root, source, roots, entries, guards: measuredGuards,
    ...(detached && { preparation: { version: 1, intent, previous: receiptDigest(previous) } }) };
  const directory = path.join(cache, 'sdk-transitions');
  await sdkDirectory(directory); await owned(directory, true);
  const bytes = entries.reduce((total, entry) => total + entry.before.bytes, 0);
  await space(directory, bytes);
  const temporary = path.join(directory, id + '.preparing'), snapshot = path.join(directory, id);
  await fs.mkdir(temporary, { mode: 0o700 });
  try {
    progress?.({ phase: 'retain', paths: entries.length, bytes });
    // Logical copy work, including discarded cache candidates. Never add
    // counters, timestamps or progress messages to the durable proof.
    const copied = { copiedBytes: 0, copiedFiles: 0, copiedLinks: 0 };
    let reportAt = performance.now() + 2000;
    const completed = progress && ((size, files, links) => {
      if (signal?.aborted) return;
      copied.copiedBytes += size;
      copied.copiedFiles += files;
      copied.copiedLinks += links;
      const now = performance.now();
      if (now < reportAt) return;
      reportAt = now + 2000;
      progress({ phase: 'retain', paths: entries.length, bytes, ...copied });
    });
    const pool = { signal, completed, available: FILE_CONCURRENCY - TREE_CONCURRENCY };
    await settledMap(entries, TREE_CONCURRENCY, async (entry, index) => {
      signal?.throwIfAborted();
      // The proof checkout changes for every release. Only reuse verified
      // consumer paths, never a different checkout's dependency tree.
      const prior = previous?.journal.cache === cache && inside(root, entry.path) ? previous : null;
      await retainEntry(entry, path.join(temporary, String(index)), prior, pool);
    });
    signal?.throwIfAborted();
    progress?.({ phase: 'verify', paths: entries.length, bytes, ...copied });
    await verifyGuards(proof, signal);
    if (!same(await measurements(proof, signal), entries.map(entry => entry.before))) throw Error('SDK files changed while retaining the before-image');
    await validate?.();
    if (detached && receiptDigest(await predecessor(root, stopped, serving)) !== proof.preparation.previous)
      throw Error('SDK predecessor changed while retaining the before-image');
    signal?.throwIfAborted();
    await atomic(path.join(temporary, 'proof.json'), proof);
    const digest = hash(await fs.readFile(path.join(temporary, 'proof.json')));
    await fs.rename(temporary, snapshot); await sync(directory);
    const journal = { schema: 1, id, root, source, cache, snapshot, phase: 'prepared',
      proof: digest, restoration: {} };
    if (!detached) await atomic(state(root), journal);
    progress?.({ phase: 'prepared', paths: entries.length, bytes });
    return { journal, proof };
  } catch (error) { await fs.rm(temporary, { recursive: true, force: true }); throw error; }
}

async function preparedEvidence({ root, source, paths, guards, intent, stopped }, token) {
  const match = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.([a-f0-9]{64})$/.exec(token);
  if (!match) throw Error('Use the complete SDK preparation token from sdk prepare');
  const cache = await transitionCache(root, source);
  await owned(cache, true, false);
  const [, id, digest] = match, snapshot = path.join(cache, 'sdk-transitions', id);
  const journal = { schema: 1, id, root, source, cache, snapshot, phase: 'prepared', proof: digest, restoration: {} };
  const proof = await readProof(journal);
  if (await stat(path.join(snapshot, 'claimed'))) throw Error('SDK preparation has already been used');
  if (proof.preparation?.version !== 1 || !intent || proof.preparation.intent !== intent ||
      proof.preparation.previous !== receiptDigest(await predecessor(root, stopped)) ||
      !same(proof.entries.map(item => item.path).sort(), outerPaths(paths).sort()) ||
      !same(proof.guards.map(item => item.path).sort(), [...new Set(guards)].sort()))
    throw Error('SDK preparation no longer matches the selected revision, package inputs, paths or previous transition');
  await verifyGuards(proof);
  return { journal, proof };
}

/** Preview checks the immutable receipt. Only the writer can consume it, after a full byte scan. */
export async function checkPreparedSdkTransition(evidence, token) {
  await preparedEvidence(evidence, token);
}

async function verifyRetained({ snapshot }, proof, signal) {
  await settledMap(proof.entries, TREE_CONCURRENCY, async (entry, index) => {
    if (!same(await measure(path.join(snapshot, String(index)), signal), entry.before))
      throw Error('Retained SDK before-image changed: ' + entry.path);
  });
}

/** Read-only preflight while the old consumer lock and new candidate coexist.
 * The prepared token remains unclaimed, even after repeated verification. */
export async function verifyPreparedRegistrySnapshot(evidence, token, signal) {
  const { root, source, retired, serving, stopped } = evidence;
  if (!retired || !stopped || !serving) throw Error('Expected a stopped legacy registry consumer');
  const { journal, proof } = await preparedEvidence(evidence, token);
  const previous = await predecessor(root, stopped);
  if (receiptDigest(previous) !== proof.preparation.previous || previous.journal.id !== serving.id ||
      !same(previous.journal.launch, serving.launch))
    throw Error('The prepared registry predecessor changed');
  requireConsumerOutputs(previous, proof.entries);
  await verifyRetained(journal, proof, signal);
  await verifyRegistrySnapshot(previous, root, source, retired, proof.roots, signal);
  await verifyGuards(proof, signal);
  if (receiptDigest(await predecessor(root, stopped)) !== proof.preparation.previous ||
      await stat(path.join(journal.snapshot, 'claimed'))) throw Error('SDK preparation changed during verification');
}

export async function readPreparedSdkTransition(evidence, token, signal = undefined) {
  const { journal, proof } = await preparedEvidence(evidence, token);
  if (!evidence.binding) {
    await verifyRetained(journal, proof, signal);
    return { journal, proof };
  }
  // Only now are the next Git inputs and owner stop known. Keep proof.json
  // immutable and add the new guards, without copying retained trees again.
  const { review, guards } = evidence.binding;
  const extra = guards.filter(file => !proof.guards.some(item => item.path === file));
  const measured = await settledMap(extra, FILE_CONCURRENCY, async file =>
    ({ path: file, before: await measure(file, signal) }));
  return { journal, bound: true, proof: { ...proof, guards: [...proof.guards, ...measured],
    preparation: { ...proof.preparation, intent: review, snapshot: journal.proof } } };
}

/**
 * The caller holds both workspace locks through the first writer. An admitted
 * source fence and prepared journal survive a crash and are understood by recover.
 * @param {any} transition
 * @param {{ signal?: AbortSignal, stopped?: object, admit?: () => Promise<void>, confirm?: () => Promise<void>, fence?: () => Promise<void>, unfence?: () => Promise<void> }} options
 */
export async function beginSdkTransition(transition, { signal, stopped, admit, confirm, fence, unfence } = {}) {
  const { journal, proof } = transition;
  signal?.throwIfAborted();
  await verifyGuards(proof, signal);
  const previous = proof.preparation ? await predecessor(proof.root, stopped) : null;
  if (proof.preparation && proof.preparation.previous !== receiptDigest(previous)) throw Error('SDK preparation predecessor changed');
  if (stopped && (!previous || !admit)) throw Error('SDK predecessor requires a live stop check');
  // Registry admission may spend significant time on archive and peer checks.
  // Scan both trees after it, exactly once, before the final owner check.
  if (transition.bound) {
    await admit?.();
    await verifyRetained(journal, proof, signal);
  }
  if (!same(await measurements(proof, signal), proof.entries.map(entry => entry.before)))
    throw Error('SDK files changed after retaining the before-image');
  if (!transition.bound) await admit?.();
  else {
    await confirm?.();
    await verifyGuards(proof, signal);
  }
  if (stopped && receiptDigest(await predecessor(proof.root, stopped)) !== receiptDigest(previous))
    throw Error('SDK predecessor changed during admission');
  await verifyLocations(proof);
  signal?.throwIfAborted();
  const claim = path.join(journal.snapshot, 'claimed');
  if (proof.preparation) {
    await readProof(journal);
    signal?.throwIfAborted();
    try { await fs.link(path.join(journal.snapshot, 'proof.json'), claim); }
    catch (error) { if (error.code === 'EEXIST') throw Error('SDK preparation has already been used'); throw error; }
    await sync(journal.snapshot);
    if (transition.bound) {
      const bytes = JSON.stringify(proof) + '\n';
      await atomicBytes(path.join(journal.snapshot, 'bound.json'), bytes);
      journal.bound = true;
      journal.proof = hash(bytes);
    }
    await atomic(state(proof.root), journal);
  }
  await fence?.();
  if (!signal?.aborted) {
    journal.phase = 'mutating';
    await atomic(state(proof.root), journal);
  }
  // An OS signal can arrive during metadata fsync. No workspace writer has
  // run yet, so undo only this admission while we still hold both locks.
  if (signal?.aborted && proof.preparation) {
    await unfence?.();
    if (previous !== null) await atomicBytes(state(proof.root), previous.raw);
    else { await fs.unlink(state(proof.root)); await sync(path.dirname(state(proof.root))); }
    if (transition.bound) {
      await readProof(journal);
      await fs.unlink(path.join(journal.snapshot, 'bound.json'));
      delete journal.bound;
      journal.proof = proof.preparation.snapshot;
    }
    await fs.unlink(claim); await sync(journal.snapshot);
    journal.phase = 'prepared';
  }
  signal?.throwIfAborted();
}

// Called only after owned child processes have exited and the caller has
// checked package-manager lock ownership. A killed build has no such receipt.
export async function finishSdkTransition(transition, committed) {
  await verifyGuards(transition.proof);
  transition.journal.owned = await measurements(transition.proof);
  transition.journal.phase = committed ? 'committed' : 'recoverable';
  await atomic(state(transition.proof.root), transition.journal);
}

async function committedInstallation(root, id) {
  const selected = await load(root);
  if (!selected || selected.journal.id !== id || selected.journal.phase !== 'committed')
    throw Error('The committed SDK installation changed');
  return selected;
}

async function verifyInstalledOutputs({ journal, proof, raw }, signal) {
  await verifyGuards(proof, signal);
  if (!same(await measurements(proof, signal), journal.owned) ||
      await fs.readFile(state(proof.root), 'utf8') !== raw)
    throw Error('The installed SDK tree or its ownership receipt changed');
}

/** Re-read the owned output receipt before handing control to a process.
 * Do not refresh ownership from live bytes after installation. */
export async function verifySdkInstallation(root, id, signal) {
  await verifyInstalledOutputs(await committedInstallation(root, id), signal);
}

/** Read-only verification of the serving files. The independent previous checkout
 * supplies Git and guard evidence only. A legacy receipt cannot attest its
 * remounted device for installation, recovery or a new launch. Pin the
 * current APFS identity for this read only, never in either receipt. */
export async function verifyRuntimeRegistryInstallation(root, id, signal) {
  const selected = await committedInstallation(root, id);
  const { proof, journal: { launch } } = selected;
  const [consumer, previous] = proof.roots;
  const recorded = previous.identity;
  if (os.platform() === 'darwin' && recorded?.device && !Object.hasOwn(recorded, 'volumeUUID') &&
      launch?.generations?.length && !launch.stopIntent && launch.target?.workingTree === true &&
      launch.target.infrastructure === 'preserve' && !inside(root, proof.source) && !inside(proof.source, root) &&
      proof.entries.length && proof.entries.every(item => inside(root, path.resolve(item.path)))) {
    await physical(proof.source);
    const identify = directoryIdentities();
    const local = await identify(proof.source, recorded);
    if (local.device !== recorded.device && local.inode === recorded.inode) {
      const identity = await identify(proof.source);
      if (!identity.volumeUUID || identity.inode !== recorded.inode)
        throw Error('Cannot pin the previous SDK checkout on a remounted APFS volume');
      const projection = { ...proof, roots: [consumer, { path: proof.source, identity }] };
      await verifyInstalledOutputs({ ...selected, proof: projection }, signal);
      await verifyLocations(projection);
      await readProof(selected.journal);
      return;
    }
  }
  await verifyInstalledOutputs(selected, signal);
}

/** Application receipts may advance after the file selection committed. Keep
 * only that owned metadata entry current; never adopt changed build outputs. */
export async function saveSdkBuildCheckpoint(root, checkpoint) {
  const selected = await load(root), file = path.join(root, '.omnitron/dev-sdk/built.json');
  const index = selected?.proof.entries.findIndex(entry => entry.path === file) ?? -1;
  let tracked = false;
  if (selected?.journal.phase === 'committed' && index >= 0 && selected.journal.owned?.[index]) {
    const identify = directoryIdentities();
    await verifyRoots(selected.proof, identify);
    const entry = selected.proof.entries[index];
    await physical(path.dirname(file));
    if (!same(await identify(path.dirname(file), entry.parent), entry.parent)) throw Error('SDK checkpoint parent was replaced');
    if (!same(await measure(file), selected.journal.owned[index]))
      throw Error('SDK checkpoint changed outside its committed selection; its recovery evidence was preserved');
    tracked = true;
  }
  await atomic(file, checkpoint);
  if (tracked) {
    const bytes = Buffer.from(JSON.stringify(checkpoint) + '\n');
    const expected = { digest: hash(JSON.stringify([['', 'file', 0o600, bytes.length, hash(bytes)]])), bytes: bytes.length, absent: false };
    if (!same(await measure(file), expected)) throw Error('SDK checkpoint changed before its recovery receipt was saved');
    selected.journal.owned[index] = expected;
    await atomic(state(root), selected.journal);
  }
}

export async function recoverSdkTransition(root) {
  const selected = await load(root);
  if (!selected) throw Error('No retained SDK transition is available');
  requireReleasedLaunch(selected);
  const { journal, proof } = selected;
  if (journal.phase === 'superseded') throw Error('This SDK transition was superseded without restoration; its uncertain attempt remains in history. Select a new SDK to retain a fresh before-image.');
  if (journal.phase === 'restored') {
    await verifyGuards(proof);
    if (!same(await measurements(proof), proof.entries.map(entry => entry.before)))
      throw Error('Previously restored SDK files changed; recovery did not overwrite them');
    return;
  }
  if (journal.phase === 'mutating') throw Error('SDK build/install was interrupted before recording owned outputs; recovery cannot overwrite unproven changes');
  await verifyGuards(proof);
  for (const [index, entry] of proof.entries.entries())
    if (!same(await measure(path.join(journal.snapshot, String(index))), entry.before)) throw Error('Retained SDK before-image changed: ' + entry.path);
  if (journal.phase === 'prepared') {
    if (!same(await measurements(proof), proof.entries.map(entry => entry.before))) throw Error('Prepared SDK files changed outside the transition');
  } else {
    if (!Array.isArray(journal.owned) || journal.owned.length !== proof.entries.length) throw Error('SDK transition has no complete owned-output receipt');
    // Preflight every path before restoring any. Per-entry checks also protect
    // against edits arriving later while copying a large dependency directory.
    for (const [index, entry] of proof.entries.entries()) {
      const actual = await measure(entry.path), work = journal.restoration[index];
      if (!same(actual, entry.before) && !same(actual, journal.owned[index]) && !(work && actual.absent))
        throw Error('SDK recovery preserved files changed outside the transition: ' + entry.path);
    }
    journal.phase = 'restoring'; await atomic(state(root), journal);
    const identify = directoryIdentities();
    for (const [index, entry] of proof.entries.entries()) {
      // Check source bytes once before and after the complete restore. Rehashing
      // every dependency/source guard for every output makes recovery quadratic.
      await verifyRoots(proof, identify); await physical(path.dirname(entry.path));
      if (!same(await identify(path.dirname(entry.path), entry.parent), entry.parent)) throw Error('SDK destination parent was replaced');
      if (same(await measure(entry.path), entry.before)) continue;
      let work = journal.restoration[index];
      if (!work) {
        await space(path.dirname(entry.path), entry.before.bytes);
        const directory = path.join(path.dirname(entry.path), '.sdk-recover-' + journal.id + '-' + index);
        await fs.mkdir(directory, { mode: 0o700 });
        work = journal.restoration[index] = { directory, identity: await identify(directory) };
        await atomic(state(root), journal);
      }
      if (work.directory !== path.join(path.dirname(entry.path), '.sdk-recover-' + journal.id + '-' + index) ||
          !same(await identify(work.directory, work.identity), work.identity)) throw Error('SDK recovery staging directory changed');
      await owned(work.directory, true);
      const before = path.join(work.directory, 'before'), displaced = path.join(work.directory, 'displaced');
      if (!entry.before.absent && !same(await measure(before), entry.before)) {
        await fs.rm(before, { recursive: true, force: true });
        await copy(path.join(journal.snapshot, String(index)), before);
        if (!same(await measure(before), entry.before)) throw Error('SDK restoration copy verification failed');
      }
      const current = await measure(entry.path), moved = await measure(displaced);
      if (!current.absent) {
        if (!same(current, journal.owned[index]) || !moved.absent) throw Error('SDK recovery preserved a changed destination: ' + entry.path);
        await fs.rename(entry.path, displaced); await sync(path.dirname(entry.path)); await sync(work.directory);
        if (!same(await measure(displaced), journal.owned[index]))
          throw Error('SDK files changed during displacement and were preserved at ' + displaced);
      } else if (!journal.owned[index].absent && !same(moved, journal.owned[index]))
        throw Error('SDK recovery cannot prove ownership of the missing destination: ' + entry.path);
      if (await stat(entry.path)) throw Error('SDK recovery destination was recreated: ' + entry.path);
      if (!entry.before.absent) await fs.rename(before, entry.path);
      await sync(path.dirname(entry.path));
      if (!same(await measure(entry.path), entry.before)) throw Error('SDK restoration did not reproduce the before-image');
    }
  }
  await verifyGuards(proof);
  if (!same(await measurements(proof), proof.entries.map(entry => entry.before))) throw Error('SDK changed before recovery completed');
  journal.phase = 'restored'; await atomic(state(root), journal);
  // Displaced trees remain owned by this receipt, not silently adopted by any
  // future operation. The immutable before-image stays on the development disk.
  const identify = directoryIdentities();
  for (const [index, work] of Object.entries(journal.restoration)) {
    if (same(await identify(work.directory, work.identity), work.identity) &&
        same(await measure(path.join(work.directory, 'displaced')), journal.owned[index]))
      await fs.rm(work.directory, { recursive: true });
  }
}
