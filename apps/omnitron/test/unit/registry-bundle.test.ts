import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { create } from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { releaseBuildCommand } from '../../src/commands/release.js';
import { runReleaseBuild } from '../../src/release/build-run.js';
import { selectRegistryBundle } from '../../src/release/registry-bundle.js';
import { ProjectRegistry } from '../../src/project/registry.js';

const mocks = vi.hoisted(() => ({ command: vi.fn(), download: vi.fn(), json: vi.fn(), error: vi.fn() }));
vi.mock('@xec-sh/ops/release', async original => ({ ...await original<object>(), releaseCommand: mocks.command }));
vi.mock('../../src/release/registry-transport.js', () => ({ withRegistryArchive: mocks.download }));
vi.mock('../../src/shared/build-stamp.js', async original => ({
  ...await original<object>(), OWN_BUILD: { commit: 'c'.repeat(40), dirty: false },
}));
vi.mock('../../src/release/migrations.js', async original => ({
  ...await original<object>(), releaseMigrationSources: async () => ({ migrations: {}, packages: new Map() }),
}));
vi.mock('../../src/config/loader.js', () => ({ loadEcosystemConfig: async () => ({
  apps: [], stacks: { test: { type: 'local', release: { mode: 'required' } } },
}) }));
vi.mock('../../src/commands/output.js', () => ({ emitJson: mocks.json, emitError: mocks.error, isJsonMode: () => true }));

const projectCommit = 'a'.repeat(40), omniCommit = 'b'.repeat(40), pnpm = '12.21.0';
const core = '@omnitron-dev/omnitron', version = '0.3.2';
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const flags = { projectCommit, omniCommit, registryBundle: '/bundle', registryBundleSha256: 'c'.repeat(64) };

it('rejects ambiguous, remote and unpinned choices before submitting a job or starting a build', async () => {
  expect(selectRegistryBundle({})).toBeUndefined();
  for (const override of [
    { registryBundle: '' }, { registryBundle: './input' }, { registryBundleSha256: '' }, { registryBundleSha256: '0'.repeat(63) },
    { projectCommit: 'HEAD' }, { projectCommit: 'a'.repeat(63) }, { omniCommit: 'main' }, { omniCommit: 'b'.repeat(64) },
    { previewTests: true }, { publish: true }, { skipGates: true },
    { frameworkRepository: '/upstream' }, { frameworkRef: 'refs/heads/main' }, { issuer: 'other' },
  ]) expect(() => selectRegistryBundle({ ...flags, ...override })).toThrow(/registry-bundle/);
  await expect(releaseBuildCommand('sample', flags, true)).rejects.toThrow(/foreground/);
  await expect(releaseBuildCommand('sample', { ...flags, publish: true })).rejects.toThrow(/foreground/);
  await expect(runReleaseBuild('sample', { registryBundle: '/bundle' })).rejects.toThrow(/sha256/);
  await expect(runReleaseBuild('sample', { registryBundleSha256: flags.registryBundleSha256 })).rejects.toThrow(/directory/);
});

