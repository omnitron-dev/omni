import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

/** Only for private staging. The caller verifies the complete seal before publication. */
export async function copyRuntimeTree(source: string, staging: string, stagedNode?: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const options = { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true,
    mode: constants.COPYFILE_FICLONE };
  const packages = path.join(source, 'packages');
  const stat = await fs.lstat(packages);
  // Let cp finish the container directories and restore their permissions.
  // A read-only parent must be copied in a single pass, before chmod.
  const entries = stat.isDirectory() && (stat.mode & 0o700) === 0o700
    ? await fs.readdir(packages, { withFileTypes: true }) : [];
  // Numeric roots cannot alias one another on a case-insensitive target.
  const split = entries.length > 1 && entries.every(entry => entry.isDirectory() && /^(0|[1-9]\d*)$/.test(entry.name));
  const jobs: [string, string][] = [];
  await fs.cp(source, staging, { ...options, filter(file, destination) {
    signal?.throwIfAborted();
    if (file === stagedNode) return false;
    if (!split || path.dirname(file) !== packages) return true;
    if (!/^(0|[1-9]\d*)$/.test(path.basename(file))) throw Error('Runtime package set changed during staging');
    jobs.push([file, destination]);
    return false;
  } });
  signal?.throwIfAborted();
  if (!jobs.length) return;
  if (await fs.realpath(packages) !== packages || !(await fs.lstat(staging)).isDirectory() ||
      !(await fs.lstat(path.join(staging, 'packages'))).isDirectory())
    throw Error('Runtime package directory changed during staging');
  let next = 0;
  let failure: { error: unknown } | undefined;
  // A failed copy stops new work. Keep the lease until every other writer
  // has drained so cleanup can never race a late package write.
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
    while (!failure && !signal?.aborted && next < jobs.length) {
      const [file, destination] = jobs[next++]!;
      try { await fs.cp(file, destination, options); }
      catch (error) { failure ??= { error }; }
    }
  }));
  if (failure) throw failure.error;
  signal?.throwIfAborted();
}
