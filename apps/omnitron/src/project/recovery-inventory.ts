import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, encoded, parseStrict, recoveryHistory } from '../../data/operations/recovery-observations.js';
import { readFrameworkLayout } from '../release/layout.js';
import type { ReleaseManifest } from '../release/manifest.js';
import { committedMigrationSources, releaseMigrationSources } from '../release/migrations.js';
import { artifactReleaseContexts, assertImportableArtifact, importedReleaseRefusal } from '../release/origin.js';
import { assertReleaseTarget } from '../release/target-runtime.js';
import { readLocalGit, releaseLocation, releaseWorkspaceDirectory } from '../release/workspace-source.js';
import { isGitOid } from '../shared/git-oid.js';
import { RecoveryInputDifference, verifyRecoveryConsumerSources } from './recovery-consumer-source.js';
import type { RegistryIssuerHistory } from './recovery-registry-issuance.js';

type Source = { manifest: ReleaseManifest; root: string };
const location = (name?: string) => name === '.' || name === undefined ? '' : name;
const configuration = (m: ReleaseManifest) => location(m.project.directory);
const workspace = (m: ReleaseManifest) => location(m.project.workspace ?? m.project.directory);
const frameworkCommit = /^[a-f0-9]{40}$/;
type ProofStage = 'consumer-inventory' | 'import-history' | 'producer-lineage' | 'producer-inventory' |
  'producer-workspace' | 'producer-sdk' | 'producer-files' | 'producer-history' | 'producer-package' |
  'producer-ownership' | 'producer-program' |
  'consumer-location' | 'artifact-membership' | 'import-evidence' | 'release-target' | 'producer-sdk-changed' |
  'consumer-sdk-changed' | 'producer-tree' | 'consumer-tree' | 'repository-identity' |
  'producer-selection' | 'release-lineage' | 'producer-gates' | 'application-binding' | 'no-added-migrations' |
  'migration-graph-unavailable' | 'handler-changes' | 'handler-archives' | 'esbuild-recovery' | 'registry-cli' | 'registry-issuance';

export interface HistoryComparison {
  recorded: number;
  observed: number;
  unrecorded: number;
  absent: number;
  changed: number;
}

/** The offline SDK returns this stage without disclosing repository paths or Git output. */
export class RecoveryProofFailure extends Error {
  constructor(readonly stage: ProofStage, error: unknown, readonly comparison?: HistoryComparison) {
    super(error instanceof Error ? error.message : stage);
  }
}

export async function checkRecoveryProof<T>(stage: ProofStage, read: () => T | Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    if (error instanceof RecoveryInputDifference || error instanceof RecoveryProofFailure) throw error;
    throw new RecoveryProofFailure(stage, error);
  }
}

/** Reproduce the builder's lock selection rather than guessing the workspace
 * from the first package. All paths below the Git root use POSIX separators. */
async function scope(repository: string, manifest: ReleaseManifest, requireRegistry: boolean, historical: boolean) {
  const dir = configuration(manifest), prefix = workspace(manifest), commit = manifest.project.commit;
  // Legacy first-party repository roots have no workspace boundary to infer.
  await checkRecoveryProof(historical ? 'producer-workspace' : 'consumer-inventory', async () => {
    if (!isGitOid(commit) || (dir || prefix || requireRegistry
      ? await releaseWorkspaceDirectory(repository, commit, dir) !== prefix
      : await readLocalGit(repository, ['rev-parse', '--verify', commit + '^{commit}']) !== commit))
      throw Error('The committed build workspace differs from the release');
  });
  if (requireRegistry) await checkRecoveryProof(historical ? 'producer-sdk' : 'consumer-inventory', async () => {
    const lock = await readLocalGit(repository, ['cat-file', 'blob', commit + ':' + path.posix.join(prefix, 'pnpm-lock.yaml')]);
    const layout = readFrameworkLayout(lock);
    const packages = manifest.omni.registry?.packages;
    if (!frameworkCommit.test(manifest.omni.commit) || layout.kind !== 'registry' || !packages || manifest.omni.reproduced ||
        !isDeepStrictEqual(layout.packages, [...packages].sort((a, b) => a.name.localeCompare(b.name))))
      throw Error('Recovery requires the exact committed registry SDK inventory');
  });
  return { dir, prefix };
}

