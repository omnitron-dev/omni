import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { verifyRuntimeArtifact } from '../apps/omnitron/src/shared/runtime-artifact.ts';
import { cleanWorkspace, registerRuntimeWorkspace, registeredRuntimeWorkspaces, syncDirectory } from './local-runtime-cleanup.js';
import { runtimeRetention } from './local-runtime-retention.js';

async function plan(instance, scope, options) {
  const { selection, ...inventory } = await runtimeRetention(instance, options);
  const jobs = await registeredRuntimeWorkspaces(path.join(instance, 'runtime'));
  if (jobs.some(job => job.state === 'invalid' || !job.retirement)) throw Error('Cannot identify a prior runtime cleanup job');
  const pending = jobs.filter(job => job.state !== 'cleaned').map(({ id, revision, device, inode, retirement, removalVerified }) =>
    ({ id, revision, device, inode, retirement, removalVerified: !!removalVerified }));
  if (pending.length) inventory.pending = pending;
  const digest = createHash('sha256').update(JSON.stringify({ protocol: 1, instance, scope, selection, ...inventory })).digest('hex');
  return { digest, ...inventory };
}

async function identity(file, directory, mask = 0o077n) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n) || stat.uid !== BigInt(process.getuid()) ||
      (stat.mode & mask) || await fs.realpath(file) !== file) throw Error('Unsafe runtime retirement boundary: ' + file);
  return stat;
}

async function checkRelease(source, candidate) {
  const stat = await identity(source, true, 0o022n);
  if (String(stat.dev) !== candidate.device || String(stat.ino) !== candidate.inode)
    throw Error('Reviewed runtime was replaced before retirement');
  return stat.ctimeNs;
}

async function detach(base, candidate, signal) {
  const { artifact, revision, device, inode } = candidate;
  const releases = path.join(base, 'releases'), source = path.join(releases, artifact);
  let job;
  // A durable private cleanup record must predate the rename. A crash can
  // leave only a still-installed release or a job that the next review sees.
  await registerRuntimeWorkspace(base, revision, (_id, receipt) => { job = receipt; }, async tree => {
    const destination = await identity(tree, true);
    if (String(destination.dev) !== job.device || String(destination.ino) !== job.inode || (await fs.readdir(tree)).length)
      throw Error('Retirement workspace changed');
    await checkRelease(source, candidate);
    signal?.throwIfAborted();
    await fs.rename(source, path.join(tree, artifact));
    await syncDirectory(tree);
    await syncDirectory(releases);
  }, () => {}, () => signal?.throwIfAborted(), { artifact, device, inode });
  return job;
}

// Under the individual job lock. Once removal started, the original seal
// cannot be recomputed. The receipt still pins the exact detached inode.
async function verifyDetached(tree, job) {
  const entries = await fs.readdir(tree);
  if (!entries.length) return false; // Interrupted before rename, or after removal.
  const { artifact } = job.retirement;
  if (entries.length !== 1 || entries[0] !== artifact) throw Error('Unexpected retired runtime workspace contents');
  const directory = path.join(tree, artifact);
  const before = await checkRelease(directory, job.retirement);
  if (!job.removalVerified) await verifyRuntimeArtifact(directory, artifact);
  if (before !== await checkRelease(directory, job.retirement)) throw Error('Detached runtime changed');
  return true;
}

/** Without a review this is a read-only inventory. A reviewed retirement detaches
 * under the locks, but neither the byte walk nor physical cleanup holds them. */
export async function retireRuntimes(instance, { inspectUsage, review, signal } = {}) {
  const options = { inspectUsage, signal };
  const base = path.join(instance, 'runtime');
  const releases = path.join(base, 'releases'), updates = path.join(base, 'local-updates');
  const database = path.join(base, 'state.db');
  const boundaries = async () => {
    const snapshot = [];
    for (const file of [instance, base, releases, updates, database]) {
      const { dev, ino } = await identity(file, file !== database, file === instance ? 0o022n : 0o077n);
      snapshot.push(dev + '/' + ino);
    }
    return snapshot;
  };
  const scope = await boundaries();
  const unchanged = async () => {
    if ((await boundaries()).some((value, i) => value !== scope[i])) throw Error('Runtime installation was replaced');
    signal?.throwIfAborted();
  };
  const preview = await plan(instance, scope, options);
  await unchanged();
  if (review === undefined) return preview;
  if (review !== preview.digest) throw Error('Runtime retirement review changed');
  const pending = [...(preview.pending ?? [])];
  if (!pending.length && !preview.candidates.length) return { ...preview, retired: [] };
  const checked = new Map();
  for (const candidate of preview.candidates) {
    signal?.throwIfAborted();
    const source = path.join(releases, candidate.artifact);
    checked.set(candidate.artifact, await checkRelease(source, candidate));
    await verifyRuntimeArtifact(source, candidate.artifact);
  }
  const { tsImport } = await import('tsx/esm/api');
  const { RuntimeInstallation } = await tsImport('../apps/omnitron/src/daemon/runtime-installation.ts', import.meta.url);
  await RuntimeInstallation.preloadExclusive();
  const lock = async (name, operation) => {
    await unchanged();
    return withKernelFileLock(path.join(base, name), operation, 0);
  };
  await lock('readers.lock', () => lock('backup-window.lock', () =>
    lock('local-updates/update.lock', async () => {
      await unchanged();
      const installation = await RuntimeInstallation.open(instance, { existing: true });
      if (!installation) throw Error('Runtime registry disappeared');
      try {
        installation.settledSelection();
        await installation.exclusive(async () => {
          const latest = await plan(instance, scope, { ...options, installation });
          if (latest.digest !== review) throw Error('Runtime retirement review changed under lock');
          for (const candidate of latest.candidates) {
            await unchanged();
            if (checked.get(candidate.artifact) !== await checkRelease(path.join(releases, candidate.artifact), candidate))
              throw Error('Reviewed runtime changed after verification');
            pending.push(await detach(base, candidate, signal));
          }
        });
      } finally { await installation.close(); }
    })));
  for (const job of pending) {
    signal?.throwIfAborted();
    await unchanged();
    const result = await cleanWorkspace(base, job.id, undefined, 0, signal, { job, verify: verifyDetached });
    if (result?.state !== 'cleaned') throw Error('Runtime cleanup pending for ' + job.id + '. Review local-cleanup again.');
  }
  return { ...preview, retired: preview.candidates.map(row => row.artifact) };
}
