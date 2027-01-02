import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { RuntimeInstallation } from '../daemon/runtime-installation.js';
import { inspectRuntimeArtifact } from '../shared/runtime-artifact.js';
import { duplicates, noMounts } from './duplicate-runtime-tree.js';
import { readOwnedServiceBytes, serviceReadFlags } from './service-record.js';

/** Called only by the accepted user-pair worker. The names of published
 * trees are never candidates. A retired lease selects at most one private,
 * unpublished copy of the new release on the immediate A -> C transition. */
export async function retireInterruptedCopy(home: string, target: string, previous: string, revision: number,
  confirm: (fresh: boolean) => Promise<void>) {
  const reader = await RuntimeInstallation.openReadOnly(home);
  if (!reader) return false;
  const inspect = () => {
    const selection = reader.settledSelection();
    if (target === previous || selection.current !== target || selection.previous !== previous ||
        selection.revision !== revision || ![target, previous].includes(selection.bootstrap ?? '')) return null;
    const copy = reader.interruptedCopy(selection);
    return copy && { copy, selection };
  };
  let candidate;
  try { candidate = inspect(); } finally { await reader.close(); }
  if (!candidate) return false;
  const { copy, selection } = candidate;
  const stage = copy.directory, current = reader.releasePath(target), rollback = reader.releasePath(previous);
  const uid = process.getuid!();
  const identity = (partial = false) => {
    noMounts(reader.releases);
    const manifest = (root: string) => readOwnedServiceBytes(path.join(root, 'RUNTIME.json'), uid, 16_384);
    const roots = [home, reader.directory, reader.releases, stage, current, rollback].map(dir => {
      const stat = fs.lstatSync(dir, { bigint: true });
      if (!stat.isDirectory() || fs.realpathSync(dir) !== dir || stat.uid !== BigInt(uid) || stat.mode & 0o022n)
        throw Error('Unconfirmed physical installation');
      return [stat.dev, stat.ino, dir === reader.directory || dir === stage ? 0n : stat.ctimeNs];
    });
    if (!partial && !manifest(stage).equals(manifest(current))) throw Error('Different runtime manifests');
    return roots;
  };
  const initial = identity();
  await confirm(false);
  const cleanup = duplicates(stage, current, copy.retired);
  const retained = await inspectRuntimeArtifact(rollback, previous);
  const installed = await inspectRuntimeArtifact(current, target);
  const duplicate = await inspectRuntimeArtifact(stage, target, copy.retired);
  const registry = await RuntimeInstallation.open(home, { existing: true });
  if (!registry) throw Error('Missing installation');
  try {
    if (!same(registry.interruptedCopy(selection), copy)) throw Error('Different interrupted installer');
    await confirm(true);
    await retained.assertUnchanged();
    await installed.assertUnchanged();
    await duplicate.assertUnchanged();
    for (let offset = 0; offset < cleanup.length; offset += 256) {
      await confirm(false);
      registry.withInterruptedCopy(selection, copy.review, () => {
        if (!same(identity(offset > 0), initial)) throw Error('Changed installation before retention');
        for (const remove of cleanup.slice(offset, offset + 256)) remove();
      });
    }
    const fd = fs.openSync(registry.releases, serviceReadFlags | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return true;
  } finally { await registry.close(); }
}