async function verifyPackages(repository: string, manifest: ReleaseManifest, historical: boolean, imported: boolean,
  scopeAtIssue: 'whole-workspace' | 'release' = 'whole-workspace') {
  if (!manifest.migrations || manifest.artifactFailures?.length)
    throw Error('Incomplete release inventory: ' + manifest.id);
  const { prefix } = await scope(repository, manifest, imported, historical);
  const packages = manifest.artifacts.filter(a => !a.origin).map(({ app, packageSource: source }) => {
    if (!source || (prefix && source.directory !== prefix && !source.directory.startsWith(prefix + '/')))
      throw Error('Unverified migration producer: ' + app);
    return { app, source, directory: path.posix.relative(prefix || '.', source.directory) || '.' };
  });
  const directories = packages.map(p => p.directory);
  if (new Set(directories).size !== directories.length) throw Error('Ambiguous application package ownership');
  const programs = packages.flatMap(({ source, directory }) =>
    (source.migrationPrograms ?? []).map(program => ({ ...program, directory })));
  const actual = historical
    ? await checkRecoveryProof('producer-files', () => committedMigrationSources(repository, prefix, manifest.project.commit, directories, programs, scopeAtIssue))
    : await releaseMigrationSources(path.join(repository, prefix), manifest.project.commit, directories, programs, 'whole-workspace');
  const recorded = manifest.migrations;
  if (!isDeepStrictEqual(actual.migrations, recorded)) {
    const keys = Object.keys(actual.migrations), expected = Object.keys(recorded);
    throw new RecoveryProofFailure(historical ? 'producer-history' : 'consumer-inventory',
      Error('Git migration inventory differs: ' + manifest.id), {
        observed: keys.length, recorded: expected.length,
        unrecorded: keys.filter(k => !Object.hasOwn(recorded, k)).length,
        absent: expected.filter(k => !Object.hasOwn(actual.migrations, k)).length,
        changed: keys.filter(k => Object.hasOwn(recorded, k) && actual.migrations[k] !== recorded[k]).length,
      });
  }
  const owned = new Set<string>();
  for (const { app, source, directory } of packages) {
    if (!isDeepStrictEqual(actual.packages.get(directory), source))
      throw new RecoveryProofFailure(historical ? 'producer-package' : 'consumer-inventory', Error('Git package provenance differs: ' + app));
    for (const file of Object.keys(source.migrations)) {
      if (!source.migrationPrograms?.length)
        throw new RecoveryProofFailure(historical ? 'producer-program' : 'consumer-inventory', Error('Missing migration program for ' + app));
      owned.add(path.posix.join(directory, file));
    }
  }
  if (Object.keys(actual.migrations).some(file => !owned.has(file)))
    throw new RecoveryProofFailure(historical ? 'producer-ownership' : 'consumer-inventory',
      Error('Migration history contains files outside the accounted application packages'));
  if (historical && scopeAtIssue === 'release') {
    const all = await committedMigrationSources(repository, prefix, manifest.project.commit, directories, programs);
    const extras = Object.fromEntries(Object.entries(all.migrations).filter(([key]) => !Object.hasOwn(recorded, key)));
    if (!isDeepStrictEqual(all.packages, actual.packages) || !isDeepStrictEqual(all.migrations, { ...recorded, ...extras }))
      throw new RecoveryProofFailure('producer-files', Error('Inconsistent historical migration inventories'));
    return { recorded: Object.keys(recorded).length, outside: Object.keys(extras).length, outsideSha256: digest(encoded(extras)) };
  }
  return undefined;
}

/** Neither an embedded manifest nor a local URL can supply a history. */
async function registeredHistory(registeredRoot: string, repository: string, origin: string,
  consumer: ReleaseManifest, producer?: ReleaseManifest) {
  const registered = await releaseLocation(registeredRoot);
  const read = (...args: string[]) => readLocalGit(registered.root, args);
  const graft = await read('rev-parse', '--git-path', 'info/grafts');
  const info = await stat(path.resolve(registered.root, graft)).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  });
  if (registered.configuration !== configuration(consumer) || (info && (!info.isFile() || info.size)) ||
      await read('rev-parse', '--is-shallow-repository') !== 'false' ||
      await read('config', '--get-all', 'remote.origin.url') !== origin)
    throw Error('Unconfirmed recovery producer repository');
  for (const { project: { commit } } of producer ? [producer, consumer] : [consumer]) {
    if (!isGitOid(commit) || commit.length !== consumer.project.commit.length) throw Error('Expected a full release commit');
    const args = ['rev-parse', '--verify', commit + '^{tree}'];
    const tree = await read(...args);
    if (!isGitOid(tree) || tree.length !== commit.length || await read('cat-file', '-t', commit) !== 'commit' ||
        tree !== await readLocalGit(repository, args))
      throw Error('Producer or consumer differs from registered history');
  }
  if (producer) await read('merge-base', '--is-ancestor', producer.project.commit, consumer.project.commit);
}

