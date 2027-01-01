import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { releaseTreeDigest, frameworkDependencyDigest, RELEASE_RECEIPT, verifyLaunchRelease, type ReleaseArtifactOrigin } from '../../src/release/runtime-provenance.js';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';
import { readStackRelease } from '../../src/shared/release-reading.js';
import { stackFixture, stackAppFixture } from '../helpers/stack-fixture.js';
import { selectNodeApps } from '../../src/project/node-app-config.js';

const directories: string[] = [];
it('verifies both canonical encodings from one read per frozen payload file', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dual-tree-')));
  directories.push(root);
  const closure = '.omnitron-closure.json', data = Buffer.alloc(140_000, 17);
  await fs.mkdir(path.join(root, 'pkg'));
  const large = path.join(root, 'pkg', 'run.js');
  await fs.writeFile(large, data);
  await fs.chmod(large, 0o740);
  await fs.symlink('pkg', path.join(root, 'alias-dir'));
  await fs.symlink('pkg/run.js', path.join(root, 'alias-file'));
  for (let i = 0; i < 25; ++i) await fs.writeFile(path.join(root, 'file-' + i), Buffer.alloc(i));
  await fs.writeFile(path.join(root, closure), data);
  await fs.writeFile(path.join(root, RELEASE_RECEIPT), 'ignored');
  const payload = await releaseTreeDigest(root, true, false, [closure]);
  const tree = await releaseTreeDigest(root);
  const closureSha256 = createHash('sha256').update(data).digest('hex');
  const record = vi.fn(), spy = vi.spyOn(fs, 'open');
  syncBuiltinESMExports();
  try {
    expect(await releaseTreeDigest(root, true, false, [closure], undefined, 'service', { closureSha256, record })).toBe(payload);
    expect(record).toHaveBeenCalledExactlyOnceWith(tree);
    expect(spy.mock.calls.filter(([name]) => name === large)).toHaveLength(1);
    expect(spy.mock.calls).toHaveLength(27);
  } finally { spy.mockRestore(); syncBuiltinESMExports(); }
});

it('withholds the installed digest when an earlier path changes or the closure is replaced', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dual-change-')));
  directories.push(root);
  const closure = '.omnitron-closure.json', record = vi.fn();
  const closureSha256 = createHash('sha256').update('original').digest('hex');
  const paired = () => releaseTreeDigest(root, true, false, [closure], undefined, 'service', { closureSha256, record });
  await fs.writeFile(path.join(root, closure), 'replaced');
  await expect(paired()).rejects.toThrow('changed');
  await fs.writeFile(path.join(root, closure), 'original');
  const first = path.join(root, 'a'), last = path.join(root, 'z', 'late');
  await fs.writeFile(first, 'first');
  await fs.mkdir(path.dirname(last));
  await fs.writeFile(last, 'last');
  const open = fs.open.bind(fs);
  const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    if (args[0] === last) await fs.writeFile(first, 'changed in place');
    return open(...args);
  });
  syncBuiltinESMExports();
  try { await expect(paired()).rejects.toThrow('changed'); }
  finally { spy.mockRestore(); syncBuiltinESMExports(); }
  expect(record).not.toHaveBeenCalled();
});

it('refuses a working package file replaced after opening it', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'migration-tree-change-')));
  directories.push(root);
  const file = path.join(root, 'tool.js');
  await fs.writeFile(file, 'original');
  const open = fs.open.bind(fs);
  const changed = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const fd = await open(...args);
    if (args[0] === file) {
      await fs.rename(file, path.join(root, 'old'));
      await fs.writeFile(file, 'new file');
    }
    return fd;
  });
  syncBuiltinESMExports();
  try { await expect(releaseTreeDigest(root, true, true)).rejects.toThrow('changed during verification'); }
  finally { changed.mockRestore(); syncBuiltinESMExports(); }
});

