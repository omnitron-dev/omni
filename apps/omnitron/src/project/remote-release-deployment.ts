import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ReleaseManifest } from '../release/manifest.js';
import { importedMigrationDifferences, changedReleasedMigrations, releaseMigrationSources } from '../release/migrations.js';
import { checkRecoveryProof, recoveryInventory, RecoveryProofFailure, verifyRecoveryInputs, type HistoryComparison } from './recovery-inventory.js';
import { RecoveryInputDifference } from './recovery-consumer-source.js';
import { verifyRecoveryRepository } from '../release/source.js';
import type { IStackInfo, ReleaseMigrationHistory, RemoteDeploymentPhase, RemoteReleaseDeployment, SelectedRelease, StackLaunchConfirmation } from '../shared/dto/project.js';
import { readStackRelease, readStackStart } from '../shared/release-reading.js';

/** Only immutable identities and native operation receipts belong in the controller journal. */
export interface RemoteDeploymentOperation {
  review: RemoteReleaseDeployment;
  priorSelection: string;
  priorStop: string | null;
  phase: RemoteDeploymentPhase | 'confirmed';
  stopId?: string;
  selectionDigest?: string;
  /** A settled failure before application migrations or launch. Absence is inconclusive. */
  startRefusal?: 'frontend' | 'installation' | 'gateway';
}

/** Every transfer settled before the migration and launch phases were entered. */
export class InstallationIncomplete extends Error {}

type ReleaseSource = { manifest: ReleaseManifest; root: string };

/** Use the same Git inputs as the builder. A present but incomplete inventory cannot authorize a return. */
async function migrations(source: ReleaseSource) {
  const { manifest } = source;
  const packages = manifest.artifacts.flatMap(artifact => artifact.packageSource && !artifact.origin
    ? [path.posix.relative(manifest.project.directory ?? '.', artifact.packageSource.directory) || '.'] : []);
  const observed = (await releaseMigrationSources(source.root, manifest.project.commit, packages)).migrations;
  if (manifest.migrations) {
    const differences = [...changedReleasedMigrations(observed, manifest.migrations), ...changedReleasedMigrations(manifest.migrations, observed)];
    if (differences.length) throw new DeploymentMigrationRefusal('provenance-unavailable', differences,
      'The release migration inventory differs from its exact Git source');
  }
  return observed;
}

export class DeploymentMigrationRefusal extends Error {
  readonly history: ReleaseMigrationHistory;
  constructor(kind: ReleaseMigrationHistory['kind'], entries: string[], message: string,
    readonly recoveryIssue?: RecoveryProofFailure['stage'] | 'producer-source-changed' | 'consumer-source-changed',
    readonly inventories?: Readonly<Record<string, HistoryComparison>>) {
    const distinct = [...new Set(entries)].sort();
    super(message + ': ' + distinct.slice(0, 5).join(', '));
    this.history = { kind, total: distinct.length, entries: distinct.slice(0, 20) };
  }
}

/** A working-tree placement has no immutable producer archive. Its Git objects can only attest this workspace. */
export async function verifyRegisteredDeploymentMigrations(registered: { root: string; commit: string | null },
  release: ReleaseSource, apps: string[], returning: boolean): Promise<void> {
  if (!registered.commit) throw new DeploymentMigrationRefusal('provenance-unavailable', ['registered source'],
    'An exact clean registered source is required to compare migration history');
  const external = release.manifest.artifacts.filter(a => a.origin && apps.includes(a.app));
  if (external.length) {
    throw new DeploymentMigrationRefusal('provenance-unavailable', external.map(a => a.app),
      'The registered working tree has no immutable producer migration history. Select its exact immutable release');
  }
  // A raw registration has no package manifest proving which workspace packages its applications used.
  // Cover every conventionally named migration in both workspaces, including removed packages outside apps/.
  const [registeredFiles, releaseFiles] = await Promise.all([
    releaseMigrationSources(registered.root, registered.commit, [], [], 'whole-workspace'),
    releaseMigrationSources(release.root, release.manifest.project.commit, [], [], 'whole-workspace'),
  ]);
  if (release.manifest.migrations) await migrations(release);
  const before = returning ? releaseFiles : registeredFiles, after = returning ? registeredFiles : releaseFiles;
  compareWorkspaceHistory(before.migrations, after.migrations);
}