async function confirmLineage(registeredRoot: string | undefined, repository: string,
  consumer: ReleaseManifest, producer: ReleaseManifest) {
  if (!registeredRoot || consumer.project.repo !== producer.project.repo)
    throw Error('A registered repository and same-repository producer are required');
  await registeredHistory(registeredRoot, repository, consumer.project.repo, consumer, producer);
}

/** Only a declaration that identifies the very bytes selected by this
 * consumer is eligible for a pin-only difference between candidate and return. */
async function verifiedPin(repository: string, consumer: ReleaseManifest, producer: ReleaseManifest) {
  const file = path.posix.join(configuration(consumer), 'selected-release.json');
  const listing = await readLocalGit(repository, ['--literal-pathspecs', 'ls-tree', '--full-tree', '-z',
    consumer.project.commit, '--', file]);
  const match = /^100644 blob (\S+)\t([^\0]+)\0$/.exec(listing);
  if (!match || !isGitOid(match[1]) || match[1].length !== consumer.project.commit.length || match[2] !== file)
    throw Error('Expected a committed, regular producer selection');
  const raw = await readLocalGit(repository, ['cat-file', 'blob', match[1]]);
  const value = parseStrict(raw) as Record<string, unknown>;
  const nativeRevision = value?.['nativeRevision'];
  const { platform, arch } = producer.builtWith.target!;
  if (typeof nativeRevision !== 'string' || !nativeRevision || !isDeepStrictEqual(value, {
    producer: { release: producer.id, manifestSha256: consumer.imports![0]!.sha256 },
    sourceCommit: producer.project.commit, frameworkCommit: producer.omni.commit, target: { platform, arch }, nativeRevision,
  })) throw Error('Committed selection differs from imported producer');
  return { file, value, nativeRevision };
}

async function readContext(source: Source, apps: string[], registeredRoot?: string) {
  const { manifest } = source;
  if (!apps.length || new Set(apps).size !== apps.length ||
      !isDeepStrictEqual(manifest.artifacts.map(a => a.app).sort(), [...apps].sort()))
    throw new RecoveryProofFailure('artifact-membership', Error('Incomplete application inventory: ' + manifest.id));
  const { root, configuration: dir } = await checkRecoveryProof('consumer-location', () => releaseLocation(source.root));
  if (dir !== configuration(manifest) || path.resolve(source.root) !== await realpath(source.root))
    throw new RecoveryProofFailure('consumer-location', Error('Unexpected recovery project directory'));
  const contexts = await checkRecoveryProof('import-evidence', () => artifactReleaseContexts(manifest));
  const imported = contexts.filter(c => c.chain.length);
  const producers = new Map(contexts.map(({ app, artifact, manifest: origin, chain }) => {
    const pkg = artifact.packageSource;
    if (!pkg) throw new RecoveryProofFailure('application-binding', Error('Missing application source: ' + app));
    return [app, { app: artifact.app, imported: !!chain.length, directory: pkg.directory,
      configuration: configuration(origin), workspace: workspace(origin), programs: (pkg.migrationPrograms ?? [])
        .map(program => JSON.stringify([program.mode, program.source, program.release])).sort() }];
  }));
  const shape = { dir, workspace: workspace(manifest), producers };
  await checkRecoveryProof('consumer-inventory', () => verifyPackages(root, manifest, false, !!imported.length));
  const migrations = await checkRecoveryProof('import-history', () => recoveryHistory(manifest));
  if (!imported.length) return { source, shape, migrations };
  const producer = imported[0]!.manifest;
  if (manifest.imports?.length !== 1 || imported.some(c => c.chain.length !== 1 || c.manifest !== producer) ||
      producer.imports?.length || producer.artifacts.some(a => a.origin) ||
      !manifest.gates.length || manifest.gates.some(g => g.status !== 'passed') || importedReleaseRefusal(manifest, apps))
    throw new RecoveryProofFailure('producer-gates', Error('A single directly pinned producer with passing gates is required'));
  for (const artifact of producer.artifacts) {
    if (!imported.some(c => c.artifact === artifact) && artifact.packageSource?.migrationPrograms?.length)
      throw new RecoveryProofFailure('producer-program', Error('Unselected migration program in producer'));
  }
  await checkRecoveryProof('release-target', () => assertReleaseTarget(producer.builtWith.target, manifest.builtWith.target));
  await checkRecoveryProof('producer-lineage', () => confirmLineage(registeredRoot, root, manifest, producer));
  return { source, shape: { ...shape, target: manifest.builtWith.target }, migrations,
    imported: { source: { manifest: producer, root } } };
}

