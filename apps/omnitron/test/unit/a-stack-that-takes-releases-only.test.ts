/**
 * A stack that takes releases only.
 *
 * There is one test server and one production estate, and whatever reached
 * them was whichever developer's disk deployed last. A stack can now declare
 * `release: { mode: 'required' }`: it takes a release — two commits, built in
 * clean clones, every gate run — or nothing. This court holds the three doors
 * a release passes through to the policy they are there to enforce:
 *
 *   - `decideStackRelease`: every gate the release RECORDED passed, the floor
 *     the stack names is among them, every app the stack runs is carried;
 *   - `loadRelease`: the files on this disk are the ones the manifest names,
 *     by size and by sha256, and an id cannot name a directory elsewhere;
 *   - `treeEqualsCommit`: the directory the stack definition is read from is
 *     exactly the release's commit — the definition deployed is the release's.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import { decideStackRelease, type ReleaseManifest } from '../../src/release/manifest.js';
import { loadRelease, treeEqualsCommit } from '../../src/release/load.js';
import { ProjectService } from '../../src/services/project.service.js';

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'releases-only-')));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const target = { platform: 'linux', arch: 'x64', node: 'v22.23.4', abi: '127', executableSha256: 'f'.repeat(64), libc: '2.39' };
const launch = { mode: 'script' as const, file: 'dist/main.js', closureSha256: 'e'.repeat(64) };

function manifest(over: Partial<ReleaseManifest> = {}): ReleaseManifest {
  return {
    id: 'sample-202609221500-aaaaaaaa-bbbbbbbb',
    project: { repo: 'gitlab', commit: 'a'.repeat(40), onRemote: true },
    omni: { repo: 'github', commit: 'b'.repeat(40), onRemote: true },
    artifacts: [{ app: 'main', version: '0.0.1', sha256: 'c'.repeat(64), bytes: 10 }],
    gates: [
      { name: 'build', status: 'passed' },
      { name: 'unit:main', status: 'passed' },
    ],
    builtWith: { omnitron: '0.3.1', packages: [], target },
    builtAt: '2026-09-22T15:00:00.000Z',
    builtBy: 'test',
    ...over,
  };
}

describe('what a stack demands of a release', () => {
  it('takes one whose every recorded gate passed and that carries every app', () => {
    expect(decideStackRelease(manifest(), { mode: 'required', requiredGates: ['build'] }, ['main']).action).toBe('promote');
  });

  it('refuses one with a failed gate, naming it — the number of gates is not a list it can hide behind', () => {
    const m = manifest({ gates: [{ name: 'build', status: 'passed' }, { name: 'unit:geo', status: 'failed', detail: '1 of 56' }] });
    expect(decideStackRelease(m, { mode: 'required' }, ['main'])).toEqual({
      action: 'refuse',
      because: "the gate 'unit:geo' failed: 1 of 56",
    });
  });

  it('refuses one missing a gate from the floor — a gate that disappeared is noticed', () => {
    expect(decideStackRelease(manifest(), { mode: 'required', requiredGates: ['security:payments'] }, ['main'])).toEqual({
      action: 'refuse',
      because: "the gate 'security:payments' is not in this release — it did not run",
    });
  });

  it('refuses one that recorded no gates at all, with or without requirements', () => {
    expect(decideStackRelease(manifest({ gates: [] }), undefined, ['main'])).toEqual({
      action: 'refuse',
      because: 'the release recorded no gates at all',
    });
  });

  it.each([false, null])('requires confirmed publication only when the stack asks for it (publication: %s)', (onRemote) => {
    const m = manifest({ omni: { repo: 'github', commit: 'b'.repeat(40), onRemote } });
    expect(decideStackRelease(m, { mode: 'required', requireOnRemote: true }, ['main'])).toEqual({
      action: 'refuse',
      because: 'Source publication is not confirmed in this release for the omni commit bbbbbbbb — publish the commits and rebuild with a reachable origin',
    });
    // …and does not ask it of a stack that did not.
    expect(decideStackRelease(m, { mode: 'required' }, ['main']).action).toBe('promote');
  });

  it('refuses one that does not carry an app the stack runs', () => {
    expect(decideStackRelease(manifest(), undefined, ['main', 'geo'])).toEqual({
      action: 'refuse',
      because: "the release carries no artifact for 'geo'",
    });
  });
});

/** A release on disk: its manifest, and its artifacts with their real sums. */
function releaseOnDisk(id: string, contents: Record<string, string>): string {
  const root = path.join(scratch, `store-${id}`);
  fs.mkdirSync(path.join(root, id, 'artifacts'), { recursive: true });
  const artifacts = Object.entries(contents).map(([app, body]) => {
    fs.writeFileSync(path.join(root, id, 'artifacts', `${app}-0.0.1.tar.gz`), body);
    return { app, version: '0.0.1', sha256: crypto.createHash('sha256').update(body).digest('hex'), bytes: Buffer.byteLength(body) };
  });
  fs.writeFileSync(path.join(root, id, 'manifest.json'), JSON.stringify(manifest({ id, artifacts })));
  return root;
}

