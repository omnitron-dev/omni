import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { IEcosystemAppEntry, IEcosystemConfig } from '../config/types.js';
import { mergeInfrastructure } from '../infrastructure/merge-config.js';
import { artifactVolumeEntries } from './artifact-volumes.js';
import { assertReleaseId, loadRelease, releasesRoot } from './load.js';
import { decideStackRelease, type ReleaseArtifact, type ReleaseManifestImport } from './manifest.js';
import { artifactReleaseContext, assertImportableArtifact, assertProducerGates, assertReleaseArtifactReference, validateProducerGates } from './origin.js';
import { sha256File } from './portable-archive.js';

/** An unscoped build can serve multiple stacks. Only combine checks for the same consumer alias. */
export function producerGateRequirements(config: IEcosystemConfig, forStack?: string): Map<string, string[]> {
  const requirements = new Map<string, string[]>();
  for (const [name, stack] of Object.entries(config.stacks ?? {})) {
    if (forStack !== undefined && name !== forStack) continue;
    const gates = stack.release?.requiredProducerGates;
    if (gates === undefined) continue;
    validateProducerGates(gates);
    if (stack.apps !== undefined && stack.apps !== 'all' && !Array.isArray(stack.apps))
      throw Error('Invalid applications for requiredProducerGates on ' + name);
    const selected = config.apps.filter(app => app.enabled !== false &&
      (!stack.apps || stack.apps === 'all' || stack.apps.includes(app.name)));
    const mounted = artifactVolumeEntries(mergeInfrastructure(config, stack), config.apps, false);
    if (!selected.length && !mounted.length) throw Error('requiredProducerGates requires at least one imported application on ' + name);
    for (const entry of [...selected, ...mounted]) {
      if (!entry.releaseFrom) throw Error('requiredProducerGates requires releaseFrom for ' + name + '/' + entry.name);
      const combined = [...new Set([...(requirements.get(entry.name) ?? []), ...gates])];
      validateProducerGates(combined);
      requirements.set(entry.name, combined);
    }
  }
  return requirements;
}

/** Materialize exact admitted producer archives in the normal release directory.
 * No extraction, rebuilding, dependency installation or producer application code executes. */
export async function importReleaseArtifacts(entries: readonly IEcosystemAppEntry[], destination: string, store = releasesRoot(),
  requirements: ReadonlyMap<string, readonly string[]> = new Map()): Promise<{
  artifacts: ReleaseArtifact[]; imports: ReleaseManifestImport[];
}> {
  const artifacts: ReleaseArtifact[] = [], imports = new Map<string, ReleaseManifestImport>(), names = new Set<string>();
  for (const alias of requirements.keys()) {
    if (!entries.some(entry => entry.name === alias && entry.enabled !== false && entry.releaseFrom))
      throw Error('requiredProducerGates requires a verified import for ' + alias);
  }
  const directory = await fs.realpath(destination);
  if (directory !== path.resolve(destination) || !(await fs.lstat(directory)).isDirectory()) throw Error('Release artifacts need a physical destination');
  for (const entry of entries) {
    if (entry.enabled === false) continue;
    assertReleaseId(entry.name);
    if (names.has(entry.name)) throw Error('Duplicate imported application: ' + entry.name);
    names.add(entry.name);
    assertReleaseArtifactReference(entry.releaseFrom);
    const ref = entry.releaseFrom;
    if (entry.bootstrap || entry.script || entry.releaseRoot || entry.releaseEntry || entry.requestOnlyEntry !== undefined ||
        (entry.watch !== undefined && entry.watch !== false))
      throw Error('An imported application cannot override its release entry, boundary or watcher: ' + entry.name);
    const source = await loadRelease(ref.release, store);
    if (source.manifestSha256 !== ref.manifestSha256) throw Error('Producer manifest differs from the pinned release: ' + ref.release);
    const decision = decideStackRelease(source.manifest, undefined, [ref.app]);
    if (decision.action === 'refuse') throw Error('Cannot import ' + ref.release + '/' + ref.app + ': ' + decision.because);
    const producer = artifactReleaseContext(source.manifest, ref.app);
    assertImportableArtifact(producer.manifest, producer.artifact);
    const gates = requirements.get(entry.name);
    if (gates !== undefined) assertProducerGates(producer.manifest, gates);
    const artifact = source.manifest.artifacts.find(item => item.app === ref.app)!;
    const file = source.files.find(item => item.app === ref.app)!;
    // Preserve the producer's bytes exactly; JSON serialization would change its admitted digest.
    const manifestJson = await fs.readFile(path.join(source.root, 'manifest.json'), 'utf8');
    if (createHash('sha256').update(manifestJson).digest('hex') !== ref.manifestSha256)
      throw Error('Producer manifest changed during import: ' + ref.release);
    if (Buffer.byteLength(manifestJson) > 4_194_304) throw Error('Producer manifest exceeds the import evidence limit');
    const temporary = await fs.mkdtemp(path.join(directory, '.import-'));
    try {
      const staged = path.join(temporary, 'artifact');
      await fs.copyFile(file.path, staged, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      if ((await fs.stat(staged)).size !== artifact.bytes || await sha256File(staged) !== artifact.sha256)
        throw Error('Producer archive changed during import: ' + ref.app);
      // link is atomic and refuses an existing destination; rename could overwrite a local artifact.
      await fs.link(staged, path.join(directory, entry.name + '-' + artifact.version + '.tar.gz'));
    } finally { await fs.rm(temporary, { recursive: true, force: true }); }
    artifacts.push({ ...artifact, app: entry.name, origin: { ...ref } });
    imports.set(ref.manifestSha256, { sha256: ref.manifestSha256, manifestJson });
  }
  return { artifacts, imports: [...imports.values()] };
}
