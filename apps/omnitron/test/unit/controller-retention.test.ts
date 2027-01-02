import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { RuntimeInstallation } from '../../src/daemon/runtime-installation.js';
import { sealRuntimeArtifact } from '../../src/shared/runtime-artifact.js';
import { retireSupersededRuntime } from '../../src/commands/controller-retention.js';
import { retireAfterAcceptance } from '../../src/services/fleet-runtime-retention.js';
import { readRetention, retentionPurpose, runtimeRetention, type RuntimeRetention } from '../../src/shared/runtime-retention.js';

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const write = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
let home: string;
const stores: DaemonStateStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) await store.dispose();
  if (home) fs.rmSync(home, { recursive: true, force: true });
});

async function fixture(scope: RuntimeRetention['scope'] = 'system') {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-')));
  const read = fs.readFileSync.bind(fs);
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: string, enc: BufferEncoding) =>
    file === '/proc/self/mountinfo' ? '10 0 1:1 / / rw - ext4 /dev/disk rw\n' : read(file, enc)) as typeof fs.readFileSync);
  const installation = (await RuntimeInstallation.open(home))!;
  const { directory, releases } = installation;
  const updates = path.join(directory, 'local-updates');
  fs.mkdirSync(updates, { mode: 0o700 });
  const db = (file: string) => {
    const store = new DaemonStateStore(createNullLogger(), path.join(home, file));
    store.initSync();
    stores.push(store);
    return store;
  };
  const registry = db('runtime/state.db'), recovery = db('execution/recovery.db');
  db('execution/state.db');
  const daemon = db('data/daemon-state.db');
  const owners = Array.from({ length: 4 }, () => randomUUID());
  const commit = (i: number) => sha(i).slice(0, 40);
  const artifacts: string[] = [];
  for (let i = 0; i < 4; i++) {
    const root = path.join(home, 'runtime-' + i);
    fs.mkdirSync(path.join(root, 'packages/0/dist'), { recursive: true, mode: 0o700 });
    write(path.join(root, 'packages/0/dist/BUILD.json'), { commit: commit(i), dirty: false, builtAt: new Date().toISOString() });
    fs.writeFileSync(path.join(root, 'node'), String(i), { mode: 0o500 });
    fs.symlinkSync('../node', path.join(root, 'packages/node'));
    const id = (await sealRuntimeArtifact(root, 1)).sha256;
    fs.renameSync(root, installation.releasePath(id));
    artifacts.push(id);
  }
  await installation.close();
  const user = scope === 'user';
  const now = Date.now() + 5;
  const time = (n: number) => new Date(now + n).toISOString();
  const selection = (i: number) => ({
    protocol: 1, revision: i + 1, current: artifacts[i], previous: artifacts[i - 1] ?? null,
    bootstrap: artifacts[0], selectedAt: time(i * 10),
  });
  const managed = (i: number) => ({
    protocol: 1, instanceHome: home, directory: path.join(home, 'execution'), scope,
    environment: { OMNITRON_HOME: home }, cwd: installation.releasePath(artifacts[i]!),
    owner: { artifact: artifacts[i], unit: 'omnitron-owner.service', label: 'dev.omnitron.owner' },
    backend: { artifact: artifacts[i], unit: 'omnitron-backend.service', label: 'dev.omnitron.backend' },
  });
  const app = path.join(home, 'app');
  fs.mkdirSync(app);
  const origin = path.join(app, '.omnitron-release.json');
  write(origin, { version: 2, root: app, ownerPackage: path.join(installation.releasePath(artifacts[2]!), 'packages/0') });
  const historic = path.join(home, 'old-application');
  fs.mkdirSync(historic);
  write(path.join(historic, '.omnitron-release.json'), { version: 2, root: historic,
    ownerPackage: path.join(installation.releasePath(artifacts[1]!), 'packages/0') });
  const edge = (i: number) => ({ previous: artifacts[i - 1]!, candidate: artifacts[i]!,
    ownerId: owners[i - 1]!, selectionRevision: i });
  const make = (i: number) => {
    const { ownerId, candidate, previous } = edge(i);
    const index = i - 1 + Number(user);
    const releaseRoot = !user && i === 2 ? historic : app;
    const config = { protocol: 1, ownerId, inventoryDigest: sha(i),
      stacks: [{ entries: [{ releaseRoot }], launches: [{ releaseRoot }] }] };
    const restartSha256 = sha(config);
    write(path.join(updates, 'configuration-' + restartSha256 + '.json'), config);
    const role = { owner: candidate, guardian: candidate, backend: candidate };
    const key = { project: 'demo', stack: 'main', selection: { kind: 'release' } };
    const member = (n: number) => ({ handleKey: 'demo/main/api', health: 'healthy', generation: String(n) });
    const residentReview = sha('resident-' + i);
    const plan = { protocol: 1, instance: home,
      before: { scope, ownerId, revision: index + 1, owner: previous, guardian: previous,
        backend: artifacts[index], ownerCommit: commit(i - 1), processInventory: { epoch: i, digest: sha(i) } },
      target: { artifact: candidate, commit: commit(i) }, stacks: [{ ...key, apps: [member(i - 1)] }],
      systemPair: { residentReview, hostReview: sha('host-' + i), restartSha256, ...(!user && { direct: true }) } };
    const acceptance = { ...role, ownerId: owners[i], console: { artifact: null, commit: null }, watches: [],
      stacks: [{ ...key, apps: [member(i)] }] };
    const phaseEnteredAt = Object.fromEntries(['draining', 'stopping', 'starting', 'verifying', 'accepted']
      .map((phase, n) => [phase, time(i * 10 + n)]));
    const digest = sha(plan);
    const receipt = { protocol: 1, digest, plan, phase: 'accepted', acceptance, updatedAt: phaseEnteredAt['accepted'], phaseEnteredAt };
    const file = path.join(updates, i === 3 ? 'current.json' : digest + '.json');
    write(file, receipt);
    const base = path.join(directory, 'resident-pair-' + residentReview);
    write(base + '.original', managed(i - 1));
    write(i === 3 ? path.join(directory, 'resident-pair.json') : base + '.receipt',
      { protocol: 1, review: residentReview, phase: 'applied', initial: selection(index), selection: selection(i),
        record: sha(managed(i)), ...(user && { units: { count: 2, apply: sha('command-' + i) } }) });
    return { file, receipt, residentReview };
  };
  make(1);
  const prior = make(2), active = make(3);
  const { digest, plan } = active.receipt;
  write(path.join(updates, 'prepared.json'), { protocol: 1, digest, plan });
  write(path.join(directory, 'supervision.json'), managed(3));
  registry.kvSetSync('runtime.selection', selection(3));
  recovery.kvSetSync('backend.recovery', { status: 'ready', at: time(36), record: {
    protocol: 1, runtimeHash: artifacts[3], registryDigest: sha(3), state: { protocol: 1, executionInventory: sha(3) },
    controller: { ownerId: owners[3], controllerId: randomUUID(), epoch: 4 },
    previousPid: 42, previousEntry: '/entry', cwd: home, daemonConfig: { executionHost: { enabled: true } }, environment: {},
  } });
  const history: RuntimeRetention = { scope, review: digest, hostReview: plan.systemPair.hostReview,
    earlier: edge(1), before: edge(2), after: edge(3), ...(user && { commandId: sha('command-3') }) };
  const check = vi.fn(async () => {}), observe = vi.fn(async () => {});
  return { registry, recovery, daemon, history, releases, artifacts, check, observe, origin, prior, active, updates,
    old: installation.releasePath(artifacts[1]!), run: () => retireSupersededRuntime(home, history, observe, check) };
}

