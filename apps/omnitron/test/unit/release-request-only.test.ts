import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactBuilder } from '../../src/project/artifact-builder.js';
import { inspectReleaseArtifact } from '../../src/release/artifact-inspection.js';
import { assembleManifest } from '../../src/release/builder.js';
import { assertFrozenLaunch } from '../../src/release/frozen-installation.js';
import { decideStackRelease } from '../../src/release/manifest.js';
import { releaseArtifactOrigins, requestOnlyArtifactOrigins } from '../../src/release/origin.js';
import { targetRuntime } from '../../src/release/target-runtime.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

const wrapper = [
  "import { defineRequestOnly as serve } from '@omnitron-dev/omnitron';",
  "import service from './bootstrap.js';",
  "import { settings as profile } from '@sample/settings';",
  "export default serve(service, profile('api'));",
].join('\n');
const entry = { name: 'api', bootstrap: 'dist/bootstrap.js', requestOnlyEntry: 'dist/requests.js' };
const closureSha256 = 'c'.repeat(64);
const launch = { mode: 'bootstrap' as const, file: entry.bootstrap, closureSha256 };
const alternate = { ...launch, file: entry.requestOnlyEntry };
const inputs = { id: 'fixture', builtAt: new Date(), builtBy: 'test', omnitron: 'test', packages: [],
  project: { repo: 'sample', commit: '1'.repeat(40) }, omni: { repo: 'framework', commit: '2'.repeat(40) },
  gates: [{ name: 'links', status: 'passed' as const }], artifactFailures: [] };
const primary = { app: 'api', version: '1.0.0', tarballSha256: 'd'.repeat(64), size: 42, closureSha256, launch };

async function fixture(code = wrapper) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'request-release-')));
  roots.push(root);
  const source = path.join(root, 'source');
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(source, file)), { recursive: true });
    await fs.writeFile(path.join(source, file), text);
  };
  const abort = 'throw Error("Application and profile code must not execute during release checks");';
  const dependencies = { '@omnitron-dev/titan': '1.0.0', '@omnitron-dev/omnitron': '1.0.0', '@sample/settings': '1.0.0' };
  await write('package.json', JSON.stringify({ name: 'api', version: '1.0.0', type: 'module', files: ['dist'], dependencies }));
  for (const [name, version] of Object.entries(dependencies)) {
    await write('node_modules/' + name + '/package.json', JSON.stringify({ name, version, type: 'module', main: 'index.js',
      ...(name === '@omnitron-dev/omnitron' && { dependencies: { '@omnitron-dev/titan': version } }) }));
    await write('node_modules/' + name + '/index.js', abort);
  }
  await write('node_modules/@omnitron-dev/omnitron/orchestrator/bootstrap-process.js', abort);
  await write('dist/bootstrap.js', abort);
  await write('dist/other.js', abort);
  await write(entry.requestOnlyEntry, code);
  const directory = path.join(root, inputs.id);
  const builder = new ArtifactBuilder(source, path.join(directory, 'artifacts'));
  return { root, source, directory, builder, build: () => builder.buildApp(entry, { skipBuild: true, releaseCheckouts: [root] }) };
}