function compareWorkspaceHistory(before: Record<string, string>, after: Record<string, string>,
  imported: string[] = [], returned: string[] = []): void {
  const forward = [...changedReleasedMigrations(before, after), ...imported];
  if (forward.length) throw new DeploymentMigrationRefusal('existing-history-changed', forward, 'The candidate changes existing migration history');
  const reverse = [...changedReleasedMigrations(after, before), ...returned];
  if (reverse.length) throw new DeploymentMigrationRefusal('added-migrations', reverse, 'The return release cannot preserve candidate migration history');
}

export async function verifyDeploymentMigrations(previous: ReleaseSource, next: ReleaseSource, apps: string[]): Promise<void> {
  const [before, after] = await Promise.all([migrations(previous), migrations(next)]);
  const imports = importedMigrationDifferences(previous.manifest, next.manifest, apps);
  const returns = importedMigrationDifferences(next.manifest, previous.manifest, apps);
  const unknown = [...imports, ...returns].filter(change => change.kind === 'provenance').map(change => change.detail);
  if (unknown.length) throw new DeploymentMigrationRefusal('provenance-unavailable', unknown, 'Migration producer history cannot be proved');
  compareWorkspaceHistory(before, after, imports.map(change => change.detail), returns.map(change => change.detail));
}

/** Static eligibility for a separately qualified recovery after writes. The application
 * rehearsal still has to prove that both releases can process each other's records. */
export async function verifyPostWriteRecoveryMigrations(incumbent: ReleaseSource, candidate: ReleaseSource,
  recovery: ReleaseSource, apps: string[], registeredRoot?: string): Promise<string[]> {
  return comparePostWrite(incumbent, candidate, recovery, apps, registeredRoot, verifyRecoveryInputs);
}

/** Shared evidence checks. Only the offline rehearsal planner can select a
 * different comparison. The live controller always uses verifyRecoveryInputs. */
async function comparePostWrite(incumbent: ReleaseSource, candidate: ReleaseSource,
  recovery: ReleaseSource, apps: string[], registeredRoot: string | undefined,
  compare: typeof verifyRecoveryInputs, history?: import('./recovery-registry-issuance.js').RegistryIssuerHistory): Promise<string[]> {
  const inventories: Record<string, HistoryComparison> = {};
  try {
    // Only a verified owner checkpoint binds an isolated Linux transport to
    // the registered origin. All inventory and archive reads use the originals.
    const sources = [incumbent, candidate, recovery];
    const repositories = history === undefined ? sources : sources.map(({ root, manifest }) => ({
      root, manifest: { project: { ...manifest.project, repo: history.origin } },
    }));
    await checkRecoveryProof('repository-identity', () => verifyRecoveryRepository(registeredRoot, repositories));
    // Finish all local reads before the caller can release the checkouts. Report
    // refusals in role order even if a different repository responds first.
    const roles = ['incumbent', 'candidate', 'recovery'] as const;
    const results = await Promise.allSettled([incumbent, candidate, recovery].map(source =>
      recoveryInventory(source, apps, registeredRoot)));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected' && result.reason instanceof RecoveryProofFailure && result.reason.comparison)
        inventories[roles[index]!] = result.reason.comparison;
    }
    const inventory = (index: number) => {
      const result = results[index]!;
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    };
    const before = inventory(0), next = inventory(1), back = inventory(2);
    if (!isDeepStrictEqual(before.shape, next.shape) || !isDeepStrictEqual(next.shape, back.shape))
      throw new RecoveryProofFailure('application-binding', Error('The declared application package or migration program changed'));
    const changed = [...changedReleasedMigrations(before.migrations, next.migrations),
      ...changedReleasedMigrations(before.migrations, back.migrations)];
    if (changed.length) throw new DeploymentMigrationRefusal('existing-history-changed', changed, 'Applied migration history changed');
    compareWorkspaceHistory(next.migrations, back.migrations);
    const additions = changedReleasedMigrations(next.migrations, before.migrations);
    if (!additions.length) throw new RecoveryProofFailure('no-added-migrations', Error('A post-write recovery review requires added migration files'));
    await compare(before, next, back, registeredRoot);
    return additions;
  } catch (error) {
    if (error instanceof DeploymentMigrationRefusal) throw error;
    throw new DeploymentMigrationRefusal('provenance-unavailable', [(error as Error).message],
      'Post-write recovery provenance could not be verified', error instanceof RecoveryInputDifference
        ? `${error.role}-source-changed` : error instanceof RecoveryProofFailure ? error.stage : undefined,
      Object.keys(inventories).length ? inventories : undefined);
  }
}

