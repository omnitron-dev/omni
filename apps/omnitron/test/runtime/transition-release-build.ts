import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { IEcosystemAppEntry } from '../../src/config/types.js';
import type { ReleaseManifest } from '../../src/release/manifest.js';
import { sha256File } from '../../src/release/portable-archive.js';
import type { TargetRuntime } from '../../src/release/target-runtime.js';
import { fixtureInfrastructure } from './transition-owned.js';

type BuildTools = {
  ArtifactBuilder: typeof import('../../src/project/artifact-builder.js').ArtifactBuilder;
  assembleManifest: typeof import('../../src/release/builder.js').assembleManifest;
  loadRelease: typeof import('../../src/release/load.js').loadRelease;
  importReleaseArtifacts: typeof import('../../src/release/import-artifacts.js').importReleaseArtifacts;
  extractFrozenArchive: typeof import('../../src/release/frozen-installation.js').extractFrozenArchive;
  verifyFrozenApplication: typeof import('../../src/release/frozen-installation.js').verifyFrozenApplication;
};

type PayloadInputs = {
  target: TargetRuntime;
  framework: string;
  version: string;
  temp: string;
  instance: string;
  checkout(name: string, source: string, files: string[]): Promise<{ directory: string; commit: string; manifestBlob: string }>;
};

export const transitionImport = 'transition-import';
const encode = (value: unknown) => JSON.stringify(value) + '\n';

/** Pure packaging path for both the installed operator and the source-level test.
 * No user provisioning, daemon calls or writes to an installed release store. */
export async function buildTransitionPayload(tools: BuildTools, inputs: PayloadInputs) {
  const { ArtifactBuilder, assembleManifest, loadRelease, importReleaseArtifacts, extractFrozenArchive, verifyFrozenApplication } = tools;
  const { temp, target, version, framework, instance, checkout: commitTree } = inputs;
  const project = transitionImport;
  const shared = { omni: { repo: 'omnitron-dev/omni', commit: framework }, target,
    omnitron: version, builtBy: 'transition-fixture', packages: [], artifactFailures: [] };
  const store = path.join(temp, 'releases');
  async function seal(manifest: ReleaseManifest) {
    await fs.writeFile(path.join(store, manifest.id, 'manifest.json'), encode(manifest), { flag: 'wx', mode: 0o600 });
    return loadRelease(manifest.id, store);
  }

  const source = path.join(temp, 'source');
  await fs.mkdir(source, { mode: 0o700 });
  // ArtifactBuilder finds the nearest package.json. Keep the already executable
  // script and its two inputs at that package root, with no nested package.
  const pkg = { name: project, private: true, type: 'module', version: '1.0.0', files: ['worker.js', 'input.txt'] };
  await fs.writeFile(path.join(source, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  await fs.writeFile(path.join(source, 'input.txt'), project + '\n');
  await fs.copyFile(new URL('./transition-worker.js', import.meta.url), path.join(source, 'worker.js'));
  const origin = await commitTree('transition-producer', source, ['package.json', ...pkg.files]);
  await fs.mkdir(path.join(source, 'dist'));
  const id = 'transition-producer-' + origin.commit;
  await fs.mkdir(store, { mode: 0o700 });
  const builder = new ArtifactBuilder(source, path.join(store, id, 'artifacts'));
  const built = await builder.buildApp({ name: 'source-worker', cwd: source, script: 'worker.js' },
    { skipBuild: true, releaseCheckouts: [source] });
  assert.ok(built.tarballSha256 && built.launch && built.launch.mode === 'script');
  assert.equal(await sha256File(built.path), built.tarballSha256);
  const scratch = await fs.mkdtemp(path.join(temp, 'verify-'));
  await extractFrozenArchive(built.path, scratch);
  const worker = await verifyFrozenApplication(scratch, built.launch, target, '');
  assert.equal(worker, path.join(scratch, 'worker.js'));
  for (const file of ['worker.js', 'package.json', 'input.txt']) {
    assert.equal(await sha256File(path.join(scratch, file)), await sha256File(path.join(source, file)));
  }
  const producer = await seal(assembleManifest({ ...shared, id, project: { repo: 'transition-producer', commit: origin.commit },
    artifacts: [{ ...built, packageSource: { directory: '.', manifestBlob: origin.manifestBlob, migrations: {} } }],
    gates: [{ name: 'frozen-worker', status: 'passed' }], builtAt: new Date() }));

  const entry: IEcosystemAppEntry = { name: 'worker', enabled: true, watch: false,
    releaseFrom: { release: producer.id, manifestSha256: producer.manifestSha256, app: built.app },
    readiness: { intervalMs: 1000, probes: [{ name: 'cycle', type: 'heartbeat',
      file: path.join(instance, project + '.heartbeat.json'), maxAgeMs: 15_000 }] } };
  const requirements = ['frozen-worker'];
  const config = { project, stacks: { local: { type: 'local', apps: ['worker'], ...fixtureInfrastructure(project),
    watch: false, release: { mode: 'required', requiredProducerGates: requirements } } }, apps: [entry] };
  const tree = path.join(temp, 'consumer');
  await fs.mkdir(tree, { mode: 0o700 });
  await fs.writeFile(path.join(tree, 'package.json'), encode({ name: project, private: true, type: 'module' }));
  await fs.writeFile(path.join(tree, 'omnitron.config.js'), 'export default ' + encode(config));
  const { commit, directory: checkout } = await commitTree(project, tree, ['package.json', 'omnitron.config.js']);
  const alias = project + '-' + commit;
  const destination = path.join(store, alias, 'artifacts');
  await fs.mkdir(destination, { recursive: true });
  const { artifacts, imports } = await importReleaseArtifacts([entry], destination, store, new Map([[entry.name, requirements]]));
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0]?.sha256, built.tarballSha256);
  assert.deepEqual(artifacts[0]?.origin, entry.releaseFrom);
  assert.equal(await sha256File(path.join(destination, 'worker-' + built.version + '.tar.gz')), built.tarballSha256);
  const consumer = await seal(assembleManifest({ ...shared, id: alias, project: { repo: project, commit },
    artifacts: [], importedArtifacts: artifacts, imports,
    gates: [{ name: 'verified-import', status: 'passed' }], builtAt: new Date() }));
  return { producer, consumer, artifactSha256: built.tarballSha256, commit, checkout, entry, scratch };
}
