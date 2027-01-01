import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { previousPrismLayout, readFrameworkLayout, type FrameworkLayout, type VendoredPackage } from './layout.js';
import { previousRegistryPatch, type PreviousPatch } from './previous-registry.js';
import { verifyCommittedArchive } from './vendored-framework.js';
import { bundledDependencyNames, inspectFrameworkArchive, inspectFrameworkContents, verifyFrameworkPackageFiles } from './registry-framework.js';
import { installedGraph, requiresInstalledDependency, type InstalledPackage } from './installed-graph.js';
import { resolveInstalledDependency } from './package-resolution.js';

interface SdkImporter {
  directory: string;
  manifest: {
    dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  };
}

type DependencyMap<T> = {
  dependencies?: Record<string, T>;
  optionalDependencies?: Record<string, T>;
  devDependencies?: Record<string, T>;
};
interface SdkLock {
  importers: Record<string, DependencyMap<{ version: string }>>;
  packages: Record<string, { name?: string; version?: string; resolution?: { integrity?: string } }>;
  snapshots: Record<string, DependencyMap<string>>;
}

/** Follow the peer snapshot selected by each importer through the actual Node
 * resolutions. An installed lock receipt alone cannot detect a redirected link. */
function verifySnapshotBindings(graph: InstalledPackage[], roots: { directory: string; name: string; ref: string }[], lock: SdkLock) {
  const ids = new Map(graph.map((node, id) => [node.root, id]));
  const visited = new Set<string>();
  function visit(id: number, name: string, ref: string) {
    // Workspace links have their own importers and can omit a package version.
    if (ref.startsWith('link:')) {
      if (graph[id]!.metadata.name.startsWith('@omnitron-dev/')) throw Error('A framework dependency must resolve to its committed archive: ' + name);
      return;
    }
    const key = Object.hasOwn(lock.snapshots, name + '@' + ref) ? name + '@' + ref : ref.replace(/^npm:/, '');
    const pair = id + '\0' + key;
    if (visited.has(pair)) return;
    visited.add(pair);
    const node = graph[id]!, locator = key.split('(')[0]!, snapshot = lock.snapshots[key];
    const pkg = lock.packages[locator], prefix = node.metadata.name + '@';
    if (!pkg || !snapshot || !(locator.startsWith(prefix) || pkg.name === node.metadata.name) ||
        (pkg.version ?? locator.slice(prefix.length)) !== node.metadata.version)
      throw Error(`Installed dependency differs from its committed snapshot: ${name} → ${ref} (found ${node.metadata.name}@${node.metadata.version})`);
    const bundled = node.metadata.name.startsWith('@omnitron-dev/') ? bundledDependencyNames(node.metadata) : [];
    for (const [dependency, target] of node.dependencies) {
      const next = snapshot.optionalDependencies?.[dependency] ?? snapshot.dependencies?.[dependency];
      // pnpm may record an independent graph for a package shipped inside
      // the SDK. Never use that graph for the archive's private copy.
      // installedGraph still follows every physical edge, including bundles.
      if (bundled.includes(dependency) && !dependency.startsWith('@omnitron-dev/') &&
          graph[target]!.root === path.join(node.root, 'node_modules', dependency) &&
          graph[target]!.metadata.name === dependency) continue;
      if (next !== undefined) visit(target, dependency, next);
    }
  }
  for (const { directory, name, ref } of roots) visit(ids.get(directory)!, name, ref);
}

async function verifyWorkingArchive(root: string, pkg: VendoredPackage, size: number) {
  const file = path.join(root, pkg.file);
  if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile())
    throw Error('The working SDK archive must be a physical regular file: ' + pkg.file);
  const input = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await input.stat();
    if (stat.isFile() && stat.size === size) {
      const hash = createHash('sha512');
      let read = 0;
      for await (const chunk of input.createReadStream({ end: size })) {
        read += chunk.length;
        hash.update(chunk);
      }
      if (read === size && 'sha512-' + hash.digest('base64') === pkg.integrity) return;
    }
    throw Error('The working SDK archive differs from its committed Git blob: ' + pkg.file);
  } finally { await input.close(); }
}

// Registry receipts locate the bytes. Only the consumer's committed integrity
// pins authorize them. Keep external inputs separate from recoverable outputs.
async function physicalInput(file: string, limit: number) {
  if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile())
    throw Error('Expected a regular registry release artifact: ' + file);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > limit) throw Error('Invalid registry release artifact size');
    const bytes = await handle.readFile();
    if (bytes.length !== stat.size) throw Error('Registry release artifact changed during inspection');
    return bytes;
  } finally { await handle.close(); }
}

