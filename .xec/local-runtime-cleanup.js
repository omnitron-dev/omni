import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { releaseCommand } from '@xec-sh/ops/release';
import { readPrivateRecord, writePrivateRecord } from '../apps/omnitron/src/daemon/execution-journal.ts';
import { checkCacheVolume, localBuildSpace, requireBuildSpace, withBuildVolumes } from './local-runtime-space.js';
import { reclaimTurboSpace } from './local-runtime-turbo.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const states = ['building', 'queued', 'removing', 'failed', 'cleaned'];
// On external volumes unlinking the locked dependency tree can take as long
// as materializing it. Give a competing collector time to write its receipt.
export const workspaceOperationMs = 30 * 60_000;
export const workspaceLockSeconds = workspaceOperationMs / 1000 + 60;
const registry = base => path.join(base, '.runtime-workspaces');
const stat = file => fs.lstat(file, { bigint: true }).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });

export async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function privateDirectory(directory) {
  const info = await stat(directory);
  if (!info?.isDirectory() || (info.mode & 0o077n) !== 0n || process.getuid && info.uid !== BigInt(process.getuid()) ||
      await fs.realpath(directory) !== directory) throw Error('Invalid private runtime workspace directory: ' + directory);
  return info;
}

export async function physicalCache(requested, create = false) {
  if (create) {
    await checkCacheVolume(requested);
    await fs.mkdir(requested, { recursive: true, mode: 0o700 });
  }
  const info = await stat(requested);
  if (!info && !create) return requested;
  if (!info?.isDirectory() || (info.mode & 0o077n) !== 0n || process.getuid && info.uid !== BigInt(process.getuid()))
    throw Error('Local runtime cache must be a private physical directory owned by this user');
  return fs.realpath(requested);
}

async function readJob(queue, id) {
  if (!uuid.test(id)) throw Error('Invalid runtime workspace identity');
  const directory = path.join(queue, id);
  await privateDirectory(directory);
  const file = path.join(directory, 'job.json');
  const receipt = await stat(file);
  if (receipt && receipt.nlink !== 1n) throw Error('Invalid linked workspace receipt: ' + id);
  const job = await readPrivateRecord(file);
  const retired = job?.retirement;
  if (retired !== undefined && (!retired || typeof retired.artifact !== 'string' || !/^[a-f0-9]{64}$/.test(retired.artifact) ||
      ![retired.device, retired.inode].every(n => typeof n === 'string' && /^\d+$/.test(n))))
    throw Error('Invalid installation retirement receipt: ' + id);
  if (job?.removalVerified !== undefined && (!retired || job.removalVerified !== true || !job.attempts ||
      !['removing', 'failed', 'cleaned'].includes(job.state))) throw Error('Invalid removal confirmation: ' + id);
  if (job && (job.protocol !== 1 || job.id !== id || !/^[a-f0-9]{40}$/.test(job.revision) ||
      !/^\d+$/.test(job.device) || !/^\d+$/.test(job.inode) || !states.includes(job.state) ||
      !Number.isSafeInteger(job.attempts) || job.attempts < 0)) throw Error('Invalid runtime workspace receipt: ' + id);
  return job;
}

const busyLock = error => /^Kernel lock was not acquired \(exit (?:1|75)\):/.test(error.message);

async function ensureCheckoutSpace(base, run, signal, progress) {
  if ((await localBuildSpace(base)).sufficient) return;
  progress('Low build space. Retrying registered workspace cleanup in ' + base);
  const report = await localCleanup(base, { run, signal });
  if (report.busy) {
    // The preceding stage may still be retiring a large checkout. Wait for
    // its lock or enough actual space, without blocking cancellation for 30m.
    progress('Waiting for the active cleanup worker to free space');
    const deadline = performance.now() + workspaceOperationMs;
    while (performance.now() < deadline) {
      signal.throwIfAborted();
      if ((await localBuildSpace(base)).sufficient) return;
      try {
        await withKernelFileLock(path.join(registry(base), 'cleanup.lock'), async () => {}, 1);
        break;
      } catch (error) { if (!busyLock(error)) throw error; }
    }
  }
  requireBuildSpace(base, 'checkout', await localBuildSpace(base));
}

