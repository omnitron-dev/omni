import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import type { IEcosystemConfig } from '../config/types.js';
import type { LoadedRelease } from '../release/load.js';
import { changedImportedMigrations, changedReleasedMigrations } from '../release/migrations.js';
import { artifactReleaseContexts } from '../release/origin.js';
import { sha256File } from '../release/portable-archive.js';
import { assertReleaseTarget, targetRuntime, type TargetRuntime } from '../release/target-runtime.js';
import type { LocalMigrationPlan } from '../services/migration-execution.js';
import type { ReleaseMigrationProgram } from '../shared/dto/project.js';

let local: { identity: string; runtime: TargetRuntime } | undefined;
async function executableIdentity() {
  const file = await stat(process.execPath, { bigint: true });
  return [file.dev, file.ino, file.size, file.ctimeNs].join('/');
}

/** Installation verifies the application owner. The child runs under this
 * controller's Node, which can be a different binary during upgrades. */
export async function assertMigrationRuntime(expected: TargetRuntime | undefined) {
  const identity = await executableIdentity();
  if (local?.identity !== identity) {
    const runtime = await targetRuntime();
    if (identity !== await executableIdentity()) throw Error('Migration executable changed during review');
    local = { identity, runtime };
  }
  assertReleaseTarget(expected, local.runtime);
}

/** The registration may already describe the next producer. Only the selected
 * manifest can identify the installed origins for the retained containers.
 * Never pass this view to candidate admission, execution, or a launch. */
export function incumbentMigrationConfig(config: IEcosystemConfig, current: LoadedRelease): IEcosystemConfig {
  return { ...config, apps: config.apps.map(entry => {
    const artifacts = current.manifest.artifacts.filter(item => item.app === entry.name);
    if (!artifacts.length) return entry;
    const origin = artifacts[0]?.origin;
    if (artifacts.length !== 1 || origin?.app !== entry.releaseFrom?.app)
      throw Error('The selected and proposed releases must retain the same application owners');
    return origin ? { ...entry, releaseFrom: origin } : entry;
  }) };
}

/** Compare against the selected manifest even when the stopped stack has no
 * recorded running release. A change to a source file is not a DB ledger. */
export async function verifyReleaseMigrationPrograms(current: LoadedRelease, next: LoadedRelease, plan: LocalMigrationPlan) {
  const a = current.manifest, b = next.manifest;
  if (a.project.repo !== b.project.repo || (a.project.directory ?? '') !== (b.project.directory ?? '') ||
      !a.migrations || !b.migrations || changedReleasedMigrations(a.migrations, b.migrations).length ||
      changedImportedMigrations(a, b, plan.map(item => item.target.app)).length)
    throw Error('The proposed release does not preserve the selected migration history');
  const before = artifactReleaseContexts(a), after = artifactReleaseContexts(b);
  const programs: ReleaseMigrationProgram[] = [];
  for (const { target } of plan) {
    const old = before.filter(item => item.app === target.app), fresh = after.filter(item => item.app === target.app);
    const previous = old[0]?.artifact.packageSource, source = fresh[0]?.artifact.packageSource;
    if (!target.sealed || target.mode !== 'config' || old.length !== 1 || fresh.length !== 1 ||
        !previous || !source || !previous.migrations || !source.migrations ||
        old[0]!.artifact.app !== fresh[0]!.artifact.app || old[0]!.manifest.project.repo !== fresh[0]!.manifest.project.repo ||
        previous.directory !== source.directory || changedReleasedMigrations(previous.migrations, source.migrations).length)
      throw Error('A release migration requires the same verified package and its complete existing sources');
    const matches = source.migrationPrograms?.filter(item => item.mode === target.mode &&
      item.source === target.source && item.release === target.release);
    const program = matches?.[0];
    if (matches?.length !== 1 || !program || program.releaseSha256 !== await sha256File(target.script))
      throw Error('The proposed release does not attest the exact compiled migration program');
    const producer = fresh[0]!.manifest;
    const files = Object.keys(source.migrations).sort().map(path => ({ path, sha256: source.migrations![path]! }));
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(producer.project.commit) ||
        files.some(file => !/^[a-f0-9]{64}$/.test(file.sha256)))
      throw Error('The proposed release lacks immutable migration source identities');
    programs.push({
      app: target.app, service: target.service, database: target.database, program: target.release,
      producerRelease: producer.id, producerCommit: producer.project.commit, programSha256: program.releaseSha256,
      sourceHistorySha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
      addedFiles: files.filter(file => !Object.hasOwn(previous.migrations!, file.path)),
    });
  }
  return programs;
}
