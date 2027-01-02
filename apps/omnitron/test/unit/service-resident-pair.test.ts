import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeSelection } from '../../src/daemon/runtime-installation.js';
import type { UserLifecycleIntent, UserLifecycleResult } from '../../src/commands/user-pair-journal.js';

const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64);
const request = { owner: a, guardian: a, backend: b, target: c, revision: 24, hostReview: 'd'.repeat(64) };
const state = vi.hoisted(() => ({
  home: '', nativeScope: 'system', selected: {} as RuntimeSelection, activation: false, lease: false, writerOpens: 0,
  onSelect: '', crash: '', running: false, busy: false, required: 1, reads: [] as string[], starts: [] as string[],
  ownerPid: 0, marker: 0, lifetime: '', snapshots: [] as unknown[], closed: 0, observations: [] as boolean[],
  afterFirst: undefined as (() => Promise<void>) | undefined,
  markerRead: undefined as (() => void) | undefined,
  dispatch: undefined as ((args: readonly string[]) => void) | undefined,
}));
vi.mock('@xec-sh/ops/release', () => ({
  async releaseCommand(cwd: string, command: string, args: readonly string[], options: { signal: AbortSignal }) {
    expect(cwd).toBe(state.home);
    expect(command).toBe('/usr/bin/systemctl');
    expect(args.slice(0, 2)).toEqual(['--user', '--no-ask-password']);
    options.signal.throwIfAborted();
    if (!state.dispatch) throw Error('No native user service fixture');
    state.dispatch(args.slice(2));
    return '';
  },
}));
vi.mock('@xec-sh/ops/utils/file-lock', () => ({
  withKernelFileLock: async (_file: string, action: () => Promise<unknown>) => action(),
}));
vi.mock('@omnitron-dev/common/process-identity', async importOriginal => ({
  ...await importOriginal<typeof import('@omnitron-dev/common/process-identity')>(),
  readProcessLifetime: (pid: number) => pid === state.ownerPid ? { state: 'alive', identity: state.lifetime } : { state: 'dead' },
}));
vi.mock('../../src/daemon/managed-runtime.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/daemon/managed-runtime.js')>(),
  managedJobPid: async () => state.ownerPid,
}));
vi.mock('../../src/daemon/private-control-client.js', () => ({
  privateControlClient: async (socket: string, service: string) => {
    if (service === 'OmnitronSupervisor') {
      expect(socket).toBe(path.join(state.home, '../exec/supervisor.sock'));
      expect(state.lease).toBe(false);
      return { service: { status: async () => JSON.parse(readFileSync(path.join(state.home, '../exec/supervisor-state.json'), 'utf8')) },
        close: async () => {} };
    }
    expect(socket).toBe(path.join(state.home, '../exec/owner.sock'));
    expect(service).toBe('OmnitronExecution');
    return {
      service: { snapshot: async (options: unknown) => {
        expect(options).toEqual({ appLogTails: 'on-demand' });
        state.observations.push(state.lease);
        const snap = state.snapshots.shift();
        if (state.snapshots.length === 1) await state.afterFirst?.();
        return snap;
      } },
      close: async () => { state.closed++; },
    };
  },
}));
vi.mock('../../src/commands/service-resident.js', () => ({
  assertResidentServicesStopped(scope: string) {
    if (scope !== state.nativeScope || !state.lease || state.running) throw Error('services running');
  },
}));
vi.mock('../../src/daemon/pid-manager.js', () => ({ PidManager: class {
  isRunning() { return state.busy; }
  getPid() { state.markerRead?.(); return state.marker || null; }
} }));
vi.mock('../../src/execution/operation-journal.js', () => ({
  assertOperationJournalCompatibility: async (_home: string, dir: string) => {
    if (state.crash === 'journal' && dir.includes(state.selected.current)) throw Error('journal mismatch');
  },
}));
vi.mock('../../src/daemon/runtime-installation.js', () => {
  const runtime = () => path.join(state.home, 'runtime');
  const releasePath = (id: string) => path.join(runtime(), 'releases', id);
  const open = async () => ({
    home: state.home, directory: runtime(), releasePath,
    selection: () => state.selected,
    settledSelection: () => state.selected,
    activation: () => state.activation ? {} : null,
    inspect: async (body: () => Promise<unknown>) => body(),
    exclusive: async (body: () => Promise<unknown>) => {
      if (state.lease) throw Error('busy');
      state.lease = true;
      try { return await body(); } finally { state.lease = false; }
    },
    async artifact(id: string) {
      state.reads.push(id);
      return { directory: path.join(releasePath(id), 'packages/0/dist'), build: { commit: id.slice(0, 40), dirty: false },
        executionRequirements: { stackControl: state.required } };
    },
    async select(id: string, revision: number) {
      if (!state.lease || state.selected.revision !== revision) throw Error('stale CAS');
      if (state.crash === 'before') throw Error('lost before selection');
      state.starts.push(id);
      state.selected = { ...state.selected, previous: state.selected.current, current: id, revision: revision + 1,
        selectedAt: new Date(10_000 * revision).toISOString() };
      if (state.onSelect === id) throw Error('lost after selection');
      return state.selected;
    },
    async writeLauncher() {
      if (!state.lease) throw Error('no lease');
      if (state.crash === 'launcher') throw Error('launcher failure');
    },
    close: async () => {},
  });
  return { RuntimeInstallation: { open: () => { state.writerOpens++; return open(); }, openReadOnly: open } };
});
vi.mock('../../src/daemon/execution-journal.js', async importOriginal => {
  const journal = await importOriginal<typeof import('../../src/daemon/execution-journal.js')>();
  return {
    ...journal,
    async writePrivateFile(file: string, contents: Buffer) {
      await journal.writePrivateFile(file, contents);
      if (state.crash === 'published' && file.endsWith('/supervision.json')) throw Error('lost after rename');
    },
  };
});

let root: string, active: string, source: string;
let command: typeof import('../../src/commands/service-resident-pair.js').residentPairCommand;
let confirmOwner: typeof import('../../src/commands/service-resident-pair.js').confirmUnclaimedOwner;
const platform = process.platform;
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const receipt = () => path.join(state.home, 'runtime/resident-pair.json');