/** The revision lock cannot protect a shared disk from simultaneous builds of different commits. */
export async function buildInWorkspace(base, revision, onJob, build, progress, { run, signal = new AbortController().signal } = {}) {
  let entered = false;
  try {
    return await withBuildVolumes(base, verify => withKernelFileLock(path.join(base, '.runtime-build.lock'), async () => {
      entered = true;
      signal.throwIfAborted();
      await reclaimTurboSpace(base, revision, signal, progress);
      await ensureCheckoutSpace(base, run, signal, progress);
      signal.throwIfAborted();
      await verify();
      return produce(base, revision, onJob, build, progress, verify);
    }, 0));
  } catch (error) {
    if (!entered && busyLock(error)) throw Error('Another local runtime is building in ' + base +
      '. Inspect xec update local-cleanup --status and retry after the build finishes.');
    throw error;
  }
}

/** Only the producer holds this job's kernel lock while the checkout can still be written. */
async function produce(base, revision, onJob, build, progress, verify, retirement) {
  const queue = registry(base);
  await fs.mkdir(queue, { recursive: true, mode: 0o700 });
  await privateDirectory(queue);
  const id = randomUUID(), directory = path.join(queue, id);
  await fs.mkdir(directory, { mode: 0o700 });
  return withKernelFileLock(path.join(directory, 'job.lock'), async () => {
    await verify?.();
    const tree = path.join(directory, 'tree');
    await fs.mkdir(tree, { mode: 0o700 });
    const info = await privateDirectory(tree);
    const file = path.join(directory, 'job.json');
    const job = { protocol: 1, id, revision, device: String(info.dev), inode: String(info.ino), state: 'building', attempts: 0 };
    if (retirement) job.retirement = retirement;
    await writePrivateRecord(file, job);
    await syncDirectory(queue);
    await syncDirectory(base);
    if (retirement) onJob(id, job);
    else onJob(id);
    try { return await build(tree, verify); }
    finally {
      // With the producer gone, a still-building receipt can also be reclaimed by acquiring this same lock.
      try {
        await verify?.();
        await writePrivateRecord(file, { ...job, state: 'queued' });
      } catch (error) { progress('Workspace ' + id + ' retained its building receipt: ' + error.message); }
    }
  });
}

// A cached retry has no live build workspace. Give the verified duplicate its own
// receipt before detaching it. A crash leaves the cache or a recoverable job.
export async function queueRuntimeCopy(base, revision, directory, checked, onJob, progress, beforeDetach) {
  if (directory !== path.join(base, [revision, process.platform, process.arch, process.version].join('-')) ||
      !/^[a-f0-9]{40}$/.test(revision)) throw Error('Unexpected runtime cache location');
  await produce(base, revision, onJob, async tree => {
    const current = await privateDirectory(directory);
    if (current.dev !== checked.dev || current.ino !== checked.ino || current.ctimeNs !== checked.ctimeNs)
      throw Error('The verified runtime cache directory changed');
    await beforeDetach();
    await fs.rename(directory, path.join(tree, 'runtime'));
    await syncDirectory(tree);
    await syncDirectory(base);
  }, progress);
}

/** Recursive removal is confined to the recorded inode beneath the private job directory. Its receipt survives partial removal. */
export async function cleanWorkspace(base, id, run = releaseCommand, wait = 0, signal, reviewed) {
  const queue = registry(base);
  await privateDirectory(queue);
  await readJob(queue, id);
  const directory = path.join(queue, id), file = path.join(directory, 'job.json'), tree = path.join(directory, 'tree');
  let entered = false;
  try {
    return await withKernelFileLock(path.join(directory, 'job.lock'), async () => {
      entered = true;
      const job = await readJob(queue, id);
      if (job?.retirement || reviewed) {
        if (!job?.retirement || !reviewed || !!job.removalVerified !== !!reviewed.job.removalVerified ||
            ['id', 'revision', 'device', 'inode', 'retirement'].some(key => !isDeepStrictEqual(job[key], reviewed.job[key])))
          throw Error('Installed runtime cleanup requires its exact reviewed job');
      }
      if (!job || job.state === 'cleaned') return job;
      const next = { ...job, state: 'removing', attempts: job.attempts + 1 };
      delete next.error;
      try {
        // A tree absent after a crash between successful removal and recording completion is already clean.
        const info = await stat(tree);
        if (info) {
          if (!info.isDirectory() || String(info.dev) !== job.device || String(info.ino) !== job.inode ||
              info.dev !== (await privateDirectory(directory)).dev || (info.mode & 0o077n) !== 0n ||
              (process.getuid && info.uid !== BigInt(process.getuid())) || await fs.realpath(tree) !== tree)
            throw Error('The build workspace was replaced: ' + id);
          let target = tree;
          if (job.retirement) {
            const present = await reviewed.verify(tree, job);
            signal?.throwIfAborted();
            next.removalVerified = true;
            target = present ? path.join(tree, job.retirement.artifact) : null;
          }
          await writePrivateRecord(file, next);
          const boundary = process.platform === 'darwin' ? '-x' : '--one-file-system';
          if (target) await run(directory, '/bin/rm', ['-rf', boundary, '--', target], { timeoutMs: workspaceOperationMs, ...(signal && { signal }) });
          if (job.retirement) await fs.rmdir(tree); // Never recursively remove an unexpected sibling.
          if (await stat(tree)) throw Error('Build workspace removal is unconfirmed: ' + id);
        }
        next.state = 'cleaned';
      } catch (error) {
        next.state = 'failed';
        next.error = error.message;
      }
      await writePrivateRecord(file, next);
      return next;
    }, wait);
  } catch (error) {
    if (!entered && !wait && busyLock(error)) return { id, state: 'busy' };
    throw error;
  }
}

