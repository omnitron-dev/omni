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
  const filter = (file: string, destination: string) => {
    signal?.throwIfAborted();
    if (!split || path.dirname(file) !== packages) return true;
    if (!/^(0|[1-9]\d*)$/.test(path.basename(file))) throw Error('Runtime package set changed during staging');
    jobs.push([file, destination]);
    return false;
  };
  if (stagedNode === undefined) {
    await fs.cp(source, staging, { ...options, filter });
  } else {
    // A cloned Node already owns the private root. Never ask cp to merge
    // directories: errorOnExist also rejects the root itself on newer Node.
    if (stagedNode !== path.join(source, 'node') || !(await fs.lstat(staging)).isDirectory() ||
        await fs.realpath(staging) !== staging)
      throw Error('Unexpected prefilled runtime directory');
    const existing = await fs.readdir(staging);
    if (existing.length !== 1 || existing[0] !== 'node') throw Error('Unexpected prefilled runtime contents');
    const node = await fs.lstat(path.join(staging, 'node'));
    const original = await fs.lstat(stagedNode);
    if (!node.isFile() || node.nlink !== 1 || !original.isFile() || node.mode !== original.mode || node.size !== original.size)
      throw Error('Expected an independent staged Node executable');
    for (const name of await fs.readdir(source)) {
      signal?.throwIfAborted();
      if (name !== 'node') await fs.cp(path.join(source, name), path.join(staging, name), { ...options, filter });
    }
  }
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