async function ownerFixture(id: string) {
  const directory = path.join(root, 'exec');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const owner = { id: 'owner-1', pid: 4911, startedAt: new Date(0).toISOString() };
  const grant = { ownerId: owner.id, controllerId: 'unclaimed', epoch: 31 };
  const file = path.join(directory, 'controller.json');
  await fs.writeFile(file, JSON.stringify({ protocol: 1, owner, grant }), { mode: 0o600 });
  await fs.writeFile(path.join(directory, 'owner.sock'), 'stub', { mode: 0o600 });
  state.ownerPid = state.marker = owner.pid;
  state.lifetime = 'boot:991';
  const snapshot = { protocol: 1, ownerBuild: { commit: id.slice(0, 40), dirty: false }, revision: 1,
    status: { phase: 'active', pending: null, inFlight: 0, owner, controller: grant },
    apps: [], workers: [], watchedApps: [], watchEnabled: false, devMode: false,
    inventoryDigest: sha(JSON.stringify({ apps: [], workers: [] })) };
  const next = { ...structuredClone(snapshot), revision: 2 };
  state.snapshots = [snapshot, next];
  return { owner, grant, file, next };
}

beforeEach(async () => {
  vi.resetModules();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'pair-'));
  state.home = path.join(root, 'i');
  state.nativeScope = 'system';
  state.selected = { protocol: 1, current: b, previous: a, revision: 24, bootstrap: b, selectedAt: new Date(0).toISOString() };
  state.onSelect = state.crash = '';
  state.activation = state.running = state.busy = false;
  state.ownerPid = state.marker = state.closed = 0;
  state.markerRead = undefined;
  state.dispatch = undefined;
  state.afterFirst = undefined; state.snapshots = []; state.observations = [];
  state.reads = []; state.starts = []; state.required = 1; state.writerOpens = 0;
  vi.stubEnv('OMNITRON_HOME', state.home);
  const runtime = path.join(state.home, 'runtime'), directory = path.join(root, 'exec');
  await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(runtime, 'state.db'), '', { mode: 0o600 });
  await fs.writeFile(path.join(state.home, 'config.json'), JSON.stringify({ role: 'slave', executionHost: { enabled: true, directory } }), { mode: 0o600 });
  for (const id of [a, b, c]) {
    const dist = path.join(runtime, 'releases', id, 'packages/0/dist');
    for (const part of ['daemon', 'cli', 'database/slave-migrations']) await fs.mkdir(path.join(dist, part), { recursive: true });
    await fs.writeFile(path.join(dist, 'package.json'), '{"type":"module"}');
    await fs.writeFile(path.join(dist, 'daemon/managed-entry.js'), '');
    await fs.writeFile(path.join(dist, 'daemon/execution-capabilities.js'), 'export const OWNER_CAPABILITIES = {stackControl:1};');
    await fs.writeFile(path.join(dist, 'cli/installed.js'), '');
    await fs.writeFile(path.join(dist, 'database/slave-migrations/index.js'), '');
  }
  const { LAUNCHD_LABEL, SYSTEMD_UNIT, OWNER_LAUNCHD_LABEL, OWNER_SYSTEMD_UNIT } = await import('../../src/commands/service-units.js');
  active = path.join(runtime, 'supervision.json');
  source = JSON.stringify({ protocol: 1, instanceHome: state.home, scope: 'system', directory,
    cwd: path.join(runtime, 'releases', a, 'packages/0'),
    owner: { label: OWNER_LAUNCHD_LABEL, unit: OWNER_SYSTEMD_UNIT, artifact: a },
    backend: { label: LAUNCHD_LABEL, unit: SYSTEMD_UNIT, artifact: a },
    environment: { OMNITRON_HOME: state.home, CUSTOM: 'fixture-private-variable' },
  }, null, 2) + '\n';
  await fs.writeFile(active, source, { mode: 0o600 });
  ({ residentPairCommand: command, confirmUnclaimedOwner: confirmOwner } = await import('../../src/commands/service-resident-pair.js'));
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe.skipIf(!process.getuid?.())('supervision of a system pair created by the initial installer', () => {
  const input = { ...request, backend: a };
  const original = () => path.join(state.home, 'runtime/initial-supervision.original');
  const intent = () => path.join(state.home, 'runtime/initial-supervision.json');
  const stamp = async (file: string) => {
    const s = await fs.lstat(file, { bigint: true });
    return [s.dev, s.ino, s.birthtimeNs].map(String);
  };
  const inspect = async () => (await import('../../src/daemon/initial-docker.js')).initialPairSource(state.home, process.getuid!());
  beforeEach(async () => {
    const directory = path.join(state.home, 'execution');
    await fs.mkdir(directory, { mode: 0o700 });
    await fs.writeFile(path.join(state.home, 'config.json'), JSON.stringify({ role: 'slave', executionHost: { enabled: true, directory } }));
    source = JSON.stringify({ ...JSON.parse(source), directory });
    await fs.writeFile(active, source);
    state.selected = { ...state.selected, current: a, previous: null, bootstrap: a };
    const first = { protocol: 1, review: sha('initial'), file: await stamp(active) };
    await fs.writeFile(path.join(state.home, 'runtime/initial-slave.json'), JSON.stringify(first), { mode: 0o600 });
    await fs.writeFile(intent(), JSON.stringify({ ...first, execution: await stamp(directory) }), { mode: 0o600 });
  });

  it('confirms an exact successor and returns the first private inode to the old runtime', async () => {
    const first = await stamp(active), before = await fs.readFile(intent());
    const { review } = await command('review', input);
    expect(await inspect()).toMatchObject({ first: true, source: first });
    await command('apply', input, review);
    expect(await stamp(original())).toEqual(first);
    expect(await inspect()).toMatchObject({ first: false, source: await stamp(active) });
    await command('verify', input, review);
    await command('restore', input, review);
    expect(await stamp(active)).toEqual(first);
    expect((await fs.stat(active)).nlink).toBe(1);
    expect(await fs.readFile(active, 'utf8')).toBe(source);
    expect(await fs.readFile(intent())).toEqual(before);
    await command('verify-restore', input, review);
  });

  it('keeps the first witness through another release and its return', async () => {
    const first = await stamp(active);
    await command('apply', input, (await command('review', input)).review);
    const next = { owner: c, guardian: c, backend: c, target: b, revision: 25, hostReview: sha('next') };
    const { review } = await command('review', next);
    await command('apply', next, review);
    expect(await inspect()).toMatchObject({ first: false, source: await stamp(active) });
    await command('restore', next, review);
    expect(await inspect()).toMatchObject({ first: false, source: await stamp(active) });
    expect(await stamp(original())).toEqual(first);
  });

  it('restores a stopped publication interrupted before the atomic rename without accepting any extra link', async () => {
    const first = await stamp(active);
    const { review, from } = await command('review', input);
    await command('apply', input, review);
    const applied = JSON.parse(await fs.readFile(receipt(), 'utf8'));
    await fs.writeFile(receipt(), JSON.stringify({ ...applied, phase: 'publishing', record: from.record, published: undefined }));
    await fs.rename(original(), active);
    await fs.link(active, original());
    state.running = true;
    await expect(command('restore', input, review)).rejects.toThrow(/running/);
    expect((await fs.stat(active)).nlink).toBe(2);
    state.running = false;
    await command('restore', input, review);
    expect(await stamp(active)).toEqual(first);
    expect((await fs.stat(active)).nlink).toBe(1);
  });

  it('keeps publication and return verifiable after a prior backend handoff', async () => {
    const handoff = { ...request, backend: c, previousBackend: b };
    state.selected = { ...state.selected, current: c, previous: b, bootstrap: c };
    const { review } = await command('review', handoff);
    await command('apply', handoff, review);
    await command('verify', handoff, review);
    await command('restore', handoff, review);
    await command('verify-restore', handoff, review);
  });

  it.each(['active', 'anchor', 'intent', 'receipt'])('refuses an unconfirmed %s even after identical file replacement', async fault => {
    const { review } = await command('review', input);
    await command('apply', input, review);
    if (fault === 'intent') await fs.appendFile(intent(), ' ');
    else if (fault === 'receipt') await fs.unlink(receipt());
    else {
      const file = fault === 'active' ? active : original();
      await fs.rename(file, file + '.moved');
      await fs.copyFile(file + '.moved', file);
    }
    await expect(inspect()).rejects.toThrow();
    await expect(command('verify', input, review)).rejects.toThrow();
  });
});