describe('the files on this disk are the release that was built', () => {
  it('opens at most four archives together and returns manifest order even when a large first archive finishes last', async () => {
    const contents = { first: 'a'.repeat(1024 * 1024 + 17), second: 'b', third: 'c', fourth: 'd', fifth: 'e' };
    const root = releaseOnDisk('windows', contents);
    const original = fs.promises.open;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const closed: string[] = [];
    let peak = 0, active = 0;
    const opens = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const app = path.basename(String(args[0])).split('-')[0]!;
      peak = Math.max(peak, ++active);
      if (app === 'first') await gate;
      const handle = await original(...args);
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        await close();
        active--;
        closed.push(app);
        if (closed.length === 3) release();
      });
      return handle;
    });
    try {
      const pending = loadRelease('windows', root);
      expect(opens).toHaveBeenCalledTimes(4);
      const result = await pending;
      expect(result.files.map(f => f.app)).toEqual(Object.keys(contents));
      expect(closed.slice(3)).toEqual(['first', 'fifth']);
      expect(peak).toBe(4);
      expect(active).toBe(0);
    } finally { release(); opens.mockRestore(); }
  });

  it('drains the entire failed window and reports the first bad archive before later I/O or metadata errors', async () => {
    const root = releaseOnDisk('order', { first: 'a', second: 'b', third: 'c', fourth: 'd', fifth: 'e', sixth: 'f' });
    const artifacts = path.join(root, 'order', 'artifacts');
    fs.writeFileSync(path.join(artifacts, 'first-0.0.1.tar.gz'), 'x');
    fs.unlinkSync(path.join(artifacts, 'sixth-0.0.1.tar.gz'));
    const original = fs.promises.open;
    let unblock!: () => void;
    const pending = new Promise<void>(resolve => { unblock = resolve; });
    const closed: string[] = [];
    const opens = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const app = path.basename(String(args[0])).split('-')[0]!;
      if (app === 'second') throw Error('Later open failure');
      if (app === 'third') await pending;
      const handle = await original(...args);
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        await close();
        closed.push(app);
      });
      return handle;
    });
    try {
      let settled = false;
      const failure = loadRelease('order', root).catch((error: Error) => { settled = true; return error; });
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      unblock();
      expect(await failure).toMatchObject({ message: expect.stringContaining("first's tarball hashes to") });
      expect(opens).toHaveBeenCalledTimes(4);
      expect(closed.sort()).toEqual(['first', 'fourth', 'third']);
    } finally { unblock(); opens.mockRestore(); }
  });

  it.each(['manifest', 'earlier', 'later', 'directory'])('rejects a %s path replacement even with identical bytes', async victim => {
    const id = 'replace-' + victim;
    const root = releaseOnDisk(id, { first: 'a', second: 'b', third: 'c', fourth: 'd', fifth: 'e' });
    const dir = path.join(root, id), artifacts = path.join(dir, 'artifacts');
    const original = fs.promises.open;
    const opens = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const app = path.basename(String(args[0])).split('-')[0]!;
      if (app === (victim === 'later' ? 'first' : 'fifth')) {
        if (victim === 'directory') {
          fs.renameSync(artifacts, artifacts + '-moved');
          fs.symlinkSync(artifacts + '-moved', artifacts, 'dir');
        } else {
          const file = victim === 'manifest' ? path.join(dir, 'manifest.json') :
            path.join(artifacts, (victim === 'earlier' ? 'first' : 'fifth') + '-0.0.1.tar.gz');
          fs.copyFileSync(file, file + '.copy');
          fs.renameSync(file + '.copy', file);
        }
      }
      return original(...args);
    });
    try {
      await expect(loadRelease(id, root)).rejects.toThrow(/changed during verification/);
    } finally { opens.mockRestore(); }
  });

  it('loads a release whose artifacts match their manifest', async () => {
    const root = releaseOnDisk('r1', { main: 'main-bytes', geo: 'geo-bytes' });
    const file = path.join(root, 'r1', 'manifest.json');
    const bytes = JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')), null, 2) + '\n';
    fs.writeFileSync(file, bytes);
    const r = await loadRelease('r1', root);
    expect(r.manifestSha256).toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
    expect(r.files.map((f) => [f.app, f.bytes])).toEqual([
      ['main', 10],
      ['geo', 9],
    ]);
  });

  it('refuses a manifest naming outside files or duplicate applications', async () => {
    const root = releaseOnDisk('bad', { main: 'real bytes' });
    const file = path.join(root, 'bad', 'manifest.json');
    const original = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const artifacts of [[{ ...original.artifacts[0], app: '../elsewhere' }], [...original.artifacts, ...original.artifacts]]) {
      fs.writeFileSync(file, JSON.stringify({ ...original, artifacts }));
      await expect(loadRelease('bad', root)).rejects.toThrow('Invalid or duplicate');
    }
  });

  it('refuses a truncated tarball by its size, before hashing', async () => {
    const root = releaseOnDisk('r2', { main: 'main-bytes' });
    fs.writeFileSync(path.join(root, 'r2', 'artifacts', 'main-0.0.1.tar.gz'), 'main-by');
    await expect(loadRelease('r2', root)).rejects.toThrow(/main's tarball is 7 bytes, and the manifest recorded 10/);
  });

  it('refuses a different tarball of the same size by its hash', async () => {
    const root = releaseOnDisk('r3', { main: 'main-bytes' });
    fs.writeFileSync(path.join(root, 'r3', 'artifacts', 'main-0.0.1.tar.gz'), 'MAIN-BYTES');
    await expect(loadRelease('r3', root)).rejects.toThrow(/main's tarball hashes to .*and the manifest recorded/);
  });

  it('refuses an id that would name a directory elsewhere', async () => {
    await expect(loadRelease('../etc', scratch)).rejects.toThrow(/is not a release id/);
    await expect(loadRelease('a/../../b', scratch)).rejects.toThrow(/is not a release id/);
  });

  it('refuses a release that is not there, and says where it looked', async () => {
    await expect(loadRelease('nope', scratch)).rejects.toThrow(/No release 'nope' on this machine/);
  });
});

