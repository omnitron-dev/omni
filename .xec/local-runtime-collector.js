import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { UserError } from '@xec-sh/ops';
import { releaseCommand } from '@xec-sh/ops/release';
import { readPrivateRecord, writePrivateRecord } from '../apps/omnitron/src/daemon/execution-journal.ts';
import { readCommandResult } from '../apps/omnitron/src/shared/command-result.ts';
import { OMNITRON_HOME } from '../apps/omnitron/src/config/defaults.ts';
import { installedCopies } from './local-runtime.js';
import { verifyAcceptedOwner } from './local-auto.js';
import { controllerEnvironment } from './controller-cli.js';
import { localCleanup, physicalCache, scheduleAcceptedCleanup } from './local-runtime-cleanup.js';
import { inspectRuntimeUsage } from './local-runtime-usage.js';
import { checkCacheVolume } from './local-runtime-space.js';
import { cleanupAccepted } from './local-runtime-retirement.js';
import { readRetentionSummary } from './local-runtime-retention.js';

export async function requirePrimaryCheckout(root, run) {
  if ((await run(root, 'git', ['branch', '--show-current'])).trim() !== 'main' ||
      (await run(root, 'git', ['rev-parse', '--absolute-git-dir'])).trim() !== path.join(root, '.git'))
    throw new UserError('This operation requires the primary main checkout');
}

export async function cleanupCache(requested, { status, run, progress, signal, confirm, instance }) {
  if (confirm) await checkCacheVolume(requested);
  const directory = await physicalCache(requested);
  const existing = await localCleanup(directory, { status: true });
  const copies = await installedCopies(directory, existing.jobs, { status, progress, signal, confirm, instance });
  await confirm?.();
  const report = status ? existing : await localCleanup(directory, { run, signal });
  if (copies.length) report.copies = copies;
  return report;
}

// One replaceable progress record, never activation authority. Pin the exact
// receipt, controller grant and cache without persisting them or a command.
const file = instance => path.join(instance, 'runtime/accepted-cleanup.json');
const pin = (receipt, authority, cache) => createHash('sha256').update(JSON.stringify([receipt, authority, cache])).digest('hex');
const update = (instance, work) => withKernelFileLock(file(instance) + '.lock', async () => {
  const prior = await readPrivateRecord(file(instance));
  const next = await work(prior);
  if (next) await writePrivateRecord(file(instance), next);
  return next;
}, 0);

export async function acceptedCleanupStatus(instance) {
  try {
    const job = await readPrivateRecord(file(instance));
    if (!job) return;
    if (job.protocol !== 1 || !/^[a-f0-9]{64}$/.test(job.review) || !/^[a-f0-9-]{36}$/.test(job.id) ||
        !['queued', 'started', 'deferred', 'complete'].includes(job.state) || !Number.isSafeInteger(job.queuedAt))
      throw Error('Invalid cleanup record');
    const { review, id, queuedAt, state } = job;
    const result = { review, id, queuedAt, state };
    for (const key of ['cache', 'installed']) {
      const layer = job[key];
      if (!['complete', 'deferred'].includes(layer?.state)) continue;
      result[key] = { state: layer.state };
      for (const field of ['pending', 'retained', 'queued', 'retired', 'protected'])
        if (Number.isSafeInteger(layer[field]) && layer[field] >= 0) result[key][field] = layer[field];
      if (key === 'installed') Object.assign(result[key], readRetentionSummary(layer));
    }
    return result;
  } catch { return { state: 'deferred', reason: 'cleanup-status-unavailable' }; }
}

export async function queueAcceptedCleanup(instance, receipt, review, cache, signal, schedule = scheduleAcceptedCleanup) {
  return cleanupAccepted(instance, receipt, { review, signal, enqueue: async (authority, confirm) => {
    const id = randomUUID(), queuedAt = Date.now();
    const job = { protocol: 1, id, review, queuedAt, state: 'queued', pin: pin(receipt, authority, cache) };
    try {
      await update(instance, async () => { await confirm(); return job; });
      await schedule(id, cache);
      return { state: 'queued', id, queuedAt };
    } catch {
      await update(instance, prior => prior?.id === id && prior.state === 'queued' ?
        { ...job, state: 'deferred' } : null).catch(() => {});
      return { state: 'deferred', reason: 'cleanup-worker-unavailable' };
    }
  } });
}

export async function collectAccepted(instance, id, cache, run = releaseCommand) {
  const job = await update(instance, prior => prior?.protocol === 1 && prior.id === id && prior.state === 'queued'
    ? { ...prior, state: 'started' } : null);
  if (!job) return;
  let result = { state: 'deferred' };
  try {
    const receipt = await readPrivateRecord(path.join(instance, 'runtime/local-updates/current.json'));
    const root = process.cwd();
    result = await cleanupAccepted(instance, receipt, {
      review: job.review,
      verify: async authority => {
        if (!path.isAbsolute(cache) || job.pin !== pin(receipt, authority, cache)) throw Error('Cleanup binding changed');
        await requirePrimaryCheckout(root, run);
        const status = await run(root, 'omnitron', ['--json', 'status'], { timeoutMs: 30_000, env: controllerEnvironment() });
        verifyAcceptedOwner(readCommandResult(status, 'status', 0), receipt.acceptance.ownerId);
      },
      cleanupCache: confirm => cleanupCache(cache, { instance, run, progress() {}, confirm }),
      inspectUsage: releases => inspectRuntimeUsage(releases, run),
    });
  } finally {
    // A newer acceptance may have superseded this job while it was scanning.
    await update(instance, prior => prior?.id === id && prior.state === 'started' ? { ...job, ...result } : null);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  await collectAccepted(OMNITRON_HOME, process.argv[2], process.argv[3]);
