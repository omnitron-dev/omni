import { afterEach, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { offlinePnpmWorkspace, packageManager } from '../helpers/workspace-pnpm.js';

const exec = promisify(execFile);
const cleanup: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const directory of cleanup.splice(0)) await fs.rm(directory, { recursive: true, force: true }); });
const command = async (cwd: string, tool: string, ...args: string[]) =>
  (await exec(tool, args, { cwd, timeout: 45_000, maxBuffer: 1024 * 1024 })).stdout.trim();
async function commit(directory: string) {
  await command(directory, 'git', 'add', '.');
  await command(directory, 'git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  return command(directory, 'git', 'rev-parse', 'HEAD');
}

async function linkedConsumerFixture(projectFormat: 'sha1' | 'sha256' = 'sha1') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'linked-source-release-')); cleanup.push(root);
  const origin = path.join(root, 'selected-origin'), project = path.join(root, 'consumer');
  await fs.mkdir(origin); await fs.mkdir(project);
  await command(origin, 'git', 'init', '-q', '-b', 'stable');
  await fs.writeFile(path.join(origin, '.gitignore'), 'node_modules/\ndist/\n');
  await fs.writeFile(path.join(origin, 'package.json'), JSON.stringify({ name: 'framework-fixture', private: true, packageManager }));
  await fs.writeFile(path.join(origin, 'pnpm-workspace.yaml'), offlinePnpmWorkspace(['apps/*', 'packages/*']));
  for (const [name, directory] of [['omnitron', 'apps/omnitron'], ['titan', 'packages/titan']]) {
    const pkg = path.join(origin, directory!); await fs.mkdir(pkg, { recursive: true });
    await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@omnitron-dev/' + name, version: '0.3.2',
      type: 'module', main: 'dist/index.js', scripts: { build: 'node build.mjs' } }));
    await fs.writeFile(path.join(pkg, 'build.mjs'), "import fs from 'node:fs';import{execFileSync}from'node:child_process';fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.js','export const origin=\"selected\";');fs.writeFileSync('dist/BUILD.json',JSON.stringify({commit:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),dirty:false,timeBasis:'source',builtAt:'2026-01-01T00:00:00Z'}));");
  }
  await command(origin, 'pnpm', 'install', '--lockfile-only', '--ignore-scripts');
  const sha = await commit(origin);
  const nominal = path.join(root, 'missing-framework'); await fs.symlink(origin, nominal);
  await fs.mkdir(path.join(project, 'services/regional/worker'), { recursive: true });
  await fs.writeFile(path.join(project, '.gitignore'), 'node_modules/\ndist/\n');
  await fs.writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'consumer', private: true,
    dependencies: { '@omnitron-dev/omnitron': 'link:../missing-framework/apps/omnitron' },
    scripts: { 'test:release': 'node -e "process.exit(process.env.REJECT_RELEASE === \'1\' ? 1 : 0)"' },
    omnitron: { framework: { repository: '../selected-origin', ref: 'refs/heads/stable' },
      release: { gates: ['test:release'], gateTimeoutMinutes: { 'test:release': 300 } } } }));
  await fs.writeFile(path.join(project, 'pnpm-workspace.yaml'), "packages: ['services/*/*']\n");
  await fs.writeFile(path.join(project, 'services/regional/worker/package.json'), JSON.stringify({ name: 'worker', version: '1.0.0',
    dependencies: { '@omnitron-dev/titan': 'link:../../../../missing-framework/packages/titan' }, scripts: { build: 'node build.mjs' } }));
  await fs.writeFile(path.join(project, 'services/regional/worker/build.mjs'), "import fs from 'node:fs';fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/main.js','console.log(1);');");
  await fs.writeFile(path.join(project, 'omnitron.config.mjs'), "export default {apps:[{name:'worker',cwd:'services/regional/worker',script:'dist/main.js'}]};");
  await fs.writeFile(path.join(project, 'omnitron.stacks.json'), JSON.stringify({ production: { type: 'remote', release: { mode: 'required' } } }));
  await command(project, 'pnpm', 'install', '--lockfile-only', '--ignore-scripts');
  await fs.unlink(nominal);
  await command(project, 'git', 'init', '-q', '--object-format=' + projectFormat); await commit(project);
  vi.stubEnv('OMNITRON_HOME', path.join(root, 'instance')); vi.resetModules();
  const { ProjectRegistry } = await import('../../src/project/registry.js');
  vi.spyOn(ProjectRegistry, 'open').mockReturnValue({
    get: () => ({ name: 'consumer', path: project }),
    resolveStack: (scope: { project: string; stack: string }) => scope,
  } as unknown as InstanceType<typeof ProjectRegistry>);
  const { runReleaseBuild } = await import('../../src/release/build-run.js');
  return { root, origin, project, sha, nominal, runReleaseBuild };
}

