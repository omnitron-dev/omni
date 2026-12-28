import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pLimit } from '@omnitron-dev/common';
import { normalizePackedManifest, sha256File } from './portable-archive.js';
import { inspectTarMembers } from '../../data/operations/tar-members.js';
import { parseBuildStamp } from '../shared/build-stamp.js';
import type { RegistryPackage } from './layout.js';
import type { ReleaseSource } from './manifest.js';
import { parseFrameworkSource, type FrameworkSource } from '../shared/framework-source.js';
import { checkoutFrameworkSource, defaultFrameworkSource, frameworkRepositoryLocation, type FrameworkStep } from './framework-source.js';
import { sourcePublication } from './source.js';
import { withRegistryArchive, type RegistryTransportOptions } from './registry-transport.js';
import type { RegistryBundle } from './registry-bundle.js';
import { resolveInstalledDependency } from './package-resolution.js';

const CORE = '@omnitron-dev/omnitron';
const SHA = /^[a-f0-9]{40}$/;
type FileEvidence = { digest: string; size: number; executable: boolean };
type ArchiveNode = { files: Map<string, FileEvidence>; dependencies: Map<string, string> };
type PackageEvidence = {
  commit: string;
  files: Map<string, FileEvidence>;
  nodes: Map<string, ArchiveNode>;
  metadata: PackageManifest;
  repository?: unknown;
};
type PackageManifest = {
  name: string; version: string; gitHead?: string; bin?: string | Record<string, string>; repository?: unknown;
  dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string>;
  bundledDependencies?: string[] | boolean; bundleDependencies?: string[] | boolean;
};
const packageName = (name: string) => /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) &&
  name.split('/').every(part => !part.startsWith('.'));

/** Standard npm bundle placement. Code directories cannot introduce a second
 * dependency installation hidden below a package's publication surface. */
function archiveSurface(relative: string): { directory: string; file: string; name?: string } {
  const parts = relative.split('/');
  let end = 0, name: string | undefined;
  while (parts[end] === 'node_modules') {
    const first = parts[++end];
    name = first?.startsWith('@') ? first + '/' + parts[++end] : first;
    if (!name || !packageName(name)) throw Error('Invalid bundled package path: ' + relative);
    end++;
  }
  const file = parts.slice(end).join('/');
  if (!file || parts.slice(end).includes('node_modules')) throw Error('Invalid bundled package surface: ' + relative);
  return { directory: parts.slice(0, end).join('/'), file, ...(name && { name }) };
}

function archiveManifest(bytes: Buffer | undefined, label: string): PackageManifest {
  const value = JSON.parse(bytes?.toString('utf8') ?? '{}') as PackageManifest;
  if (!value || typeof value.name !== 'string' || !packageName(value.name) || typeof value.version !== 'string' || !value.version)
    throw Error('Missing or invalid package metadata: ' + label);
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    const dependencies = value[field];
    if (dependencies !== undefined && (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies) ||
        Object.entries(dependencies).some(([name, range]) => !packageName(name) || typeof range !== 'string')))
      throw Error('Invalid package dependency metadata: ' + label);
  }
  return value;
}

export function bundledDependencyNames(metadata: PackageManifest): string[] {
  const declaration = metadata.bundledDependencies ?? metadata.bundleDependencies ?? [];
  if (metadata.bundledDependencies !== undefined && metadata.bundleDependencies !== undefined)
    throw Error('Use only one bundled dependency declaration');
  const declared = declaration === true ? Object.keys({ ...metadata.dependencies, ...metadata.optionalDependencies })
    : declaration === false ? [] : declaration;
  if (!Array.isArray(declared) || new Set(declared).size !== declared.length || declared.some(name =>
    typeof name !== 'string' || !packageName(name) ||
    !Object.hasOwn({ ...metadata.dependencies, ...metadata.optionalDependencies }, name)))
    throw Error('Invalid bundled dependency declaration');
  return declared;
}

/** Bind each included package to a declared edge, retaining npm's hoisted or
 * nested resolution. The same edges can later point into a portable closure. */
