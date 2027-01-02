import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path, { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseAllDocuments } from 'yaml';
import { digest, parseStrict } from '../../data/operations/recovery-observations.js';
import { inspectRegistryCliArtifact } from '../release/artifact-inspection.js';
import { matchesGitBlob } from '../release/source-data.js';
import { readLocalGit, releaseLocation } from '../release/workspace-source.js';
import { isGitOid } from '../shared/git-oid.js';
import { handlerOutput, type HandlerChange } from './recovery-handlers.js';
import type { RecoveryInventory } from './recovery-inventory.js';
import type { RegistryIssuance, RegistryIssuerScope } from './recovery-registry-issuance.js';

export interface RegistryCliPin {
  readonly sdkCommit: string;
  /** SHA-256 over the complete pnpm-lock.yaml blob, including final newline. */
  readonly lockSha256: string;
}
export interface RegistryCliPins {
  readonly incumbent: RegistryCliPin;
  /** Both directly issued candidate and return must use this exact SDK and lock. */
  readonly candidate: RegistryCliPin;
  /** Only changed, paired dist sidecars of the approved TypeScript handlers. */
  readonly sidecars?: readonly HandlerChange[];
  readonly issuance?: RegistryIssuance;
}

export interface RegistryCliReview {
  readonly pins: RegistryCliPins;
  readonly scope: RegistryIssuerScope;
  readonly stores: readonly { root: string; manifestSha256: string }[];
}

function assertPin(pin: RegistryCliPin) {
  if (!pin || Object.keys(pin).sort().join(',') !== 'lockSha256,sdkCommit' ||
      typeof pin.sdkCommit !== 'string' || !/^[a-f0-9]{40}$/.test(pin.sdkCommit) ||
      typeof pin.lockSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(pin.lockSha256))
    throw Error('Invalid direct registry CLI pin');
}

export function assertRegistryCliPins(pins: RegistryCliPins) {
  if (!pins || Object.keys(pins).sort().join(',') !== 'candidate,incumbent' +
      (pins.issuance === undefined ? '' : ',issuance') + (pins.sidecars === undefined ? '' : ',sidecars'))
    throw Error('Invalid direct registry CLI approval');
  assertPin(pins.incumbent);
  assertPin(pins.candidate);
  if (pins.sidecars !== undefined && (!Array.isArray(pins.sidecars) || !pins.sidecars.length || pins.sidecars.length > 768 ||
      pins.sidecars.some(s => !s || Object.keys(s).sort().join(',') !== 'app,candidateSha256,file,recoverySha256' ||
        typeof s.app !== 'string' || typeof s.file !== 'string' || s.candidateSha256 === s.recoverySha256 ||
        ![s.candidateSha256, s.recoverySha256].every(h => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h)))))
    throw Error('Invalid registry CLI sidecar approval');
}

function reviewedSidecars(pins: RegistryCliPins, changes: readonly HandlerChange[]) {
  const seen = new Set<string>();
  return (pins.sidecars ?? []).map(item => {
    const owners = changes.filter(change => change.app === item.app &&
      ['.js.map', '.d.ts', '.d.ts.map'].some(ext => handlerOutput(change.file).slice(0, -3) + ext === item.file));
    const key = JSON.stringify([item.app, item.file]);
    if (owners.length !== 1 || seen.has(key)) throw Error('Unowned or duplicated handler sidecar');
    seen.add(key);
    return { ...item, source: owners[0]!.file };
  });
}

// The source checkouts have already been authenticated against the registered
// history. Verify each physical read against its exact Git tree entry as well.
async function tracked(repository: string, commit: string, paths: string[]) {
  const tree = await readLocalGit(repository, ['--literal-pathspecs', 'ls-tree', '-rz', '--full-tree', commit, '--', ...paths]);
  const objects = new Map<string, string>(), seen = new Set<string>();
  for (const line of tree.split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) blob (\S+)\t([^\0]+)$/.exec(line);
    if (!match || !isGitOid(match[1]) || match[1].length !== commit.length || objects.size >= 50_000)
      throw Error('Invalid registry CLI source inventory');
    const name = match[2]!, folded = name.normalize('NFC').toLowerCase();
    if (seen.has(folded) || /[\\:\p{Cc}]/u.test(name) || name.split('/').some(part => !part || part === '.' || part === '..'))
      throw Error('Ambiguous registry CLI source path');
    objects.set(name, match[1]!);
    seen.add(folded);
  }
  let budget = 64 * 1024 * 1024;
  return {
    objects,
    async read(name: string) {
      const oid = objects.get(name), file = path.join(repository, name);
      if (!oid || file !== await fs.realpath(file)) throw Error('Untracked registry CLI source');
      const fd = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const stat = await fd.stat();
        if (!stat.isFile() || stat.size > Math.min(budget, 16 * 1024 * 1024)) throw Error('Invalid CLI source size');
        const bytes = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await fd.read(bytes, length, bytes.length - length, null);
          if (!bytesRead) break;
          length += bytesRead;
        }
        const content = bytes.subarray(0, length);
        if (length !== stat.size || !matchesGitBlob(content, oid)) throw Error('Source changed since Git review');
        budget -= length;
        return content;
      } finally { await fd.close(); }
    },
  };
}

