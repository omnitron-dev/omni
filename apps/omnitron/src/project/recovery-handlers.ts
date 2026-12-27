import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, parseStrict } from '../../data/operations/recovery-observations.js';
import { readLocalGit } from '../release/workspace-source.js';
import type { ReleaseArtifact } from '../release/manifest.js';
import { verifyRecoveryConsumerSources } from './recovery-consumer-source.js';
import { checkRecoveryProof, verifyHandlerLineage, type RecoveryInventory } from './recovery-inventory.js';

export interface HandlerChange {
  /** Consumer alias and package-relative path of a reviewed, already tracked module. */
  readonly app: string;
  readonly file: string;
  readonly candidateSha256: string;
  readonly recoverySha256: string;
}

export const handlerOutput = (file: string) => file.replace(/^src\//, 'dist/').replace(/ts$/, 'js');

/** Only derived fields that are re-verified against both physical archives
 * by the rehearsal can differ. Preserve presence of optional evidence. */
function stampFields(artifact: ReleaseArtifact) {
  const result = structuredClone({ ...artifact, origin: null, sha256: '', bytes: 0 });
  if (result.closureSha256) Object.assign(result, { closureSha256: '' });
  for (const launch of [result.launch, result.requestOnlyLaunch]) {
    if (launch) Object.assign(launch, { closureSha256: '' });
  }
  return result;
}

/** The changed source can change its build-input checksum, closure and
 * independently checked esbuild receipt. It cannot select another entry. */
function handlerFields(artifact: ReleaseArtifact) {
  const result = stampFields(artifact);
  if (result.inputs) Object.assign(result, { inputs: '' });
  if (result.esbuildRecoverySha256) Object.assign(result, { esbuildRecoverySha256: '' });
  return result;
}

function migrationInputs(inventory: RecoveryInventory, app?: string, protectedFiles?: readonly string[]) {
  const result = new Set<string>(protectedFiles);
  for (const artifact of inventory.source.manifest.artifacts) {
    const source = artifact.packageSource;
    if (!!artifact.origin !== !!inventory.imported || !source) throw Error('Mixed or missing application producer');
    if (artifact.app === app && protectedFiles?.length) continue;
    if (artifact.esbuildRecoverySha256 !== undefined) throw Error('Explicit esbuild approval required');
    const members = new Set<string>();
    for (const program of source.migrationPrograms ?? []) {
      if (!program.graph) throw Error('No verified graph for this migrator');
      const { source: original, release } = program.graph;
      // For this profile require a one-to-one src/ -> dist/ translation with
      // the same static dependencies. A bundle or erased import is ambiguous.
      const compiled = handlerOutput;
      const names = original.modules.map(m => compiled(m.path));
      if (!original.entry.startsWith('src/') || compiled(original.entry) !== release.entry ||
          new Set(names).size !== release.modules.length || names.length !== release.modules.length)
        throw Error('Migration graph inputs and outputs differ');
      for (const member of original.modules) {
        const output = release.modules.find(m => m.path === compiled(member.path));
        if (!member.path.startsWith('src/') || !output || !isDeepStrictEqual(
          member.imports.map(e => compiled(e.target)).sort(), output.imports.map(e => e.target).sort()))
          throw Error('Migration module edges differ');
        members.add(member.path);
        result.add(posix.join(source.directory, member.path));
        result.add(posix.join(source.directory, output.path));
      }
    }
    if (Object.keys(source.migrations).some(file => !members.has(file)))
      throw Error('Unaccounted migration input');
  }
  if (!result.size) throw Error('Missing migration graphs');
  return result;
}

/** Every reviewed change must match the full Git comparison. A releaseFrom
 * boundary requires the same change in both producer and consumer trees. */
export async function verifyHandlerInputs(before: RecoveryInventory, candidate: RecoveryInventory,
  recovery: RecoveryInventory, root: string, changes: readonly HandlerChange[], stamps: readonly HandlerChange[],
  esbuild?: import('./recovery-esbuild.js').EsbuildReview,
  registryCli?: import('./recovery-registry-cli.js').RegistryCliReview,
  history?: import('./recovery-registry-issuance.js').RegistryIssuerHistory) {
  const imported = await verifyHandlerLineage(before, candidate, recovery, root, history);
  const inventories = [before, candidate, recovery];
  const cliFiles = registryCli && await checkRecoveryProof('registry-cli', async () => {
    if (imported || esbuild || stamps.length) throw Error('Expected a directly issued registry CLI rehearsal');
    const { verifyRegistryCliTriple } = await import('./recovery-registry-cli.js');
    return verifyRegistryCliTriple(inventories, registryCli, changes);
  });
  const protectedFiles = esbuild && await checkRecoveryProof('esbuild-recovery', async () => {
    const { verifyEsbuildTriple } = await import('./recovery-esbuild.js');
    return verifyEsbuildTriple(inventories, esbuild, changes);
  });
  const forbidden = await checkRecoveryProof('migration-graph-unavailable', () => {
    const files = cliFiles ?? new Set(inventories.flatMap((item, i) => [...migrationInputs(item, esbuild?.pins.app, protectedFiles?.[i])]));
    for (const artifact of candidate.source.manifest.artifacts) {
      const back = recovery.source.manifest.artifacts.find(a => a.app === artifact.app)!;
      if (!isDeepStrictEqual(artifact.packageSource, back.packageSource))
        throw Error('Migration programs or package metadata changed');
    }
    return files;
  });
  const allowed = new Map<string, HandlerChange>();
  const comparisons = [
    ...(imported ? [{ role: 'producer' as const, from: imported.left.source, to: imported.right.source }] : []),
    { role: 'consumer' as const, from: candidate.source, to: recovery.source },
  ];
  await checkRecoveryProof('handler-changes', async () => {
    if (!Array.isArray(changes) || !changes.length || changes.length > 256) throw Error('Expected a bounded change list');
    const outputs = new Set<string>(), affected = new Set<string>(), boundaries = new Set<string>();
    for (const change of changes) {
      const { app, file, candidateSha256, recoverySha256 } = change;
      const a = candidate.source.manifest.artifacts.find(item => item.app === app);
      const b = recovery.source.manifest.artifacts.find(item => item.app === app);
      if (Object.keys(change).sort().join(',') !== 'app,candidateSha256,file,recoverySha256' ||
          !a?.launch || !b?.launch || a.launch.file !== b.launch.file || a.launch.mode !== b.launch.mode ||
          a.sha256 === b.sha256 || a.launch.closureSha256 === b.launch.closureSha256 ||
          typeof file !== 'string' || file.length > 512 || !/^src\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.m?[jt]s$/.test(file) ||
          /(?:^|\/)(?:migrations|node_modules)\/|\.d\.m?ts$/.test(file) ||
          ![candidateSha256, recoverySha256].every(sum => typeof sum === 'string' && /^[a-f0-9]{64}$/.test(sum)) ||
          candidateSha256 === recoverySha256) throw Error('Unsupported handler change');
      const name = posix.join(a.packageSource!.directory, file);
      const output = posix.join(a.packageSource!.directory, handlerOutput(file));
      if (forbidden.has(name) || forbidden.has(output) || allowed.has(name) || outputs.has(output))
        throw Error('Overlapping recovery inputs');
      for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir))
        boundaries.add(posix.join(a.packageSource!.directory, dir, 'package.json'));
      outputs.add(output);
      affected.add(app);
      allowed.set(name, change);
    }
    if (boundaries.size > 512 || [...boundaries].join('').length > 32 * 1024) throw Error('Oversized path set');
    for (const s of comparisons.flatMap(({ from, to }) => [from, to])) {
      if (await readLocalGit(s.root, ['--literal-pathspecs', 'ls-tree', '--full-tree', '-rz',
        s.manifest.project.commit, '--', ...boundaries])) throw Error('Nested package boundary');
    }
    for (const artifact of candidate.source.manifest.artifacts) {
      const back = recovery.source.manifest.artifacts.find(a => a.app === artifact.app)!;
      if (stamps.some(s => s.app === artifact.app)) {
        if (affected.has(artifact.app) || artifact.sha256 === back.sha256 ||
            !isDeepStrictEqual(stampFields(artifact), stampFields(back))) throw Error('Changed asset metadata');
      } else if (affected.has(artifact.app)) {
        if (!isDeepStrictEqual(handlerFields(artifact), handlerFields(back))) throw Error('Changed handler metadata');
      } else if (!isDeepStrictEqual({ ...artifact, origin: null }, { ...back, origin: null }))
        throw Error('Unreviewed application bytes changed');
    }
    if (imported && (imported.left.pin.nativeRevision !== imported.right.pin.nativeRevision ||
        imported.left.pin.file !== imported.right.pin.file))
      throw Error('Different producer binding');
  });
  for (const { role, from, to } of comparisons) {
    const pending = new Map(allowed);
    await verifyRecoveryConsumerSources(from, to, (file, oldText, newText) => {
      if (imported && role === 'consumer' && file === imported.left.pin.file)
        return isDeepStrictEqual(parseStrict(oldText), imported.left.pin.value) &&
          isDeepStrictEqual(parseStrict(newText), imported.right.pin.value);
      const approved = pending.get(file);
      return !!approved && digest(oldText) === approved.candidateSha256 &&
        digest(newText) === approved.recoverySha256 && pending.delete(file);
    }, role);
    await checkRecoveryProof('handler-changes', () => {
      if (pending.size) throw Error('Approved changes not present');
    });
  }
}