describe.skipIf(!process.getuid?.())('dedicated instance pair with an independently selected backend', () => {
  it('requires the reviewed host digest and keeps an interrupted predecessor available only for return', async () => {
    for (const hostReview of ['', '0', 'x'.repeat(64)])
      await expect(command('review', { ...request, hostReview })).rejects.toThrow(/matching review/);
    const { review, from } = await command('review', request);
    await fs.copyFile(active, path.join(state.home, 'runtime', 'resident-pair-' + review + '.original'));
    await expect(command('review', request)).rejects.toThrow(/consumed/);
    const start = vi.fn(async () => (await ownerFixture(a)).owner.pid);
    await expect(command('apply', request, review, start)).rejects.toThrow(/consumed/);
    expect(start).not.toHaveBeenCalled();
    expect((await command('restore', request, review, start)).active).toEqual(from);
    expect(start).toHaveBeenCalledOnce();
  });

  it('separates consecutive reviewed transitions after a return at the same selection revision', async () => {
    const first = { ...request, backend: c, previousBackend: b };
    const second = { ...first, hostReview: sha('new reviewed host generations') };
    state.selected = { ...state.selected, previous: b, current: c, bootstrap: c };
    const initial = structuredClone(state.selected);
    const start = vi.fn(async (id: string) => (await ownerFixture(id)).owner.pid);
    const run = async (input: typeof first) => {
      const { review, from, to } = await command('review', input);
      expect((await command('review', input)).review).toBe(review);
      expect((await command('apply', input, review, () => start(c))).active).toEqual(to);
      expect((await command('restore', input, review, () => start(a))).active).toEqual(from);
      expect((await command('verify-restore', input, review)).active).toEqual(from);
      expect(state.selected).toEqual(initial);
      return review;
    };
    const previous = await run(first);
    const current = await run(second);
    expect(current).not.toBe(previous);
    const before = await fs.readFile(receipt());
    for (const input of [first, second]) {
      await expect(command('review', input)).rejects.toThrow(/consumed/);
      for (const action of ['apply', 'restore']) for (const token of [previous, current])
        await expect(command(action, input, token, () => start(c))).rejects.toThrow();
    }
    expect(await fs.readFile(receipt())).toEqual(before);
    expect(start.mock.calls).toEqual([[c], [a], [c], [a]]);
    expect(state.selected).toEqual(initial);
    expect(state.starts).toEqual([]);
  });

  it('requires the selected handoff, original predecessor and launcher for a fixed backend', async () => {
    const input = { ...request, backend: c, previousBackend: b };
    state.selected = { ...state.selected, previous: b, current: c, bootstrap: c };
    const initial = { ...state.selected };
    for (const delta of [{ previous: a }, { previous: null }, { bootstrap: b }]) {
      state.selected = { ...initial, ...delta };
      await expect(command('review', input)).rejects.toThrow(/previous or bootstrap/);
    }
    state.selected = initial;
    const before = await command('review', input);
    expect((await command('apply', input, before.review)).active).toEqual(before.to);
    expect(state.selected).toEqual(initial);
    expect((await command('restore', input, before.review)).active).toEqual(before.from);
    expect(state.selected).toEqual(initial);
  });

  it.each(['apply', 'restore', 'restore-before-apply'])('fences owner dispatch and both private confirmations for %s', async action => {
    const before = await command('review', request);
    if (action === 'restore') await command('apply', request, before.review);
    const expected = action === 'apply' ? before.to : before.from;
    const start = vi.fn(async () => {
      expect(state.lease).toBe(true);
      expect(state.selected.current).toBe(expected.backend);
      expect(sha(await fs.readFile(active, 'utf8'))).toBe(expected.record);
      return (await ownerFixture(expected.owner)).owner.pid;
    });
    const result = await command(action === 'apply' ? 'apply' : 'restore', request, before.review, start);
    expect(result.active).toEqual(expected);
    expect(state.observations).toEqual([true, true]);
    expect(state.closed).toBe(1);
    expect(state.lease).toBe(false);
    if (action !== 'restore-before-apply') {
      await expect(command(action, request, before.review, start)).rejects.toThrow('another owner start');
    } else {
      await expect(fs.stat(receipt())).rejects.toMatchObject({ code: 'ENOENT' });
      expect(state.starts).toEqual([]);
    }
    expect(start).toHaveBeenCalledOnce();
  });

  it('never dispatches from verification or an unconfirmed selection, nor retries a lost reply', async () => {
    const { review } = await command('review', request);
    const start = vi.fn(async (): Promise<number> => { throw Error('lost owner reply'); });
    for (const action of ['review', 'verify', 'verify-restore'])
      await expect(command(action, request, action === 'review' ? undefined : review, start)).rejects.toThrow();
    state.running = true;
    await expect(command('restore', request, review, start)).rejects.toThrow('services running');
    expect(start).not.toHaveBeenCalled();
    state.running = false;
    await expect(command('apply', request, review, start)).rejects.toThrow('lost owner reply');
    await expect(command('apply', request, review, start)).rejects.toThrow('another owner start');
    expect(start).toHaveBeenCalledOnce();
    expect(state.lease).toBe(false);
  });

  it('rechecks the original registry binding after successful owner observations', async () => {
    const { review } = await command('review', request);
    state.afterFirst = async () => { state.selected = { ...state.selected, revision: 28 }; };
    await expect(command('apply', request, review, async () => (await ownerFixture(c)).owner.pid)).rejects.toThrow('selection');
    expect(state.observations).toEqual([true, true]);
    expect(state.lease).toBe(false);
  });

  it('waits for a delayed private socket with the same lease and no second start', async () => {
    const { review } = await command('review', request);
    const seen: boolean[] = [];
    const start = vi.fn(async () => {
      const { owner } = await ownerFixture(c);
      const socket = path.join(root, 'exec/owner.sock');
      await fs.unlink(socket);
      state.markerRead = () => {
        seen.push(state.lease);
        if (seen.length === 1) queueMicrotask(() => writeFileSync(socket, 'late'));
      };
      return owner.pid;
    });
    await command('apply', request, review, start);
    expect(start).toHaveBeenCalledOnce();
    expect(seen.length).toBeGreaterThanOrEqual(4);
    expect(seen.every(Boolean)).toBe(true);
    expect(state.observations).toEqual([true, true]);
    expect(state.lease).toBe(false);
  });

  it('can inspect an owner independently before reversing a partial service start', async () => {
    const { owner } = await ownerFixture(a);
    expect(await confirmOwner(owner.pid, a.slice(0, 40))).toEqual({ ownerId: owner.id, ownerLifetime: state.lifetime });
    expect(state.observations).toEqual([false, false]);
    expect(state.writerOpens).toBe(0);
  });

  it.each(['lifetime', 'marker', 'journal', 'applications', 'workers', 'watch', 'grant', 'pending', 'build', 'digest', 'revision'])(
    'rejects a changed or nonempty startup observation (%s)', async fault => {
      const { owner, grant, file, next } = await ownerFixture(a);
      if (fault === 'lifetime') state.afterFirst = async () => { state.lifetime = 'different'; };
      if (fault === 'marker') state.afterFirst = async () => { state.marker++; };
      if (fault === 'journal') state.afterFirst = () => fs.writeFile(file,
        JSON.stringify({ protocol: 1, owner, grant: { ...grant, epoch: grant.epoch + 1 } }));
      if (fault === 'applications') Object.assign(next, { apps: [{}] });
      if (fault === 'workers') Object.assign(next, { workers: [{}] });
      if (fault === 'watch') Object.assign(next, { watchedApps: [{}] });
      if (fault === 'grant') next.status.controller.controllerId = 'other';
      if (fault === 'pending') next.status.inFlight = 1;
      if (fault === 'build') next.ownerBuild.dirty = true;
      if (fault === 'digest') next.inventoryDigest = a;
      if (fault === 'revision') next.revision = 1;
      await expect(confirmOwner(owner.pid, a.slice(0, 40))).rejects.toThrow();
      expect(state.closed).toBe(1);
    });
  it('proves an untouched source after a stop without opening a writer or claiming that apply succeeded', async () => {
    const before = await command('review', request);
    expect(await command('verify-restore', request, before.review)).toEqual(before);
    expect(await command('restore', request, before.review)).toEqual(before);
    await expect(command('verify', request, before.review)).rejects.toThrow();
    state.selected = { ...state.selected, previous: c };
    await expect(command('restore', request, before.review)).rejects.toThrow('review');
    await expect(fs.stat(receipt())).rejects.toMatchObject({ code: 'ENOENT' });
    expect(state.writerOpens).toBe(0);
  });
  it.each([b, c])('reviews, commits and restores exact record bytes with target %s', async target => {
    const input = { ...request, target };
    state.running = true;
    const before = await command('review', input);
    expect(await command('review', input)).toEqual(before);
    expect(before.active).toEqual({ owner: a, guardian: a, backend: b, record: sha(source) });
    expect(JSON.stringify(before)).not.toContain('fixture-private-variable');
    await expect(fs.stat(receipt())).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(command('apply', input, before.review)).rejects.toThrow('services running');
    state.running = false;
    const after = await command('apply', input, before.review);
    expect(after.active).toEqual(before.to);
    expect(after.selectionRevision).toBe(target === b ? 24 : 25);
    expect(after.to.record).toBe(sha(await fs.readFile(active, 'utf8')));
    expect(JSON.parse(await fs.readFile(active, 'utf8')).environment.CUSTOM).toBe('fixture-private-variable');
    state.running = true;
    expect(await command('verify', input, before.review)).toEqual(after);
    await expect(command('verify-restore', input, before.review)).rejects.toThrow();
    state.running = false;
    const back = await command('restore', input, before.review);
    expect(back.active).toEqual(before.from);
    expect(back.selectionRevision).toBe(target === b ? 24 : 26);
    expect(await command('restore', input, before.review)).toEqual(back);
    state.running = true;
    expect(await command('verify-restore', input, before.review)).toEqual(back);
    await expect(command('apply', input, before.review)).rejects.toThrow();
    await expect(command('verify', input, before.review)).rejects.toThrow();
    expect(await fs.readFile(active, 'utf8')).toBe(source);
    expect(state.selected.current).toBe(b);
    expect(state.starts).toEqual(target === b ? [] : [c, b]);
    expect(new Set(state.reads)).toEqual(new Set([a, b, target]));
  });
  it.each(['before', 'after', 'launcher', 'published'])('unwinds a lost apply at %s without repeating selection', async fault => {
    const { review } = await command('review', request);
    state.crash = fault;
    if (fault === 'after') state.onSelect = c;
    await expect(command('apply', request, review)).rejects.toThrow(/lost|launcher/);
    await expect(command('verify', request, review)).rejects.toThrow();
    await expect(command('apply', request, review)).rejects.toThrow();
    state.crash = state.onSelect = '';
    expect((await command('restore', request, review)).active.backend).toBe(b);
    expect(await fs.readFile(active, 'utf8')).toBe(source);
    expect(state.starts).toEqual(fault === 'before' ? [] : [c, b]);
  });
  it.each(['after', 'published'])('resumes a lost return at %s only from the exact image', async fault => {
    const { review } = await command('review', request);
    await command('apply', request, review);
    state.crash = fault;
    if (fault === 'after') state.onSelect = b;
    await expect(command('restore', request, review)).rejects.toThrow('lost');
    state.crash = state.onSelect = '';
    expect((await command('restore', request, review)).selectionRevision).toBe(26);
    expect(state.starts).toEqual([c, b]);
    expect(await fs.readFile(active, 'utf8')).toBe(source);
  });
  it('rejects a changed registration, pending activation, live PID, swapped registry or altered environment', async () => {
    const { review } = await command('review', request);
    await expect(command('apply', { ...request, owner: b }, review)).rejects.toThrow();
    await expect(command('apply', { ...request, backend: a }, review)).rejects.toThrow();
    state.activation = true;
    await expect(command('apply', request, review)).rejects.toThrow();
    state.activation = false;
    state.busy = true;
    await expect(command('apply', request, review)).rejects.toThrow();
    state.busy = false;
    await fs.writeFile(active, source.replace('fixture-private-variable', 'changed'));
    await expect(command('apply', request, review)).rejects.toThrow('review');
    await fs.writeFile(active, source);
    await fs.rename(path.join(state.home, 'runtime/state.db'), path.join(root, 'old.db'));
    await fs.writeFile(path.join(state.home, 'runtime/state.db'), '', { mode: 0o600 });
    await expect(command('apply', request, review)).rejects.toThrow('review');
    expect(state.starts).toEqual([]);
  });
  it('requires both owner capability declarations, committed journal support and reversible migrations', async () => {
    state.required = 2;
    await expect(command('review', request)).rejects.toThrow('capabilities');
    state.required = 1;
    state.crash = 'journal';
    await expect(command('review', request)).rejects.toThrow('journal mismatch');
    state.crash = '';
    await fs.writeFile(path.join(state.home, 'runtime/releases', c, 'packages/0/dist/database/slave-migrations/new.js'), 'changed');
    await expect(command('review', request)).rejects.toThrow('migrations');
    expect(state.starts).toEqual([]);
  });
  it('rejects even a matching current hash after a second switch or changed bootstrap', async () => {
    const { review } = await command('review', request);
    await command('apply', request, review);
    const chosen = state.selected;
    for (const delta of [{ revision: 27 }, { bootstrap: c }, { previous: a }, { selectedAt: new Date().toISOString() }]) {
      state.selected = { ...chosen, ...delta };
      await expect(command('verify', request, review)).rejects.toThrow();
      await expect(command('restore', request, review)).rejects.toThrow();
    }
    expect(state.starts).toEqual([c]);
  });
  it('refuses changed retained bytes and an unowned successor after a lost selection', async () => {
    const { review } = await command('review', request);
    state.onSelect = c;
    await expect(command('apply', request, review)).rejects.toThrow('lost');
    const chosen = state.selected;
    state.selected = { ...chosen, revision: 27 };
    await expect(command('restore', request, review)).rejects.toThrow();
    state.selected = chosen;
    await fs.writeFile(path.join(state.home, 'runtime/resident-pair-' + review + '.original'), source + ' ');
    await expect(command('restore', request, review)).rejects.toThrow();
    expect(state.starts).toEqual([c]);
  });
});