it('binds a full SHA-256 project commit to the reviewed issuer build and captured declarations', async () => {
  const { project, sha, runReleaseBuild } = await linkedConsumerFixture('sha256');
  const { issuerBuildTests, releaseBuildCommand } = await import('../../src/commands/release.js');
  const { deploymentBuildDefinition, deploymentBuildInput, buildJournalReceipt } = await import('../../src/services/deployment-build-pipeline.js');
  const { loadRelease } = await import('../../src/release/load.js');
  await fs.writeFile(path.join(project, 'omnitron.stacks.json'), JSON.stringify({
    production: { type: 'remote', release: { mode: 'required' },
      nodes: [{ nodeId: 'recipient', host: 'recipient.invalid', port: 9700, role: 'app' }] },
  }));
  const projectCommit = await commit(project);
  const source = { projectCommit, omniCommit: sha, captureFor: 'recipient', tests: 'all' as const };
  const prefix = { ...source, projectCommit: projectCommit.slice(0, 40) };
  expect(projectCommit).toHaveLength(64);
  expect(sha).toHaveLength(40);
  expect(await command(project, 'git', 'rev-parse', '--verify', prefix.projectCommit)).toBe(projectCommit);
  await expect(issuerBuildTests('consumer', 'production', prefix)).rejects.toThrow(/exact full project commit/);
  await expect(runReleaseBuild('consumer', { ...prefix, forStack: 'production' })).rejects.toThrow(/exact full project commit/);
  const admission = await issuerBuildTests('consumer', 'production', source);
  const definition = deploymentBuildDefinition({ ...source, ...admission, project: 'consumer', stack: 'production', nodeId: 'issuer' });
  const activity = deploymentBuildInput(definition.steps[0]!)!;
  expect(activity.projectCommit).toBe(projectCommit);
  vi.stubEnv('OMNITRON_OUTPUT', 'json');
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  let output: string;
  try {
    await releaseBuildCommand('consumer', { ...source, ...admission, forStack: 'production', journal: true });
    output = stdout.mock.calls.map(([chunk]) => String(chunk)).join('');
  } finally { stdout.mockRestore(); stderr.mockRestore(); }
  const receipt = buildJournalReceipt(output, activity);
  expect(receipt).toMatchObject({ captureFor: 'recipient', declarationsSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const loaded = await loadRelease(receipt!.releaseId);
  expect(loaded.manifest.project.commit).toBe(projectCommit);
  expect(loaded.manifest.omni.commit).toBe(sha);
  const bytes = await fs.readFile(path.join(loaded.root, '..', '.remote-sources', receipt!.declarationsSha256 + '.json'));
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(receipt!.declarationsSha256);
  expect(JSON.parse(bytes.toString())).toMatchObject({ commit: projectCommit, manifestSha256: loaded.manifestSha256 });
}, 120_000);

it('rejects a local esbuild recovery bootstrap without migration programs before gates or packing', async () => {
  const { project, sha, runReleaseBuild } = await linkedConsumerFixture();
  const worker = path.join(project, 'services/regional/worker');
  const manifest = path.join(worker, 'package.json');
  const profile = { protocol: 1, bootstrap: 'src/main.ts', externals: ['node:crypto'] };
  await fs.writeFile(manifest, JSON.stringify({ ...JSON.parse(await fs.readFile(manifest, 'utf8')),
    type: 'module', omnitronEsbuildRecovery: profile }));
  await fs.mkdir(path.join(worker, 'src'));
  await fs.writeFile(path.join(worker, profile.bootstrap), "export { randomUUID } from 'node:crypto';");
  await fs.writeFile(path.join(project, 'omnitron.config.mjs'),
    "export default {apps:[{name:'worker',cwd:'services/regional/worker',bootstrap:'dist/main.js'}]};");
  const projectCommit = await commit(project);
  const phases: string[] = [];
  await expect(runReleaseBuild('consumer', { tests: 'all', forStack: 'production', projectCommit, omniCommit: sha },
    phase => phases.push(phase.phase))).rejects.toThrow('worker: Esbuild recovery requires declared migration programs');
  expect(phases).toContain('checking recovery inputs for worker');
  expect(phases).not.toContainEqual(expect.stringMatching(/^Gate 1\b/));
  expect(phases).not.toContain('packing artifacts');
}, 120_000);

it('builds from declared and explicit sources when the nominal developer SDK is absent', async () => {
  const { root, origin, project, sha, nominal, runReleaseBuild } = await linkedConsumerFixture();
  const phases: string[] = [];
  const result = await runReleaseBuild('consumer', { tests: 'all', omniCommit: sha, keepSource: true }, phase => phases.push(phase.phase));
  expect(result.manifestSha256).toBe(createHash('sha256').update(await fs.readFile(result.manifestPath)).digest('hex'));
  expect(result.manifest.omni).toMatchObject({ repo: '../selected-origin', ref: 'refs/heads/stable', commit: sha, onRemote: false });
  expect(result.manifest.artifactFailures).toBeUndefined();
  expect(result.manifest.artifacts).toEqual([expect.objectContaining({ app: 'worker', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) })]);
  expect(result.manifest.gates).toEqual([expect.objectContaining({ name: 'test:release', status: 'passed' })]);
  expect(phases).toContain(`framework source: ../selected-origin [refs/heads/stable] @ ${sha}`);
  expect(phases).toContain('2 @omnitron-dev links resolve inside the omni clone');
  expect(await fs.readFile(path.join(result.root, 'src/missing-framework/packages/titan/dist/index.js'), 'utf8')).toContain('selected');
  await expect(fs.stat(nominal)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(runReleaseBuild('consumer', { tests: 'all', omniCommit: 'stable' })).rejects.toThrow('full --omni-commit');
  const selected = path.join(root, 'override-origin');
  await command(root, 'git', 'clone', '-q', origin, selected);
  const selectedBuild = path.join(selected, 'packages/titan/build.mjs');
  await fs.writeFile(selectedBuild, (await fs.readFile(selectedBuild, 'utf8')).replace('selected', 'explicit-override'));
  const selectedSha = await commit(selected);
  const { releaseBuildCommand } = await import('../../src/commands/release.js');
  const { loadRelease } = await import('../../src/release/load.js');
  vi.stubEnv('OMNITRON_OUTPUT', 'json');
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  let report: { releaseId: string; manifestSha256: string };
  try {
    await releaseBuildCommand('consumer', { tests: 'all', omniCommit: selectedSha, keepSource: true, forStack: 'production', journal: true,
      frameworkSource: { repository: '../override-origin', ref: 'refs/heads/stable' } });
    const progress = stderr.mock.calls.map(([chunk]) => JSON.parse(String(chunk)));
    expect(progress.find(phase => phase.error)).toBeUndefined();
    report = JSON.parse(stdout.mock.calls.map(([chunk]) => String(chunk)).join('')).data;
    expect(progress.some(phase => phase.phase === 'Gate 1 of 1: test:release')).toBe(true);
    expect(progress.some(phase => phase.releaseId === report.releaseId && phase.percent === 100)).toBe(true);
  } finally { stdout.mockRestore(); stderr.mockRestore(); }
  const override = await loadRelease(report.releaseId);
  expect(override.manifest.gates[0]?.timeoutMs).toBe(18_000_000);
  expect(report).toMatchObject({ protocol: 1, project: 'consumer', stack: 'production', omniCommit: selectedSha, manifestSha256: override.manifestSha256 });
  expect(override.manifest.omni).toMatchObject({ repo: '../override-origin', ref: 'refs/heads/stable', commit: selectedSha, onRemote: false });
  expect(override.manifest.artifactFailures).toBeUndefined();
  expect(await fs.readFile(path.join(override.root, 'src/missing-framework/packages/titan/dist/index.js'), 'utf8')).toContain('explicit-override');
  expect(result.manifest.omni.commit).toBe(sha);
  const rejectedPhases: string[] = [];
  const rejected = await runReleaseBuild('consumer', { tests: 'all', omniCommit: sha, forStack: 'production', env: { REJECT_RELEASE: '1' } },
    phase => rejectedPhases.push(phase.phase));
  expect(rejected.manifest.gates).toEqual([expect.objectContaining({ name: 'test:release', status: 'failed' })]);
  expect(rejected.manifest.artifacts).toEqual([]);
  expect(rejectedPhases).not.toContain('packing artifacts');
  expect(JSON.parse(await fs.readFile(rejected.manifestPath, 'utf8'))).toEqual(rejected.manifest);
  expect(await fs.readdir(path.join(rejected.root, 'logs'))).toContain('gate-0-test_release.log');
  const diagnostic = await runReleaseBuild('consumer', { omniCommit: sha, forStack: 'production', skipGates: true });
  expect(diagnostic.manifest.gates[0]?.status).toBe('not-run');
  expect(diagnostic.manifest.artifacts.map(artifact => artifact.app)).toEqual(['worker']);

  const manifestPath = path.join(project, 'package.json');
  const original = await fs.readFile(manifestPath, 'utf8');
  const restricted = JSON.parse(original);
  restricted.omnitron.release.frameworkInput = 'vendored';
  await fs.writeFile(manifestPath, JSON.stringify(restricted));
  const projectCommit = await commit(project);
  await fs.writeFile(manifestPath, original);
  await expect(runReleaseBuild('consumer', { tests: 'all', projectCommit, omniCommit: selectedSha,
    frameworkSource: { repository: '../override-origin' } })).rejects.toThrow('requires vendored');
}, 120_000);