it.each(['system', 'user'] as const)('retires only one superseded %s controller, keeping bootstrap, rollback and all receipts', async scope => {
  const f = await fixture(scope);
  const before = fs.readFileSync(f.prior.file);
  await expect(f.run()).resolves.toEqual({ retired: f.artifacts[1] });
  expect(f.observe).toHaveBeenCalledWith(f.active.receipt);
  expect(fs.readFileSync(f.prior.file)).toEqual(before);
  expect(fs.readdirSync(f.releases).sort()).toEqual(f.artifacts.filter((_, i) => i !== 1).sort());
  await expect(f.run()).rejects.toThrow();
});

it.each(['activation', 'lease', 'registry', 'bootstrap', 'rollback', 'application', 'uncertain', 'plan', 'owner', 'replacement',
  'recovery', 'incomplete', 'stale', 'expired during inspection', 'handoff'] as const)('retains a published tree on %s', async reason => {
  const f = await fixture();
  const selected = f.registry.kvGetSync<object>('runtime.selection');
  if (reason === 'activation') f.registry.kvSetSync('runtime.activation', {});
  if (reason === 'lease') f.observe.mockImplementation(async () => { f.registry.kvSetSync('runtime.lease', { pid: 23, token: 'new' }); });
  if (reason === 'registry') f.daemon.kvSetSync('pending', { launch: f.old });
  if (reason === 'bootstrap') f.registry.kvSetSync('runtime.selection', { ...selected, bootstrap: f.history.before.previous });
  if (reason === 'rollback') f.registry.kvSetSync('runtime.selection', { ...selected, previous: f.history.before.previous });
  if (reason === 'application') write(f.origin, { version: 2, root: path.dirname(f.origin), ownerPackage: path.join(f.old, 'packages/0') });
  if (reason === 'uncertain') write(f.prior.file, { ...f.prior.receipt, error: 'unconfirmed' });
  if (reason === 'plan') write(path.join(f.updates, 'prepared.json'), f.prior.receipt);
  if (reason === 'owner') f.history.before.ownerId = randomUUID();
  if (reason === 'replacement') f.observe.mockImplementation(async () => { fs.writeFileSync(path.join(f.old, 'new'), 'unexpected'); });
  if (reason === 'recovery') f.recovery.kvSetSync('backend.recovery', { status: 'invalid' });
  if (reason === 'incomplete') fs.unlinkSync(f.prior.file);
  if (reason === 'stale') f.check.mockImplementation(async () => { throw Error('Expired lease'); });
  if (reason === 'expired during inspection') {
    f.check.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('Lost last authorization'));
  }
  if (reason === 'handoff') f.observe.mockImplementation(async () => { throw Error('Changed live processes'); });
  await expect(f.run()).rejects.toThrow();
  if (reason === 'expired during inspection') expect(f.observe).toHaveBeenCalledOnce();
  expect(fs.existsSync(f.old)).toBe(true);
  expect(fs.readdirSync(f.releases).sort()).toEqual([...f.artifacts].sort());
});