describe.skipIf(!process.getuid?.())('reviewed Linux user pair after a backend handoff', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  async function fixture() {
    const { residentUserPairCommand } = await import('../../src/commands/service-resident-pair.js');
    const { renderSystemdUnit, unitPathFor } = await import('../../src/commands/service-units.js');
    const home = await fs.realpath(root), account = os.userInfo();
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...account, homedir: home });
    state.nativeScope = 'user';
    source = source.replace('"system"', '"user"');
    await fs.writeFile(active, source);
    const paths = { owner: unitPathFor('linux', 'user', home, true), backend: unitPathFor('linux', 'user', home) };
    await fs.mkdir(path.dirname(paths.owner), { recursive: true, mode: 0o700 });
    const bytes = (role: 'owner' | 'backend', hash: string) => {
      const release = path.join(state.home, 'runtime/releases', hash), workdir = path.join(release, 'packages/0');
      return renderSystemdUnit({ scope: 'user', execPath: path.join(release, 'node'), workdir,
        entryPath: path.join(workdir, 'dist/daemon/managed-entry.js'), path: '/usr/bin:/bin',
        environment: { OMNITRON_HOME: state.home }, stderrLog: '', nodeArgs: [], args: [role],
        ...(role === 'owner' && { restart: false, forceKill: false }) });
    };
    for (const role of ['owner', 'backend'] as const) await fs.writeFile(paths[role], bytes(role, a), { mode: 0o600 });
    const input = { ...request, target: b };
    const initial = structuredClone(state.selected);
    const evidence = { manager: sha('manager'), claim: true, drift: false, interrupt: '' };
    const abort = new AbortController();
    const run = (action: string, review?: string, id = sha(action)) => residentUserPairCommand({
      signal: abort.signal,
      inspect() {
        const owner = readFileSync(paths.owner, 'utf8'), guardian = readFileSync(paths.backend, 'utf8');
        const phase = (owner.includes(b) ? 'B' : 'A') + (guardian.includes(b) ? 'B' : 'A');
        if (evidence.interrupt === phase) {
          evidence.interrupt = '';
          throw Error('lost after unit rename');
        }
        return { hostReview: input.hostReview, manager: evidence.manager, ownerUnitSha256: sha(owner),
          guardianUnitSha256: evidence.drift ? sha('foreign') : sha(guardian),
          ...(review && evidence.claim && (action === 'apply' || action === 'restore') ?
            { stopped: { action, review, commandId: id } } : {}) };
      },
    }, action, input, review);
    function expectPair(id: string) {
      expect(state.selected).toEqual(initial);
      expect(state.starts).toEqual([]);
      for (const role of ['owner', 'backend'] as const) expect(readFileSync(paths[role], 'utf8')).toBe(bytes(role, id));
      if (id === a) expect(readFileSync(active, 'utf8')).toBe(source);
    }
    return { input, initial, paths, run, expectPair, evidence, abort, bytes };
  }

  async function receiver() {
    const f = await fixture();
    const { userManager } = await import('./user-pair-receiver.fixture.js');
    const host = await userManager(state.home, f.paths, b, state.snapshots);
    const { prepareUserPairReceiver } = await import('../../src/commands/user-pair-receiver.js');
    let current = host.start(831);
    const scope = { hostReview: f.input.hostReview, ...current };
    type Intent = ReturnType<import('../../src/commands/user-pair-receiver.js').UserPairLease['current']>;
    let intent: Intent = { ...scope, action: 'review' };
    const lease = { signal: f.abort.signal, current: () => intent };
    const open = () => prepareUserPairReceiver(lease, f.input);
    const inspected = await open();
    expect(inspected.publish).toBeUndefined();
    const { review } = inspected.result;
    const select = (action: 'apply' | 'restore' | 'verify' | 'verify-restore', command: string = action) => {
      intent = { ...scope, ...current, action, review, commandId: sha(command) };
    };
    select('apply');
    return { ...f, ...host, open, select, review, scope, restart(pid: number) { current = host.start(pid); } };
  }

  async function lifecycle() {
    const f = await receiver();
    const { prepareUserPairLifecycle, readUserPairLifecycle } = await import('../../src/commands/user-pair-lifecycle.js');
    const { SYSTEMD_UNIT, OWNER_SYSTEMD_UNIT } = await import('../../src/commands/service-units.js');
    const updates = path.join(state.home, 'runtime/local-updates');
    const file = path.join(state.home, 'runtime/resident-user-lifecycle.json');
    const last = () => JSON.parse(readFileSync(file, 'utf8'));
    const write = (name: string, data: unknown) => writeFileSync(path.join(updates, name + '.json'), JSON.stringify(data), { mode: 0o600 });
    await fs.mkdir(updates, { mode: 0o700 });
    const scope = { project: 'fixture', stack: 'local' };
    const stack = { ...scope, path: root };
    const digest = sha('inventory'), startReview = sha('start');
    const applications = (pid: number) => Array.from({ length: 6 }, (_, i) => pid + i + 3);
    function serving(pid: number) {
      Object.assign(state.snapshots.at(-1)!, { inventoryDigest: digest, apps: applications(pid).map(worker => ({
        info: { name: 'app-' + worker, status: 'online', pid: worker }, pools: [], children: null,
      })) });
    }
    serving(f.scope.ownerPid);
    const retained = { protocol: 1, projects: [], registryDigest: sha('registry'), ownerId: f.scope.ownerId, inventoryDigest: digest,
      stacks: [{ ...stack, review: { digest: startReview, infrastructure: 'preserve' } }] };
    const configuration = { sha256: sha(JSON.stringify(retained)), basis: 'retained-next-start' };
    const configurationName = 'configuration-' + configuration.sha256;
    write(configurationName, retained);
    function identity(gen: UserLifecycleResult['generation'], owner: string) {
      return { ...gen, scope: 'user', owner, guardian: owner, backend: b, ownerCommit: owner.slice(0, 40), backendCommit: b.slice(0, 40),
        ownerLifetime: f.boot + ':' + gen.ownerPid, revision: f.input.revision, processInventory: { epoch: gen.epoch, digest },
        retiredPids: [gen.guardianPid, gen.backendPid, ...applications(gen.ownerPid)] };
    }
    const plan = { protocol: 1, instance: state.home, stackAdmissionProtocol: 1, configuration,
      systemPair: { userStops: [{ stack: 'fixture/local', digest: sha('stop'), revision: 1, definitionSha256: sha('definition') }],
        restartSha256: configuration.sha256, hostReview: f.scope.hostReview, residentReview: f.review },
      target: { artifact: b, commit: b.slice(0, 40) }, before: { ...identity(f.scope, a), console: null, consoleCommit: null },
      infrastructure: { runtimeRestartProtocol: 1, coldStackAdmissionProtocol: 1, database: null },
      stacks: [{ ...stack, runtimeScope: scope, enabled: true, startReview, infrastructureMode: 'preserve',
        selection: { kind: 'release', id: 'fixture' }, savedSelection: { kind: 'release', id: 'fixture' } }],
      backupOperations: [], watches: [], excluded: [] };
    const coldReview = sha(JSON.stringify(plan));
    const approved = { ...f.scope, review: f.review, coldReview };
    const first = { ...approved, action: 'apply' as const, commandId: sha('apply') };
    let intent: UserLifecycleIntent = first;
    const checked: string[] = [];
    const lease = { signal: f.abort.signal, current: (fresh = false) => {
      if (fresh) {
        const stage = last().stage;
        checked.push(stage);
        if (stage === script.revoked) throw Error('Maintenance no longer held');
      }
      return intent;
    } };
    function phase(start: boolean) {
      const restore = intent.action === 'restore';
      write('current', { protocol: 1, plan, digest: coldReview, updatedAt: new Date(0).toISOString(),
        phase: restore ? start ? 'restoring' : 'stopping-candidate' : start ? 'starting' : 'stopping',
        ...(restore && { rollbackOwner: identity(intent, b), ...(start && { restoreAttempted: true }) }) });
    }
    const issued: string[] = [];
    const script = { lose: '', changed: '', revoked: '', after: (_stage: string) => {} };
    state.dispatch = args => {
      const stage = last().stage;
      const expected: Record<string, string[]> = {
        'stop-guardian': ['stop', SYSTEMD_UNIT], 'stop-owner': ['stop', OWNER_SYSTEMD_UNIT],
        'start-guardian': ['start', SYSTEMD_UNIT], 'start-owner': ['start', OWNER_SYSTEMD_UNIT],
      };
      expect(args).toEqual(stage === 'reload' ? ['daemon-reload'] : ['--job-mode=fail', ...expected[stage]!]);
      expect(state.lease).toBe(!stage.startsWith('stop'));
      issued.push(stage);
      const pid = intent.ownerPid + 10;
      if (stage === 'stop-guardian') f.stopGuardian();
      if (stage === 'stop-owner') f.stop();
      if (stage === 'reload') f.reload();
      if (stage === 'start-owner') {
        state.ownerPid = state.marker = pid;
        f.startOwner(pid, intent.epoch + 1);
      }
      if (stage === 'start-guardian') {
        const gen = f.start(pid, intent.epoch + 2);
        serving(pid);
        const commit = (intent.action === 'apply' ? b : a).slice(0, 40);
        f.write('supervisor-state.json', { ...gen, pid: gen.guardianPid, state: 'ready', operationPending: false, build: { commit, dirty: false } });
      }
      script.after(stage);
      if (stage === script.lose) throw Error('lost response');
      if (stage === script.changed) intent = { ...intent, commandId: sha('different') };
    };
    phase(false);
    const prepare = () => prepareUserPairLifecycle(lease, f.input);
    const run = async () => {
      const step = await prepare();
      await step.stop();
      await step.assertStopped();
      phase(true);
      return step.start();
    };
    return { ...f, file, issued, checked, script, run, prepare, last, phase, read: () => readUserPairLifecycle(lease, f.input),
      replaceConfiguration: () => write(configurationName, { ...retained, ownerId: 'foreign' }),
      inverse(previous: UserLifecycleResult, applyCommandId = first.commandId) {
        intent = { ...approved, ...previous.generation, action: 'restore', commandId: sha('restore'), applyCommandId };
        phase(false);
      } };
  }

  const sequence = ['stop-guardian', 'stop-owner', 'reload', 'start-owner', 'start-guardian'];

  it('requires the complete same owner inventory and six registered worker PIDs before signalling either unit', async () => {
    const f = await lifecycle();
    const snapshot = state.snapshots[0] as { apps: Array<{ info: { pid: number } }> };
    snapshot.apps[2]!.info.pid++;
    await expect(f.run()).rejects.toThrow(/processes changed/);
    expect(f.issued).toEqual([]);
  });

  it('runs the two native directions under their cold phases and reads the live result without issuing a command', async () => {
    const f = await lifecycle();
    const journal = await import('../../src/daemon/execution-journal.js');
    const read = journal.readPrivateRecord;
    let recovering = true;
    vi.spyOn(journal, 'readPrivateRecord').mockImplementation(async file => {
      if (recovering && file.endsWith('/supervisor-state.json')) {
        recovering = false;
        return { state: 'recovering', pid: 842, ownerPid: 841, backendPid: null, reason: 'Checking resident ownership' };
      }
      return read(file);
    });
    const applied = await f.run();
    expect(recovering).toBe(false);
    f.expectPair(b);
    expect(applied.generation).toMatchObject({ ownerPid: 841, guardianPid: 842, backendPid: 843, epoch: 3 });
    expect(await f.read()).toEqual(applied);
    expect(f.issued).toEqual(sequence);
    expect(f.checked).toEqual(['stop-guardian', 'stop-owner', 'publish', 'reload', 'start-owner', 'start-guardian']);
    f.inverse(applied);
    const restored = await f.run();
    f.expectPair(a);
    expect(restored.generation).toMatchObject({ ownerPid: 851, guardianPid: 852, backendPid: 853, epoch: 5 });
    expect(await f.read()).toEqual(restored);
    f.scenario.manager++;
    await expect(f.read()).rejects.toThrow();
    expect(f.issued).toEqual([...sequence, ...sequence]);
    expect(readFileSync(f.file, 'utf8')).not.toContain('fixture-private-variable');
  });

  it('stops before the next effect when an independent maintenance observation fails', async () => {
    const f = await lifecycle();
    f.script.revoked = 'publish';
    await expect(f.run()).rejects.toMatchObject({ cause: { message: 'Maintenance no longer held' } });
    expect(f.issued).toEqual(sequence.slice(0, 2));
    f.expectPair(a);
  });

  it.each(sequence)('does not repeat the native command after a lost %s response', async stage => {
    const f = await lifecycle();
    f.script.lose = stage;
    const step = await f.prepare();
    await expect((async () => { await step.stop(); f.phase(true); await step.start(); })())
      .rejects.toMatchObject({ code: 'RUNTIME_OBSERVATION_UNCONFIRMED', cause: { message: 'lost response' } });
    await expect(step.stop()).rejects.toThrow();
    await expect(step.start()).rejects.toThrow();
    await expect(f.read()).rejects.toThrow();
    expect(f.issued).toEqual(sequence.slice(0, sequence.indexOf(stage) + 1));
    expect(f.last().stage).toBe(stage);
    expect(state.selected).toEqual(f.initial);
  });

  it('requires the precise command predecessor on return', async () => {
    const f = await lifecycle();
    const applied = await f.run();
    f.inverse(applied, sha('other'));
    await expect(f.run()).rejects.toThrow(/exact/);
    expect(f.issued).toEqual(sequence);
    f.expectPair(b);
  });

  it.each(['wrong phase', 'lost lease', 'changed command', 'occupied', 'configuration', 'receipt', 'selection', 'bad grant', 'guardian'])(
    'rejects %s without issuing a subsequent native command', async fault => {
      const f = await lifecycle();
      if (fault === 'wrong phase') f.phase(true);
      if (fault === 'changed command') f.script.changed = 'stop-guardian';
      f.script.after = stage => {
        if (stage === 'stop-guardian') {
          if (fault === 'lost lease') f.abort.abort();
          if (fault === 'occupied') f.scenario.foreign = true;
          if (fault === 'configuration') f.replaceConfiguration();
          if (fault === 'receipt') writeFileSync(f.file, '{}');
        }
        if (stage === 'reload' && fault === 'selection') state.selected.revision++;
        if (stage === 'start-owner' && fault === 'bad grant') f.write('controller.json', {});
        if (stage === 'start-guardian' && fault === 'guardian') f.write('supervisor-state.json', { pid: 842, state: 'blocked' });
      };
      if (fault === 'wrong phase') await expect(f.run()).rejects.toThrow(/active release retirement phase/);
      else await expect(f.run()).rejects.toMatchObject({ code: 'RUNTIME_OBSERVATION_UNCONFIRMED' });
      await expect(f.read()).rejects.toThrow();
      const index = fault === 'wrong phase' ? 0 : fault === 'selection' ? 3 : fault === 'bad grant' ? 4 : fault === 'guardian' ? 5 : 1;
      expect(f.issued).toEqual(sequence.slice(0, index));
    });

  it.each([true, false])('derives the native stop fence for both directions, reload on observation %s', async reload => {
    const f = await receiver();
    f.scenario.reloadOnRead = reload;
    for (const [action, verify, artifact, pid] of [['apply', 'verify', b, 841], ['restore', 'verify-restore', a, 851]] as const) {
      f.select(action);
      const step = await f.open();
      step.beforeStop!();
      f.stop();
      const published = await step.publish!();
      expect(published.commandId).toBe(sha(action));
      expect(f.scenario.fenced).toBe(false);
      await expect(step.publish!()).rejects.toThrow(/consumed/);
      f.expectPair(artifact);
      f.restart(pid);
      f.select(verify, action);
      expect((await f.open()).result).toEqual(published);
    }
  });

  it.each(['before stop', 'dirty', 'owner socket', 'queued restart', 'grant', 'manager', 'lease', 'active PID',
    'occupied group', 'command', 'unit restarting'])('refuses a false stop proof after %s', async failure => {
    const f = await receiver();
    const step = await f.open();
    if (failure !== 'before stop') f.stop();
    if (failure === 'dirty') f.owner(false);
    if (failure === 'owner socket') f.scenario.socket = true;
    if (failure === 'queued restart') f.scenario.job = '/pending';
    if (failure === 'grant') f.write('controller.json', { grant: { epoch: 34 } });
    if (failure === 'manager') f.scenario.manager++;
    if (failure === 'lease') f.abort.abort();
    if (failure === 'active PID') f.scenario.activePid = f.scenario.backendPid;
    if (failure === 'occupied group') f.scenario.foreign = true;
    if (failure === 'command') f.select('apply', 'other');
    if (failure === 'unit restarting') f.scenario.substate = 'auto-restart';
    await expect(step.publish!()).rejects.toThrow();
    expect(state.writerOpens).toBe(0);
    expect(f.scenario.fenced).toBe(false);
    f.expectPair(a);
  });

  it('blocks a stop for undrained applications or a kernel child absent from the private inventory', async () => {
    const f = await receiver();
    const first = state.snapshots[0] as { workers: unknown[] };
    state.snapshots.push(structuredClone(first));
    first.workers.push({ pid: 954 });
    await expect(f.open()).rejects.toThrow(/drained/);
    f.scenario.busy = true;
    await expect(f.open()).rejects.toThrow(/unexpected child/);
    expect(state.writerOpens).toBe(0);
    f.expectPair(a);
  });

  it('reconciles a lost return reply through the original Xec protocol and the on-disk publication receipt', async () => {
    const { reviewColdOwnerUpdate, runColdOwnerUpdate } = await import('../../../../.xec/host-update/cold-owner-update.js');
    const f = await fixture();
    const { review } = await f.run('review');
    const before = { scope: f.input.hostReview, owner: a, guardian: a, backend: b, revision: f.input.revision,
      ownerId: 'original', ownerPid: 71, guardianPid: 72, backendPid: 73, applications: sha('generation') };
    const plan = { scope: before.scope, before, target: b, userPairReview: review };
    let live: Omit<typeof before, 'applications'> & { applications: string | null } = before;
    let replacements = 0;
    type Adapter = Parameters<typeof runColdOwnerUpdate>[2];
    const replace = async (action: 'apply' | 'restore', id: string) => {
      expect(live.applications).toBeNull();
      const { active, commandId } = await f.run(action, review, id);
      expect(commandId).toBe(id);
      const pid = 100 + 10 * ++replacements;
      live = { ...live, owner: active.owner, guardian: active.guardian, ownerId: id,
        ownerPid: pid, guardianPid: pid + 1, backendPid: pid + 2 };
      if (action === 'restore') throw Error('lost return reply');
      return { id, outcome: 'applied' as const, state: live };
    };
    const adapter: Adapter = {
      async read(lost) {
        if (!lost) return { state: live };
        expect(lost.action).toBe('restore');
        const { commandId } = await f.run('verify-restore', review);
        expect(commandId).toBe(lost.id);
        return { state: live, receipt: { id: commandId!, state: live, outcome: 'applied' } };
      },
      async userPair(action) { return f.run(action, action === 'review' ? undefined : review); },
      async stop({ id }) { live = { ...live, applications: null }; return { id, state: live, outcome: 'applied' }; },
      replace: ({ id }) => replace('apply', id),
      restore: ({ id }) => replace('restore', id),
      async start({ id }) { live = { ...live, applications: id }; return { id, state: live, outcome: 'applied' }; },
      async verify({ direction }) { return direction === 'rollback'; },
    };
    const result = await runColdOwnerUpdate(plan, reviewColdOwnerUpdate(plan), adapter);
    expect(result).toMatchObject({ status: 'rolled-back', reconciled: ['rollback:restore'] });
    expect(replacements).toBe(2);
    f.expectPair(a);
  });

  it('returns both exact original unit definitions and private bytes without selecting another backend', async () => {
    const f = await fixture();
    const { review } = await f.run('review');
    const applied = await f.run('apply', review);
    expect(applied.active).toMatchObject({ owner: b, guardian: b, backend: b });
    f.expectPair(b);
    expect(await f.run('verify', review)).toEqual(applied);
    await expect(f.run('apply', review, sha('other'))).rejects.toThrow(/receipt/);
    await expect(f.run('restore', review, sha('apply'))).rejects.toThrow(/receipt/);
    const restored = await f.run('restore', review);
    expect(restored.active).toMatchObject({ owner: a, guardian: a, backend: b });
    expect(await f.run('verify-restore', review)).toEqual(restored);
    expect(await f.run('restore', review)).toEqual(restored);
    await expect(f.run('apply', review)).rejects.toThrow();
    expect(JSON.stringify(restored) + readFileSync(receipt(), 'utf8')).not.toContain('fixture-private-variable');
    f.expectPair(a);
  });

  it.each(['record', 'BA', 'BB'])('only unwinds an interrupted forward publication after %s', async boundary => {
    const f = await fixture();
    const { review } = await f.run('review');
    if (boundary === 'record') state.crash = 'published';
    else f.evidence.interrupt = boundary;
    await expect(f.run('apply', review)).rejects.toThrow(/lost after/);
    state.crash = '';
    await expect(f.run('verify', review)).rejects.toThrow();
    await expect(f.run('apply', review)).rejects.toThrow();
    await f.run('restore', review);
    f.expectPair(a);
  });

  it.each(['record', 'BA', 'AA'])('resumes the original return after %s, refusing a different claim', async boundary => {
    const f = await fixture();
    const { review } = await f.run('review');
    await f.run('apply', review);
    if (boundary === 'record') state.crash = 'published';
    else f.evidence.interrupt = boundary;
    await expect(f.run('restore', review)).rejects.toThrow(/lost after/);
    state.crash = '';
    await expect(f.run('verify-restore', review)).rejects.toThrow();
    await expect(f.run('restore', review, sha('other'))).rejects.toThrow(/receipt/);
    await f.run('restore', review);
    f.expectPair(a);
  });

  it('rejects a missing stop receipt, manager drift, a running unit and cancellation before publication', async () => {
    const f = await fixture();
    const { review } = await f.run('review');
    await expect(command('apply', f.input, review)).rejects.toThrow(/record/);
    f.evidence.claim = false;
    await expect(f.run('apply', review)).rejects.toThrow(/evidence/);
    f.evidence.claim = true;
    f.evidence.manager = sha('other');
    await expect(f.run('apply', review)).rejects.toThrow(/review/);
    f.evidence.manager = sha('manager');
    f.evidence.drift = true;
    await expect(f.run('apply', review)).rejects.toThrow(/observation/);
    f.evidence.drift = false;
    state.running = true;
    await expect(f.run('apply', review)).rejects.toThrow(/services running/);
    state.running = false;
    f.abort.abort();
    await expect(f.run('apply', review)).rejects.toThrow();
    await expect(fs.stat(receipt())).rejects.toMatchObject({ code: 'ENOENT' });
    f.expectPair(a);
  });

  it('refuses a later revision of the same backend, an unacknowledged pair and a changed unit', async () => {
    const f = await fixture();
    const { review } = await f.run('review');
    await expect(f.run('restore', review)).rejects.toThrow(/receipt/);
    await f.run('apply', review);
    state.selected.revision++;
    await expect(f.run('restore', review)).rejects.toThrow(/selection/);
    state.selected = structuredClone(f.initial);
    f.expectPair(b);
    await fs.writeFile(f.paths.owner, f.bytes('owner', a));
    await expect(f.run('restore', review)).rejects.toThrow(/order/);
    await fs.writeFile(f.paths.owner, f.bytes('owner', b));
    await fs.appendFile(f.paths.backend, '# edited');
    await expect(f.run('restore', review)).rejects.toThrow();
    expect(readFileSync(f.paths.backend, 'utf8')).toContain('# edited');
    expect(state.starts).toEqual([]);
  });
});