it('preserves the canonical digest across file windows, references and streamed outputs', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'migration-tree-')));
  directories.push(root);
  const nested = path.join(root, 'nested');
  await fs.mkdir(nested);
  for (let i = 0; i < 28; i++) await fs.writeFile(path.join(root, 'item-' + i), Buffer.alloc(i * 7, i));
  await fs.writeFile(path.join(nested, 'large'), Buffer.alloc(256 * 1024 + 17, 42), { mode: 0o755 });
  await fs.link(path.join(root, 'item-3'), path.join(root, 'alias-hard'));
  await fs.symlink('item-7', path.join(root, 'alias-link'));
  await fs.symlink('nested', path.join(root, 'alias-directory'), 'dir');
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.writeFile(path.join(root, 'node_modules/excluded'), 'ignored');
  expect(await releaseTreeDigest(root, true, true, ['item-2'])).toBe('028a8793138ef62e0ac3577bfc9d212af55ea3a4dfcf4c0c1a7a2440016cfc9a');
  const before = await releaseTreeDigest(root, true, true);
  await fs.appendFile(path.join(nested, 'large'), 'changed');
  expect(await releaseTreeDigest(root, true, true)).not.toBe(before);
});

it('retains the exact executable bits in local receipts and the portable executable marker in archives', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'release-tree-mode-')); directories.push(root);
  const file = path.join(root, 'run');
  await fs.writeFile(file, 'tool'); await fs.chmod(file, 0o740);
  for (const [portable, executable] of [[false, '64'], [true, '73']] as const) {
    const expected = createHash('sha256').update(['directory', '.', 'file', './run', executable, 'tool', ''].join('\0')).digest('hex');
    expect(await releaseTreeDigest(root, portable)).toBe(expected);
  }
});

it('rejects writable files and oversized files before reading their contents', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'release-tree-capacity-')); directories.push(root);
  const file = path.join(root, 'package');
  await fs.writeFile(file, 'content'); await fs.chmod(file, 0o666);
  await expect(releaseTreeDigest(root)).rejects.toThrow('writable by another user');
  await fs.chmod(file, 0o600); await fs.truncate(file, 256 * 1024 * 1024 + 1);
  await expect(releaseTreeDigest(root)).rejects.toThrow('exceeds verification capacity');
});

it.each([
  { chunks: 4, succeeds: true },
  { chunks: 25, succeeds: false },
])('bounds continuously progressing reads of $chunks chunks by the total time limit', async ({ chunks, succeeds }) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'release-tree-progress-'))); directories.push(root);
  const file = path.join(root, 'data');
  const contents = Buffer.alloc(chunks * 64 * 1024, 0x61);
  await fs.writeFile(file, contents);
  const digest = createHash('sha256').update(['directory', '.', 'file', './data', '0', ''].join('\0')).update(contents).update('\0').digest('hex');
  let elapsed = 0, reads = 0;
  const time = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  const open = fs.open.bind(fs);
  const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const fd = await open(...args);
    if (args[0] === file) {
      const read = fd.read.bind(fd);
      vi.spyOn(fd, 'read').mockImplementation(async (...params: Parameters<typeof read>) => {
        const received = await read(...params);
        elapsed += 25_000; reads++;
        return received;
      });
    }
    return fd;
  });
  syncBuiltinESMExports();
  try {
    if (succeeds) {
      await expect(releaseTreeDigest(root, true)).resolves.toBe(digest);
      expect(reads).toBe(chunks);
    } else {
      await expect(releaseTreeDigest(root, true)).rejects.toThrow('verification deadline exceeded');
      expect(reads).toBe(24);
    }
  } finally { time.mockRestore(); spy.mockRestore(); syncBuiltinESMExports(); }
});

it('times out a pending pathname check and closes its pinned descriptor', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'release-tree-stall-'))); directories.push(root);
  const file = path.join(root, 'data');
  await fs.writeFile(file, 'bytes');
  let entered!: () => void, resume!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const open = fs.open.bind(fs), lstat = fs.lstat.bind(fs);
  let descriptor: Awaited<ReturnType<typeof open>> | undefined;
  const pinned = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const fd = await open(...args);
    if (args[0] === file) descriptor = fd;
    return fd;
  });
  const stalled = vi.spyOn(fs, 'lstat').mockImplementation(async (...args: Parameters<typeof lstat>) => {
    if (args[0] === file) { entered(); await gate; }
    return lstat(...args);
  });
  syncBuiltinESMExports();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const result = expect(releaseTreeDigest(root, true)).rejects.toThrow('verification stalled without progress');
    await waiting;
    await vi.advanceTimersByTimeAsync(60_000);
    await result;
    expect(descriptor?.fd).toBe(-1);
  } finally {
    resume(); vi.useRealTimers(); stalled.mockRestore(); pinned.mockRestore(); syncBuiltinESMExports();
  }
});