describe('foreground issuer with a prepared registry bundle', () => {
  let root: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'issuer-bundle-'));
    vi.stubEnv('OMNITRON_RELEASES_DIR', root);
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    vi.spyOn(os, 'arch').mockReturnValue('x64');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
    expect(mocks.download).not.toHaveBeenCalled();
  });

  // The Git and package-manager commands operate on a small fixture only.
  // The graph, SHA-512, gitHead, stamp, installed files and CLI receipt are checked by the issuer.
  async function fixture(workspace = '', gitHead = omniCommit, projectCommit = flags.projectCommit) {
    const repository = path.join(root, 'repository'), project = path.join(repository, workspace);
    const registryBundle = path.join(root, 'bundle'), pkg = path.join(root, 'package');
    for (const dir of [project, path.join(pkg, 'dist'), ...['archives', 'store', 'cache'].map(dir => path.join(registryBundle, dir))])
      await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: core, version, gitHead, repository: path.join(root, 'upstream') }));
    await fs.writeFile(path.join(pkg, 'dist/BUILD.json'), JSON.stringify({ commit: gitHead, timeBasis: 'source', dirty: false, builtAt: '2026-01-01' }));
    const file = path.join(root, 'fixture.tgz');
    await create({ cwd: root, file, gzip: true }, ['package']);
    const digest = createHash('sha512').update(await fs.readFile(file)).digest();
    const archive = path.join(registryBundle, 'archives', digest.toString('hex') + '.tgz');
    await fs.rename(file, archive);
    const pin = { name: core, version, integrity: 'sha512-' + digest.toString('base64') };
    const manifest = JSON.stringify({ name: 'sample', packageManager: 'pnpm@' + pnpm,
      scripts: { check: 'check' }, omnitron: { release: { gates: ['check'] } } });
    const lock = JSON.stringify({ importers: { '.': { dependencies: { [core]: { version } } } },
      packages: { [core + '@' + version]: { resolution: { integrity: pin.integrity } } } }) + '\n';
    const receipt = path.join(registryBundle, 'bundle.json');
    const write = async (changes = {}) => {
      const bytes = JSON.stringify({ protocol: 1, workspace: workspace || '.', projectCommit, frameworkCommit: omniCommit,
        lockSha256: hash(lock), platform: 'linux', arch: 'x64', pnpm, archives: [pin], ...changes }) + '\n';
      await fs.writeFile(receipt, bytes);
      return { projectCommit, omniCommit, registryBundle, registryBundleSha256: hash(bytes), tests: 'all' as const };
    };
    const state = { actualPnpm: pnpm, tamper: false, lock, hasRunner: false };
    const steps: string[][] = [];
    vi.spyOn(ProjectRegistry, 'open').mockReturnValue({
      get: () => ({ path: project }), resolveStack: (target: unknown) => target,
    } as unknown as ProjectRegistry);
    mocks.command.mockImplementation(async (cwd, command, args, options) => {
      if (command === 'git') {
        if (args.includes('rev-parse')) return args.includes('--show-toplevel') ? repository : projectCommit;
        if (args.includes('ls-tree')) {
          // Git omits absent literal paths, including a runner alongside package gates.
          const separator = args.indexOf('--');
          expect(separator).toBeGreaterThan(0);
          expect(args[separator - 1]).toBe(projectCommit);
          const paths: string[] = args.slice(separator + 1);
          const lockPath = path.posix.join(workspace, 'pnpm-lock.yaml');
          const runnerPath = path.posix.join(workspace, 'scripts/gates.mjs');
          const terminator = args.includes('-z') ? '\0' : '\n';
          return paths.map(file => {
            if (file === lockPath) return '100644 blob ' + 'd'.repeat(projectCommit.length) + '\t' + file + terminator;
            if (file === runnerPath) return state.hasRunner ? '100644 blob ' + 'e'.repeat(projectCommit.length) + '\t' + file + terminator : '';
            if (file.endsWith('/pnpm-lock.yaml') || file === 'pnpm-lock.yaml') return '';
            throw Error('Unexpected Git path ' + file);
          }).join('');
        }
        if (args[0] === 'show') return args.includes('-s') ? '1' : args[1].endsWith('package.json') ? manifest : state.lock.trim();
        if (args[0] === 'clone') { await fs.mkdir(args.at(-1)); return ''; }
        if (args[0] === 'checkout') {
          const checkout = path.join(cwd, workspace);
          await fs.mkdir(checkout, { recursive: true });
          await fs.writeFile(path.join(checkout, 'pnpm-lock.yaml'), state.lock);
          await fs.writeFile(path.join(checkout, 'package.json'), manifest);
          return '';
        }
      }
      if (command === 'pnpm') {
        steps.push(args);
        expect(options.env).toMatchObject({ XDG_CACHE_HOME: path.join(registryBundle, 'cache'), COREPACK_ENABLE_NETWORK: '0',
          PNPM_CONFIG_CACHE_DIR: path.join(registryBundle, 'cache', 'pnpm'),
          PNPM_CONFIG_STORE_DIR: path.join(registryBundle, 'store'), PNPM_CONFIG_OFFLINE: 'true' });
        if (args[0] === '--version') return state.actualPnpm;
        if (args[0] === 'install') {
          const installed = path.join(cwd, 'node_modules', core);
          await fs.cp(pkg, installed, { recursive: true });
          if (state.tamper) await fs.appendFile(path.join(installed, 'package.json'), '\n');
          return '';
        }
        if (args[0] === 'run' && args[1] === 'check') return '';
      }
      throw Error('Unexpected build command ' + command + ' ' + args.join(' '));
    });
    return { options: await write(), write, state, steps, archive, receipt, pin };
  }

  it.each([['', projectCommit], ['work/app', projectCommit], ['work/app', 'a'.repeat(64)]])('keeps the verified bundle through gates and the journal for "%s" at %s', async (workspace, revision) => {
    const { options, steps } = await fixture(workspace, omniCommit, revision);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await releaseBuildCommand('sample', { ...options, forStack: 'test', journal: true });
    expect(mocks.error.mock.calls).toEqual([]);
    expect(steps).toEqual([['--version'], ['install', '--offline', '--frozen-lockfile', '--store-dir',
      path.join(options.registryBundle, 'store')], ['run', 'check']]);
    expect(mocks.json).toHaveBeenCalledWith(expect.objectContaining({ protocol: 1, projectCommit: revision, omniCommit,
      registryBundleSha256: options.registryBundleSha256, manifestSha256: expect.stringMatching(/^[0-9a-f]{64}$/) }));
  });

  it('rejects a committed gate runner alongside package gates before invoking pnpm', async () => {
    const { options, state, steps } = await fixture('work/app');
    state.hasRunner = true;
    await expect(runReleaseBuild('sample', options)).rejects.toThrow(/Choose one release gate definition/);
    expect(steps).toEqual([]);
  });

  it('pins exact receipt bytes, revisions, lockfile, target, package set and pnpm before installation', async () => {
    const { options, write, receipt, state, steps, pin } = await fixture();
    await fs.appendFile(receipt, '\n');
    await expect(runReleaseBuild('sample', options)).rejects.toThrow(/sha256/);
    for (const change of [
      { protocol: 2 }, { workspace: 'sub' }, { projectCommit: omniCommit }, { frameworkCommit: projectCommit },
      { lockSha256: hash(state.lock.trim()) }, { platform: 'darwin' }, { arch: 'arm64' }, { pnpm: '12.0.0' },
      { archives: [] }, { archives: [pin, pin] }, { archives: [{ ...pin, version: '0.0.1' }] },
      { archives: [{ ...pin, name: 'other' }] }, { archives: [{ ...pin, integrity: 'invalid' }] },
    ]) await expect(runReleaseBuild('sample', await write(change))).rejects.toThrow(/registry bundle/i);
    expect(steps).toEqual([]);
    state.actualPnpm = '12.0.0';
    await expect(runReleaseBuild('sample', await write())).rejects.toThrow(/Issuer pnpm/);
    expect(steps).toEqual([['--version']]);
  });

  it('refuses archive and receipt symlinks, missing content, altered tarballs and modified installed files', async () => {
    const { options, state, steps, archive, receipt } = await fixture();
    for (const file of [receipt, archive]) {
      const moved = path.join(root, 'saved');
      await fs.rename(file, moved);
      await expect(runReleaseBuild('sample', options)).rejects.toThrow(/ENOENT|archive files/);
      await fs.symlink(moved, file);
      await expect(runReleaseBuild('sample', options)).rejects.toMatchObject({ code: 'ELOOP' });
      await fs.unlink(file);
      await fs.rename(moved, file);
    }
    const packed = await fs.readFile(archive);
    await fs.appendFile(archive, Buffer.from([0]));
    await expect(runReleaseBuild('sample', options)).rejects.toThrow(/SHA-512/);
    expect(steps.some(args => args[0] === 'install')).toBe(false);
    await fs.writeFile(archive, packed);
    state.tamper = true;
    await expect(runReleaseBuild('sample', options)).rejects.toThrow(/Installed framework file differs/);
    expect(steps.some(args => args[0] === 'run')).toBe(false);
  });

  it('rejects a locked archive from another commit and non-registry layouts', async () => {
    const { options, state, steps, pin } = await fixture('', projectCommit);
    await expect(runReleaseBuild('sample', options)).rejects.toThrow(/full registry source commit/);
    state.lock = JSON.stringify({ importers: { '.': { dependencies: { [core]: { version: 'link:../sdk/apps/omnitron' } } } } });
    await expect(runReleaseBuild('sample', options)).rejects.toThrow(/registry lockfile/);
    state.lock = JSON.stringify({ packages: { [core + '@file:sdk.tgz']: {
      version, resolution: { tarball: 'file:sdk.tgz', integrity: pin.integrity },
    } } });
    await expect(runReleaseBuild('sample', options)).rejects.toThrow(/registry lockfile/);
    expect(steps.some(args => args[0] === 'install')).toBe(false);
  });
});