async function inspectJobs(queue) {
  if (!await stat(queue)) return [];
  await privateDirectory(queue);
  const jobs = [];
  for (const id of (await fs.readdir(queue)).filter(name => uuid.test(name)).sort()) {
    try {
      const job = await readJob(queue, id);
      if (job) jobs.push(job);
    } catch (error) { jobs.push({ id, state: 'invalid', error: error.message }); }
  }
  return jobs;
}

export async function localCleanup(base, { status = false, run = releaseCommand, signal, waitForWorker = 0 } = {}) {
  const queue = registry(base);
  let jobs = await inspectJobs(queue);
  if (status) return { cache: base, jobs, space: await stat(base) ? await localBuildSpace(base) : null };
  if (jobs.some(job => job.retirement && job.state !== 'cleaned'))
    throw Error('Installed runtime cleanup requires a retirement review');
  if (!jobs.some(job => job.state !== 'cleaned' && job.state !== 'invalid')) return { cache: base, jobs };
  let entered = false;
  try {
    await withKernelFileLock(path.join(queue, 'cleanup.lock'), async () => {
      entered = true;
      const attempted = new Set();
      for (;;) {
        jobs = await inspectJobs(queue);
        const pending = jobs.filter(job => !['cleaned', 'invalid'].includes(job.state) && !attempted.has(job.id));
        if (!pending.length) break;
        for (const job of pending) {
          attempted.add(job.id);
          signal?.throwIfAborted();
          await cleanWorkspace(base, job.id, run, 0, signal);
        }
      }
    }, waitForWorker);
  } catch (error) {
    if (!entered && busyLock(error)) return { cache: base, busy: true, jobs };
    throw error;
  }
  return { cache: base, jobs };
}

/** The worker runs from this checkout so its module and Xec dependencies share the project package boundary. */
export async function scheduleLocalCleanup(base, newJob) {
  if (!await stat(registry(base))) return;
  return spawnWorker(import.meta.url, newJob ? [base, newJob] : [base]);
}

export function scheduleAcceptedCleanup(id, cache) {
  if (!uuid.test(id) || !path.isAbsolute(cache)) throw Error('Invalid automatic cleanup request');
  return spawnWorker(new URL('./local-runtime-collector.js', import.meta.url), [id, cache]);
}

async function spawnWorker(module, args) {
  const worker = spawn(process.execPath, ['--import=tsx/esm', fileURLToPath(module), ...args], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), detached: true, stdio: 'ignore',
  });
  await new Promise((resolve, reject) => { worker.once('error', reject); worker.once('spawn', resolve); });
  worker.unref();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const base = process.argv[2];
  if (!base || !path.isAbsolute(base)) throw Error('A private runtime cache is required');
  const newJob = process.argv[3];
  if (newJob && !uuid.test(newJob)) throw Error('Invalid published workspace identity');
  // A newly registered job can arrive as the older worker finishes its final scan.
  // Its own worker waits for that sweep, independently of the command which published it.
  const result = await localCleanup(base, { waitForWorker: newJob ? workspaceLockSeconds : 0 });
  if (result.jobs.some(job => ['failed', 'invalid'].includes(job.state))) process.exitCode = 1;
}

export { produce as registerRuntimeWorkspace };
export const registeredRuntimeWorkspaces = base => inspectJobs(registry(base));
