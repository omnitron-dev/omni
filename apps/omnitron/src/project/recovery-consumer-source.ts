import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { equivalentRecoveryMetadata, type RecoveryArchive } from '../shared/recovery-consumer-inputs.js';
import { readFrameworkLayout } from '../release/layout.js';
import type { ReleaseManifest } from '../release/manifest.js';
import { verifyCommittedArchive } from '../release/vendored-framework.js';

type Source = { manifest: ReleaseManifest; root: string };
type GitEntry = { mode: string; oid: string };
const exec = promisify(execFile);

async function git(root: string, ...args: string[]) {
  return (await exec('git', ['--no-replace-objects', ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' })).stdout;
}

async function tree(source: Source): Promise<Map<string, GitEntry>> {
  const listing = await git(source.root, 'ls-tree', '-rz', '--full-tree', source.manifest.project.commit);
  const result = new Map<string, GitEntry>();
  for (const line of new TextDecoder('utf-8', { fatal: true }).decode(listing).split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t'), [mode, , oid] = line.slice(0, tab).split(' ');
    result.set(line.slice(tab + 1), { mode: mode!, oid: oid! });
  }
  return result;
}

function blob(source: Source, entry?: GitEntry): Promise<string> {
  if (entry?.mode !== '100644') throw Error('SDK metadata must be a committed, non-executable regular file');
  return git(source.root, 'cat-file', 'blob', entry.oid).then(bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

async function archives(source: Source, entries: Map<string, GitEntry>) {
  const reproduced = source.manifest.omni.reproduced;
  if (!reproduced || source.manifest.omni.registry || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(reproduced.tree))
    throw Error('A reproduced vendored SDK is required for differing project inputs');
  const lock = await blob(source, entries.get('pnpm-lock.yaml'));
  const layout = readFrameworkLayout(lock);
  if (layout.kind !== 'vendored' || !isDeepStrictEqual(layout.packages,
    [...reproduced.packages].sort((a, b) => a.name.localeCompare(b.name))))
    throw Error('Vendored SDK release provenance differs from the committed lockfile');
  const result = new Map<string, RecoveryArchive>();
  for (const pkg of layout.packages) {
    if (entries.get(pkg.file)?.mode !== '100644') throw Error('Unsafe SDK archive mode: ' + pkg.file);
    const bytes = await verifyCommittedArchive(source.root, source.manifest.project.commit, pkg);
    result.set(pkg.name, { ...pkg, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  return result;
}

/** Compare authenticated Git trees, including modes and non-code inputs. Only verified
 * SDK archives and their exact dependency bindings may differ across builds. */
export async function verifyRecoveryConsumerSources(from: Source, to: Source): Promise<void> {
  const [before, after] = await Promise.all([tree(from), tree(to)]);
  const sameTree = isDeepStrictEqual(before, after);
  if (sameTree && isDeepStrictEqual(from.manifest.omni, to.manifest.omni)) return;
  const [a, b] = await Promise.all([archives(from, before), archives(to, after)]);
  if (!isDeepStrictEqual(new Set(a.keys()), new Set(b.keys()))) throw Error('The SDK package set changed');
  const swaps = [...a.values()].map(pkg => ({ from: pkg, to: b.get(pkg.name)! }));
  const fromFiles = new Set(swaps.map(s => s.from.file)), toFiles = new Set(swaps.map(s => s.to.file));
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    const left = before.get(file), right = after.get(file);
    if (isDeepStrictEqual(left, right) || ((!left || fromFiles.has(file)) && (!right || toFiles.has(file)))) continue;
    if (!left || !right || left.mode !== '100644' || right.mode !== '100644' ||
        !['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json', 'framework-manifest.json'].includes(path.posix.basename(file)))
      throw Error('The recovery release changes consumer source: ' + file);
    const [oldText, newText] = await Promise.all([blob(from, left), blob(to, right)]);
    if (!equivalentRecoveryMetadata(file, oldText, newText, swaps, from.manifest.omni.commit, to.manifest.omni.commit))
      throw Error('The recovery release changes consumer inputs: ' + file);
  }
}