// pnpm can set NODE_PATH for Vitest. Fixtures represent a clean execution owner.
beforeEach(() => { vi.stubEnv('NODE_PATH', ''); vi.stubEnv('NODE_OPTIONS', ''); });
afterEach(async () => { vi.unstubAllEnvs(); for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true }); });
const origin: ReleaseArtifactOrigin = { releaseId: 'sample-release', manifestSha256: 'a'.repeat(64),
  artifactSha256: 'b'.repeat(64), artifactBytes: 100, app: 'api', frameworkCommit: 'c'.repeat(40) };

async function fixture(framework = origin.frameworkCommit) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-release-evidence-')); directories.push(directory);
  const root = path.join(directory, 'artifact'); await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'bootstrap.js'), 'export default {};');
  const dependency = path.join(directory, 'dependency'); await fs.mkdir(dependency);
  await fs.writeFile(path.join(dependency, 'index.js'), 'export default 1;');
  await fs.symlink(dependency, path.join(root, 'dependency'));
  const entry = { name: 'sample/deployed/api', cwd: directory, releaseRoot: root, bootstrap: path.join(root, 'bootstrap.js') };
  const receipt = { version: 1, origin, root, installedFrameworkCommit: framework, frameworkContentUnchanged: true, artifactPayloadUnchanged: true, treeSha256: await releaseTreeDigest(root) };
  await fs.writeFile(path.join(root, RELEASE_RECEIPT), JSON.stringify(receipt), { mode: 0o600 });
  return { directory, root, entry, receipt, dependency };
}

