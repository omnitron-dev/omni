import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { equivalentRecoveryMetadata, type RecoveryArchive } from '../shared/recovery-consumer-inputs.js';
import { readFrameworkLayout } from '../release/layout.js';
import type { ReleaseManifest } from '../release/manifest.js';

type Source = { manifest: ReleaseManifest; root: string };
export class RecoveryInputDifference extends Error {
  constructor(readonly role: 'producer' | 'consumer', kind: 'source' | 'inputs', file: string) {
    super('The recovery release changes ' + role + ' ' + kind + ': ' + file);
  }
}
type GitEntry = { mode: string; oid: string };
const exec = promisify(execFile);
const limit = 64 * 1024 * 1024;
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function git(root: string, ...args: string[]) {
  return (await exec('git', ['--no-replace-objects', ...args], {
    cwd: root, maxBuffer: limit, encoding: 'buffer',
    env: { PATH: process.env['PATH'], GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' },
  })).stdout;
}

function workspacePrefix({ manifest: { project } }: Source): string {
  const workspace = project.workspace ?? project.directory ?? '';
  if (workspace === '' || workspace === '.') return '';
  if (workspace.includes('\0') || /[\\:]/.test(workspace) || workspace.split('/').some(part => !part || part === '.' || part === '..'))
    throw Error('Invalid recovery workspace');
  return workspace + '/';
}

async function tree(source: Source): Promise<Map<string, GitEntry>> {
  if (!objectId.test(source.manifest.project.commit)) throw Error('Expected an exact recovery source commit');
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
  return git(source.root, 'cat-file', 'blob', entry.oid).then(bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
}

async function archives(source: Source, entries: Map<string, GitEntry>, prefix: string) {
  const reproduced = source.manifest.omni.reproduced;
  if (!reproduced || source.manifest.omni.registry || !objectId.test(reproduced.tree))
    throw Error('A reproduced vendored SDK is required for differing project inputs');
  const lock = await blob(source, entries.get(prefix + 'pnpm-lock.yaml'));
  const layout = readFrameworkLayout(lock);
  if (layout.kind !== 'vendored' || !isDeepStrictEqual(layout.packages,
    [...reproduced.packages].sort((a, b) => a.name.localeCompare(b.name))))
    throw Error('Vendored SDK release provenance differs from the committed lockfile');
  const result = new Map<string, RecoveryArchive>();
  for (const pkg of layout.packages) {
    // A producer can be an older commit whose workspace is absent from this checkout.
    // Read the exact archive object listed in that commit, preserving the builder's size and integrity checks.
    const entry = entries.get(prefix + pkg.file);
    if (entry?.mode !== '100644') throw Error('Unsafe SDK archive mode: ' + pkg.file);
    const size = Number((await git(source.root, 'cat-file', '-s', entry.oid)).toString().trim());
    if (!Number.isSafeInteger(size) || size <= 0 || size > limit) throw Error('Invalid SDK archive size: ' + pkg.file);
    const bytes = await git(source.root, 'cat-file', 'blob', entry.oid);
    if (bytes.length !== size || 'sha512-' + createHash('sha512').update(bytes).digest('base64') !== pkg.integrity)
      throw Error('Committed framework archive differs from its lockfile SHA-512: ' + pkg.file);
    result.set(pkg.name, { ...pkg, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  return result;
}

async function archiveSwaps(from: Source, to: Source, before: Map<string, GitEntry>, after: Map<string, GitEntry>, prefix: string) {
  const [a, b] = await Promise.all([archives(from, before, prefix), archives(to, after, prefix)]);
  if (!isDeepStrictEqual(new Set(a.keys()), new Set(b.keys()))) throw Error('The SDK package set changed');
  return [...a.values()].map(pkg => ({ from: pkg, to: b.get(pkg.name)! }));
}

/** Compare the full Git trees, including modes and files outside the workspace.
 * Only authenticated SDK changes and independently verified consumer pins may differ. */
export async function verifyRecoveryConsumerSources(from: Source, to: Source,
  equivalentPins?: (gitPath: string, before: string, after: string) => boolean,
  role: 'consumer' | 'producer' = 'consumer'): Promise<void> {
  const prefix = workspacePrefix(from);
  if (prefix !== workspacePrefix(to)) throw Error('The recovery workspace changed');
  const [before, after] = await Promise.all([tree(from), tree(to)]);
  const sameSdk = isDeepStrictEqual(from.manifest.omni, to.manifest.omni);
  if (sameSdk && isDeepStrictEqual(before, after)) return;
  const swaps = sameSdk && !from.manifest.omni.reproduced
    ? [] : await archiveSwaps(from, to, before, after, prefix);
  const fromFiles = new Set(swaps.map(s => prefix + s.from.file)), toFiles = new Set(swaps.map(s => prefix + s.to.file));
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    const left = before.get(file), right = after.get(file);
    if (isDeepStrictEqual(left, right) || ((!left || fromFiles.has(file)) && (!right || toFiles.has(file)))) continue;
    const sdkMetadata = swaps.length > 0 && file.startsWith(prefix) &&
      ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json', 'framework-manifest.json'].includes(path.posix.basename(file));
    if (!left || !right || left.mode !== '100644' || right.mode !== '100644' || (!sdkMetadata && !equivalentPins))
      throw new RecoveryInputDifference(role, 'source', file);
    const [oldText, newText] = await Promise.all([blob(from, left), blob(to, right)]);
    if (oldText !== newText && equivalentPins?.(file, oldText, newText) === true) continue;
    if (!sdkMetadata || !equivalentRecoveryMetadata(file.slice(prefix.length), oldText, newText, swaps, from.manifest.omni.commit, to.manifest.omni.commit))
      throw new RecoveryInputDifference(role, 'inputs', file);
  }
}