describe('sealed request-only bootstrap', () => {
  it('uses one verified archive and separate runtime origins without importing either entry or its dependencies', async () => {
    const f = await fixture();
    const artifact = await f.build();
    expect(f.builder.listArtifacts()).toHaveLength(1);
    expect(artifact.requestOnlyLaunch).toEqual({ ...alternate, closureSha256: artifact.launch!.closureSha256 });
    const manifest = assembleManifest({ ...inputs, target: await targetRuntime(), artifacts: [artifact] });
    const save = (value: typeof manifest) => fs.writeFile(path.join(f.directory, 'manifest.json'), JSON.stringify(value));
    await save(manifest);
    const inspect = () => inspectReleaseArtifact(inputs.id, entry.name, { releasesRoot: f.root });
    const checked = await inspect();
    const active = releaseArtifactOrigins(checked.manifest, checked.manifestSha256)[0]!;
    const requests = requestOnlyArtifactOrigins(checked.manifest, checked.manifestSha256)[0]!;
    expect(active.origin.artifactSha256).toBe(requests.origin.artifactSha256);
    expect(active.origin.runtimeOrigin!.entry.relativeFile).toBe(entry.bootstrap);
    expect(requests.origin.runtimeOrigin!.entry.relativeFile).toBe(entry.requestOnlyEntry);
    expect(requests.artifact.requestOnlyLaunch.closureSha256).toBe(checked.closure.sha256);
    assertFrozenLaunch(requests.artifact.requestOnlyLaunch, requests.origin);
    expect(() => assertFrozenLaunch(artifact.launch, requests.origin)).toThrow();
    expect(() => assertFrozenLaunch(artifact.requestOnlyLaunch, active.origin)).toThrow();
    await save({ ...manifest, artifacts: [{ ...manifest.artifacts[0]!,
      requestOnlyLaunch: { ...requests.artifact.requestOnlyLaunch, file: 'dist/other.js' } }] });
    await expect(inspect()).rejects.toThrow('defineRequestOnly');
  });

  it('never infers an alternate launch from an ordinary artifact', () => {
    const manifest = assembleManifest({ ...inputs, artifacts: [primary] });
    expect(requestOnlyArtifactOrigins(manifest, primary.tarballSha256)).toEqual([]);
    expect(() => requestOnlyArtifactOrigins(manifest, 'bad')).toThrow('manifest digest');
  });

  it.each([
    wrapper.replace('defineRequestOnly', 'defineSystem'),
    wrapper.replace('./bootstrap.js', './other.js'),
    wrapper.replace('serve(service,', 'serve({},'),
    wrapper.replace('export default', 'runJobs(); export default'),
    wrapper.replace("profile('api')", 'profile(runJobs())'),
    wrapper.replace("from '@omnitron-dev/omnitron'", "from '@sample/settings'"),
    wrapper.replace("from '@sample/settings'", "from 'node:fs'"),
  ])('rejects a substituted wrapper before writing an archive (%#)', async code => {
    const f = await fixture(code);
    await expect(f.build()).rejects.toThrow();
    expect(f.builder.listArtifacts()).toHaveLength(0);
  });

  it('refuses a symlink outside the declared physical entry', async () => {
    const f = await fixture();
    await fs.rename(path.join(f.source, entry.requestOnlyEntry), path.join(f.source, 'dist/alias.js'));
    await fs.symlink('alias.js', path.join(f.source, entry.requestOnlyEntry));
    await expect(f.build()).rejects.toThrow('physical file');
    expect(f.builder.listArtifacts()).toHaveLength(0);
  });

  it.each([
    { requestOnlyLaunch: { ...alternate, file: launch.file } },
    { requestOnlyLaunch: { ...alternate, file: 'dist/../bootstrap.js' } },
    { requestOnlyLaunch: { ...alternate, file: 'dist/node_modules/sdk/index.js' } },
    { requestOnlyLaunch: { ...alternate, file: 'dist/request.cjs' } },
    { requestOnlyLaunch: { ...alternate, mode: 'script' as const } },
    { requestOnlyLaunch: { ...alternate, closureSha256: 'e'.repeat(64) } },
    { requestOnlyLaunch: { ...alternate, extra: true } },
    { requestOnlyLaunch: alternate, launch: { ...launch, mode: 'script' as const } },
    { requestOnlyLaunch: alternate, closureSha256: 'e'.repeat(64) },
  ])('refuses incoherent metadata in either origin and in release admission (%#)', changes => {
    const manifest = assembleManifest({ ...inputs, artifacts: [{ ...primary, ...changes }] });
    expect(() => releaseArtifactOrigins(manifest, primary.tarballSha256)).toThrow('request-only');
    expect(() => requestOnlyArtifactOrigins(manifest, primary.tarballSha256)).toThrow('request-only');
    expect(decideStackRelease(manifest, undefined, ['api']).action).toBe('refuse');
  });
});
