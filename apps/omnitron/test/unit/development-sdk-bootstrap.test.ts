import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFile } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { parseAllDocuments } from 'yaml';
import { create } from 'tar';
import { sdkCommand, inspectSdk, inspectMigrationSdk, inspectDevelopmentSdkSelection } from '../../bin/sdk.js';
import { acknowledgeSdkLaunch, fenceSdkLaunch, fenceSdkStop, releaseSdkLaunch, recoverSdkTransition, reviewedSdkStop, trackSdkFailures,
  sdkTransitionStatus, verifySdkInstallation } from '../../bin/sdk-transition.js';

const exec = promisify(execFile), require = createRequire(import.meta.url);
const turbo = path.dirname(require.resolve('turbo/package.json'));
let root: string, consumer: string, source: string;
let packageManager: string;
let registry: Server | undefined;
const json = async (file: string) => JSON.parse(await fs.readFile(file, 'utf8'));
const write = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value));
const active = () => path.join(consumer, '.omnitron/dev-sdk/active.json');
const selected = () => path.join(consumer, '.omnitron/dev-sdk/install.json');
const exists = (file: string) => fs.stat(file).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
const distribution = () => fs.readFile(path.join(consumer, 'pnpm-lock.yaml'), 'utf8').catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

// Real pnpm/Turbo on tiny local workspaces. Registry cases use only a loopback
// fixture server; no public registry, daemon or live SDK is used or modified.
// The harness supplies the exact repository-pinned pnpm. Its version is checked
// before any fixture runs; pnpm must not resolve itself from a global cache.
beforeAll(async () => {
  packageManager = (await json(path.resolve(import.meta.dirname, '../../../../package.json'))).packageManager;
  expect(packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
  const { stdout } = await exec('pnpm', ['--version'], { cwd: os.tmpdir(), timeout: 10_000 });
  expect(stdout.trim()).toBe(packageManager.slice('pnpm@'.length));
});

async function workspace(directory: string) {
  await fs.mkdir(directory, { recursive: true });
  await exec('git', ['init', '--quiet', directory]);
  await write(path.join(directory, 'package.json'), {
    name: path.basename(directory), private: true, packageManager,
  });
  await fs.writeFile(path.join(directory, 'pnpm-workspace.yaml'),
    // Standard externally managed tool mode: the prerequisite above owns the
    // strict version check. This mode does not generate a manager boot document.
    `packages:\n  - packages/*\noffline: true\npmOnFail: ignore\nverifyDepsBeforeRun: error\nstoreDir: ${path.join(root, 'store')}\ncacheDir: ${path.join(root, 'cache')}\n`);
  await fs.writeFile(path.join(directory, '.gitignore'), 'node_modules/\n.omnitron/\n.turbo/\ndist/\n');
}
async function sdk(directory: string) {
  await workspace(directory);
  const rootManifest = path.join(directory, 'package.json');
  await write(rootManifest, { ...await json(rootManifest), devDependencies: { turbo: 'link:' + turbo } });
  await write(path.join(directory, 'turbo.json'), {
    globalDependencies: (await json(path.resolve(import.meta.dirname, '../../../../turbo.json'))).globalDependencies,
    tasks: { build: { dependsOn: ['^build'], outputs: ['dist/**'] } },
  });
  await fs.mkdir(path.join(directory, 'scripts'));
  await fs.writeFile(path.join(directory, 'scripts/build-package.sh'), '# fixture shared build input\n');
  for (const name of ['lumen', 'lumen-ast', 'titan']) {
    const pkg = path.join(directory, 'packages', name);
    await fs.mkdir(path.join(pkg, 'src'), { recursive: true });
    await write(path.join(pkg, 'package.json'), {
      name: '@omnitron-dev/' + name, version: '0.3.5', type: 'module', main: './dist/index.js',
      scripts: { build: 'node build.js' },
      ...(name === 'lumen' ? { dependencies: { '@omnitron-dev/lumen-ast': 'workspace:*' },
        peerDependencies: { '@omnitron-dev/titan': 'workspace:*' },
        peerDependenciesMeta: { '@omnitron-dev/titan': { optional: true } } } : {}),
    });
    const output = name === 'lumen' ? "export { value } from '@omnitron-dev/lumen-ast';\n" : 'export const value = 42;\n';
    await fs.writeFile(path.join(pkg, 'build.js'),
      `import fs from 'node:fs/promises'; await fs.mkdir('dist', {recursive:true}); await fs.writeFile('dist/index.js', ${JSON.stringify(output)});\n`);
  }
  await exec('pnpm', ['install', '--offline', '--ignore-scripts'], { cwd: directory });
}
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-bootstrap-')));
  consumer = path.join(root, 'consumer');
  source = path.join(root, 'source');
  vi.stubEnv('OMNITRON_HOME', path.join(root, 'no-daemon'));
  vi.stubEnv('OMNITRON_SOCKET', undefined);
  const retained = path.join(root, 'retained'); await fs.mkdir(retained);
  vi.stubEnv('OMNITRON_DEV_CACHE', retained);
  await workspace(consumer);
  const manifest = await json(path.join(consumer, 'package.json'));
  manifest.dependencies = { '@omnitron-dev/lumen': '0.3.5' };
  manifest.scripts = { build: 'node build.js' };
  await write(path.join(consumer, 'package.json'), manifest);
  await fs.writeFile(path.join(consumer, 'build.js'), "import('@omnitron-dev/lumen').then(({value}) => console.log('Built with SDK value ' + value));\n");
  await sdk(source);
});
afterEach(async () => {
  if (registry) {
    registry.closeAllConnections();
    await new Promise<void>(resolve => registry!.close(() => resolve()));
    registry = undefined;
  }
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
const initialize = () => sdkCommand(['init', '--project-dir', consumer]);
const select = (checkout?: string) => sdkCommand(['dev', ...(checkout ? [checkout] : []), '--project-dir', consumer, '--no-watch']);
const runCli = (...args: string[]) => exec(process.execPath, ['--import', pathToFileURL(require.resolve('tsx/esm')).href,
  path.resolve(import.meta.dirname, '../../src/cli/omnitron.ts'), ...args], { cwd: consumer, timeout: 60_000 });

it('previews the actual development selection while the installed SDK still serves its verified build', async () => {
  await initialize();
  const check = () => inspectDevelopmentSdkSelection(consumer, source);
  await expect(check()).resolves.toMatchObject({ action: 'rebind', snapshotRequired: true });
  expect(await fs.readdir(process.env['OMNITRON_DEV_CACHE']!)).toEqual([]);
  await select(source);
  const original = await json(active());
  const lock = await distribution();
  const journal = path.join(consumer, '.omnitron/dev-sdk/transition.json');
  const prior = await fs.readFile(journal, 'utf8');
  await fs.rm(path.join(source, '.turbo'), { recursive: true, force: true });
  const unchanged = await filesystemSnapshot(root);
  const prepare = ['--json', 'sdk', 'prepare', '--project-dir', consumer];
  const reviewed = JSON.parse((await runCli(...prepare, '--check')).stdout).data;
  expect(reviewed).toMatchObject({ action: 'reuse', snapshotRequired: false, reuseDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const args = ['dev', source, '--project-dir', consumer, '--no-watch', '--reuse-only', reviewed.reuseDigest];
  const strict = () => sdkCommand(args);
  expect((await runCli('sdk', ...args)).stdout).toContain('Reused the reviewed development SDK build');
  expect(await filesystemSnapshot(root)).toEqual(unchanged);

  const manifestPath = path.join(consumer, 'package.json'), manifest = await json(manifestPath);
  await write(manifestPath, { ...manifest, scripts: { ...manifest.scripts, inspect: 'node --version' }, exports: './build.js' });
  const observed = JSON.parse((await runCli('--json', 'sdk', 'status', '--project-dir', consumer)).stdout).data;
  expect(observed).toMatchObject({ build: { status: 'current' }, distributionLockChanged: false, consumerProfileChanged: true });
  const changed = await filesystemSnapshot(root);
  const response = await runCli(...prepare, '--check');
  expect(JSON.parse(response.stdout)).toEqual({ ok: true, data: {
    root: consumer, source, action: 'rebind', snapshotRequired: true, reason: expect.stringContaining('consumer profile input digest'),
  } });
  const reads = vi.spyOn(fs, 'readdir');
  try {
    await expect(check()).resolves.toMatchObject({ action: 'rebind', snapshotRequired: true });
    await expect(strict()).rejects.toThrow('consumer profile input digest');
    expect(reads.mock.calls.some(([file]) => String(file).endsWith('/dist'))).toBe(false);
  } finally { reads.mockRestore(); }
  expect(await filesystemSnapshot(root)).toEqual(changed);
  await expect(inspectMigrationSdk(consumer)).rejects.toThrow('Development SDK inputs differ from the selected profile');
  const { token } = JSON.parse((await runCli(...prepare)).stdout).data;
  expect(await json(active())).toEqual(original);
  await expect(inspectMigrationSdk(consumer)).rejects.toThrow('Development SDK inputs differ from the selected profile');
  await sdkCommand(['dev', '--project-dir', consumer, '--no-watch', '--prepared', token]);
  await expect(inspectMigrationSdk(consumer)).resolves.toMatchObject({ root: consumer, source });
  await expect(inspectSdk(consumer)).resolves.toMatchObject({ consumerProfileChanged: false });
  expect((await json(active())).inputSha256).not.toBe(original.inputSha256);
  expect(await fs.readFile(journal, 'utf8')).not.toBe(prior);
  expect(await distribution()).toBe(lock);
  const current = await check();
  if (current.action !== 'reuse') throw Error(current.reason);
  const rebound = await filesystemSnapshot(root);
  await expect(strict()).rejects.toThrow('differs from the reviewed digest');
  expect(await filesystemSnapshot(root)).toEqual(rebound);

  const receipt = path.join(source, 'node_modules/.modules.yaml');
  await fs.appendFile(receipt, '\n# updated fixture installation receipt\n');
  const updated = await check();
  if (updated.action !== 'reuse') throw Error(updated.reason);
  expect(updated.reuseDigest).not.toBe(current.reuseDigest);
  const installed = await filesystemSnapshot(root);
  await expect(sdkCommand(['dev', source, '--project-dir', consumer, '--no-watch', '--reuse-only', current.reuseDigest]))
    .rejects.toThrow('differs from the reviewed digest');
  expect(await filesystemSnapshot(root)).toEqual(installed);

  const modules = path.join(source, 'node_modules'), moved = path.join(root, 'previous-modules');
  await fs.rename(modules, moved);
  await fs.mkdir(modules);
  for (const item of await fs.readdir(moved)) await fs.rename(path.join(moved, item), path.join(modules, item));
  await fs.rmdir(moved);
  const replacement = await check();
  if (replacement.action !== 'reuse') throw Error(replacement.reason);
  expect(replacement.reuseDigest).not.toBe(updated.reuseDigest);
  await expect(sdkCommand(['dev', source, '--project-dir', consumer, '--no-watch', '--reuse-only', updated.reuseDigest]))
    .rejects.toThrow('differs from the reviewed digest');

  await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '--quiet', '-m', 'New project revision'], { cwd: consumer });
  const revision = await check();
  if (revision.action !== 'reuse') throw Error(revision.reason);
  expect(revision.reuseDigest).not.toBe(replacement.reuseDigest);
  await expect(sdkCommand(['dev', source, '--project-dir', consumer, '--no-watch', '--reuse-only', replacement.reuseDigest]))
    .rejects.toThrow('differs from the reviewed digest');

  const output = path.join(source, 'packages/lumen/dist/index.js');
  await fs.appendFile(output, '\n// changed build output\n');
  await expect(check()).resolves.toMatchObject({ action: 'rebuild', snapshotRequired: true,
    reason: expect.stringContaining('build output changed for @omnitron-dev/lumen') });
  const edited = await filesystemSnapshot(root);
  await expect(strict()).rejects.toThrow('build output changed');
  expect(await filesystemSnapshot(root)).toEqual(edited);
}, 90_000);

it('refuses invalid strict reuse arguments and an uninitialized selection without creating coordination state', async () => {
  await initialize();
  const args = ['dev', source, '--project-dir', consumer], digest = 'a'.repeat(64);
  const before = await filesystemSnapshot(root);
  for (const flags of [['--reuse-only', digest], ['--reuse-only', digest, '--no-watch', '--prepared', 'token'],
    ['--reuse-only', 'invalid', '--no-watch']])
    await expect(sdkCommand([...args, ...flags])).rejects.toThrow('Use sdk dev --no-watch --reuse-only DIGEST');
  await expect(sdkCommand([...args, '--no-watch', '--reuse-only', digest])).rejects.toThrow(/Reuse-only requires an existing empty SDK workspace lock|no active development SDK selection/);
  expect(await filesystemSnapshot(root)).toEqual(before);
});

it('leaves the reuse decision unconfirmed when it requires a custom pnpm hook from the SDK checkout', async () => {
  await initialize();
  await select(source);
  const original = await inspectDevelopmentSdkSelection(consumer);
  if (original.action !== 'reuse') throw Error(original.reason);
  const ran = path.join(source, 'source-hook-ran');
  await fs.writeFile(path.join(source, '.pnpmfile.mjs'),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(ran)}, 'unexpected'); export const hooks = {};\n`);
  const before = await filesystemSnapshot(root);
  await expect(inspectDevelopmentSdkSelection(consumer)).resolves.toMatchObject({
    action: 'unconfirmed', snapshotRequired: null, reason: expect.stringContaining('source pnpm hook'),
  });
  await expect(sdkCommand(['dev', source, '--project-dir', consumer, '--no-watch', '--reuse-only', original.reuseDigest]))
    .rejects.toThrow('source pnpm hook');
  expect(await exists(ran)).toBe(false);
  expect(await filesystemSnapshot(root)).toEqual(before);
}, 90_000);

it('prepares a serving checkout through the public CLI, binds revisions and manager metadata, selects once and recovers', async () => {
  await initialize();
  const prepare = async () => {
    const response = JSON.parse((await runCli('--json', 'sdk', 'prepare', source, '--project-dir', consumer)).stdout);
    expect(response.ok).toBe(true);
    return response.data;
  };
  const commit = (directory: string) => exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '--quiet', '-m', 'Neutral fixture'], { cwd: directory });
  for (const directory of [consumer, source]) await commit(directory);
  const manager = parseAllDocuments(await fs.readFile(path.resolve(import.meta.dirname, '../../../../pnpm-lock.yaml'), 'utf8'))[0]!.toString() + '---\n';
  const lock = path.join(consumer, 'pnpm-lock.yaml'), journal = path.join(consumer, '.omnitron/dev-sdk/transition.json');
  const fence = path.join(source, '.omnitron/dev-sdk/pending-selection');
  const socket = path.join(process.env['OMNITRON_HOME']!, 'daemon.sock');
  await fs.mkdir(path.dirname(socket)); await fs.writeFile(socket, 'isolated unreachable owner');
  const initial = await prepare();
  expect(initial).toMatchObject({ root: consumer, source, token: expect.stringMatching(/^[a-f0-9-]{36}\.[a-f0-9]{64}$/),
    projectRevision: (await exec('git', ['rev-parse', 'HEAD'], { cwd: consumer })).stdout.trim(),
    sourceRevision: (await exec('git', ['rev-parse', 'HEAD'], { cwd: source })).stdout.trim() });
  expect(await distribution()).toBeNull();
  expect(await exists(fence)).toBe(false); expect(await exists(journal)).toBe(false); expect(await exists(active())).toBe(false);
  await fs.unlink(socket);
  const consume = (token: string) => runCli('sdk', 'dev', source, '--project-dir', consumer, '--prepared', token, '--no-watch');
  for (const directory of [source, consumer]) {
    const candidate = directory === source ? initial : await prepare();
    await commit(directory);
    await expect(consume(candidate.token)).rejects.toThrow(/no longer matches/);
    expect(await exists(journal)).toBe(false);
  }
  const absent = await prepare();
  await fs.writeFile(lock, manager);
  await expect(consume(absent.token)).rejects.toThrow(/no longer matches/);
  expect(await exists(fence)).toBe(false); expect(await exists(journal)).toBe(false);
  expect(await distribution()).toBe(manager);
  const candidate = await prepare();
  await consume(candidate.token);
  expect((await json(journal)).id).toBe(candidate.token.split('.')[0]);
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'development', source, distributionLock: 'manager-only', build: { status: 'current' } });
  expect((await exec('pnpm', ['run', 'build'], { cwd: consumer })).stdout).toContain('Built with SDK value 42');
  await runCli('sdk', 'recover', '--project-dir', consumer);
  expect(await distribution()).toBe(manager); expect(await exists(active())).toBe(false);
  await expect(consume(candidate.token)).rejects.toThrow(/already been used/);
  expect((await json(journal)).phase).toBe('restored');
}, 180_000);

it('honors SIGTERM between retention and the first SDK writer, and detects a newly discovered Turbo input at admission', async () => {
  await initialize();
  let token = '';
  const log = vi.spyOn(console, 'log').mockImplementation(line => {
    if (String(line).startsWith('SDK recovery preparation: ')) {
      token = String(line).slice('SDK recovery preparation: '.length);
      process.emit('SIGTERM');
    }
  });
  try { await expect(select(source)).rejects.toThrow(/abort/i); }
  finally { log.mockRestore(); }
  expect(token).toMatch(/^[a-f0-9-]{36}\.[a-f0-9]{64}$/);
  const journal = path.join(consumer, '.omnitron/dev-sdk/transition.json');
  const fence = path.join(source, '.omnitron/dev-sdk/pending-selection');
  expect(await exists(journal)).toBe(false); expect(await exists(fence)).toBe(false);
  const snapshot = path.join(process.env['OMNITRON_DEV_CACHE']!, 'sdk-transitions', token.split('.')[0]!);
  const newInput = path.join(source, 'packages/lumen/src/new.ts');
  const consume = () => sdkCommand(['dev', source, '--prepared', token, '--project-dir', consumer, '--no-watch']);
  let added = false;
  const open = fs.open;
  const reader = vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
    if (!added && typeof args[1] === 'number' && String(args[0]).startsWith(snapshot + path.sep)) {
      added = true; await fs.writeFile(newInput, 'export const input = 1;\n');
    }
    return open(...args);
  });
  try { await expect(consume()).rejects.toThrow('preparation inputs changed before selection'); }
  finally { reader.mockRestore(); }
  expect(added).toBe(true); expect(await exists(journal)).toBe(false); expect(await exists(fence)).toBe(false);
  expect(await exists(path.join(snapshot, 'claimed'))).toBe(false);
  await fs.unlink(newInput);
  await consume();
  expect((await json(journal)).id).toBe(token.split('.')[0]); expect((await json(journal)).phase).toBe('committed');
}, 90_000);

async function installVendored(nodeLinker: string) {
  const vendor = path.join(consumer, 'vendor');
  await fs.mkdir(vendor);
  const overrides: Record<string, string> = {};
  const dependencies = new Map([['@omnitron-dev/lumen', '@omnitron-dev/lumen-ast'], ['@omnitron-dev/lumen-ast', '@fixture/runtime']]);
  for (const name of ['@omnitron-dev/lumen', '@omnitron-dev/lumen-ast', '@fixture/runtime']) {
    const slug = name.split('/')[1]!, parent = path.join(root, 'archived-' + slug);
    const pkg = path.join(parent, 'package');
    const dependency = dependencies.get(name);
    await fs.mkdir(path.join(pkg, 'dist'), { recursive: true });
    await write(path.join(pkg, 'package.json'), { name, version: '0.3.5', type: 'module', main: './dist/index.js',
      ...(dependency && { dependencies: { [dependency]: '0.3.5' } }) });
    await fs.writeFile(path.join(pkg, 'dist/index.js'), dependency
      ? 'export {value} from ' + JSON.stringify(dependency) + ';\n' : 'export const value = 6;\n');
    await create({ cwd: parent, file: path.join(vendor, slug + '.tgz'), gzip: true, portable: true }, ['package']);
    overrides[name] = 'file:vendor/' + slug + '.tgz';
  }
  await fs.mkdir(path.join(consumer, 'patches'));
  await fs.writeFile(path.join(consumer, 'patches/runtime.patch'), [
    'diff --git a/dist/index.js b/dist/index.js', '--- a/dist/index.js', '+++ b/dist/index.js',
    '@@ -1 +1 @@', '-export const value = 6;', '+export const value = 7;', '',
  ].join('\n'));
  await fs.appendFile(path.join(consumer, 'pnpm-workspace.yaml'),
    'nodeLinker: ' + nodeLinker + '\noverrides: ' + JSON.stringify(overrides) +
    '\npatchedDependencies:\n  "@fixture/runtime@0.3.5": patches/runtime.patch\n');
  const file = path.join(consumer, 'package.json');
  const manifest = await json(file);
  await write(file, { ...manifest, dependencies: { ...manifest.dependencies, '@fixture/runtime': '0.3.5' },
    omnitron: { release: { frameworkInput: 'vendored' } } });
  await initialize();
  await exec('pnpm', ['install', '--ignore-scripts'], { cwd: consumer });
  if (nodeLinker === 'hoisted') await fs.appendFile(path.join(consumer, 'pnpm-lock.yaml'), '\n# SDK archive provenance\n');
  await exec('git', ['add', '.'], { cwd: consumer });
  await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'Pin SDK archives'], { cwd: consumer });
}

it('rejects incomplete or conflicting SDK replacement flags before accessing a checkout', async () => {
  const digest = '0'.repeat(64);
  for (const args of [
    ['vendored', '--previous', source], ['vendored', '--review', digest], ['vendored', '--check'],
    ['vendored', '--previous', source, '--check', '--review', digest],
    ['vendored', '--previous', source, '--review', 'short'], ['registry', '--previous', source, '--check'],
    ['vendored', '--previous', source, '--check', '--start-stopped'],
  ]) await expect(sdkCommand([...args, '--project-dir', consumer])).rejects.toThrow(/Use sdk/);
  for (const args of [
    ['registry', '--registry-artifacts', root],
    ['vendored', '--previous', source, '--check', '--registry-artifacts', root],
    ['registry', '--previous', source, '--check', '--registry-artifacts', 'relative'],
    ['registry', '--previous', source, '--registry-artifacts', root, '--check', '--review', digest],
    ['registry', '--previous', source, '--registry-artifacts', root, '--check', '--start-stopped'],
    ['registry', '--previous-registry-artifacts', root],
    ['vendored', '--previous-registry-artifacts', root],
    ['registry', '--previous', source, '--registry-artifacts', root, '--previous-registry-artifacts', 'relative', '--check'],
    ['vendored', '--previous', source, '--previous-registry-artifacts', 'relative', '--check'],
  ]) await expect(sdkCommand([...args, '--project-dir', consumer])).rejects.toThrow(/Use sdk|registry-artifacts|absolute/i);
  await expect(runCli('sdk', 'vendored', '--previous', source, '--check', '--review', digest))
    .rejects.toThrow(/Use sdk vendored/);
  await expect(runCli('sdk', 'vendored', '--previous', source, '--start-stopped', '--check'))
    .rejects.toThrow(/Use sdk vendored/);
});

it('counts distinct owner measurements of the same failed probe in one uninterrupted SDK generation', () => {
  const observe = trackSdkFailures(new Map([['service', 'current']]), 100);
  const measurement = (at: number | null, poll: number, generation = 'current', probe = 'ledger') => ({
    infrastructure: { ready: true }, apps: [{ name: 'api', handleKey: 'service', generation }],
    health: { status: 'unhealthy', observedAt: new Date(poll).toISOString(), apps: [{
      node: 'local', name: 'api', status: 'unhealthy', checks: [{ status: 'fail' }],
      ...(at !== null && { failedProbes: [{ probe, measuredAt: at }] }),
    }] },
  });
  expect(observe(measurement(99, 100))).toBe(false);
  expect(observe(measurement(110, 120))).toBe(false);
  expect(observe(measurement(110, 130))).toBe(false);
  expect(observe(measurement(140, 150, 'current', 'api'))).toBe(false);
  expect(observe(measurement(151, 152))).toBe(false);
  expect(observe(measurement(null, 160))).toBe(false);
  expect(observe(measurement(161, 162))).toBe(false);
  expect(observe(measurement(163, 164, 'other'))).toBe(false);
  expect(observe(measurement(165, 166))).toBe(false);
  expect(observe(measurement(200, 170))).toBe(false);
  expect(observe(measurement(171, 172))).toBe(false);
  expect(observe(measurement(173, 174))).toBe(true);
  expect(observe(measurement(173, 175))).toBe(true);
  expect(observe(measurement(169, 176))).toBe(false);
  expect(observe({ ...measurement(176, 177), health: { status: 'healthy' } })).toBe(false);
  expect(observe(measurement(178, 179))).toBe(false);
  expect(observe({ ...measurement(180, 181), infrastructure: { ready: false } })).toBe(false);
  expect(observe(measurement(182, 183))).toBe(false);
});

it('binds the vendored stop to the physical runtime and exact handles behind an imported alias', () => {
  const target = { project: 'logical', stack: 'local', keepInfrastructure: true };
  const scope = { project: 'physical', stack: 'build' };
  const launch = { scope, generations: new Map([['app-1', 'first'], ['app-2', 'second']]) };
  const local = { node: 'local', runtime: { ...scope, phase: 'running' }, applications: ['app-2', 'app-1'] };
  const review = { ...target, digest: '1'.repeat(64), targets: [local] };
  expect(reviewedSdkStop(target, review, launch)).toEqual({ target, digest: review.digest, generations: [...launch.generations] });
  for (const delta of [
    { runtime: { ...target, phase: 'running' } }, { runtime: { ...scope, phase: 'stopping' } },
    { applications: ['app-1'] }, { applications: ['app-2', 'app-2'] }, { applications: ['app-1', 'other'] },
  ]) expect(() => reviewedSdkStop(target, { ...review, targets: [{ ...local, ...delta }] }, launch)).toThrow(/stop review/);
});

it.each(['isolated', 'hoisted'])('replaces committed vendored dependencies and restores the installed graph on a confirmed failure (%s)', async linker => {
  await installVendored(linker);
  const previous = path.join(root, 'previous');
  await exec('git', ['clone', '-q', '--no-hardlinks', consumer, previous]);
  const locator = path.join(consumer, 'node_modules/.pnpm/lock.yaml');
  const old = await fs.readFile(locator);
  const before = createRequire(path.join(consumer, 'package.json')).resolve('@omnitron-dev/lumen');
  const original = await fs.readFile(before);
  const archive = path.join(root, 'archived-lumen');
  await fs.writeFile(path.join(archive, 'package/dist/index.js'), 'export const value = 18;\n');
  await create({ cwd: archive, file: path.join(consumer, 'vendor/next.tgz'), gzip: true, portable: true }, ['package']);
  const workspace = path.join(consumer, 'pnpm-workspace.yaml');
  await fs.writeFile(workspace, (await fs.readFile(workspace, 'utf8')).replace('vendor/lumen.tgz', 'vendor/next.tgz'));
  const manifest = path.join(consumer, 'package.json');
  const pkg = await json(manifest);
  await write(manifest, { ...pkg, scripts: { ...pkg.scripts, postinstall: 'node check-package.js' } });
  await fs.writeFile(path.join(consumer, 'check-package.js'), 'throw Error("package verification failed");\n');
  const commit = async () => {
    await exec('pnpm', ['install', '--offline', '--lockfile-only', '--ignore-scripts'], { cwd: consumer });
    await exec('git', ['add', '.'], { cwd: consumer });
    await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'Select next archive'], { cwd: consumer });
  };
  await commit();
  const args = ['vendored', '--project-dir', consumer, '--previous', previous];
  const review = async () => {
    const { stdout } = await runCli('sdk', ...args, '--check');
    return JSON.parse(stdout).digest;
  };
  const apply = (digest: string) => sdkCommand([...args, '--review', digest]);
  await expect(runCli('sdk', ...args, '--stack', 'dev', '--start-stopped', '--check'))
    .rejects.toThrow(/requires the current execution owner/);
  const digest = await review();
  const targetLock = await distribution();
  const lifecycle = path.join(consumer, 'check-package.js');
  const expected = await fs.readFile(lifecycle);
  await fs.appendFile(lifecycle, '// concurrent change\n');
  await expect(apply(digest)).rejects.toThrow(/clean vendored checkouts/);
  expect(await fs.readFile(locator)).toEqual(old);
  await fs.writeFile(lifecycle, expected);
  await fs.writeFile(before + '.changed', 'export const value = 999;\n');
  await fs.rename(before + '.changed', before);
  await expect(apply(digest)).rejects.toThrow(/differs from its verified archive/);
  expect(await fs.readFile(before, 'utf8')).toContain('999');
  await fs.writeFile(before, original);
  await expect(apply(digest)).rejects.toThrow(/Previous SDK bytes and dependency bindings were restored/);
  expect(await fs.readFile(locator)).toEqual(old);
  expect(await fs.readFile(before)).toEqual(original);
  expect(await distribution()).toEqual(targetLock);
  expect((await exec(process.execPath, ['build.js'], { cwd: consumer })).stdout).toContain('Built with SDK value 7');
  await write(manifest, pkg);
  await commit();
  // A lost cleanup after a successful restore must survive an unrelated,
  // stale application request until a new review actually matches.
  const restored = (await sdkTransitionStatus(consumer))!;
  const pending = path.join(previous, '.omnitron/dev-sdk/pending-selection');
  const marker = JSON.stringify({ root: consumer, id: restored.id }) + '\n';
  await fs.writeFile(pending, marker, { mode: 0o600, flag: 'wx' });
  await expect(apply(digest)).rejects.toThrow(/reviewed vendored selection changed/);
  expect(await fs.readFile(pending, 'utf8')).toEqual(marker);
  const accepted = await review();
  await apply(accepted);
  expect(await exists(pending)).toBe(false);
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'vendored', verifiedImports: 1 });
  expect((await exec(process.execPath, ['build.js'], { cwd: consumer })).stdout).toContain('Built with SDK value 18');

  // Interrupt exactly at a durable request boundary. No daemon, fake owner
  // or socket is involved. The actual CLI must refuse all dependency writes.
  const stack = 'dev', scope = { project: 'physical', stack: 'source' };
  const target = { project: 'example', stack, workingTree: true, infrastructure: 'preserve' };
  const launch = { target, scope, stop: 'original', applications: [['api', ['api', 'old']]], digest };
  const id = (await sdkTransitionStatus(consumer))!.id;
  await verifySdkInstallation(consumer, id);
  const unexpected = path.join(consumer, 'node_modules/foreign-output');
  await fs.writeFile(unexpected, 'concurrent writer');
  await expect(verifySdkInstallation(consumer, id)).rejects.toThrow(/installed SDK tree/);
  await fs.unlink(unexpected);
  await verifySdkInstallation(consumer, id);
  const file = path.join(consumer, '.omnitron/dev-sdk/start-attempts.json');
  const attempt = { protocol: 1, mode: 'vendored', transition: id, state: 'requested', stop: launch.stop,
    target, digest, review: accepted, distribution: { directory: consumer },
    profile: { root: consumer, source: previous }, launch: { ...launch, stack } };
  await fs.writeFile(file, JSON.stringify({ 'example/dev': attempt }), { mode: 0o600 });
  await expect(inspectSdk(consumer, stack)).rejects.toThrow(/No confirmed vendored SDK launch/);
  await expect(fenceSdkLaunch(consumer, id, launch, digest)).rejects.toThrow(/Cannot fence/);
  await fenceSdkLaunch(consumer, id, launch, accepted);
  await expect(initialize()).rejects.toThrow(/new confirmed owner stop/);
  const installed = await fs.readFile(locator);
  const transitionFile = path.join(consumer, '.omnitron/dev-sdk/transition.json');
  const fenced = await fs.readFile(transitionFile);
  const stopped = { scope, stack, stop: launch.stop, applications: new Map([['api', ['api', 'old']]]) };
  await expect(releaseSdkLaunch(consumer, id, launch, stopped)).rejects.toThrow(/new confirmed stop/);
  await expect(releaseSdkLaunch(consumer, id, launch, { ...stopped, stop: 'other', scope: target }))
    .rejects.toThrow(/new confirmed stop/);
  await expect(releaseSdkLaunch(consumer, id, launch, { ...stopped, stop: 'other', applications: new Map() }))
    .rejects.toThrow(/new confirmed stop/);
  await expect(recoverSdkTransition(consumer)).rejects.toThrow(/new confirmed owner stop/);
  await expect(sdkCommand(['reconcile', '--project-dir', consumer, '--stack', stack])).rejects.toThrow(/no durably acknowledged/);
  for (const opts of [[], ['--stack', stack], ['--stack', 'another']]) {
    await expect(sdkCommand(['recover', '--project-dir', consumer, ...opts])).rejects.toThrow(/new confirmed owner stop/);
  }
  await expect(apply(digest)).rejects.toThrow(/new confirmed owner stop/);
  const generations = [['api', 'new']];
  const acknowledged = { ...attempt, state: 'acknowledged', generations };
  const confirm = () => sdkCommand(['reconcile', '--project-dir', consumer, '--stack', stack]);
  await write(file, { 'example/dev': acknowledged });
  await expect(confirm()).rejects.toThrow(/no longer names/);
  const prepareDev = () => sdkCommand(['prepare', source, '--project-dir', consumer]);
  await expect(prepareDev()).rejects.toThrow(/requires a confirmed vendored SDK launch/);
  await write(file, { 'example/dev': { ...acknowledged, review: digest } });
  await expect(confirm()).rejects.toThrow(/no longer names/);
  expect(await fs.readFile(transitionFile)).toEqual(fenced);
  const stopIntent = { target: { project: 'example', stack, keepInfrastructure: true }, digest, generations };
  await expect(fenceSdkStop(consumer, id, accepted, stopIntent)).rejects.toThrow(/does not match/);
  await expect(acknowledgeSdkLaunch(consumer, id, accepted, [['api', 'old']])).rejects.toThrow(/Cannot acknowledge/);
  await acknowledgeSdkLaunch(consumer, id, accepted, generations);
  await expect(acknowledgeSdkLaunch(consumer, id, accepted, generations)).rejects.toThrow(/Cannot acknowledge/);
  const swapped = [['api', 'foreign']];
  await write(file, { 'example/dev': { ...acknowledged, generations: swapped } });
  await expect(confirm()).rejects.toThrow(/no longer names/);
  await write(file, { 'example/dev': { ...acknowledged, state: 'confirmed', generations: swapped } });
  await expect(inspectSdk(consumer, stack)).rejects.toThrow(/no longer names/);
  await expect(prepareDev()).rejects.toThrow(/no longer names/);
  await expect(fenceSdkStop(consumer, id, accepted, { ...stopIntent, generations: swapped })).rejects.toThrow(/does not match/);
  await fenceSdkStop(consumer, id, accepted, stopIntent);
  await expect(fenceSdkStop(consumer, id, accepted, stopIntent)).rejects.toThrow(/already issued/);
  const stopping = await fs.readFile(transitionFile);
  // Even a complete write-back of the earlier reply cannot retract the stop.
  await write(file, { 'example/dev': { ...acknowledged, state: 'confirmed' } });
  await expect(inspectSdk(consumer, stack)).rejects.toThrow(/stop was requested/);
  await expect(prepareDev()).rejects.toThrow(/stop was requested/);
  await write(file, { 'example/dev': acknowledged });
  await expect(confirm()).rejects.toThrow(/stop was requested/);
  for (const state of ['stop-requested', 'acknowledged']) {
    await write(file, { 'example/dev': { ...acknowledged, state, stopIntent } });
    const retained = await fs.readFile(file);
    await expect(runCli('sdk', 'reconcile', '--project-dir', consumer, '--stack', stack)).rejects.toThrow(/stop was requested/);
    await expect(sdkCommand(['recover', '--project-dir', consumer])).rejects.toThrow(/new confirmed owner stop/);
    expect(await fs.readFile(file)).toEqual(retained);
  }
  expect(await fs.readFile(transitionFile)).toEqual(stopping);
  expect(await fs.readFile(locator)).toEqual(installed);
  await releaseSdkLaunch(consumer, id, { ...launch, generations, stopIntent }, { ...stopped, stop: 'next' });
  await recoverSdkTransition(consumer);
  expect(await fs.readFile(locator)).toEqual(old);
}, 180_000);

async function mockRunningPeer(peer: string) {
  const nested = path.join(peer, 'environments', 'local');
  await fs.mkdir(nested, { recursive: true });
  const configurations = [{ path: nested, runtimeProject: 'peer-local' }];
  const projects = [{ name: 'target', path: consumer }, { name: 'peer', path: peer, configurations }];
  const target = { name: 'app', status: 'online' };
  const service = {
    assertSdkMutable: vi.fn(),
    listProjects: async () => projects,
    listStacks: async ({ project }: { project: string }) => [{ type: 'local', name: 'dev',
      runtimeScope: { project: project + '-local', stack: 'dev' },
      apps: [project === 'target' ? target : { name: 'app', status: 'online' }] }],
  };
  vi.doMock('@omnitron-dev/omnitron/operations', async () => ({
    assertExecutionCapabilities: (await import('../../src/daemon/execution-capabilities.js')).assertExecutionCapabilities,
    LONG_REQUEST_TIMEOUT: 1000,
    createDaemonClient: () => ({ service: async () => service, disconnect: vi.fn(),
      status: async () => ({ execution: { ownerCapabilities: { applicationRuntimeResolution: 2 },
        connection: { status: 'connected' }, ownerRuntime: { node: process.version, abi: process.versions.modules,
          platform: process.platform, arch: process.arch } } }) }),
  }));
  vi.stubEnv('OMNITRON_SOCKET', path.join(root, 'fixture.sock'));
  return { nested, configurations, target };
}

it('checks the running peer pnpm pin before registry preparation and again on --check', async () => {
  const peer = path.join(root, 'peer'), candidate = path.join(root, 'candidate');
  await workspace(peer);
  await workspace(candidate);
  await write(path.join(peer, 'package.json'), { name: 'peer', packageManager: 'pnpm@0.0.1' });
  await fs.writeFile(path.join(peer, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  await exec('git', ['add', '.'], { cwd: peer });
  await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'Pin peer package manager'], { cwd: peer });
  vi.stubEnv('OMNITRON_SDK_INSPECTION_PNPM', undefined);
  const { target } = await mockRunningPeer(peer);
  try {
    const args = ['registry', '--project-dir', consumer, '--stack', 'dev', '--previous', source,
      '--registry-artifacts', path.join(root, 'release')];
    const mismatch = /Cannot prove SDK isolation for running project peer: .*requested pnpm@0\.0\.1/;
    const before = await filesystemSnapshot(root);
    await expect(sdkCommand([...args, '--prepare', candidate])).rejects.toThrow(mismatch);
    await expect(sdkCommand([...args, '--check'])).rejects.toThrow(mismatch);
    await expect(sdkCommand([...args, '--start-stopped', '--check'])).rejects.toThrow('Stop target/dev');
    target.status = 'stopped';
    await expect(sdkCommand([...args, '--start-stopped', '--prepared', 'token', '--check'])).rejects.toThrow(mismatch);
    vi.stubEnv('OMNITRON_SDK_INSPECTION_PNPM', './pnpm');
    await expect(sdkCommand([...args, '--start-stopped', '--check'])).rejects.toThrow(/peer: .*absolute executable path/);
    expect(await filesystemSnapshot(root)).toEqual(before);
    target.status = 'online';
    await expect(sdkCommand([...args, '--review', 'a'.repeat(64)])).rejects.toThrow('Stop target/dev');
  } finally { vi.doUnmock('@omnitron-dev/omnitron/operations'); }
}, 30_000);

it.each(['vendored', 'registry'])('proves a running peer inherits verified %s archives and rejects redirected bindings', async mode => {
  const peer = consumer;
  const manifest = await json(path.join(peer, 'package.json'));
  if (mode === 'vendored') await installVendored('isolated');
  else {
    await installRegistry();
    await exec('git', ['init', '-q'], { cwd: peer });
    await exec('git', ['add', '.'], { cwd: peer });
    await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'Pin registry distribution'], { cwd: peer });
  }
  consumer = path.join(root, 'target');
  await workspace(consumer);
  await write(path.join(consumer, 'package.json'), { ...manifest, name: 'target' });
  await initialize();
  const { configurations, nested } = await mockRunningPeer(peer);
  const check = () => inspectDevelopmentSdkSelection(consumer, source);
  try {
    const before = await filesystemSnapshot(peer);
    await expect(check()).resolves.toMatchObject({ action: 'rebind', snapshotRequired: true });
    expect(await filesystemSnapshot(peer)).toEqual(before);
    await expect(select(source)).rejects.toThrow('Stop target/dev');
    configurations.push({ path: peer, runtimeProject: 'peer-local' });
    await expect(check()).rejects.toThrow('ambiguous running configuration');
    configurations.pop();
    const shadow = path.join(path.dirname(nested), 'node_modules');
    await fs.symlink(path.join(source, 'node_modules'), shadow);
    await expect(check()).rejects.toThrow('separate dependency binding');
    await fs.unlink(shadow);
    configurations.push({ path: source, runtimeProject: 'shared' });
    await expect(check()).rejects.toThrow('before changing shared SDK outputs');
    configurations.pop();
    if (mode === 'vendored') {
      await fs.appendFile(path.join(peer, 'vendor/lumen-ast.tgz'), 'drift');
      await expect(check()).rejects.toThrow(/Cannot prove SDK isolation.*working SDK archive/);
    } else {
      const lock = path.join(peer, 'pnpm-lock.yaml');
      const original = await fs.readFile(lock);
      await fs.appendFile(lock, '\n# Uncommitted\n');
      await expect(check()).rejects.toThrow(/Cannot prove SDK isolation.*committed SDK lock/);
      await fs.writeFile(lock, original);
      const direct = await fs.realpath(path.join(peer, 'node_modules/@omnitron-dev/lumen'));
      const indirect = path.join(path.dirname(direct), 'lumen-ast');
      await fs.unlink(indirect);
      await fs.symlink(path.join(source, 'packages/lumen-ast'), indirect);
      await expect(check()).rejects.toThrow(/Cannot prove SDK isolation.*escapes the frozen checkouts/);
    }
    expect(await exists(active())).toBe(false);
  } finally { vi.doUnmock('@omnitron-dev/omnitron/operations'); }
}, 120_000);

it.each(['isolated', 'hoisted'])('returns from a dev checkout to the committed vendored SDK (%s)', async linker => {
  await installVendored(linker);
  const lock = await distribution();
  const state = await inspectSdk(consumer);
  expect(state).toMatchObject({ mode: 'vendored', verifiedImports: 1, projectCommit: expect.stringMatching(/^[a-f0-9]{40}$/) });
  await runCli('sdk', 'dev', source, '--project-dir', consumer, '--no-watch');
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'development' });
  const restore = () => sdkCommand(['vendored', '--project-dir', consumer]);
  await expect(sdkCommand(['registry', '--project-dir', consumer])).rejects.toThrow('Use sdk vendored');
  const archive = path.join(consumer, 'vendor/lumen-ast.tgz');
  const initial = await fs.readFile(archive);
  await fs.appendFile(archive, 'changed');
  await expect(restore()).rejects.toThrow(/working SDK archive/);
  expect(await exists(active())).toBe(true);
  await fs.writeFile(archive, initial);
  await runCli('sdk', 'vendored', '--project-dir', consumer);
  const restored = JSON.parse((await runCli('--json', 'sdk', 'status', '--project-dir', consumer)).stdout);
  expect(restored).toMatchObject({ ok: true, data: { mode: 'vendored', projectCommit: state.projectCommit } });
  expect(await distribution()).toEqual(lock);
  const { stdout } = await exec(process.execPath, ['build.js'], { cwd: consumer });
  expect(stdout).toContain('Built with SDK value 7');
  const direct = createRequire(path.join(consumer, 'package.json')).resolve('@omnitron-dev/lumen');
  const nested = createRequire(direct).resolve('@omnitron-dev/lumen-ast');
  await fs.writeFile(nested + '.replacement', 'export const value = 8;\n');
  await fs.rename(nested + '.replacement', nested);
  await expect(inspectSdk(consumer)).rejects.toThrow(/differs from its verified archive/);
}, 90_000);

it('detects drift in the committed lock, a nested runtime binding and the installed snapshot before selecting dev', async () => {
  await installVendored('isolated');
  const lock = path.join(consumer, 'pnpm-lock.yaml');
  const original = await fs.readFile(lock, 'utf8');
  await fs.appendFile(lock, '\n# working tree only\n');
  await expect(inspectSdk(consumer)).rejects.toThrow('committed file: lockfile');
  expect(await distribution()).toBe(original + '\n# working tree only\n');
  await fs.writeFile(lock, original);
  const patch = path.join(consumer, 'patches/runtime.patch'), patchBytes = await fs.readFile(patch, 'utf8');
  await fs.writeFile(patch, patchBytes.replace('value = 7', 'value = 19'));
  await expect(inspectSdk(consumer)).rejects.toThrow('Frozen vendored lock validation failed');
  expect(await distribution()).toBe(original);
  await fs.writeFile(patch, patchBytes);
  const direct = createRequire(path.join(consumer, 'package.json')).resolve('@omnitron-dev/lumen');
  const nested = createRequire(direct).resolve('@omnitron-dev/lumen-ast');
  const runtime = createRequire(nested).resolve('@fixture/runtime');
  const manifest = path.resolve(path.dirname(runtime), '../package.json');
  const bytes = await fs.readFile(manifest);
  await write(manifest + '.replacement', { ...JSON.parse(bytes.toString()), version: '0.4.0' });
  await fs.rename(manifest + '.replacement', manifest);
  await expect(inspectSdk(consumer)).rejects.toThrow('differs from its committed snapshot: @fixture/runtime');
  await fs.writeFile(manifest, bytes);
  const receipt = path.join(consumer, 'node_modules/.pnpm/lock.yaml');
  const installed = parseAllDocuments(await fs.readFile(receipt, 'utf8')).at(-1)!.toJS();
  const key = Object.keys(installed.snapshots).find(name => name.startsWith('@omnitron-dev/lumen@file:'))!;
  installed.snapshots[key].dependencies['@omnitron-dev/lumen-ast'] = '0.3.5';
  await write(receipt, installed);
  await expect(select(source)).rejects.toThrow('installed framework snapshots differ');
  expect(await exists(active())).toBe(false);
  expect(await exists(path.join(consumer, '.omnitron/dev-sdk/transition.json'))).toBe(false);
  expect(await distribution()).toBe(original);
}, 60_000);

async function installRegistry(virtualStoreDir?: string, nodeLinker = 'isolated',
  release?: { workspace: string; directory: string; commit: string }) {
  const cwd = release?.workspace ?? consumer;
  const packages = new Map<string, { manifest: Record<string, unknown>; bytes: Buffer; integrity: string }>();
  for (const name of ['lumen', 'lumen-ast']) {
    const directory = path.join(root, 'published-' + name), pkg = path.join(directory, 'package');
    await fs.mkdir(path.join(pkg, 'dist'), { recursive: true });
    const manifest = { name: '@omnitron-dev/' + name, version: '0.3.5', type: 'module', main: './dist/index.js',
      ...(release && { gitHead: release.commit }),
      ...(name === 'lumen' ? { dependencies: { '@omnitron-dev/lumen-ast': '0.3.5' } } : {}) };
    await write(path.join(pkg, 'package.json'), manifest);
    await fs.writeFile(path.join(pkg, 'dist/index.js'), name === 'lumen'
      ? "export {value} from '@omnitron-dev/lumen-ast';\n" : 'export const value = ' + (release ? 18 : 7) + ';\n');
    const archive = path.join(directory, 'package.tgz');
    await create({ cwd: directory, file: archive, gzip: true, noMtime: true, portable: true }, ['package']);
    const bytes = await fs.readFile(archive);
    packages.set(manifest.name, { manifest, bytes, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') });
  }
  if (release) {
    await fs.mkdir(release.directory, { recursive: true, mode: 0o700 });
    const artifacts = [];
    for (const [name, { bytes, integrity }] of packages) {
      const file = encodeURIComponent(name) + '.tgz';
      await fs.writeFile(path.join(release.directory, file), bytes, { mode: 0o444 });
      artifacts.push({ name, version: '0.3.5', file, integrity });
    }
    await write(path.join(release.directory, 'release.json'), {
      schema: 1, commit: release.commit, version: '0.3.5', artifacts,
    });
  }
  registry = createServer((request, response) => {
    const name = decodeURIComponent((request.url ?? '').split('/-/')[0]!.slice(1));
    const pkg = packages.get(name);
    if (!pkg) { response.writeHead(404).end(); return; }
    if (request.url!.includes('/-/')) { response.writeHead(200).end(pkg.bytes); return; }
    const url = 'http://127.0.0.1:' + (registry!.address() as { port: number }).port;
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      name, 'dist-tags': { latest: '0.3.5' }, time: { '0.3.5': '2026-01-01T00:00:00Z' },
      versions: { '0.3.5': { ...pkg.manifest, dist: { integrity: pkg.integrity, tarball: url + '/' + name + '/-/package.tgz' } } },
    }));
  });
  await new Promise<void>((resolve, reject) => registry!.once('error', reject).listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (registry.address() as { port: number }).port + '/';
  const settings = path.join(cwd, 'pnpm-workspace.yaml');
  await fs.writeFile(settings, (await fs.readFile(settings, 'utf8')).replace('offline: true', 'offline: false') +
    'nodeLinker: ' + nodeLinker + '\nminimumReleaseAge: 0\n' +
    (virtualStoreDir ? 'virtualStoreDir: ' + JSON.stringify(virtualStoreDir) + '\n' : '') +
    'registries:\n  default: ' + JSON.stringify(url) + "\n  '@omnitron-dev': " + JSON.stringify(url) + '\n');
  await sdkCommand(['init', '--project-dir', cwd]);
  await exec('pnpm', ['install', '--ignore-scripts'], { cwd, timeout: 45_000 });
}

it.each([false, true])('verifies registry archives and restores vendored bindings after a failed postinstall (prepared=%s)', async prepared => {
  // Warm the shared fixture store in a separate checkout. The registry is
  // closed before the consumer is touched, including both offline installs.
  const stage = path.join(root, 'candidate'), commit = 'c'.repeat(40);
  const directory = path.join(root, '.release-artifacts', '0.3.5', commit);
  const manifest = await json(path.join(consumer, 'package.json'));
  await workspace(stage);
  await write(path.join(stage, 'package.json'), {
    ...manifest, omnitron: { release: { frameworkInput: 'registry' } },
    scripts: { ...manifest.scripts, postinstall: 'node verify-package.js' },
  });
  await installRegistry(undefined, 'isolated', { workspace: stage, directory, commit });
  registry!.closeAllConnections();
  await new Promise<void>(resolve => registry!.close(() => resolve()));
  registry = undefined;

  // Keep the configured pnpm registry stable across the two distributions.
  const settings = await fs.readFile(path.join(stage, 'pnpm-workspace.yaml'), 'utf8');
  await fs.appendFile(path.join(consumer, 'pnpm-workspace.yaml'), settings.slice(settings.indexOf('registries:')));
  await installVendored('isolated');
  const previous = path.join(root, 'previous');
  await exec('git', ['clone', '-q', '--no-hardlinks', consumer, previous]);
  const locator = path.join(consumer, 'node_modules/.pnpm/lock.yaml'), old = await fs.readFile(locator);
  const build = async () => (await exec(process.execPath, ['build.js'], { cwd: consumer })).stdout;
  expect(await build()).toContain('Built with SDK value 7');
  const observed = path.join(root, 'observed-value');
  const save = async (script: string, cwd = consumer) => {
    for (const name of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'])
      await fs.copyFile(path.join(stage, name), path.join(cwd, name));
    await fs.writeFile(path.join(cwd, 'verify-package.js'), script);
    await exec('git', ['add', '.'], { cwd });
    await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'Review registry inputs'], { cwd });
  };
  const failing = `import('@omnitron-dev/lumen').then(({ value }) => {
    require('node:fs').writeFileSync('../observed-value', String(value));
    process.exitCode = 1;
  });\n`;
  const args = ['registry', '--project-dir', consumer, '--previous', previous, '--registry-artifacts', directory];
  let snapshot: string | undefined;
  if (prepared) {
    const candidate = path.join(root, 'qualified');
    await exec('git', ['clone', '-q', '--no-hardlinks', consumer, candidate]);
    await save(failing, candidate);
    const prepare = [...args, '--prepare', candidate];
    await expect(sdkCommand([...prepare, '--check'])).rejects.toThrow(/prepare/);
    await expect(sdkCommand([...prepare, '--prepared', 'bad'])).rejects.toThrow(/prepare/);
    const { token } = JSON.parse((await runCli('sdk', ...prepare)).stdout);
    snapshot = path.join(process.env['OMNITRON_DEV_CACHE']!, 'sdk-transitions', token.split('.')[0]);
    expect(await exists(path.join(snapshot, 'claimed'))).toBe(false);
    expect(await build()).toContain('Built with SDK value 7');
    expect(await fs.readFile(locator)).toEqual(old);
    await save(failing + '// unreviewed script change\n');
    await expect(sdkCommand([...args, '--prepared', token, '--check'])).rejects.toThrow(/preparation no longer matches/);
    await expect(sdkCommand([...args, '--prepared', 'invalid', '--check'])).rejects.toThrow(/preparation token/);
    args.push('--prepared', token);
  }
  await save(failing);
  const target = await distribution();
  const review = async () => JSON.parse((await runCli('sdk', ...args, '--check')).stdout).digest;
  const apply = (digest: string) => sdkCommand([...args, '--review', digest]);
  const digest = await review();
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  expect(await fs.readFile(locator)).toEqual(old);

  // A valid tar payload with one extra byte has a different compressed SHA-512.
  const archive = path.join(directory, encodeURIComponent('@omnitron-dev/lumen-ast') + '.tgz');
  const retained = path.join(root, 'retained-archive.tgz');
  await fs.rename(archive, retained);
  await fs.writeFile(archive, Buffer.concat([await fs.readFile(retained), Buffer.from([0])]), { mode: 0o444 });
  await expect(apply(digest)).rejects.toThrow(/SHA-512|integrity|archive/i);
  expect(await exists(observed)).toBe(false);
  expect(await fs.readFile(locator)).toEqual(old);
  await fs.rename(retained, archive);

  if (snapshot) {
    const tampered = path.join(snapshot, '0', 'unexpected');
    await fs.writeFile(tampered, 'foreign');
    await expect(apply(digest)).rejects.toThrow(/before-image changed/);
    await fs.unlink(tampered);
    const drift = path.join(consumer, 'node_modules', 'unexpected');
    await fs.writeFile(drift, 'foreign');
    await expect(apply(digest)).rejects.toThrow(/files changed/);
    await fs.unlink(drift);
    expect(await exists(path.join(snapshot, 'claimed'))).toBe(false);
    expect(await exists(observed)).toBe(false);
  }
  const phases: string[] = [];
  const diagnostics = vi.spyOn(console, 'error').mockImplementation(line => {
    if (typeof line === 'string' && line.startsWith('SDK transition: ')) phases.push(line);
  });
  try {
    await expect(apply(await review())).rejects.toThrow(/Previous SDK bytes and dependency bindings were restored/);
  } finally { diagnostics.mockRestore(); }
  expect([...new Set(phases.map(line => line.split(' (')[0]))]).toEqual([
    'SDK transition: check owner and collect inputs',
    'SDK transition: verify retained and installed files',
    'SDK transition: install frozen dependencies offline',
    'SDK transition: check and restore previous installation',
  ]);
  expect(phases.every(line => /\(\d+\.\ds in phase, \d+\.\ds total\)$/.test(line) && !line.includes(root))).toBe(true);
  expect(await fs.readFile(observed, 'utf8')).toBe('18');
  expect((await sdkTransitionStatus(consumer))?.phase).toBe('restored');
  expect(await fs.readFile(locator)).toEqual(old);
  expect(await distribution()).toEqual(target);
  expect(await build()).toContain('Built with SDK value 7');

  if (snapshot) {
    await expect(sdkCommand([...args, '--check'])).rejects.toThrow(/already been used/);
    args.splice(-2);
  }
  await save("import('@omnitron-dev/lumen').then(({ value }) => { if (value !== 18) process.exitCode = 1; });\n");
  const accepted = await review();
  expect(accepted).not.toBe(digest);
  await apply(accepted);
  expect((await sdkTransitionStatus(consumer))?.phase).toBe('committed');
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'registry', verifiedImports: 1 });
  expect(await distribution()).toEqual(target);
  expect(await build()).toContain('Built with SDK value 18');
}, 120_000);

// Capture metadata as well as bytes: rewriting an identical manifest or lock
// would still notify a live project's filesystem watcher.
async function filesystemSnapshot(directory: string): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  async function visit(file: string) {
    const stat = await fs.lstat(file, { bigint: true });
    result[path.relative(directory, file)] = {
      inode: stat.ino.toString(), device: stat.dev.toString(), mode: stat.mode.toString(),
      size: stat.size.toString(), mtime: stat.mtimeNs.toString(), ctime: stat.ctimeNs.toString(),
      ...(stat.isFile() ? { sha256: createHash('sha256').update(await fs.readFile(file)).digest('hex') } : {}),
      ...(stat.isSymbolicLink() ? { target: await fs.readlink(file) } : {}),
    };
    if (stat.isDirectory()) for (const entry of await fs.readdir(file)) await visit(path.join(file, entry));
  }
  await visit(directory);
  return result;
}

async function installOverriddenRegistry(selector = '@fixture/kit@1.0.0', framework?: 'file' | 'link') {
  const manifestFile = path.join(consumer, 'package.json'), manifest = await json(manifestFile);
  manifest.scripts.preinstall = "node -e \"require('fs').writeFileSync('unexpected-lifecycle', 'ran')\"";
  await write(manifestFile, manifest);
  const name = framework ? '@omnitron-dev/lumen' : '@fixture/kit';
  const version = framework ? '0.3.5' : '1.0.0';
  const vendor = path.join(consumer, 'vendor'), pkg = path.join(vendor, 'package');
  await fs.mkdir(pkg, { recursive: true });
  await write(path.join(pkg, 'package.json'), { name, version, main: 'index.js' });
  await fs.writeFile(path.join(pkg, 'index.js'), 'module.exports = 1;\n');
  await create({ cwd: vendor, file: path.join(vendor, 'kit.tgz'), gzip: true, noMtime: true, portable: true }, ['package']);
  const child = path.join(consumer, 'apps/client');
  await fs.mkdir(child, { recursive: true });
  await write(path.join(child, 'package.json'), { name: '@fixture/client', private: true, dependencies: { [name]: version } });
  const settings = path.join(consumer, 'pnpm-workspace.yaml');
  const override = framework === 'link' ? 'link:vendor/package' : 'file:vendor/kit.tgz';
  await fs.writeFile(settings, (await fs.readFile(settings, 'utf8')).replace('  - packages/*', '  - packages/*\n  - apps/*') +
    `overrides:\n  ${JSON.stringify(framework ? name : selector)}: ${override}\n`);
  await installRegistry();
}

it.each(['@fixture/kit@1.0.0', '@fixture/kit@^1.0.0'])(
  'validates pnpm effective file overrides without changing the installation: %s', async selector => {
    await installOverriddenRegistry(selector);
    registry!.closeAllConnections();
    await new Promise<void>(resolve => registry!.close(() => resolve()));
    registry = undefined;
    const graph = parseAllDocuments((await distribution())!).at(-1)!.toJS();
    expect(graph.importers['apps/client'].dependencies['@fixture/kit'].specifier).toBe('file:../../vendor/kit.tgz');
    expect((await json(path.join(consumer, 'apps/client/package.json'))).dependencies['@fixture/kit']).toBe('1.0.0');
    const before = await filesystemSnapshot(root);
    expect(await inspectSdk(consumer)).toMatchObject({ mode: 'registry', verifiedImports: 1 });
    expect(await filesystemSnapshot(root)).toEqual(before);
  }, 45_000);

it.each(['removed override', 'changed override', 'changed selector', 'stale manifest', 'stale importer',
  'non-local specifier for local resolution', 'changed settings'])(
  'refuses a stale effective registry graph without changing files: %s', async drift => {
    await installOverriddenRegistry();
    const settings = path.join(consumer, 'pnpm-workspace.yaml');
    if (drift === 'removed override')
      await fs.writeFile(settings, (await fs.readFile(settings, 'utf8')).replace('overrides:\n  "@fixture/kit@1.0.0": file:vendor/kit.tgz\n', ''));
    if (drift === 'changed override') {
      await fs.copyFile(path.join(consumer, 'vendor/kit.tgz'), path.join(consumer, 'vendor/other.tgz'));
      await fs.writeFile(settings, (await fs.readFile(settings, 'utf8')).replace('file:vendor/kit.tgz', 'file:vendor/other.tgz'));
    }
    if (drift === 'changed selector')
      await fs.writeFile(settings, (await fs.readFile(settings, 'utf8')).replace('@fixture/kit@1.0.0', '@fixture/kit@2.0.0'));
    if (drift === 'changed settings') await fs.appendFile(settings, 'autoInstallPeers: false\n');
    if (drift === 'stale manifest') {
      const file = path.join(consumer, 'apps/client/package.json'), manifest = await json(file);
      manifest.dependencies['@fixture/kit'] = '2.0.0';
      await write(file, manifest);
    }
    const nonLocal = drift === 'non-local specifier for local resolution';
    if (drift === 'stale importer' || nonLocal) {
      const lock = (await distribution())!;
      const changed = nonLocal
        ? lock.replace('specifier: file:../../vendor/kit.tgz', 'specifier: ^3.0.0')
        : lock.replace('specifier: 0.3.5', 'specifier: ^0.3.5');
      expect(changed).not.toBe(lock);
      await fs.writeFile(path.join(consumer, 'pnpm-lock.yaml'), changed);
      // A dry run reports ordinary importer drift without failing. The pinned
      // pnpm rejects a non-local specifier resolving to a local tarball earlier.
      const probe = exec('pnpm', ['install', '--dry-run', '--frozen-lockfile', '--lockfile-only',
        '--ignore-scripts', '--ignore-pnpmfile', '--offline', '--frozen-store'], { cwd: consumer });
      if (nonLocal) await expect(probe).rejects.toThrow('ERR_PNPM_LOCAL_SUBDEP_NOT_ALLOWED');
      else expect((await probe).stdout).toContain('^0.3.5 -> 0.3.5');
    }
    const before = await filesystemSnapshot(root);
    await expect(inspectSdk(consumer)).rejects.toThrow(/frozen registry lock validation failed/i);
    if (drift === 'stale importer' || nonLocal) {
      const failure = await exec(process.execPath, [path.resolve(import.meta.dirname, '../../bin/sdk.js'),
        'status', '--project-dir', consumer]).then(() => { throw Error('Stale CLI status unexpectedly succeeded'); }, error => error);
      expect(failure.stderr).toContain('ERR_PNPM_OUTDATED_LOCKFILE');
      if (nonLocal) expect(failure.stderr).toContain('apps/client');
      expect(failure.stderr).toContain(nonLocal ? '@fixture/kit' : '@omnitron-dev/lumen');
      expect(failure.stderr).toContain('Frozen registry lock validation failed');
    }
    expect(await filesystemSnapshot(root)).toEqual(before);
  }, 45_000);

it.each(['manifest', 'workspace'])('refuses concurrent %s changes and preserves the newer input', async input => {
  await installOverriddenRegistry();
  const settings = path.join(consumer, 'pnpm-workspace.yaml');
  const file = input === 'manifest' ? path.join(consumer, 'apps/client/package.json') : settings;
  const originalLock = await distribution();
  const newer = input === 'manifest' ? JSON.stringify({ ...(await json(file)), description: 'Concurrent edit' }) :
    await fs.readFile(settings, 'utf8') + '# Concurrent edit\n';
  const read = fs.readFile;
  let pending = true;
  const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
    const result = await read(...args);
    if (pending && args[0] === settings) {
      pending = false;
      await fs.writeFile(file, newer);
    }
    return result;
  });
  try {
    await expect(inspectSdk(consumer)).rejects.toThrow(/changed during registry validation/);
    expect(pending).toBe(false);
  } finally { spy.mockRestore(); }
  expect(await fs.readFile(file, 'utf8')).toBe(newer);
  expect(await distribution()).toBe(originalLock);
}, 45_000);

it('refuses a different package-manager pin without bootstrapping or changing files', async () => {
  await installOverriddenRegistry();
  const file = path.join(consumer, 'package.json'), manifest = await json(file);
  manifest.packageManager = 'pnpm@0.0.1';
  await write(file, manifest);
  const before = await filesystemSnapshot(root);
  await expect(inspectSdk(consumer)).rejects.toThrow(/installed pnpm to match an exact project package-manager pin/);
  vi.stubEnv('OMNITRON_SDK_INSPECTION_PNPM', './pnpm');
  await expect(inspectSdk(consumer)).rejects.toThrow(/absolute executable path/);
  vi.stubEnv('OMNITRON_SDK_INSPECTION_PNPM', file);
  await expect(inspectSdk(consumer)).rejects.toThrow(/outside the inspected workspace/);
  vi.stubEnv('OMNITRON_SDK_INSPECTION_PNPM', process.execPath);
  await expect(inspectSdk(consumer)).rejects.toThrow();
  expect(await filesystemSnapshot(root)).toEqual(before);
}, 45_000);

it('uses the verified second pnpm for all read-only commands including the scratch lock check', async () => {
  await installOverriddenRegistry();
  const before = await filesystemSnapshot(root);
  const alternate = await fs.realpath(process.execPath);
  vi.stubEnv('OMNITRON_SDK_INSPECTION_PNPM', alternate);
  const spawn = childProcess.spawn;
  const commands = new Set<string>();
  const spy = vi.spyOn(childProcess, 'spawn').mockImplementation((program, args, options) => {
    if (program === 'pnpm' && Array.isArray(args) && args.includes('--version')) return spawn(alternate, ['--version'], options);
    if (program === alternate && Array.isArray(args) && args.includes('--config.pmOnFail=ignore')) {
      expect(args).toContain('--config.offline=true');
      expect(args).toContain('--config.ignore-pnpmfile=true');
      for (const name of ['list', 'config', 'install']) if (args.includes(name)) commands.add(name);
      return spawn('pnpm', args, options);
    }
    return spawn(program, args, options);
  });
  syncBuiltinESMExports();
  try {
    await expect(inspectSdk(consumer)).resolves.toMatchObject({ mode: 'registry', verifiedImports: 1 });
    expect(commands).toEqual(new Set(['list', 'config', 'install']));
  } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  expect(await filesystemSnapshot(root)).toEqual(before);
}, 60_000);

it('refuses pnpm without the read-only frozen-store capability without retrying an install', async () => {
  await installOverriddenRegistry();
  const before = await filesystemSnapshot(root);
  const spawn = childProcess.spawn;
  let attempts = 0;
  const spy = vi.spyOn(childProcess, 'spawn').mockImplementation((program, args, options) => {
    if (program === 'pnpm' && Array.isArray(args) && args.includes('install')) {
      attempts++;
      return spawn(process.execPath, ['-e', "process.stderr.write('Unknown option: --frozen-store\\n'); process.exit(2)"], options);
    }
    return spawn(program, args, options);
  });
  syncBuiltinESMExports();
  try {
    await expect(inspectSdk(consumer)).rejects.toThrow(/Frozen registry lock validation failed/);
    expect(attempts).toBe(1);
  } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  expect(await filesystemSnapshot(root)).toEqual(before);
}, 45_000);

it('does not execute a custom hook to hide a stale manifest', async () => {
  await installOverriddenRegistry();
  const file = path.join(consumer, 'apps/client/package.json'), manifest = await json(file);
  manifest.dependencies['@fixture/kit'] = '2.0.0';
  await write(file, manifest);
  await fs.writeFile(path.join(consumer, '.pnpmfile.mjs'), `
    import fs from 'node:fs';
    fs.writeFileSync(new URL('./unexpected-hook', import.meta.url), 'ran');
    export const hooks = { readPackage(pkg) {
      if (pkg.name === '@fixture/client') pkg.dependencies['@fixture/kit'] = '1.0.0';
      return pkg;
    } };
  `);
  const before = await filesystemSnapshot(root);
  await expect(inspectSdk(consumer)).rejects.toThrow(/Custom manifest hooks are not executed/);
  expect(await filesystemSnapshot(root)).toEqual(before);
}, 45_000);

it.each(['file', 'link'] as const)('refuses a pnpm-valid %s override for a framework package', async protocol => {
  await installOverriddenRegistry('@fixture/kit@1.0.0', protocol);
  const before = await filesystemSnapshot(root);
  await expect(inspectSdk(consumer)).rejects.toThrow(/must resolve a registry archive for @omnitron-dev\/lumen/);
  expect(await filesystemSnapshot(root)).toEqual(before);
}, 45_000);

it.each([{ external: false, nodeLinker: 'isolated' }, { external: true, nodeLinker: 'isolated' },
  { external: false, nodeLinker: 'hoisted' }, { external: true, nodeLinker: 'hoisted' }])(
  'restores owned registry stores and refuses external stores without changing them (%j)', async ({ external, nodeLinker }) => {
  const store = external ? path.join(root, 'consumer-virtual-store') : path.join(consumer, 'node_modules/.pnpm');
  await installRegistry(external ? store : undefined, nodeLinker);
  const baseline = await fs.readFile(path.join(consumer, 'pnpm-lock.yaml'), 'utf8');
  if (external) {
    const before = await filesystemSnapshot(store);
    await expect(select(source)).rejects.toThrow('project-owned virtual store');
    expect(await filesystemSnapshot(store)).toEqual(before);
    expect(await inspectSdk(consumer)).toMatchObject({ mode: 'registry', verifiedImports: 1 });
    expect(await exists(active())).toBe(false);
    return;
  }
  await select(source);
  expect((await exec('pnpm', ['run', 'build'], { cwd: consumer })).stdout).toContain('Built with SDK value 42');
  await sdkCommand(['registry', '--project-dir', consumer]);
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'registry', verifiedImports: 1 });
  const installedRoot = nodeLinker === 'hoisted' ? path.join(consumer, 'node_modules') : store;
  expect(await fs.realpath(path.join(consumer, 'node_modules/@omnitron-dev/lumen'))).toMatch(new RegExp('^' + installedRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/'));
  expect((await exec('pnpm', ['run', 'build'], { cwd: consumer })).stdout).toContain('Built with SDK value 7');
  expect(await fs.readFile(path.join(consumer, 'pnpm-lock.yaml'), 'utf8')).toBe(baseline);
}, 90_000);

it.each(['configured-store', 'receipt-store', 'symlink-store', 'installed-lock', 'outside-package'])(
  'refuses registry provenance drift without modifying installation: %s', async drift => {
    const store = path.join(root, 'consumer-virtual-store');
    await installRegistry(store);
    expect(await inspectSdk(consumer)).toMatchObject({ mode: 'registry' });
    const receiptFile = path.join(consumer, 'node_modules/.modules.yaml');
    const receipt = parseAllDocuments(await fs.readFile(receiptFile, 'utf8'))[0]!.toJS();
    const other = path.join(root, 'other');
    if (drift === 'configured-store') {
      await fs.mkdir(other);
      const settings = path.join(consumer, 'pnpm-workspace.yaml');
      await fs.writeFile(settings, (await fs.readFile(settings, 'utf8')).replace(JSON.stringify(store), JSON.stringify(other)));
    }
    if (drift === 'receipt-store') { receipt.virtualStoreDir = other; await write(receiptFile, receipt); }
    if (drift === 'symlink-store') { await fs.rename(store, other); await fs.symlink(other, store, 'dir'); }
    if (drift === 'installed-lock') {
      const file = path.join(store, 'lock.yaml');
      const lock = parseAllDocuments(await fs.readFile(file, 'utf8')).at(-1)!.toJS();
      lock.packages['@omnitron-dev/lumen@0.3.5'].resolution.integrity = 'sha512-' + Buffer.alloc(64, 3).toString('base64');
      await write(file, lock);
    }
    if (drift === 'outside-package') {
      const link = path.join(consumer, 'node_modules/@omnitron-dev/lumen');
      await fs.cp(await fs.realpath(link), other, { recursive: true });
      await fs.unlink(link);
      await fs.symlink(other, link, 'dir');
    }
    const rootLock = await fs.readFile(path.join(consumer, 'pnpm-lock.yaml'), 'utf8');
    const before = await fs.readFile(receiptFile, 'utf8');
    await expect(inspectSdk(consumer)).rejects.toThrow(/receipt|physical directory|does not match the distribution lock/);
    expect(await fs.readFile(receiptFile, 'utf8')).toBe(before);
    expect(await fs.readFile(path.join(consumer, 'pnpm-lock.yaml'), 'utf8')).toBe(rootLock);
  }, 90_000
);

it('repairs a version-only SDK source install once and refuses changes outside its frozen lock', async () => {
  const manifestFile = path.join(source, 'packages/lumen/package.json');
  const manifest = await json(manifestFile);
  const lock = path.join(source, 'pnpm-lock.yaml');
  const originalLock = await fs.readFile(lock, 'utf8');
  const rootManifest = path.join(source, 'package.json');
  await write(rootManifest, { ...await json(rootManifest), scripts: {
    postinstall: 'node -e "require(\'node:fs\').appendFileSync(\'install-count\', \'1\')"',
  } });
  await write(manifestFile, { ...manifest, version: '0.3.6' });
  // pnpm run and exec pass this recursion guard to their children. The SDK
  // must still verify its own source workspace when invoked from a script.
  vi.stubEnv('pnpm_config_verify_deps_before_run', 'false');
  await initialize();
  await select(source);
  expect(await fs.readFile(path.join(source, 'install-count'), 'utf8')).toBe('1');
  await select();
  expect(await fs.readFile(path.join(source, 'install-count'), 'utf8')).toBe('1');
  expect(await fs.readFile(lock, 'utf8')).toBe(originalLock);

  const checkpoint = path.join(consumer, '.omnitron/dev-sdk/built.json');
  const built = await fs.readFile(checkpoint, 'utf8');
  await write(manifestFile, { ...manifest, version: '0.3.6', dependencies: {
    ...manifest.dependencies, '@fixture/unlocked': 'link:../unlocked',
  } });
  await expect(select()).rejects.toThrow('pnpm install exited with 1');
  expect(await fs.readFile(lock, 'utf8')).toBe(originalLock);
  expect(await fs.readFile(checkpoint, 'utf8')).toBe(built);
  expect(await fs.readFile(path.join(source, 'install-count'), 'utf8')).toBe('1');
  await write(manifestFile, { ...manifest, version: '0.3.7' });
  await select();
  expect(await fs.readFile(path.join(source, 'install-count'), 'utf8')).toBe('11');
  expect(await fs.readFile(lock, 'utf8')).toBe(originalLock);
}, 90_000);

it('rebuilds the same SDK selection after source changes with unchanged package versions', async () => {
  await initialize();
  await select(source);
  const before = await fs.readFile(path.join(consumer, '.omnitron/dev-sdk/built.json'), 'utf8');
  const profile = await fs.readFile(active(), 'utf8');
  const script = path.join(source, 'packages/lumen-ast/build.js');
  await fs.writeFile(script, (await fs.readFile(script, 'utf8')).replace('value = 42', 'value = 99'));
  await select();
  expect(await fs.readFile(active(), 'utf8')).toBe(profile);
  expect(await fs.readFile(path.join(consumer, '.omnitron/dev-sdk/built.json'), 'utf8')).not.toBe(before);
  expect((await exec('pnpm', ['run', 'build'], { cwd: consumer })).stdout).toContain('Built with SDK value 99');
}, 90_000);

it('binds environment-resolved pnpm layout changes even when workspace text is unchanged', async () => {
  const first = path.join(consumer, 'first-store'), second = path.join(consumer, 'second-store');
  vi.stubEnv('SDK_TEST_VIRTUAL_STORE', first);
  await installRegistry('${SDK_TEST_VIRTUAL_STORE}');
  await select(source);
  const profile = await json(active());
  const workspace = await fs.readFile(path.join(consumer, 'pnpm-workspace.yaml'), 'utf8');
  vi.stubEnv('SDK_TEST_VIRTUAL_STORE', second);
  await select();
  expect((await json(active())).inputSha256).not.toBe(profile.inputSha256);
  expect(await fs.readFile(path.join(consumer, 'pnpm-workspace.yaml'), 'utf8')).toBe(workspace);
  await sdkCommand(['registry', '--project-dir', consumer]);
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'registry' });
  const actual = await fs.realpath(path.join(consumer, 'node_modules/@omnitron-dev/lumen'));
  expect(path.relative(second, actual).startsWith('..')).toBe(false);
  expect((await exec('pnpm', ['run', 'build'], { cwd: consumer })).stdout).toContain('Built with SDK value 7');
}, 90_000);

it('retains the last successful build checkpoint when a repeated SDK build fails', async () => {
  await initialize();
  await select(source);
  const checkpoint = path.join(consumer, '.omnitron/dev-sdk/built.json');
  const before = await fs.readFile(checkpoint, 'utf8');
  const profile = await fs.readFile(active(), 'utf8');
  const rootLock = await distribution();
  const script = path.join(source, 'packages/lumen-ast/build.js');
  const original = await fs.readFile(script, 'utf8');
  const output = path.join(source, 'packages/lumen-ast/dist/index.js');
  const previousOutput = await fs.readFile(output, 'utf8');
  await fs.writeFile(script, 'import fs from "node:fs"; fs.writeFileSync("dist/index.js", "partial build"); throw Error("Build was not completed");\n');
  await expect(select()).rejects.toThrow(/pnpm .* exited/);
  expect(await fs.readFile(output, 'utf8')).toBe(previousOutput);
  expect(await fs.readFile(checkpoint, 'utf8')).toBe(before);
  expect(await fs.readFile(active(), 'utf8')).toBe(profile);
  expect(await distribution()).toBe(rootLock);
  await fs.writeFile(script, original.replace('value = 42', 'value = 100'));
  await select();
  expect((await exec('pnpm', ['run', 'build'], { cwd: consumer })).stdout).toContain('Built with SDK value 100');
}, 90_000);

it('reports edited SDK inputs as stale without building, installing or changing checkpoints', async () => {
  await initialize();
  await select(source);
  const migration = await inspectMigrationSdk(consumer);
  expect(migration).toMatchObject({ root: consumer, source });
  expect(migration.workspaces.map(item => item.root)).toEqual([consumer, source]);
  expect(await inspectMigrationSdk(consumer)).toEqual(migration);
  expect((await inspectSdk(consumer)).build).toMatchObject({ status: 'current' });
  const manifest = await json(path.join(source, 'packages/lumen-ast/package.json'));
  const edits: [string, string][] = [
    ['packages/lumen-ast/src/new.ts', 'export const edited = true;\n'],
    ['packages/lumen-ast/tsconfig.json', '{"compilerOptions":{"strict":true}}\n'],
    ['tsconfig.base.json', '{"compilerOptions":{"target":"ES2023"}}\n'],
    ['scripts/build-package.sh', '# changed shared build input\n'],
    ['packages/lumen-ast/package.json', JSON.stringify({ ...manifest, devDependencies: { 'uninstalled-fixture': '1.0.0' } })],
    ['pnpm-workspace.yaml', (await fs.readFile(path.join(source, 'pnpm-workspace.yaml'), 'utf8')) + '# changed workspace configuration\n'],
  ];
  const checkpoint = path.join(consumer, '.omnitron/dev-sdk/built.json');
  const saved = await fs.readFile(checkpoint, 'utf8');
  for (const [relative, changed] of edits) {
    const file = path.join(source, relative);
    const original = await fs.readFile(file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    await fs.writeFile(file, changed);
    const before = await filesystemSnapshot(root);
    await expect(inspectSdk(consumer), relative).rejects.toThrow('SDK build inputs changed');
    expect(await filesystemSnapshot(root), relative + ' inspection must be read-only').toEqual(before);
    expect(await fs.readFile(checkpoint, 'utf8')).toBe(saved);
    if (original === undefined) await fs.rm(file);
    else await fs.writeFile(file, original);
  }
  expect((await inspectSdk(consumer)).build).toMatchObject({ status: 'current' });
  await write(checkpoint, { ...JSON.parse(saved), schema: 2 });
  await expect(inspectSdk(consumer)).rejects.toThrow('No source-verified build checkpoint');
  expect((await json(checkpoint)).schema).toBe(2);
}, 90_000);

it.each([false, true])('bootstraps a standalone Lumen consumer with absent/stale distribution lock: %s', async stale => {
  const lock = '# The distribution predates the newly declared Lumen dependency.\nlockfileVersion: \'9.0\'\nimporters:\n  .: {}\n';
  if (stale) await fs.writeFile(path.join(consumer, 'pnpm-lock.yaml'), lock);
  await initialize();
  expect(await exists(path.join(consumer, 'node_modules'))).toBe(false);
  expect(await exists(path.join(consumer, 'pnpm-lock.yaml'))).toBe(stale);
  await select(source);
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'development', source, verifiedImports: 1,
    distributionLock: stale ? 'present' : 'absent', distributionLockChanged: false });
  const baseline = await distribution();
  expect(baseline).toBe(stale ? lock : null);
  const profile = await json(active());
  expect(Object.keys(profile.links).sort()).toEqual(['@omnitron-dev/lumen', '@omnitron-dev/lumen-ast']);
  expect(profile.versions).toEqual({ '@omnitron-dev/lumen': '0.3.5', '@omnitron-dev/lumen-ast': '0.3.5' });
  expect(await fs.realpath(path.join(consumer, 'node_modules/@omnitron-dev/lumen'))).toBe(path.join(source, 'packages/lumen'));
  expect((await exec(process.execPath, ['--input-type=module', '-e', "import {value} from '@omnitron-dev/lumen'; console.log(value)"], { cwd: consumer })).stdout.trim()).toBe('42');
  expect(await exists(path.join(consumer, '.omnitron/dev-sdk/pnpm-lock.yaml'))).toBe(true);
  const built = await exec('pnpm', ['run', 'build'], { cwd: consumer });
  expect(built.stdout).toContain('Built with SDK value 42');
  expect(await distribution()).toBe(baseline);
  const before = await fs.readFile(selected(), 'utf8');
  await expect(sdkCommand(['registry', '--project-dir', consumer])).rejects.toThrow(stale ? /stale/ : /No distribution lock/);
  expect(await fs.readFile(selected(), 'utf8')).toBe(before);
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'development' });
}, 90_000);

it('verifies hoisted SDK imports and rejects a nearer package from a different source', async () => {
  await initialize();
  await select(source);
  const importer = path.join(source, 'packages/lumen');
  const name = '@omnitron-dev/lumen-ast';
  const nearer = path.join(importer, 'node_modules', name);
  const hoisted = path.join(source, 'node_modules', name);
  await fs.mkdir(path.dirname(hoisted), { recursive: true });
  await fs.rename(nearer, nearer + '.saved');
  await fs.symlink(path.join(source, 'packages/lumen-ast'), hoisted, 'dir');
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'development', verifiedImports: 1 });
  expect((await exec(process.execPath, ['--input-type=module', '-e',
    "import {value} from '@omnitron-dev/lumen'; console.log(value)"], { cwd: consumer })).stdout.trim()).toBe('42');
  await fs.symlink(path.join(source, 'packages/lumen'), nearer, 'dir');
  await expect(inspectSdk(consumer)).rejects.toThrow(/lumen-ast/);
}, 90_000);

it('preserves an existing manager-only lock without treating it as a registry baseline', async () => {
  // An existing input state, taken from the repository's genuine pnpm lock.
  // This does not claim that the externally managed fixture generates it.
  const repositoryLock = await fs.readFile(path.resolve(import.meta.dirname, '../../../../pnpm-lock.yaml'), 'utf8');
  const boot = parseAllDocuments(repositoryLock)[0]!;
  expect(boot.toJS().importers['.'].packageManagerDependencies.pnpm.version).toBe(packageManager.slice('pnpm@'.length));
  const original = boot.toString() + '---\n';
  await fs.writeFile(path.join(consumer, 'pnpm-lock.yaml'), original);
  await initialize();
  await select(source);
  expect(await distribution()).toBe(original);
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'development', source, verifiedImports: 1,
    distributionLock: 'manager-only', distributionLockChanged: false });
  const profile = await fs.readFile(selected(), 'utf8');
  await expect(sdkCommand(['registry', '--project-dir', consumer])).rejects.toThrow('package-manager metadata only');
  expect(await fs.readFile(selected(), 'utf8')).toBe(profile);
  expect(await fs.readFile(active(), 'utf8')).toBe(profile);
  expect(await distribution()).toBe(original);
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'development', source });
  expect((await exec('pnpm', ['run', 'build'], { cwd: consumer })).stdout).toContain('Built with SDK value 42');
  expect(await distribution()).toBe(original);
}, 90_000);

it.each([false, true])('restores the original root lock after failed bootstrap and resumes without a fake registry rollback: %s', async stale => {
  const original = '# restore these exact bytes\nlockfileVersion: \'9.0\'\nimporters:\n  .: {}\n';
  if (stale) await fs.writeFile(path.join(consumer, 'pnpm-lock.yaml'), original);
  await initialize();
  const file = path.join(consumer, 'package.json'), manifest = await json(file);
  manifest.scripts = { preinstall: 'node -e "process.exit(23)"' };
  await write(file, manifest);
  await expect(select(source)).rejects.toThrow('Previous SDK bytes and dependency bindings were restored');
  expect(await exists(selected())).toBe(false);
  expect(await exists(active())).toBe(false);
  if (stale) expect(await fs.readFile(path.join(consumer, 'pnpm-lock.yaml'), 'utf8')).toBe(original);
  else expect(await exists(path.join(consumer, 'pnpm-lock.yaml'))).toBe(false);
  expect((await json(path.join(consumer, '.omnitron/dev-sdk/transition.json'))).phase).toBe('restored');
  delete manifest.scripts;
  await write(file, manifest);
  await select(source);
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'development', source, distributionLock: stale ? 'present' : 'absent' });
}, 90_000);

it('restores the accepted SDK after a failed switch without needing registry packages', async () => {
  await initialize();
  await select(source);
  const previous = await fs.readFile(active(), 'utf8');
  const previousRootLock = await distribution();
  const alternative = path.join(root, 'alternative');
  await sdk(alternative);
  const manifest = await json(path.join(consumer, 'package.json'));
  manifest.scripts = { preinstall: 'node install.js' };
  await write(path.join(consumer, 'package.json'), manifest);
  await fs.writeFile(path.join(consumer, 'install.js'),
    "const fs = require('node:fs'); if (!fs.existsSync('failed-once')) { fs.writeFileSync('failed-once', ''); process.exit(23); }\n");
  await expect(select(alternative)).rejects.toThrow('pnpm install exited');
  expect(await fs.readFile(active(), 'utf8')).toBe(previous);
  expect(await fs.readFile(selected(), 'utf8')).toBe(previous);
  expect(await inspectSdk(consumer)).toMatchObject({ mode: 'development', source });
  expect(await distribution()).toBe(previousRootLock);
}, 90_000);

it('preserves a concurrent root lock edit instead of hiding it during failed bootstrap recovery', async () => {
  await initialize();
  const manifest = await json(path.join(consumer, 'package.json'));
  manifest.scripts = { preinstall: 'node concurrent.js' };
  await write(path.join(consumer, 'package.json'), manifest);
  const concurrent = '# changed by another writer while pnpm was installing\nlockfileVersion: \'9.0\'\nimporters:\n  .: {}\n';
  await fs.writeFile(path.join(consumer, 'concurrent.js'),
    `require('node:fs').writeFileSync('pnpm-lock.yaml', ${JSON.stringify(concurrent)}); process.exit(23);\n`);
  await expect(select(source)).rejects.toThrow('Recovery is unconfirmed: Distribution lock changed');
  expect(await fs.readFile(path.join(consumer, 'pnpm-lock.yaml'), 'utf8')).toBe(concurrent);
  expect(await exists(active())).toBe(false);
  expect(await exists(path.join(consumer, '.omnitron/dev-sdk/built.json'))).toBe(false);
  expect((await json(selected())).installing).toBe(true);
  await expect(inspectSdk(consumer)).rejects.toThrow('readiness is unconfirmed');
}, 90_000);

it.each(['private', 'version', 'missing', 'escape'])('refuses an invalid SDK package before installing the consumer: %s', async invalid => {
  await initialize();
  const file = path.join(source, 'packages/lumen/package.json'), manifest = await json(file);
  if (invalid === 'private') manifest.private = true;
  if (invalid === 'version') manifest.version = 'unversioned';
  if (invalid === 'missing') manifest.dependencies['@omnitron-dev/missing'] = 'workspace:*';
  await write(file, manifest);
  if (invalid === 'escape') {
    await fs.rename(path.dirname(file), path.join(root, 'outside'));
    await fs.symlink(path.join(root, 'outside'), path.dirname(file));
  }
  await expect(select(source)).rejects.toThrow(invalid === 'missing' ? /does not provide/ :
    invalid === 'escape' ? /outside the selected checkout/ : /Invalid Omnitron SDK package identity/);
  expect(await exists(path.join(consumer, 'node_modules'))).toBe(false);
  expect(await exists(selected())).toBe(false);
});

it('rejects a transitive framework import resolving outside the selected SDK', async () => {
  await initialize();
  await select(source);
  const link = path.join(source, 'packages/lumen/node_modules/@omnitron-dev/lumen-ast');
  await fs.unlink(link);
  const other = path.join(root, 'other');
  await fs.mkdir(other);
  await fs.symlink(other, link);
  await expect(inspectSdk(consumer)).rejects.toThrow(/lumen resolves.*lumen-ast/);
}, 90_000);

it('refuses an external consumer dependency directory before package-manager bootstrap or installation', async () => {
  await initialize();
  const external = path.join(root, 'shared-dependencies');
  await fs.mkdir(external);
  await fs.writeFile(path.join(external, 'preserve'), 'existing shared SDK');
  await fs.symlink(external, path.join(consumer, 'node_modules'));
  await expect(select(source)).rejects.toThrow('requires project-owned node_modules');
  expect(await fs.readFile(path.join(external, 'preserve'), 'utf8')).toBe('existing shared SDK');
  expect(await exists(path.join(consumer, 'pnpm-lock.yaml'))).toBe(false);
  expect(await exists(selected())).toBe(false);
});