it('binds the separate retirement grant to the same inventory and never retries an unknown effect', async () => {
  const history = runtimeRetention.parse((await fixture()).history);
  const grant = vi.fn(() => history);
  const audit = vi.fn(async () => {});
  const deployer = { confirmLease: async () => {}, underLease: vi.fn(async (_target, purpose, operation) => {
    expect(purpose).toBe(retentionPurpose(history));
    return operation();
  }) };
  const issue = vi.fn(async (_hex: string) => { throw Error('Lost reply'); });
  const confirm = vi.fn(async () => {});
  const run = () => retireAfterAcceptance({ retention: grant, reportRetention: audit },
    deployer, {} as never, history, confirm, issue);
  grant.mockImplementationOnce(() => { throw Error('No matching predecessor'); });
  await expect(run()).resolves.toBeUndefined();
  expect(confirm).not.toHaveBeenCalled();
  expect(deployer.underLease).not.toHaveBeenCalled();
  expect(audit).not.toHaveBeenCalled();
  grant.mockReturnValueOnce(history).mockReturnValueOnce({ ...history, review: sha('stale') });
  await expect(run()).resolves.toBeUndefined();
  expect(issue).not.toHaveBeenCalled();
  await expect(run()).resolves.toBeUndefined();
  expect(issue).toHaveBeenCalledOnce();
  expect(readRetention(issue.mock.calls[0]![0])).toEqual(history);
  expect(audit).toHaveBeenLastCalledWith(history, 'unconfirmed');
});

it('rechecks rollout history after operator verification and audits the exact retired artifact', async () => {
  const history = runtimeRetention.parse((await fixture()).history);
  const audit = vi.fn(async () => {});
  const deployer = { confirmLease: async () => {}, underLease: vi.fn(async (_target, _purpose, operation) => operation()) };
  const grant = vi.fn(() => history);
  const dispatch = vi.fn(async () => ({ code: 0, stdout: JSON.stringify({ ok: true, data: { retired: history.before.previous } }) }));
  const run = (change: boolean) => retireAfterAcceptance({ retention: grant, reportRetention: audit },
    deployer, {} as never, history, async () => {}, async (_hex, _timeout, recheck) => {
      if (change) grant.mockImplementationOnce(() => { throw Error('A new plan holds the previous release'); });
      await recheck();
      return dispatch();
    });
  await run(true);
  expect(dispatch).not.toHaveBeenCalled();
  expect(audit).toHaveBeenLastCalledWith(history, 'unconfirmed');
  await run(false);
  expect(dispatch).toHaveBeenCalledOnce();
  expect(audit).toHaveBeenLastCalledWith(history, 'retired');
});