// Only the result of the deterministic tar parser can be shared. Every user
// must independently open the physical archive and prove the same bytes. Keep
// mutable patch reproductions, release inventory and installed trees out.
const archiveParses = new WeakMap<object, Map<string, ReturnType<typeof inspectFrameworkArchive>>>();
async function registryEvidence(pkg: Parameters<typeof inspectFrameworkArchive>[0], bytes: Buffer, scope?: object) {
  if (!scope) return inspectFrameworkArchive(pkg, Readable.from(bytes));
  let parses = archiveParses.get(scope);
  if (!parses) {
    parses = new Map();
    archiveParses.set(scope, parses);
  }
  const key = JSON.stringify([pkg.name, pkg.version, pkg.integrity]);
  const parsed = parses.get(key);
  if (parsed) {
    if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== pkg.integrity)
      throw Error('Framework archive differs from the committed SHA-512: ' + pkg.name);
    return parsed;
  }
  const pending = inspectFrameworkArchive(pkg, Readable.from(bytes));
  if (parses.size >= 64) return pending;
  parses.set(key, pending);
  try { return await pending; }
  catch (error) { parses.delete(key); throw error; }
}

export async function inspectRegistrySdk(root: string, distribution: string, projectCommit: string, directory: string, archiveScope?: object) {
  const layout = readFrameworkLayout(distribution, { requireCore: false });
  return inspectRegistryFiles(root, layout, projectCommit, directory, undefined, archiveScope);
}

/** A separately reviewed predecessor can have a reproducible Prism backport.
 * No release, restore-to-registry or target inspection uses this entry point. */
export async function inspectPreviousRegistrySdk(root: string, distribution: string, projectCommit: string,
  directory: string, patch: PreviousPatch) {
  const layout = previousPrismLayout(distribution, patch.name, patch.digest);
  return inspectRegistryFiles(root, layout, projectCommit, directory, await previousRegistryPatch(root, projectCommit, patch));
}

async function inspectRegistryFiles(root: string, layout: FrameworkLayout, projectCommit: string, directory: string,
  patch?: Awaited<ReturnType<typeof previousRegistryPatch>>, archiveScope?: object) {
  if (layout.kind !== 'registry' || !layout.packages.length || !path.isAbsolute(directory) ||
      await fs.realpath(directory) !== directory || !(await fs.lstat(directory)).isDirectory())
    throw Error('Expected a registry SDK lock and a physical release directory');
  const receipt = path.join(directory, 'release.json');
  const bytes = await physicalInput(receipt, 1024 * 1024);
  const { schema, artifacts, commit, version } = JSON.parse(bytes.toString('utf8'));
  if (schema !== 1 || !Array.isArray(artifacts) || !/^[a-f0-9]{40}$/.test(commit) ||
      new Set(artifacts.map(row => row.name)).size !== artifacts.length)
    throw Error('Invalid registry SDK inventory');
  const verified = new Map<string, Awaited<ReturnType<typeof inspectFrameworkArchive>>>();
  const files: { pkg: VendoredPackage; size: number }[] = [];
  let rollbackPatch: Awaited<ReturnType<NonNullable<typeof patch>['reproduce']>> | undefined;
  for (const pkg of layout.packages) {
    const file = encodeURIComponent(pkg.name) + '.tgz';
    const entry = artifacts.find(row => row.name === pkg.name);
    if (pkg.version !== version || entry?.version !== version || entry.integrity !== pkg.integrity ||
        entry.file !== file || verified.has(pkg.name))
      throw Error('Registry SDK inventory differs from the committed lock: ' + pkg.name);
    const archive = await physicalInput(path.join(directory, file), 128 * 1024 * 1024);
    const evidence = await registryEvidence(pkg, archive, patch ? undefined : archiveScope);
    if (evidence.commit !== commit) throw Error('Registry SDK source revision differs: ' + pkg.name);
    if (patch && pkg.name === '@omnitron-dev/prism') rollbackPatch = await patch.reproduce(archive, evidence);
    verified.set(pkg.name, evidence);
    files.push({ pkg: { ...pkg, file }, size: archive.length });
  }
  if (patch && !rollbackPatch) throw Error('Missing previous registry patch evidence');
  return {
    projectCommit, frameworkCommit: commit as string,
    ...(rollbackPatch && { rollbackPatch }),
    release: { directory, sha256: createHash('sha256').update(bytes).digest('hex') },
    archives: [receipt, ...files.map(({ pkg }) => path.join(directory, pkg.file))],
    async verifyWorkingArchives() {
      if (patch) await patch.verify();
      if (!bytes.equals(await physicalInput(receipt, 1024 * 1024))) throw Error('Registry SDK inventory changed');
      for (const item of files) await verifyWorkingArchive(directory, item.pkg, item.size);
    },
    verifyInstallation: installationVerifier(root, verified, true),
  };
}

