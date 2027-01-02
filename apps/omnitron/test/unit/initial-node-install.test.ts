import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { InitialNodeJournal, InitialInstallationIssue } from '../../src/services/initial-node-journal.js';
import { installNode } from '../../src/services/initial-node-install.js';
import { stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';
import { initialNodePackage } from '../../src/services/fleet-receiver-inputs.js';
import { bootstrapReceiver } from '../../src/services/receiver-bootstrap.js';
import { prepareInitialHost } from '../../src/services/initial-node-host.js';
import { installInitialPair } from '../../src/services/initial-node-pair.js';
import type { InitialNodeInstall } from '../../src/shared/dto/initial-node.js';

vi.mock('../../src/services/fleet-receiver-inputs.js', () => ({ initialNodePackage: vi.fn() }));
vi.mock('../../src/services/receiver-bootstrap.js', () => ({ bootstrapReceiver: vi.fn() }));
vi.mock('../../src/services/initial-node-host.js', () => ({ prepareInitialHost: vi.fn(), InitialHostError: class extends Error {} }));
vi.mock('../../src/services/initial-node-pair.js', () => ({ installInitialPair: vi.fn(), InitialPairError: class extends Error {} }));

const commit = 'f'.repeat(40), artifact = 'b'.repeat(64);
const roles = { ownerPid: 760, guardianPid: 850, backendPid: 900 };
const endpoint = { registrationId: randomUUID(), username: 'root', host: 'machine.invalid',
  expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43) };
const target = stageFenceRecipient(endpoint);

function journal() {
  const records = new Map<string, unknown>();
  const store = {
    kvGetSync<T>(key: string) { return structuredClone(records.get(key) ?? null) as T | null; },
    kvUpdateSync<T>(key: string, update: (value: T | null) => T) {
      const value = update(this.kvGetSync<T>(key));
      records.set(key, structuredClone(value));
      return value;
    },
  };
  const open = () => new InitialNodeJournal(store, () => {}, error => { throw error; });
  const current = open(), audit = vi.fn(async (_view: InitialNodeInstall) => {});
  return { open, current, audit };
}

it('binds one native install to the endpoint across concurrent calls, lost replies and controller restarts', async () => {
  const { current, open, audit } = journal();
  const id = randomUUID();
  let complete!: () => void;
  const pending = new Promise<void>(resolve => { complete = resolve; });
  const execute: Parameters<InitialNodeJournal['start']>[3] = vi.fn(async report => {
    await pending;
    for (const step of ['preparing', 'transferring', 'installing', 'registering', 'starting', 'verifying'] as const)
      await report(step, artifact);
    return roles;
  });
  const first = current.start(target, id, commit, execute, audit);
  expect(current.start(target, id, commit, execute, audit)).toEqual(first);
  expect(current.activeCount).toBe(1);
  expect(() => current.start(target, randomUUID(), commit, execute, audit)).toThrow();
  expect(() => current.status({ ...target, endpointSha256: 'c'.repeat(64) })).toThrow();
  expect(open().start(target, id, commit, execute, audit)).toMatchObject({ phase: 'blocked', retryable: false });
  complete();
  await vi.waitFor(() => expect(current.activeCount).toBe(0));
  expect(open().start(target, id, commit, execute, audit)).toMatchObject({ phase: 'ready', roles, commit, artifact });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(audit.mock.calls.map(([v]) => v.phase)).toEqual([
    'inspecting', 'preparing', 'transferring', 'installing', 'registering', 'starting', 'verifying', 'ready',
  ]);
});