interface RegistryLock {
  importers: Record<string, { dependencies?: Record<string, { version: string }> }>;
  packages: Record<string, { resolution?: { integrity?: string } }>;
}

const integrity = (hash: unknown) => typeof hash === 'string' && /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(hash);

/** pnpm can prepend a separately locked package manager. Neither a second
 * workspace nor a package-manager graph placed last can supply app edges. */
export function registryCliLock(bytes: Uint8Array, expected: string): RegistryLock {
  if (digest(bytes) !== expected) throw Error('Unapproved lockfile');
  const docs = parseAllDocuments(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (docs.length < 1 || docs.length > 2 || docs.some(doc => doc.errors.length || doc.warnings.length))
    throw Error('Invalid registry lockfile documents');
  const parsed = docs.map(doc => doc.toJS({ maxAliasCount: 0 }));
  const mapping = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (parsed.some(doc => doc?.lockfileVersion !== '9.0' || !mapping(doc.importers) || !mapping(doc.packages)))
    throw Error('Invalid registry lockfile inventory');
  if (parsed.length === 2) {
    const manager = parsed[0], root = manager.importers['.'];
    const version = root?.packageManagerDependencies?.pnpm?.version;
    const entry = 'pnpm@' + version;
    const packages = Object.keys(manager.packages).sort();
    if (Object.keys(manager).sort().join(',') !== 'importers,lockfileVersion,packages,snapshots' ||
        typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) ||
        !isDeepStrictEqual(manager.importers, { '.': { configDependencies: {},
          packageManagerDependencies: { pnpm: { specifier: version, version } } } }) ||
        !packages.includes(entry) || !mapping(manager.snapshots) ||
        !isDeepStrictEqual(packages, Object.keys(manager.snapshots).sort()) ||
        packages.some(name => !integrity(manager.packages[name]?.resolution?.integrity) ||
          (name !== entry && (!/^@pnpm\/exe\.[\w-]+@\d+\.\d+\.\d+$/.test(name) || !name.endsWith('@' + version)))))
      throw Error('Expected a package-manager-only first lockfile document');
  }
  const workspace = parsed.at(-1);
  if (!Object.keys(workspace.importers).length || Object.values(workspace.importers).some(item =>
    !mapping(item) || Object.hasOwn(item, 'packageManagerDependencies') || Object.hasOwn(item, 'configDependencies')))
    throw Error('Invalid application lockfile document');
  return workspace;
}