describe('the directory the definition is read from is the release commit', () => {
  function repo(): { dir: string; git: (...a: string[]) => string } {
    const dir = fs.mkdtempSync(path.join(scratch, 'repo-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'infra/secrets/\n');
    fs.writeFileSync(path.join(dir, 'omnitron.config.ts'), 'export default {};\n');
    git('add', '.');
    git('commit', '-qm', 'one');
    return { dir, git };
  }

  it('is equal on a clean checkout of the commit', async () => {
    const { dir, git } = repo();
    expect(await treeEqualsCommit(dir, git('rev-parse', 'HEAD'))).toEqual({ equal: true });
  });

  it('names an edited file and an untracked one, and not an ignored one', async () => {
    const { dir, git } = repo();
    const head = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, 'omnitron.config.ts'), 'export default { edited: true };\n');
    fs.writeFileSync(path.join(dir, 'new.ts'), '');
    fs.mkdirSync(path.join(dir, 'infra', 'secrets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'infra', 'secrets', 'jwt-secret.dev'), 'machine-local');
    expect(await treeEqualsCommit(dir, head)).toEqual({ equal: false, files: ['omnitron.config.ts', 'new.ts (untracked)'] });
  });

  it('compares with the RELEASE commit, not HEAD: a clean tree that moved on is not the release', async () => {
    const { dir, git } = repo();
    const releaseCommit = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, 'omnitron.config.ts'), 'export default { later: true };\n');
    git('commit', '-qam', 'two');
    expect(await treeEqualsCommit(dir, releaseCommit)).toEqual({ equal: false, files: ['omnitron.config.ts'] });
  });
});