it('reports live transfer steps only to the matching attempt without changing the receipt or audit', async () => {
  const { current, open, audit } = journal();
  const id = randomUUID();
  const received: (InitialNodeInstall | null)[] = [];
  current.start(target, id, commit, async (report, transfer) => {
    await report('preparing', artifact);
    await report('transferring');
    transfer('archive');
    received.push(current.status(target));
    transfer('extract');
    received.push(current.status(target), open().status(target));
    await report('installing');
    transfer('copy');
    received.push(current.status(target));
    await report('registering');
    await report('starting');
    await report('verifying');
    return roles;
  }, audit);
  await vi.waitFor(() => expect(current.activeCount).toBe(0));
  expect(received[0]).toMatchObject({ id, phase: 'transferring', transferStep: 'archive' });
  expect(received[1]).toEqual({ ...received[0], transferStep: 'extract' });
  expect(received[2]).toMatchObject({ phase: 'blocked', retryable: false });
  expect(received[3]).toMatchObject({ phase: 'installing' });
  expect(open().status(target)).toMatchObject({ phase: 'ready', roles });
  expect(audit).toHaveBeenCalledTimes(8);
  for (const view of [...received.slice(2), open().status(target), ...audit.mock.calls.map(([v]) => v)])
    expect(view).not.toHaveProperty('transferStep');
});

it('permits a new ID only after a confirmed refusal before preparing the host', async () => {
  const { current, open, audit } = journal();
  const id = randomUUID();
  current.start(target, id, commit, async () => { throw new InitialInstallationIssue('Unavailable', true); }, audit);
  await vi.waitFor(() => expect(current.activeCount).toBe(0));
  expect(open().status(target)).toMatchObject({ phase: 'blocked', retryable: true });
  current.start(target, randomUUID(), commit, async report => {
    await report('preparing', artifact);
    throw new Error('sensitive host text');
  }, audit);
  await vi.waitFor(() => expect(current.activeCount).toBe(0));
  expect(open().status(target)).toMatchObject({ phase: 'blocked', retryable: false });
  expect(JSON.stringify(open().status(target))).not.toContain('sensitive host text');
  expect(() => current.start(target, id, commit, vi.fn(), audit)).toThrow();
});

it('blocks an out-of-order or unverified transition instead of showing completion', async () => {
  const { current, audit } = journal();
  current.start(target, randomUUID(), commit, async report => {
    await report('verifying', artifact);
    return roles;
  }, audit);
  await vi.waitFor(() => expect(current.activeCount).toBe(0));
  expect(current.status(target)).toMatchObject({ phase: 'blocked', retryable: false });
});

function channel(managedPid = roles.backendPid) {
  vi.clearAllMocks();
  const id = randomUUID();
  const authority = { resolve: async () => endpoint, confirm: vi.fn(async () => target) };
  const calls: string[] = [];
  let leased = false;
  const transport: Parameters<typeof installNode>[2] = {
    async inspectInstalledBundle(machine) {
      expect(leased).toBe(true);
      expect(machine).toEqual(endpoint);
      calls.push('managed inspection');
      return { root: '/sealed', commit, version: '1.0.0', managed: {
        platform: 'linux', arch: 'x64', nodeVersion: '24.10.0', ownerId: 'owner',
        backendArtifact: artifact, ownerArtifact: artifact, ownerPid: roles.ownerPid, backendPid: managedPid,
        applicationAccount: { uid: 985, gid: 982, instanceHome: '/var/lib/omnitron-node/.omnitron' },
      } };
    },
    async underLease(_target, _purpose, task, _kernel, renew) {
      expect(leased).toBe(false);
      await renew!();
      leased = true;
      try { return await task(); } finally { leased = false; }
    },
    async readReceiverOutput(_target, cmd) {
      expect(leased).toBe(true);
      calls.push(cmd);
      const stdout = cmd.includes('/uname') ? 'Linux x86_64\n' :
        cmd.includes('is-enabled') ? 'enabled\nenabled\n' :
        cmd.includes('MainPID') ? (cmd.includes('owner.service') ? '760\n' : '850\n') : '';
      return { stdout, stderr: '', code: 0 };
    },
    async uploadToNode(_target, _file, file) {
      expect(leased).toBe(true);
      calls.push(file);
    },
  };
  const entry = { commit, artifact, bytes: 25000, arch: 'x64' };
  vi.mocked(initialNodePackage).mockResolvedValue({
    descriptor: { entry, tree: { bytes: 125000, entries: 207 } }, archive: 'archive', binary: 'helper',
  } as Awaited<ReturnType<typeof initialNodePackage>>);
  vi.mocked(prepareInitialHost).mockImplementation(async (io, bytes) => {
    expect(bytes).toBeGreaterThan(125000 * 4);
    await io.phase('preparing');
    return { account: 'omnitron', home: '/var/lib/omnitron-node', arch: 'x64' };
  });

  vi.mocked(bootstrapReceiver).mockImplementation(async (operation, job, desc, io) => {
    expect([operation, job, desc.entry]).toEqual(['install', id, entry]);
    io.step?.('host platform');
    io.step?.('available space');
    io.begin();
    io.step?.('verifier transfer');
    await io.upload('binary', 'verifier');
    io.step?.('archive transfer');
    await io.upload('archive', 'runtime.tgz');
    io.step?.('archive extraction');
    io.step?.('source tree');
    io.step?.('passive install');
    io.step?.('installed directories');
    io.step?.('installed manifest');
  });
  vi.mocked(installInitialPair).mockImplementation(async (site, io) => {
    expect(site.rootRuntime).toBe('/root/.omnitron-maintenance/runtime/releases/' + artifact);
    expect(site.userRuntime).toBe('/opt/omnitron/first-' + id + '/source');
    for (const step of ['installing', 'registering', 'starting', 'verifying'] as const) await io.phase(step);
    return roles;
  });
  const transfer = vi.fn();
  const execute = () => installNode({ id, target, commit }, authority, transport, vi.fn(), transfer);
  return { execute, authority, calls, transport, transfer };
}

