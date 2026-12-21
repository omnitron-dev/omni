import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeSelection } from '../../src/daemon/runtime-installation.js';

const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64);
const request = { owner: a, guardian: a, backend: b, target: c, revision: 24, hostReview: 'd'.repeat(64) };
const state = vi.hoisted(() => ({
  home: '', selected: {} as RuntimeSelection, activation: false, lease: false, writerOpens: 0,
  onSelect: '', crash: '', running: false, busy: false, required: 1, reads: [] as string[], starts: [] as string[],
  ownerPid: 0, marker: 0, lifetime: '', snapshots: [] as unknown[], closed: 0, observations: [] as boolean[],
  afterFirst: undefined as (() => Promise<void>) | undefined,
  markerRead: undefined as (() => void) | undefined,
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
    if (scope !== 'system' || !state.lease || state.running) throw Error('services running');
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
  state.selected = { protocol: 1, current: b, previous: a, revision: 24, bootstrap: b, selectedAt: new Date(0).toISOString() };
  state.onSelect = state.crash = '';
  state.activation = state.running = state.busy = false;
  state.ownerPid = state.marker = state.closed = 0;
  state.markerRead = undefined;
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