/** This path is shared by deployment and QA. A historical comparison must
 * never substitute a smaller history for the whole-workspace check. */
export async function recoveryInventory(source: Source, apps: string[], registeredRoot?: string) {
  const context = await readContext(source, apps, registeredRoot);
  const { imported, ...rest } = context;
  if (!imported) return { ...rest, imported: undefined };
  const { root, manifest } = imported.source;
  await checkRecoveryProof('producer-inventory', () => verifyPackages(root, manifest, true, true));
  const pin = await checkRecoveryProof('producer-selection', () => verifiedPin(root, source.manifest, manifest));
  return { ...rest, imported: { ...imported, pin } };
}

/** Diagnostics only. Never return an inventory usable for deployment here. */
export async function historicalProducerScope(source: Source, apps: string[], registeredRoot: string) {
  const context = await readContext(source, apps, registeredRoot);
  if (!context.imported) throw new RecoveryProofFailure('import-evidence', Error('Expected an imported release'));
  const { root, manifest } = context.imported.source;
  const comparison = await checkRecoveryProof('producer-inventory', () => verifyPackages(root, manifest, true, true, 'release'));
  if (!comparison) throw Error('Missing producer comparison');
  await checkRecoveryProof('producer-selection', () => verifiedPin(root, source.manifest, manifest));
  return { ...comparison, producer: manifest.id, commit: manifest.project.commit,
    manifestSha256: source.manifest.imports![0]!.sha256, builder: manifest.builtWith.omnitron };
}

export type RecoveryInventory = Awaited<ReturnType<typeof recoveryInventory>>;

/** Only the incumbent itself may be the return image. Read both complete workspaces,
 * including any imported producer, before comparing their common applications. */
export async function verifyExpansionInventory(smaller: Source, larger: Source, original: string[], expanded: string[],
  added: string, registeredRoot: string) {
  const before = await recoveryInventory(smaller, original, registeredRoot);
  const after = await recoveryInventory(larger, expanded, registeredRoot);
  const producers = new Map(after.shape.producers);
  const extra = producers.get(added);
  if (!extra || before.shape.producers.has(added) || !producers.delete(added) || extra.programs.length ||
      !isDeepStrictEqual(before.shape, { ...after.shape, producers }) ||
      !isDeepStrictEqual(before.migrations, after.migrations) ||
      !isDeepStrictEqual(smaller.manifest.builtWith.target, larger.manifest.builtWith.target) ||
      !isDeepStrictEqual(smaller.manifest.omni, larger.manifest.omni) ||
      smaller.manifest.project.repo !== larger.manifest.project.repo)
    throw new RecoveryProofFailure('application-binding', Error('Expansion requires one independent application and unchanged SDK and migration history'));
  for (const artifact of smaller.manifest.artifacts) {
    const next = larger.manifest.artifacts.find(item => item.app === artifact.app);
    // A fresh producer pin is allowed only for the exact same artifact and package.
    if (!next || !isDeepStrictEqual({ ...artifact, origin: artifact.origin?.app }, { ...next, origin: next.origin?.app }))
      throw new RecoveryProofFailure('application-binding', Error('Expansion changes a retained application: ' + artifact.app));
  }
}

/** Check one direct issuance. A standalone audit has no other target to
 * compare to, but still requires a complete target and sealed closures. */