it('uses the checked Xec transport through cleanup and confirms boot with the original PIDs', async () => {
  const { execute, calls, transfer } = channel();
  await expect(execute()).resolves.toEqual(roles);
  expect(transfer.mock.calls.map(([step]) => step)).toEqual([
    'capacity', 'verifier', 'archive', 'extract', 'source', 'stage', 'verify', 'copy',
  ]);
  expect(calls).toEqual(expect.arrayContaining(['verifier', 'runtime.tgz']));
  const links = calls.filter(cmd => cmd.includes('/usr/bin/ln'));
  expect(links).toHaveLength(2);
  expect(links[0]).toContain('/root/.omnitron-maintenance/runtime/releases/' + artifact + '/node');
  expect(links[0]).toContain('/root/.omnitron/bin/node');
  expect(links[1]).toContain('/var/lib/omnitron-node/.omnitron/config.json');
  expect(links[1]).toContain('/root/.omnitron/config.json');
  expect(calls.indexOf('managed inspection')).toBeGreaterThan(calls.indexOf(links[1]!));
  expect(calls.at(-1)).toContain('/runtime.tgz');
  expect(calls.at(-1)).not.toContain('verify-tree');
  expect(calls.at(-1)).toContain('-delete');
  expect(calls.some(line => /npm|curl|bash|stack start/.test(line))).toBe(false);
});

it('requires the managed rollout path to recognize the serving generation before enabling reboot', async () => {
  const { execute, calls } = channel(roles.backendPid + 1);
  await expect(execute()).rejects.toThrow('verify future updates');
  expect(calls.at(-1)).toBe('managed inspection');
});

it('rejects a changed endpoint before opening the node lease', async () => {
  const { execute, calls, authority } = channel();
  authority.confirm.mockResolvedValueOnce({ ...target, sshFingerprint: 'changed' });
  await expect(execute()).rejects.toThrow();
  expect(calls).toEqual([]);
});

it('does not prepare a host without a checked Linux catalog', async () => {
  const { execute, calls } = channel();
  vi.mocked(initialNodePackage).mockRejectedValueOnce(Error('private diagnostic'));
  await expect(execute()).rejects.toThrow('No verified Linux distribution');
  expect(calls).toEqual([]);
});

it('does not enable boot or clean up if the registration changed during transfer', async () => {
  const { execute, calls, authority, transport } = channel();
  transport.uploadToNode = async () => { authority.confirm.mockResolvedValue({ ...target, nodeId: randomUUID() }); };
  await expect(execute()).rejects.toThrow();
  expect(installInitialPair).not.toHaveBeenCalled();
  expect(calls.some(line => line.includes('enable') || line.includes('-delete'))).toBe(false);
});