describe('a stack that says so takes nothing else', () => {
  function service(release?: object) {
    const svc: any = Object.assign(Object.create(ProjectService.prototype), { daemonStateStore: { kvGetSync: () => null } });
    Object.assign(svc, {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      audit: { record: vi.fn(async () => {}) },
      registry: { get: () => null, list: () => [] },
      stackStates: new Map(),
      startsInFlight: new Map(),
    infrastructurePolicy: () => null,
      stopsInFlight: new Map(),
      assertStackMutable: vi.fn(),
      markPriorStopSuperseded: vi.fn(),
      rememberStackTargets: vi.fn(),
      loadProjectConfig: vi.fn(async () => ({ apps: [{ name: 'main', script: 'x' }] })),
      resolveStacks: () => ({
        test: { type: 'remote', apps: 'all', nodes: [{ host: '203.0.113.7', port: 9700 }], ...(release ? { release } : {}) },
      }),
      startRemoteStack: vi.fn(async () => ({ nodes: 1, reached: 1, skipped: [] })),
      updateEnabledStacks: vi.fn(),
      toStackInfo: () => ({ name: 'test', type: 'remote', apps: [] }),
      emit: vi.fn(),
    });
    return svc;
  }

  it('refuses an operator start without a release, and says how to make one', async () => {
    const svc = service({ mode: 'required' });
    await expect(svc.startStack('sample', 'test', { source: 'operator' })).rejects.toThrow(
      /sample\/test takes releases only: `omnitron release build sample --for test`, then `omnitron stack start sample test --release <id>`/,
    );
    expect(svc.startRemoteStack).not.toHaveBeenCalled();
  });

  it('deploys the working tree as before when the stack declares nothing — the control', async () => {
    const svc = service();
    await svc.startStack('sample', 'test', { source: 'operator' });
    expect(svc.startRemoteStack).toHaveBeenCalledTimes(1);
  });

  it('refuses a named release that does not exist, before anything moves', async () => {
    const svc = service({ mode: 'required' });
    svc.releaseStore = async () => scratch;
    await expect(svc.startStack('sample', 'test', { source: 'operator', release: 'no-such-release' })).rejects.toThrow(
      /No release 'no-such-release' on this machine/,
    );
    expect(svc.startRemoteStack).not.toHaveBeenCalled();
  });
});