export async function verifyDirectIssue(inventory: RecoveryInventory, registeredRoot: string,
  original = inventory.source.manifest, next = inventory.source.manifest, history?: RegistryIssuerHistory) {
  const { root, manifest } = inventory.source;
  const { root: repository } = await releaseLocation(root);
  await checkRecoveryProof('producer-gates', () => {
    if (inventory.imported || manifest.imports?.length || !manifest.gates.length || manifest.gates.some(g => g.status !== 'passed'))
      throw Error('Direct recovery requires a complete release with passing gates');
    for (const artifact of manifest.artifacts) assertImportableArtifact(manifest, artifact);
  });
  await checkRecoveryProof('release-target', () => assertReleaseTarget(next.builtWith.target, manifest.builtWith.target));
  await scope(repository, manifest, true, false);
  await checkRecoveryProof('release-lineage', async () => {
    const origin = history === undefined ? original.project.repo :
      await (await import('./recovery-registry-issuance.js')).registeredIssuerOrigin(history, inventory.source, registeredRoot);
    await registeredHistory(registeredRoot, repository, origin, manifest);
    if (!isGitOid(original.project.commit) || original.project.commit.length !== manifest.project.commit.length)
      throw Error('Expected a full original release commit');
    await readLocalGit(registeredRoot, ['merge-base', '--is-ancestor', original.project.commit, manifest.project.commit]);
  });
}

/** The same repository, gate, target and registry proofs are required when
 * the application builder issued the release directly. There is no second
 * producer tree or consumer pin to exempt from the handler comparison. */
export async function verifyHandlerLineage(before: RecoveryInventory, candidate: RecoveryInventory,
  recovery: RecoveryInventory, registeredRoot: string, history?: RegistryIssuerHistory) {
  if (before.imported || candidate.imported || recovery.imported)
    return verifyImportedLineage(before, candidate, recovery, registeredRoot);
  const original = before.source.manifest, next = candidate.source.manifest;
  for (const inventory of [before, candidate, recovery])
    await verifyDirectIssue(inventory, registeredRoot, original, next, history);
  if (!isDeepStrictEqual(next.omni, recovery.source.manifest.omni))
    throw new RecoveryProofFailure('consumer-sdk-changed', Error('Direct release SDK evidence differs'));
  return undefined;
}

export async function verifyRecoveryInputs(before: RecoveryInventory, candidate: RecoveryInventory, recovery: RecoveryInventory,
  registeredRoot?: string): Promise<void> {
  const left = candidate.imported, right = recovery.imported;
  if (!left || !right) {
    if (left || right) throw Error('The producer source changed');
    return checkRecoveryProof('consumer-tree', () => verifyRecoveryConsumerSources(candidate.source, recovery.source));
  }
  await verifyImportedLineage(before, candidate, recovery, registeredRoot);
  await checkRecoveryProof('producer-tree', () => verifyRecoveryConsumerSources(left.source, right.source, undefined, 'producer'));
  const a = left.pin, b = right.pin;
  return checkRecoveryProof('consumer-tree', () => verifyRecoveryConsumerSources(candidate.source, recovery.source, (file, oldText, newText) =>
    file === a.file && file === b.file && a.nativeRevision === b.nativeRevision &&
    isDeepStrictEqual(parseStrict(oldText), a.value) && isDeepStrictEqual(parseStrict(newText), b.value)));
}

export async function verifyImportedLineage(before: RecoveryInventory, candidate: RecoveryInventory,
  recovery: RecoveryInventory, registeredRoot?: string) {
  const left = candidate.imported, right = recovery.imported;
  if (!left || !right || !before.imported || !registeredRoot) throw Error('Incomplete producer lineage');
  // The return may be a sibling of the candidate. Both must descend from
  // the incumbent on both sides of the import boundary.
  for (const version of [candidate, recovery]) {
    for (const [from, to] of [[before.source, version.source],
      [before.imported.source, version.imported!.source]] as const) {
      await checkRecoveryProof('release-lineage', () => readLocalGit(registeredRoot, ['merge-base', '--is-ancestor',
        from.manifest.project.commit, to.manifest.project.commit]));
    }
  }
  if (!isDeepStrictEqual(left.source.manifest.omni, right.source.manifest.omni))
    throw new RecoveryProofFailure('producer-sdk-changed', Error('Producer SDK evidence differs'));
  if (!isDeepStrictEqual(candidate.source.manifest.omni, recovery.source.manifest.omni))
    throw new RecoveryProofFailure('consumer-sdk-changed', Error('Consumer SDK evidence differs'));
  return { left, right };
}