export async function inspectVendoredSdk(root: string, distribution: string, projectCommit: string) {
  const layout = readFrameworkLayout(distribution, { requireCore: false });
  if (layout.kind !== 'vendored') throw Error('The project requires committed vendored SDK archives');
  const verified = new Map<string, Awaited<ReturnType<typeof inspectFrameworkContents>>>();
  const revisions = new Set<string>();
  const sizes = new Map<string, number>();
  for (const pkg of layout.packages) {
    const bytes = await verifyCommittedArchive(root, projectCommit, pkg);
    sizes.set(pkg.name, bytes.length);
    await verifyWorkingArchive(root, pkg, bytes.length);
    const evidence = await inspectFrameworkContents(pkg, Readable.from(bytes));
    if (evidence.stamp) revisions.add(evidence.stamp.commit);
    if (evidence.metadata.gitHead !== undefined) revisions.add(evidence.metadata.gitHead);
    verified.set(pkg.name, evidence);
  }
  if (revisions.size > 1 || [...revisions].some(value => !/^[a-f0-9]{40}$/.test(value)))
    throw Error('The committed framework archives disagree about their SDK source revision');

  return {
    projectCommit, frameworkCommit: [...revisions][0],
    async verifyWorkingArchives() {
      for (const pkg of layout.packages) await verifyWorkingArchive(root, pkg, sizes.get(pkg.name)!);
    },
    // The before-image can live in a consumer whose committed inputs have
    // already advanced. Its package bytes still have to match this checkout.
    archives: layout.packages.map(pkg => path.join(root, pkg.file)),
    verifyInstallation: installationVerifier(root, verified, false),
  };
}

function installationVerifier(root: string, verified: ReadonlyMap<string, Parameters<typeof verifyFrameworkPackageFiles>[0]>, requireAll: boolean) {
  return async (importers: SdkImporter[], allowedModules: string[], lock: SdkLock, installationRoot = root) => {
    if (installationRoot !== root || requireAll) {
      for (const base of [installationRoot, ...allowedModules, ...importers.map(item => item.directory)]) {
        if ((base !== installationRoot && !base.startsWith(installationRoot + path.sep)) ||
            await fs.realpath(base) !== base || !(await fs.lstat(base)).isDirectory())
          throw Error('Expected physical workspace-owned SDK installation paths');
      }
    }
    const covered = new Set<string>();
    for (const node of await isolatedFrameworkPackages(installationRoot, importers, allowedModules, lock)) {
      const name = node.metadata.name;
      const evidence = verified.get(name);
      if (!evidence) throw Error('Installed framework package is absent from the committed SDK lock: ' + name);
      await verifyFrameworkPackageFiles(evidence, node.root);
      covered.add(name);
    }
    if (requireAll && covered.size !== verified.size) throw Error('Not every locked registry SDK package was installed');
  };
}

/** Shared installation proof for running consumers. Registry isolation checks
 * physical resolution and locked identities. Vendored SDKs also verify bytes. */
export async function isolatedFrameworkPackages(root: string, importers: SdkImporter[], allowedModules: string[], lock: SdkLock) {
  const workspaces = new Set(importers.map(importer => importer.directory)), roots = new Set<string>();
  const bindings: { directory: string; name: string; ref: string }[] = [];
  for (const { directory, manifest } of importers) {
    const importer = lock.importers[path.relative(root, directory).split(path.sep).join('/') || '.']!;
    const locked = { ...importer.dependencies, ...importer.optionalDependencies, ...importer.devDependencies };
    const declared = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies, ...manifest.devDependencies };
    for (const name of Object.keys(declared)) {
      const location = await resolveInstalledDependency(directory, name);
      if (!location) {
        if (requiresInstalledDependency(manifest, name)) throw Error('Missing installed dependency: ' + directory + ' → ' + name);
        continue;
      }
      const real = await fs.realpath(location);
      if (workspaces.has(real)) continue;
      roots.add(real);
      if (locked[name]) bindings.push({ directory: real, name, ref: locked[name].version });
    }
  }
  const graph = await installedGraph([...roots], undefined, [root, ...allowedModules]);
  verifySnapshotBindings(graph, bindings, lock);
  const framework: InstalledPackage[] = [];
  for (const node of graph) {
    for (const [name, target] of node.dependencies) {
      if (name.startsWith('@omnitron-dev/') && graph[target]!.metadata.name !== name)
        throw Error('Installed dependency resolves to a different framework package: ' + name);
    }
    const name = node.metadata.name;
    if (!name.startsWith('@omnitron-dev/')) continue;
    if (!allowedModules.some(base => node.root.startsWith(base + path.sep)))
      throw Error('Installed framework dependency escapes the pnpm installation: ' + name);
    framework.push(node);
  }
  return framework;
}