describe('a release is admitted only onto its own commit', () => {
  function setup(gates: ReleaseManifest['gates'] = [{ name: 'build', status: 'passed' }]) {
    const dir = fs.mkdtempSync(path.join(scratch, 'project-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    fs.writeFileSync(path.join(dir, 'omnitron.config.ts'), 'export default {};\n');
    git('add', '.');
    git('commit', '-qm', 'one');
    const commit = git('rev-parse', 'HEAD');

    const id = `sample-${crypto.randomBytes(4).toString('hex')}`;
    const store = path.join(scratch, `store-${id}`);
    fs.mkdirSync(path.join(store, id, 'artifacts'), { recursive: true });
    const body = 'main-tarball';
    fs.writeFileSync(path.join(store, id, 'artifacts', 'main-0.0.1.tar.gz'), body);
    fs.writeFileSync(
      path.join(store, id, 'manifest.json'),
      JSON.stringify(
        manifest({
          id,
          project: { repo: 'gitlab', commit, onRemote: true },
          artifacts: [{ app: 'main', version: '0.0.1', sha256: crypto.createHash('sha256').update(body).digest('hex'), bytes: body.length, launch }],
          gates,
        }),
      ),
    );

    const svc: any = Object.assign(Object.create(ProjectService.prototype), { daemonStateStore: { kvGetSync: () => null } });
    Object.assign(svc, {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      audit: { record: vi.fn(async () => {}) },
      registry: { get: () => ({ name: 'sample', path: dir }), list: () => [] },
      stackStates: new Map(),
      startsInFlight: new Map(),
    infrastructurePolicy: () => null,
      stopsInFlight: new Map(),
      assertStackMutable: vi.fn(),
      markPriorStopSuperseded: vi.fn(),
      rememberStackTargets: vi.fn(),
      loadProjectConfig: vi.fn(async () => ({ apps: [{ name: 'main', script: 'x' }] })),
      resolveStacks: () => ({
        test: { type: 'remote', apps: 'all', nodes: [{ host: '203.0.113.7', port: 9700 }], release: { mode: 'required' } },
      }),
      startRemoteStack: vi.fn(async () => ({ nodes: 1, reached: 1, skipped: [] })),
      updateEnabledStacks: vi.fn(),
      toStackInfo: () => ({ name: 'test', type: 'remote', apps: [{ name: 'main', status: 'online' }] }),
      emit: vi.fn(),
      releaseStore: async () => store,
      // The independently verified owner can differ from the application's frozen SDK.
      deployer: { inspectInstalledBundle: vi.fn(async () => ({ applicationRuntime: {
        root: '/runtime/packages/0', executable: '/runtime/node', commit: 'd'.repeat(40), target,
        execution: { mode: 'resident', protocol: 1, ownerId: 'owner', pid: 42, epoch: 9 },
      } })) },
    });
    return { dir, id, svc, commit };
  }

  it('admits a release onto the directory that is its commit, and records it', async () => {
    const { id, svc, commit } = setup();
    await svc.startStack('sample', 'test', { source: 'operator', release: id });

    expect(svc.startRemoteStack).toHaveBeenCalledTimes(1);
    expect(svc.startRemoteStack.mock.calls[0][4].id).toBe(id);
    // Flat fields: `scrubDetails` replaces a nested object with `[object]`,
    // which is what the first deployed release's row recorded.
    const { scrubDetails } = await import('../../src/services/audit.service.js');
    const details = scrubDetails(svc.audit.record.mock.calls[0][0].details)!;
    expect(details['release']).toBe(id);
    expect(details['releaseProjectCommit']).toBe(commit.slice(0, 8));
    expect(details['releaseOmniCommit']).toBe('b'.repeat(8));
  });

  it('checks without downloading, then shares one fetch between preparation and explicit deployment', async () => {
    const { id, svc } = setup();
    const store = await svc.releaseStore();
    const local = path.join(store, id);
    const staged = path.join(scratch, id);
    fs.renameSync(local, staged);
    svc.incomingReleases = new Map();
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    svc.receiveRelease = vi.fn(async (requested: string, root: string) => {
      expect([requested, root]).toEqual([id, store]);
      entered.resolve();
      await gate.promise;
      fs.renameSync(staged, local);
    });
    expect(await svc.checkRelease('sample', 'test', id)).toMatchObject({ ok: false, state: 'missing' });
    expect(svc.receiveRelease).not.toHaveBeenCalled();
    const preparation = svc.checkRelease('sample', 'test', id, true);
    await entered.promise;
    const deployment = svc.startStack('sample', 'test', { source: 'operator', release: id });
    gate.resolve();
    expect(await preparation).toMatchObject({ ok: true });
    await deployment;
    expect(svc.receiveRelease).toHaveBeenCalledTimes(1);
    expect(svc.startRemoteStack.mock.calls[0][4].id).toBe(id);
    expect(svc.incomingReleases.size).toBe(0);
  });

  it('retains incomplete local work and allows a retry after a store failure', async () => {
    const { id, svc } = setup();
    const root = await svc.releaseStore();
    svc.incomingReleases = new Map();
    svc.receiveRelease = vi.fn(async () => { throw new Error('Store unavailable'); });
    const local = path.join(root, id);
    fs.unlinkSync(path.join(local, 'manifest.json'));
    expect(await svc.checkRelease('sample', 'test', id, true)).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(local, 'artifacts'))).toBe(true);
    expect(svc.receiveRelease).not.toHaveBeenCalled();
    const absent = id + '-another';
    for (let i = 1; i <= 2; i++) {
      expect(await svc.checkRelease('sample', 'test', absent, true)).toMatchObject({ ok: false, because: 'Store unavailable' });
      expect(svc.receiveRelease).toHaveBeenCalledTimes(i);
    }
    expect(svc.startRemoteStack).not.toHaveBeenCalled();
  });

  it('refuses it onto a directory that is not its commit, naming the file', async () => {
    const { dir, id, svc } = setup();
    fs.writeFileSync(path.join(dir, 'omnitron.config.ts'), 'export default { edited: true };\n');

    await expect(svc.startStack('sample', 'test', { source: 'operator', release: id })).rejects.toThrow(
      /of the 1 path\(s\) the stack definition and what it ships are read from, 1 differ from its commit [0-9a-f]{8} \(omnitron\.config\.ts\)/,
    );
    expect(svc.startRemoteStack).not.toHaveBeenCalled();
  });

  // Somebody else's work in progress in the same checkout: no deployment reads
  // it, and it no longer sends the release back (2026-09-24, three freezes).
  it('admits it past work in progress in files the definition does not read', async () => {
    const { dir, id, svc } = setup();
    fs.mkdirSync(path.join(dir, 'apps', 'main', 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'apps', 'main', 'src', 'elsewhere.ts'), 'export const inProgress = true;\n');

    await svc.startStack('sample', 'test', { source: 'operator', release: id }).catch(() => undefined);
    expect(svc.startRemoteStack).toHaveBeenCalled();
  });

  it('refuses a release with a gate that did not pass, before anything moves', async () => {
    const { id, svc } = setup([
      { name: 'build', status: 'passed' },
      { name: 'unit:geo', status: 'failed', detail: 'Tests 1 failed | 55 passed (56)' },
    ]);

    await expect(svc.startStack('sample', 'test', { source: 'operator', release: id })).rejects.toThrow(
      /Refusing release sample-[0-9a-f]+ for sample\/test: the gate 'unit:geo' failed: Tests 1 failed \| 55 passed \(56\)/,
    );
    expect(svc.startRemoteStack).not.toHaveBeenCalled();
  });
});