export async function verifyHandlerRehearsalSources(incumbent: ReleaseSource, candidate: ReleaseSource,
  recovery: ReleaseSource, apps: string[], registeredRoot: string, changes: readonly import('./recovery-handlers.js').HandlerChange[],
  stamps: readonly import('./recovery-handlers.js').HandlerChange[],
  esbuild?: import('./recovery-esbuild.js').EsbuildReview,
  registryCli?: import('./recovery-registry-cli.js').RegistryCliReview) {
  const { verifyHandlerInputs } = await import('./recovery-handlers.js');
  const pins = registryCli?.pins.issuance;
  const issuance = pins !== undefined && registryCli ? await checkRecoveryProof('registry-issuance', async () => {
    const { verifyRegistryIssuance } = await import('./recovery-registry-issuance.js');
    return verifyRegistryIssuance(registeredRoot, [incumbent, candidate, recovery], registryCli.stores, pins, registryCli.scope);
  }) : undefined;
  const addedMigrations = await comparePostWrite(incumbent, candidate, recovery, apps, registeredRoot, (a, b, c) =>
    verifyHandlerInputs(a, b, c, registeredRoot, changes, stamps, esbuild, registryCli, issuance?.history), issuance?.history);
  return { addedMigrations, issuance: issuance?.bindings };
}

export function confirmsRelease(info: IStackInfo, selection: SelectedRelease): boolean {
  const { runningRelease, releaseEvidence } = readStackRelease(info);
  const [actual] = releaseEvidence.releases;
  return info.apps.length > 0 && readStackStart(info).confirmed && runningRelease === 'confirmed' &&
    releaseEvidence.releases.length === 1 && actual?.releaseId === selection.id && actual.manifestSha256 === selection.manifestSha256;
}

export function launchConfirmation(info: IStackInfo, selection: SelectedRelease, nodeId: string, confirmedAt: string): StackLaunchConfirmation {
  const [node] = info.placements ?? [];
  if (!node?.appsObserved || info.placements?.length !== 1 || !confirmsRelease(info, selection))
    throw Error('A launch confirmation requires the selected release on its observed recipient');
  const apps = node.apps.map(({ name, expected, process }) => {
    if (!expected || !process?.generation || process.status !== 'online')
      throw Error('Missing confirmed launch generation for ' + name);
    const health = info.health?.apps.find(app => app.name === name && app.node === node.nodeKey);
    return { name, handle: process.name, generation: process.generation, pid: process.pid, health: health?.status ?? 'unknown' as const };
  });
  return { ...selection, nodeId, node: node.nodeKey, confirmedAt, observedAt: info.health?.observedAt ?? null, apps };
}

/** A missing app can be recovered only when the pinned owner accounted for every remaining process. */
export function accountsForPartialStart(info: IStackInfo, selection: SelectedRelease, nodeKey: string, requireMissing = false): boolean {
  const [node] = info.placements ?? [];
  if (info.placements?.length !== 1 || node?.nodeKey !== nodeKey || !node.appsObserved || !node.apps.length) return false;
  if (node.apps.some(app => !app.expected)) return false;
  const active = node.apps.filter(({ process }) => process &&
    !(['stopped', 'errored', 'crashed'].includes(process.status) && process.pid === null &&
      !process.processes?.some(child => child.pid !== null || !['stopped', 'errored', 'crashed'].includes(child.status))));
  if (requireMissing && active.length === node.apps.length) return false;
  if (!active.length) return true;
  if (active.some(app => app.process?.status !== 'online')) return false;
  const { runningRelease, releaseEvidence } = readStackRelease({ ...info, placements: [{ ...node, apps: active }] });
  return runningRelease === 'confirmed' && releaseEvidence.verified === active.length &&
    releaseEvidence.releases.length === 1 && releaseEvidence.releases[0]?.releaseId === selection.id &&
    releaseEvidence.releases[0].manifestSha256 === selection.manifestSha256;
}