describe('launch-bound release evidence', () => {
  it('carries a verified worker-only launch through owner inventory without inventing a PID', async () => {
    const f = await fixture();
    const handle = new AppHandle(f.entry, 'bootstrap');
    handle.release = await verifyLaunchRelease(f.entry, handle.generation);
    handle.declareChildren(['worker'], null);
    handle.markStarting();
    handle.childStarted('worker', null);
    const owner = Object.create(OrchestratorService.prototype) as OrchestratorService;
    Object.assign(owner, {
      handles: new Map([[handle.name, handle]]),
    });
    const read = () => readStackRelease(stackFixture('deployed', {
      status: 'running', apps: owner.list().map(app => stackAppFixture(app.name, app)),
    }));
    expect(owner.list()[0]).toMatchObject({ pid: null, status: 'online', generation: handle.generation });
    expect(read().runningRelease).toBe('confirmed');
    handle.redefine({ ...f.entry, bootstrap: '/next-start/bootstrap.js' });
    expect(read().runningRelease).toBe('confirmed');
    handle.childGone('worker');
    handle.childStarted('worker', null);
    expect(read()).toMatchObject({ runningRelease: 'unreported', releaseEvidence: { verified: 0 } });
  });

  it('verifies the explicit artifact boundary even when the process cwd is the project directory', async () => {
    const f = await fixture();
    expect(await verifyLaunchRelease(f.entry, 'launch-1')).toEqual(expect.objectContaining({
      state: 'confirmed', releaseId: origin.releaseId, launchId: 'launch-1', basis: 'verified-launch' }));
    const { releaseRoot: _boundary, ...withoutBoundary } = f.entry;
    expect(await verifyLaunchRelease(withoutBoundary, 'launch-1')).toEqual(expect.objectContaining({ state: 'unreported' }));
  });

  it('detects changed application bytes and externally rebound framework bytes', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.dependency, 'index.js'), 'export default 2;');
    expect(await verifyLaunchRelease(f.entry, 'launch-1')).toEqual(expect.objectContaining({ state: 'modified', releaseId: origin.releaseId }));
    const other = await fixture();
    await fs.writeFile(path.join(other.root, 'bootstrap.js'), 'export default 2;');
    expect((await verifyLaunchRelease(other.entry, 'launch-2')).state).toBe('modified');
  });

  it('does not confirm a release installed against another framework revision', async () => {
    const f = await fixture('d'.repeat(40));
    expect(await verifyLaunchRelease(f.entry, 'launch-1')).toEqual({ state: 'modified', releaseId: origin.releaseId,
      reason: 'The installed framework differs from the framework recorded by this release.' });
  });

  it('does not reuse another application receipt or accept a bootstrap outside its boundary', async () => {
    const f = await fixture();
    expect((await verifyLaunchRelease({ ...f.entry, name: 'sample/deployed/other' }, 'launch-1')).state).toBe('unreported');
    expect((await verifyLaunchRelease({ ...f.entry, bootstrap: path.join(f.dependency, 'index.js') }, 'launch-1')).state).toBe('unreported');
    expect((await verifyLaunchRelease(f.entry, 'launch-1', [path.join(f.dependency, 'index.js')])).state).toBe('unreported');
    await fs.chmod(path.join(f.root, RELEASE_RECEIPT), 0o644);
    expect((await verifyLaunchRelease(f.entry, 'launch-1')).state).toBe('unreported');
  });

  it('does not confirm installer-modified payloads or source code compiled at launch', async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.root, RELEASE_RECEIPT), JSON.stringify({ ...f.receipt, artifactPayloadUnchanged: false }));
    expect((await verifyLaunchRelease(f.entry, 'launch-1')).state).toBe('modified');
    expect((await verifyLaunchRelease({ ...f.entry, bootstrap: path.join(f.root, 'bootstrap.ts') }, 'launch-1')).state).toBe('unreported');
  });

  it('does not attest a launch with external Node loader or module-resolution configuration', async () => {
    const f = await fixture();
    expect((await verifyLaunchRelease({ ...f.entry, env: { NODE_OPTIONS: '--import=/outside/loader.js' } }, 'launch-1')).state).toBe('unreported');
    vi.stubEnv('NODE_PATH', '/outside/modules');
    expect((await verifyLaunchRelease(f.entry, 'launch-1')).state).toBe('unreported');
    expect((await verifyLaunchRelease({ ...f.entry, env: { NODE_PATH: '' } }, 'launch-1')).state).toBe('confirmed');
  });

  it('compares framework bytes and dependency edges independently of package installation paths', async () => {
    const create = async () => {
      const f = await fixture();
      const scope = path.join(f.root, 'node_modules', '@omnitron-dev'); await fs.mkdir(scope, { recursive: true });
      const pkg = path.join(f.directory, 'framework'); await fs.mkdir(pkg);
      const external = path.join(pkg, 'node_modules', 'external'); await fs.mkdir(external, { recursive: true });
      await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@omnitron-dev/titan', version: '1.0.0', dependencies: { external: '1.0.0' } }));
      await fs.writeFile(path.join(pkg, 'index.js'), 'export const release = 1;');
      await fs.writeFile(path.join(external, 'package.json'), JSON.stringify({ name: 'external', version: '1.0.0' }));
      await fs.writeFile(path.join(external, 'index.js'), 'export default 1;');
      await fs.symlink(pkg, path.join(scope, 'titan'));
      return { ...f, pkg, external };
    };
    const a = await create(), b = await create();
    const original = await frameworkDependencyDigest(a.root);
    expect(await frameworkDependencyDigest(b.root)).toBe(original);
    await fs.writeFile(path.join(b.pkg, 'index.js'), 'export const release = 2;');
    expect(await frameworkDependencyDigest(b.root)).not.toBe(original);
    await fs.writeFile(path.join(b.pkg, 'index.js'), 'export const release = 1;');
    await fs.writeFile(path.join(b.external, 'index.js'), 'export default 2;');
    expect(await frameworkDependencyDigest(b.root)).not.toBe(original);
  });

  it('keeps launch evidence distinct from next-start configuration and invalidates child replacements', async () => {
    const f = await fixture();
    const handle = new AppHandle(f.entry, 'bootstrap');
    handle.release = await verifyLaunchRelease(f.entry, handle.generation);
    handle.redefine({ ...f.entry, bootstrap: '/another/bootstrap.js' });
    expect(handle.release.state).toBe('confirmed');
    handle.declareChildren(['http'], 'http'); handle.childStarted('http', 100);
    expect(handle.release.state).toBe('confirmed');
    handle.childGone('http'); handle.childStarted('http', 200);
    expect(handle.release.state).toBe('unreported');
  });

  it('node registration replaces a developer-supplied boundary with the selected installed artifact', () => {
    const [app] = selectNodeApps({ project: 'sample', artifactRoot: '/artifacts',
      apps: [{ name: 'api', releaseRoot: '/developer/other' }], artifacts: [{ app: 'api', version: '1', directory: '1-hash' }] });
    expect(app!['releaseRoot']).toBe('/artifacts/sample/api/1-hash');
  });
});