function archiveNodes(files: Map<string, FileEvidence>, records: Map<string, Buffer>, metadata: PackageManifest): Map<string, ArchiveNode> {
  const nodes = new Map<string, ArchiveNode>();
  const manifests = new Map<string, PackageManifest>([['', metadata]]);
  for (const [relative, evidence] of files) {
    const { directory, file, name } = archiveSurface(relative);
    if (!nodes.has(directory)) {
      nodes.set(directory, { files: new Map(), dependencies: new Map() });
      if (directory) {
        if (nodes.size > 4096) throw Error('Bundled graph exceeds 4096 packages');
        const manifest = archiveManifest(records.get(directory + '/package.json'), directory);
        if (manifest.name !== name) throw Error('Bundled package identity differs from its path: ' + directory);
        manifests.set(directory, manifest);
      }
    }
    // Installation may make declared binaries executable. Keep the original
    // archive evidence intact for comparisons between independent builds.
    nodes.get(directory)!.files.set(file, { ...evidence });
  }
  const declared = bundledDependencyNames(metadata);
  const resolve = (directory: string, name: string): string | undefined => {
    let current = directory || '.';
    while (true) {
      const candidate = path.posix.join(current, 'node_modules', name);
      if (path.posix.basename(current) !== 'node_modules' && nodes.has(candidate)) return candidate;
      const parent = path.posix.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  };
  const visited = new Set<string>();
  const visit = (directory: string, names: string[]) => {
    visited.add(directory);
    for (const name of names) {
      const target = resolve(directory, name);
      if (target === undefined) {
        if (!directory) throw Error('Declared bundled dependency is missing: ' + name);
        continue; // An unbundled dependency remains part of the installed graph.
      }
      nodes.get(directory)!.dependencies.set(name, target);
      if (visited.has(target)) continue;
      const manifest = manifests.get(target)!;
      visit(target, Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }));
    }
  };
  visit('', declared);
  if (visited.size !== nodes.size) throw Error('Archive contains an undeclared bundled package');
  // npm and pnpm mark declared binaries executable during installation.
  for (const [directory, manifest] of manifests) {
    const bins = typeof manifest.bin === 'string' ? [manifest.bin] : Object.values(manifest.bin ?? {});
    for (const bin of bins) {
      if (typeof bin !== 'string') throw Error('Invalid package binary metadata: ' + directory);
      const file = nodes.get(directory)!.files.get(bin.replace(/^\.\//, ''));
      if (file) file.executable = true;
    }
  }
  return nodes;
}
export interface RegistryFramework {
  source: ReleaseSource;
  verifyPackage(name: string, directory: string): Promise<void>;
}

function limitedBytes(maximum: number, digest?: ReturnType<typeof createHash>) {
  let total = 0;
  return new Transform({ transform(chunk: Buffer, _encoding, next) {
    total += chunk.length;
    if (total > maximum) next(Error('Framework archive exceeds the byte limit'));
    else { digest?.update(chunk); next(null, chunk); }
  } });
}

/** Hash the compressed archive as received. Stream its contents without
 * extracting paths to disk or executing package lifecycle scripts. */
async function registryArchive(pkg: RegistryPackage, options: RegistryFrameworkOptions): Promise<PackageEvidence> {
  if (options.bundle) {
    options.signal?.throwIfAborted();
    return inspectFrameworkArchive(pkg, await options.bundle.archive(pkg), options.signal);
  }
  return withRegistryArchive(pkg, options, (input, signal) => inspectFrameworkArchive(pkg, input, signal));
}

/** Shared byte and file evidence for published archives and the project's committed SDK. */
export async function inspectFrameworkContents(pkg: RegistryPackage, input: Readable, signal?: AbortSignal) {
  const label = pkg.name + '@' + pkg.version;
  const archiveHash = createHash('sha512');
  const files = new Map<string, FileEvidence>();
  const records = new Map<string, Buffer>();
  const seen = new Set<string>();
  const members = inspectTarMembers(entry => {
    if (entry.type === 'Directory') return undefined;
    const relative = entry.path.slice('package/'.length);
    if (entry.type !== 'File' || !entry.path.startsWith('package/') || relative.includes('\\') ||
        relative.split('/').some(part => !part || part === '.' || part === '..') ||
        seen.has(relative) || seen.size >= 50_000) {
      throw Error('Unexpected or duplicate npm archive entry in ' + label + ': ' + entry.path);
    }
    seen.add(relative);
    const surface = archiveSurface(relative);
    const metadataEntry = surface.file === 'package.json' || relative === 'dist/BUILD.json';
    if (metadataEntry && entry.size > 1024 * 1024) throw Error('Oversized package metadata: ' + label);
    return { retain: metadataEntry, finish(digest, content) {
      files.set(relative, { digest, size: entry.size, executable: Boolean((entry.mode ?? 0) & 0o111) });
      if (content) records.set(relative, content);
    } };
  });
  await pipeline(input, limitedBytes(64 * 1024 * 1024, archiveHash), createGunzip(),
    limitedBytes(256 * 1024 * 1024), members, { signal });
  if ('sha512-' + archiveHash.digest('base64') !== pkg.integrity) throw Error('Framework archive differs from the committed SHA-512: ' + label);
  const metadata = archiveManifest(records.get('package.json'), label);
  if (metadata?.name !== pkg.name || metadata.version !== pkg.version)
    throw Error('Framework archive name or version differs from the lockfile: ' + label);
  const stamp = pkg.name === CORE ? parseBuildStamp(JSON.parse(records.get('dist/BUILD.json')?.toString('utf8') ?? 'null')) : null;
  if (pkg.name === CORE && (!stamp || stamp.dirty !== false || stamp.timeBasis !== 'source'))
    throw Error('The Omnitron build stamp does not confirm its clean release commit: ' + label);
  return { files, nodes: archiveNodes(files, records, metadata), metadata, stamp };
}

/** A reproduced commit is supplied only after building a clean upstream checkout. */
export async function inspectFrameworkArchive(
  pkg: RegistryPackage, input: Readable, signal?: AbortSignal, reproducedCommit?: string,
): Promise<PackageEvidence> {
  const { files, nodes, metadata, stamp } = await inspectFrameworkContents(pkg, input, signal);
  const label = pkg.name + '@' + pkg.version;
  const commit = reproducedCommit ?? metadata.gitHead;
  if (typeof commit !== 'string' || !SHA.test(commit))
    throw Error('No exact source commit in the npm archive for ' + label + '; use a release with a packed gitHead or a linked checkout');
  if (metadata.gitHead !== undefined && metadata.gitHead !== commit)
    throw Error('Framework archive names a different Git commit: ' + label);
  if (stamp && stamp.commit !== commit)
    throw Error('The Omnitron build stamp does not confirm its clean release commit: ' + label);
  return { commit, files, nodes, metadata, ...(metadata.repository !== undefined && { repository: metadata.repository }) };
}

export interface FrameworkArchive {
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  readonly file: string;
}

/** The root gitHead is checked against the release commit before removal. */
function reproducedManifest(metadata: PackageManifest): string {
  const normalized = normalizePackedManifest({ ...metadata });
  delete normalized['gitHead'];
  return JSON.stringify(normalized);
}

/** Bind the archives selected for publication to the independently reproduced
 * SDK. Reuse the bounded archive parser; never extract or execute package code. */
export async function assertReproducedFrameworkArchives(
  prepared: readonly FrameworkArchive[], reproduced: readonly FrameworkArchive[], commit: string, signal?: AbortSignal,
): Promise<{ packages: number; files: number }> {
  if (!SHA.test(commit)) throw Error('Archive comparison requires the exact release commit');
  const inventory = (archives: readonly FrameworkArchive[], label: string): Map<string, FrameworkArchive> => {
    const result = new Map<string, FrameworkArchive>();
    for (const archive of archives) {
      if (!packageName(archive.name) || !archive.version || result.has(archive.name))
        throw Error('Invalid or duplicate ' + label + ' archive: ' + archive.name);
      result.set(archive.name, archive);
    }
    return result;
  };
  const published = inventory(prepared, 'prepared'), rebuilt = inventory(reproduced, 'reproduced');
  if (!published.size || published.size !== rebuilt.size || [...published].some(([name, archive]) => rebuilt.get(name)?.version !== archive.version))
    throw Error('Prepared and reproduced SDK inventories differ');
  let files = 0;
  for (const [name, archive] of published) {
    signal?.throwIfAborted();
    const candidate = rebuilt.get(name)!;
    const original = await inspectFrameworkArchive(archive, createReadStream(archive.file), signal);
    const independent = await inspectFrameworkArchive(candidate, createReadStream(candidate.file), signal, commit);
    if (original.commit !== commit) throw Error('Prepared archive names a different release commit: ' + name);
    if (original.files.size !== independent.files.size) throw Error('Prepared and reproduced archive files differ: ' + name);
    for (const [file, expected] of independent.files) {
      const actual = original.files.get(file);
      const matches = actual && actual.executable === expected.executable && (file === 'package.json'
        ? reproducedManifest(original.metadata) === reproducedManifest(independent.metadata)
        : actual.digest === expected.digest && actual.size === expected.size);
      if (!matches) throw Error('Prepared archive differs from the independently reproduced SDK: ' + name + '/' + file);
    }
    files += original.files.size;
  }
  return { packages: published.size, files };
}

// All packages share the descriptor budget, including concurrent callers.
const checkInstalledFile = pLimit(8);

/** Compare real files in the installation or staged artifact with the archive.
 * Its node_modules edges are checked separately by the closure graph. */
async function verifyTree(root: string, files: Map<string, FileEvidence>): Promise<void> {
  let count = 0;
  const pending: Promise<void>[] = [];
  let failure: { reason: unknown } | undefined;
  async function check(name: string) {
    if (failure) return;
    const expected = files.get(name), location = path.join(root, name);
    const stat = await fs.lstat(location);
    if (!stat.isFile() || !expected || stat.size !== expected.size ||
        (process.platform !== 'win32' && Boolean(stat.mode & 0o111) !== expected.executable) ||
        await sha256File(location) !== expected.digest)
      throw Error('Installed framework file differs from its verified archive: ' + location);
    count++;
  }
  async function visit(subdir: string) {
    for (const item of await fs.readdir(path.join(root, subdir), { withFileTypes: true })) {
      if (failure) throw failure.reason;
      if (!subdir && item.name === 'node_modules') continue;
      const name = path.posix.join(subdir, item.name);
      if (item.isDirectory()) { await visit(name); continue; }
      pending.push(checkInstalledFile(check, name).catch((reason: unknown) => { failure ??= { reason }; }));
      if (pending.length >= 16) await pending.shift();
    }
  }
  // Drain even if traversal itself failed: callers may now remove the tree.
  try { await visit(''); }
  finally { await Promise.all(pending); }
  if (failure) throw failure.reason;
  if (count !== files.size) throw Error('Installed framework is missing files from its verified archive: ' + root);
}

export interface RegistryFrameworkOptions extends RegistryTransportOptions {
  readonly bundle?: RegistryBundle;
  readonly requestedCommit?: string;
  readonly frameworkSource?: FrameworkSource;
  readonly sourceBase: string;
  readonly run: FrameworkStep;
  readonly sourcePhase?: (source: FrameworkSource, commit: string) => void;
}

export async function resolveRegistryFramework(packages: RegistryPackage[], options: RegistryFrameworkOptions): Promise<RegistryFramework> {
  const verified = new Map<string, PackageEvidence>();
  let commit: string | undefined;
  for (const pkg of packages) {
    const archive = await registryArchive(pkg, options);
    if (commit && archive.commit !== commit) throw Error('Registry framework packages were built from different commits: ' + pkg.name);
    commit = archive.commit;
    verified.set(pkg.name, archive);
  }
  if (!commit || !verified.has(CORE)) throw Error('The lockfile lacks an attested Omnitron package');
  if (options.requestedCommit !== undefined && options.requestedCommit !== commit) throw Error('--omni-commit must match the full registry source commit ' + commit);
  const selected = options.frameworkSource !== undefined ? parseFrameworkSource(options.frameworkSource) : defaultFrameworkSource(verified.get(CORE)!.repository);
  options.sourcePhase?.(selected, commit);
  let source: ReleaseSource;
  if (selected.ref) {
    source = await checkoutFrameworkSource(path.join(options.scratch, 'source-proof'), {
      source: selected, commit, sourceBase: options.sourceBase, env: options.env, run: options.run,
      ...(options.signal && { signal: options.signal }),
    });
  } else {
    source = { repo: selected.repository, commit, onRemote: await sourcePublication(options.checkout,
      frameworkRepositoryLocation(selected.repository, options.sourceBase), commit, { ...(options.signal && { signal: options.signal }) }) };
  }
  return verifiedFramework({ ...source, registry: { packages } }, verified);
}

export async function verifyFrameworkPackageFiles(evidence: Pick<PackageEvidence, 'nodes'>, directory: string): Promise<void> {
  const visited = new Set<string>();
  async function verify(installed: string, packed: string): Promise<void> {
    const real = await fs.realpath(installed), identity = packed + '\0' + real;
    if (visited.has(identity)) return;
    visited.add(identity);
    const node = evidence.nodes.get(packed)!;
    await verifyTree(real, node.files);
    for (const [dependency, target] of node.dependencies) {
      const resolved = await resolveInstalledDependency(real, dependency);
      if (!resolved) throw Error('Installed bundled dependency is missing: ' + dependency);
      await verify(resolved, target);
    }
  }
  await verify(directory, '');
}

export function verifiedFramework(source: ReleaseSource, verified: ReadonlyMap<string, PackageEvidence>): RegistryFramework {
  return {
    source,
    async verifyPackage(name, directory) {
      const evidence = verified.get(name);
      if (!evidence) throw Error('Framework package is absent from the verified framework lock: ' + name);
      await verifyFrameworkPackageFiles(evidence, directory);
    },
  };
}