async function inspectVersion(inventory: RecoveryInventory, store: RegistryCliReview['stores'][number],
  pin: RegistryCliPin, changes: readonly HandlerChange[], sidecars: ReturnType<typeof reviewedSidecars> = [], returning = false) {
  const { source: { manifest, root } } = inventory;
  const registry = manifest.omni.registry;
  if (inventory.imported || !registry || manifest.omni.commit !== pin.sdkCommit)
    throw Error('Unapproved SDK commit');
  const { root: repository } = await releaseLocation(root);
  const workspace = manifest.project.workspace ?? manifest.project.directory ?? '.';
  const commit = manifest.project.commit, lockPath = posix.join(workspace, 'pnpm-lock.yaml');
  const bytes = await (await tracked(repository, commit, [lockPath])).read(lockPath);
  const lock = registryCliLock(bytes, pin.lockSha256);
  const sdk = new Map(registry.packages.map(pkg => [pkg.name, pkg.version]));
  const proofs = new Map<string, { graph: string; outputs: Map<string, string>; unchanged: string | undefined }>();
  const protectedFiles = new Set<string>(), databases = new Map<string, string>();
  for (const artifact of manifest.artifacts) {
    const { app, packageSource: pkg, launch, requestOnlyLaunch } = artifact;
    if (!pkg || pkg.migrationPrograms?.length !== 1 || pkg.migrationPrograms[0]?.mode !== 'script' ||
        artifact.origin || artifact.esbuildRecoverySha256 || launch?.mode !== 'bootstrap' || !requestOnlyLaunch)
      throw Error('Expected one directly sealed CLI and both bootstrap entries');
    const packagePath = posix.join(pkg.directory, 'package.json'), prefix = posix.join(pkg.directory, 'src');
    const files = await tracked(repository, commit, [prefix, packagePath]);
    if (files.objects.get(packagePath) !== pkg.manifestBlob) throw Error('Unconfirmed registry package');
    const meta = parseStrict(await files.read(packagePath)) as { name: string; version: string; type: string;
      dependencies?: Record<string, string> };
    if (!meta.name || meta.version !== artifact.version || meta.type !== 'module') throw Error('Unexpected registry package identity');
    const direct = new Map<string, string>();
    const importer = lock.importers[posix.relative(workspace, pkg.directory) || '.'];
    for (const [name, dep] of Object.entries(importer?.dependencies ?? {})) {
      const version = dep.version.split('(')[0]!;
      if (Object.hasOwn(meta.dependencies ?? {}, name) && integrity(lock.packages[name + '@' + version]?.resolution?.integrity))
        direct.set(name, version);
    }
    const paths = [...files.objects.keys()].filter(name => name !== packagePath).map(name => posix.relative(pkg.directory, name));
    if (paths.some(name => !name.startsWith('src/') || /\/(?:node_modules|package\.json)(?:\/|$)/i.test(name)))
      throw Error('Unexpected source package boundary');
    const source = { paths, read: (name: string) => files.read(posix.join(pkg.directory, name)) };
    const changed = changes.filter(change => change.app === app).map(change => handlerOutput(change.file));
    const derived = sidecars.filter(item => item.app === app)
      .map(item => ({ path: item.file, source: item.source, sha256: returning ? item.recoverySha256 : item.candidateSha256 }));
    const { inspection, graph, unchangedSha256 } = await inspectRegistryCliArtifact(manifest.id, artifact, store.root, source,
      { name: meta.name, version: meta.version, commit: pin.sdkCommit, sdk, direct }, changed, derived);
    if (inspection.manifestSha256 !== store.manifestSha256 || inspection.producer.manifestSha256 !== store.manifestSha256 ||
        graph.defaultDatabase !== app || [...databases.values()].includes(graph.envPrefix))
      throw Error('Registry application or migration owner differs');
    databases.set(app, graph.envPrefix);
    for (const name of [...graph.files, launch.file, requestOnlyLaunch.file])
      protectedFiles.add(posix.join(pkg.directory, name));
    const outputs = new Map<string, string>();
    for (const file of changed) {
      const sha256 = inspection.files.find(f => f.path === file)?.sha256;
      if (!sha256 || !unchangedSha256 || outputs.has(file)) throw Error('Missing handler output');
      outputs.set(file, sha256);
    }
    proofs.set(app, { graph: graph.graphSha256, outputs, unchanged: unchangedSha256 });
  }
  return { proofs, protectedFiles, databases };
}

export async function reviewRegistryCliGraphs(inventory: RecoveryInventory, store: RegistryCliReview['stores'][number],
  pin: RegistryCliPin) {
  assertPin(pin);
  const { proofs, databases } = await inspectVersion(inventory, store, pin, []);
  return [...proofs.keys()].sort().map(app => ({
    app, graphSha256: proofs.get(app)!.graph, envPrefix: databases.get(app)!, defaultDatabase: app,
  }));
}

/** Reconstruct the script loader for every role, even if the older packer
 * could not describe it. A supplied graph remains subject to the usual checks.
 * Never modify a manifest or grant a general exception to missing graphs. */
export async function verifyRegistryCliTriple(inventories: readonly RecoveryInventory[], review: RegistryCliReview,
  changes: readonly HandlerChange[]) {
  const { pins, stores } = review;
  assertRegistryCliPins(pins);
  if (stores.length !== 3 || inventories.length !== 3 || !Array.isArray(changes) || !changes.length || changes.length > 256 ||
      changes.some(change => typeof change.file !== 'string' || !/^src\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.ts$/.test(change.file)))
    throw Error('Invalid registry CLI rehearsal');
  const [a, b, c] = inventories;
  const sidecars = reviewedSidecars(pins, changes);
  const candidate = b!.source.manifest, recovery = c!.source.manifest;
  if (candidate.builtWith.omnitron !== recovery.builtWith.omnitron || !isDeepStrictEqual(candidate.statics, recovery.statics))
    throw Error('Registry return builder or static declarations changed');
  const prior = await inspectVersion(a!, stores[0]!, pins.incumbent, []);
  const next = await inspectVersion(b!, stores[1]!, pins.candidate, changes, sidecars);
  const back = await inspectVersion(c!, stores[2]!, pins.candidate, changes, sidecars, true);
  if (!isDeepStrictEqual(prior.databases, next.databases) || !isDeepStrictEqual(next.databases, back.databases))
    throw Error('Migration environment binding changed');
  for (const [app, current] of next.proofs) {
    const returned = back.proofs.get(app);
    if (!returned || current.graph !== returned.graph || current.unchanged !== returned.unchanged ||
        current.outputs.size !== returned.outputs.size ||
        [...current.outputs].some(([file, sha]) => !returned.outputs.has(file) || returned.outputs.get(file) === sha))
      throw Error('Unreviewed migration or handler archive difference');
  }
  return new Set([...prior.protectedFiles, ...next.protectedFiles, ...back.protectedFiles]);
}
