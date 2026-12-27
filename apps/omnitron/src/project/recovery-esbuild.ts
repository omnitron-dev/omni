import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inspectEsbuildArtifact } from '../release/artifact-inspection.js';
import { proveContributions, rebuildEntries } from '../release/esbuild-inputs.js';
import { migrationEntries } from '../release/esbuild-recovery.js';
import { OWN_BUILD } from '../shared/build-stamp.js';
import type { RecoveryInventory } from './recovery-inventory.js';
import type { HandlerChange } from './recovery-handlers.js';

export interface EsbuildPins {
  readonly app: string;
  readonly toolchainSha256: string;
  readonly dependenciesSha256: string;
}

export interface EsbuildReview {
  pins: EsbuildPins;
  stores: readonly { root: string; manifestSha256: string }[];
}

async function inspectVersion(inventory: RecoveryInventory, pins: EsbuildPins, store: EsbuildReview['stores'][number]) {
  const producer = inventory.imported?.source ?? inventory.source;
  const { project, builtWith } = producer.manifest;
  // Historical builders could not seal a replay. A development build on
  // the introducing branch must identify its clean source revision as well.
  const builder = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?: from omni@([a-f0-9]{8}|[a-f0-9]{40}))?$/.exec(builtWith.omnitron);
  const local = OWN_BUILD && !OWN_BUILD.dirty && OWN_BUILD.commit.length === 40 && builder?.[4] === OWN_BUILD.commit;
  if (!builder || (builder[1] === '0' && (Number(builder[2]) < 4 ||
      (builder[2] === '4' && Number(builder[3]) < (local ? 32 : 33)))))
    throw Error('Historical or unverified esbuild recovery builder');
  const consumer = inventory.source.manifest;
  const artifact = consumer.artifacts.find(a => a.app === pins.app);
  const source = artifact?.packageSource;
  const programs = source?.migrationPrograms;
  if (!artifact || !!artifact.origin !== !!inventory.imported || !artifact.esbuildRecoverySha256 || artifact.launch?.mode !== 'bootstrap' ||
      artifact.requestOnlyLaunch || !source || !programs?.length ||
      consumer.artifacts.some(a => a !== artifact && a.esbuildRecoverySha256 !== undefined))
    throw Error('Expected one verified esbuild application with one launch');
  const workspace = (project.workspace ?? project.directory) || '.';
  const directory = posix.relative(workspace, source.directory) || '.';
  const entries = await rebuildEntries({ repository: producer.root, commit: project.commit,
    workspace, directory }, migrationEntries(programs));
  if (!entries || artifact.version !== entries.receipt.version || artifact.launch.file !== entries.receipt.entries[0]!.output ||
      entries.receipt.toolchainSha256 !== pins.toolchainSha256)
    throw Error('Unapproved esbuild toolchain or launch');
  for (const program of programs) {
    const replay = entries.receipt.entries.find(e => e.entry === program.source);
    if (!replay || replay.output !== program.release || replay.sha256 !== program.releaseSha256)
      throw Error('Migration entry differs from declared executable');
  }
  const emitted = new Set(entries.receipt.entries.filter(e => programs.some(p => p.source === e.entry))
    .flatMap(e => e.affectedInputs));
  if (Object.keys(source.migrations).some(file => !emitted.has(posix.join(directory, file))))
    throw Error('Unaccounted or erased migration');
  const { inspection, proof } = await inspectEsbuildArtifact(consumer.id, pins.app, store.root, entries, artifact.esbuildRecoverySha256);
  if (inspection.manifestSha256 !== store.manifestSha256 || inspection.artifact.sha256 !== artifact.sha256 ||
      inspection.producer.manifestSha256 !== (artifact.origin?.manifestSha256 ?? store.manifestSha256) ||
      proof.dependenciesSha256 !== pins.dependenciesSha256)
    throw Error('Unapproved esbuild application or dependency bytes');
  const protectedFiles = [...entries.migrationInputs].map(name => posix.join(workspace, name));
  protectedFiles.push(...programs.map(program => posix.join(source.directory, program.release)));
  return { entries, protectedFiles, unchanged: proof.unchangedSha256, builder: builtWith.omnitron };
}

/** Run only for explicit protocol 2 after verifying all original inventories,
 * direct imports, registered sources and Git ancestry. */
export async function verifyEsbuildTriple(inventories: readonly RecoveryInventory[], review: EsbuildReview,
  changes: readonly HandlerChange[]) {
  const { pins, stores } = review;
  if (stores.length !== 3 || inventories.length !== 3 || !Array.isArray(changes) ||
      !changes.length || changes.length > 32 || changes.some(c => c.app !== pins.app))
    throw Error('Expected three stores and one reviewed esbuild application');
  const versions = [];
  for (const [index, inventory] of inventories.entries()) versions.push(await inspectVersion(inventory, pins, stores[index]!));
  const candidate = versions[1]!, recovery = versions[2]!;
  if (versions.some(v => v.builder !== candidate.builder ||
      !isDeepStrictEqual(v.entries.receipt.profile, candidate.entries.receipt.profile)) ||
      candidate.unchanged !== recovery.unchanged) throw Error('Unreviewed change to the esbuild application');
  await proveContributions(candidate.entries, recovery.entries, changes.map(c => c.file));
  return versions.map(v => v.protectedFiles);
}
