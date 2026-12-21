import { describe, expect, it, vi } from 'vitest';
import type { IEcosystemConfig } from '../../src/config/types.js';
import { installedEntryRevision } from '../../src/orchestrator/installed-execution.js';
import type { OrchestratorControl } from '../../src/orchestrator/execution-contract.js';
import { managedRollbackObserver, requireManagedRollbackCompatibility, reviewManagedRollbackCompatibility,
  type ManagedRollbackGrant } from '../../src/services/managed-rollback-compatibility.js';

const h = (char: string) => char.repeat(64);
const fail = /rollback compatibility is unconfirmed/;
const source = h('a');
const target = h('b');
const scopeId = '02adfd57-58a8-46ae-a542-74d45eff6129';

function fixture(label = 'api', offset = 0) {
  const app = 'sample/deployed/' + label;
  const generation = label + '-generation';
  const now = Date.now();
  const installed = { releaseId: 'first', entrySha256: h('1'), treeSha256: h('2'),
    manifestSha256: source, artifactSha256: h('3') };
  const scope = { project: 'sample', stack: 'staging', owner: h('4'), route: h('5'),
    sourceManifest: source, targetManifest: target, nodeId: 'recipient', operationId: scopeId, expiresAt: now + 60000,
    source: { project: 'sample', stack: 'deployed', phase: 'running' as const, revision: 7,
      apps: [{ name: app, generation, installed }] } };
  const children = ['http', 'pool', 'pool'].map((name, i) =>
    ({ name, id: label + '-' + i, pid: 401 + offset + i, startTime: now - 1000 - i }));
  const workers = children.map(child => ({ ...child, name: app + '/' + child.name, status: 'running' }));
  const processes = [
    { name: 'http', status: 'online', pid: 401 + offset, declaredInstances: 1, instances: 1 },
    { name: 'pool', status: 'online', pid: 402 + offset, declaredInstances: 2, instances: 2 },
  ];
  const info = { name: app, generation, status: 'online', processes,
    release: { ...installed, state: 'confirmed', basis: 'verified-launch', launchId: generation } };
  const pool = [label + '-1', label + '-2'];
  const handle = { name: app, status: 'online', entry: { name: app, cwd: '/installed/first', releaseRoot: '/installed/first',
    bootstrap: '/installed/first/app.js', env: { OMNITRON_STACK: 'staging', OMNITRON_PROJECT: 'sample' } },
    topologyProcesses: [{ name: 'http', transports: { http: { port: 12345 } } }, { name: 'pool', instances: 2 }],
    topologyPools: new Map([['pool', { getWorkerIds: () => pool }]]),
    supervisor: { getChildNames: () => [app + '/http'],
      getChildProcessId: (name: string) => name === app + '/http' ? label + '-0' : null } };
  const cwd = '/srv/test';
  const config = { apps: [handle.entry] } as unknown as IEcosystemConfig;
  installed.entrySha256 = installedEntryRevision(handle.entry, config, cwd);
  info.release.entrySha256 = installed.entrySha256;
  const names = [app];
  const lookup = (id: string) => workers.find(w => w.id === id);
  const execution = {
    getExecutionCapabilities: () => ({ rollbackFacts: 1 }),
    refreshObservation: async () => {},
    inspectRollbackFacts: vi.fn(async ({ challenge }: { challenge: string }) => challenge),
    getExecutionOwnerPid: () => 300, listHandleNames: () => names,
    getHandle: (name: string) => name === app ? handle : null,
    getApp: (name: string) => name === app ? info : null,
    getWorkerHandle: lookup, getChildProcessInfo: lookup,
  } as unknown as OrchestratorControl;
  const env = () => ({ keys: ['APP_MODE', 'APP_STOREHOUSE', 'OMNITRON_STACK', 'OMNITRON_PROJECT'], facts: ['production-mode'], revision: h('d'), complete: true as const });
  const files = () => ({ 'config/default.json': h('6'), 'config/local.json': null });
  const launch = (active: boolean, entry: string) => ({
    manifestSha256: active ? source : target, treeSha256: active ? h('2') : h('7'),
    entrySha256: active ? installed.entrySha256 : h(entry), artifactSha256: active ? h('3') : h('8'), environment: env(),
    files: { 'config/default.json': { paths: ['service', 'service.interval'], sha256: h('6') }, 'config/local.json': null },
  });
  const launches = { source: launch(true, '1'), target: launch(false, '9'), requests: launch(false, '0'), rollback: launch(true, '1') };
  const rule = { name: app, forbiddenEnvironment: ['APP_STORE'], forbiddenSettings: ['service.incompatible'],
    requiredFacts: ['production-mode'], files: { source: files(), target: files(), rollback: files(), requests: files() } };
  const live = { name: app, generation, launches, processes: children.map(child => ({ ...child, environment: env() })) };
  const observation = { owner: scope.owner, operationId: scope.operationId, exclusive: true as const, applications: [live] };
  const grant = { scope: structuredClone(scope), ownerPid: 300, applications: [rule],
    inspect: vi.fn((challenge: string) => ({ ...observation, challenge, observedAt: Date.now() })) } satisfies ManagedRollbackGrant;
  const slot = (which: 'source' | 'target', release: string) => ({
    identity: { release, manifestSha256: launches[which].manifestSha256, prepared: h(which === 'source' ? '5' : '7') },
    build: release, tree: launches[which].treeSha256, apps: [{ name: label, directory: release, file: 'app.js',
      processes: [], operations: {}, artifactSha256: launches[which].artifactSha256 }],
  });
  const slots = { a: slot('source', 'first'), b: slot('target', 'second') };
  const resolve = vi.fn<() => ManagedRollbackGrant | undefined>(() => grant);
  const expected = { ...scope, execution, config, cwd, slots, observe: managedRollbackObserver(resolve) };
  const review = () => reviewManagedRollbackCompatibility(expected);
  const proof = review();
  const confirm = () => requireManagedRollbackCompatibility(proof, expected);
  return { resolve, grant, expected, live, observation, rule, proof, review, confirm, info, workers, names, handle, pool, processes, launches };
}

describe('receiver-local rollback review', () => {
  it('commits only the opaque binding and repeats a complete inventory including pool members', async () => {
    const f = fixture();
    expect(f.proof).toEqual({ protocol: 1, digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    await f.confirm();
    expect(f.grant.inspect).toHaveBeenCalledTimes(3);
    expect(f.expected.execution.inspectRollbackFacts).toHaveBeenCalledWith({
      app: f.live.name, generation: f.live.generation, manifestSha256: source,
      challenge: expect.any(String), requiredFacts: f.rule.requiredFacts,
      workers: f.workers.map(({ id, pid }) => ({ id, pid })),
    });
    expect(f.review()).toEqual(f.proof);
  });

  it('rejects a policy change during the live worker probe even if the new rule passes', async () => {
    const f = fixture();
    vi.mocked(f.expected.execution.inspectRollbackFacts).mockImplementationOnce(async ({ challenge }) => {
      f.rule.forbiddenSettings.push('service.other');
      return challenge;
    });
    await expect(f.confirm()).rejects.toThrow(fail);
    expect(f.review()).not.toEqual(f.proof);
  });

  it('stops using the old reader if its grant is withdrawn during a worker probe', async () => {
    const f = fixture();
    vi.mocked(f.expected.execution.inspectRollbackFacts).mockImplementationOnce(async ({ challenge }) => {
      f.resolve.mockReturnValue(undefined);
      return challenge;
    });
    await expect(f.confirm()).rejects.toThrow(fail);
    expect(f.grant.inspect).toHaveBeenCalledTimes(2);
    expect(f.review).toThrow(fail);
  });

  it('rejects withdrawal or reassignment inside the local reader', () => {
    for (const ownerPid of [undefined, 301]) {
      const f = fixture();
      f.grant.inspect.mockImplementationOnce(challenge => {
        f.resolve.mockReturnValue(ownerPid ? { ...f.grant, ownerPid } : undefined);
        return { ...f.observation, challenge, observedAt: Date.now() };
      });
      expect(f.review).toThrow(fail);
    }
  });

  it('accepts fresh equivalent grants and suppresses local issuer errors', async () => {
    const f = fixture();
    f.resolve.mockImplementation(() => ({ ...f.grant, applications: structuredClone(f.grant.applications) }));
    await f.confirm();
    f.resolve.mockImplementation(() => { throw Error('private issuer failure'); });
    expect(f.review).toThrow(/^Managed rollback compatibility is unconfirmed$/);
  });

  it('requires the resident owner, a fresh answer and a stable inventory', async () => {
    const f = fixture();
    const owner = f.expected.execution;
    const inspect = vi.mocked(owner.inspectRollbackFacts);
    owner.getExecutionCapabilities = () => ({});
    await expect(f.confirm()).rejects.toThrow(fail);
    expect(inspect).not.toHaveBeenCalled();
    owner.getExecutionCapabilities = () => ({ rollbackFacts: 1 });
    await f.confirm();
    inspect.mockResolvedValueOnce(inspect.mock.calls[0]![0].challenge);
    await expect(f.confirm()).rejects.toThrow(fail);
    inspect.mockRejectedValueOnce(Error('sensitive provider error'));
    await expect(f.confirm()).rejects.toThrow('Managed rollback compatibility is unconfirmed');
    owner.refreshObservation = async () => { f.workers[1]!.startTime++; };
    await expect(f.confirm()).rejects.toThrow(fail);
  });

  it('refuses missing proof, unverified local sources and a fabricated claim', async () => {
    const { proof, expected } = fixture();
    await expect(requireManagedRollbackCompatibility(undefined, expected)).rejects.toThrow(fail);
    await expect(requireManagedRollbackCompatibility(proof, { ...expected, execution: undefined })).rejects.toThrow(fail);
    await expect(requireManagedRollbackCompatibility(proof, { ...expected, observe: managedRollbackObserver() })).rejects.toThrow(fail);
    await expect(requireManagedRollbackCompatibility({ ...proof, digest: h('f') }, expected)).rejects.toThrow(fail);
  });

  it.each(['APP_STORE', 'app_Store__OPTION', 'App_Store.child', 'APP_STORE.', 'APP_STORE__', 'APP_STORE__X.y'])(
    'rejects the incompatible environment tree %s in a non-leading replica', key => {
      const f = fixture();
      f.live.processes[2]!.environment.keys.push(key);
      expect(f.review).toThrow(fail);
    });

  it.each(['source', 'target', 'requests', 'rollback'] as const)('checks every %s launch and both layers', role => {
    const f = fixture();
    const launch = f.launches[role];
    launch.environment.keys.push('aPP_Store.DEEP');
    expect(f.review).toThrow(fail);
    launch.environment.keys.pop();
    launch.environment.facts = [];
    expect(f.review).toThrow(fail);
    launch.environment.facts.push('production-mode');
    launch.files['config/default.json'].paths.push('SERVICE.Incompatible.child');
    expect(f.review).toThrow(fail);
    launch.files['config/default.json'].paths.pop();
    launch.files['config/default.json'].sha256 = h('c');
    expect(f.review).toThrow(fail);
    launch.files['config/default.json'].sha256 = h('6');
    Object.assign(launch.files, { 'config/local.json': { paths: [], sha256: h('a') } });
    expect(f.review).toThrow(fail);
    Reflect.deleteProperty(launch.files, 'config/local.json');
    expect(f.review).toThrow(fail);
  });

  it('rejects unreviewed local settings even if their file digest is pinned', () => {
    const f = fixture();
    for (const role of ['source', 'target', 'requests', 'rollback'] as const) {
      Object.assign(f.rule.files[role], { 'config/local.json': h('c') });
      Object.assign(f.launches[role].files, { 'config/local.json': { sha256: h('c'), paths: ['service__INCOMPATIBLE'] } });
    }
    expect(f.review).toThrow(fail);
  });

  it('compares both returns to the pinned launch even when policy facts still pass', async () => {
    const f = fixture();
    f.launches.rollback.environment.revision = h('b');
    expect(f.review).toThrow(fail);
    f.launches.rollback.environment.revision = h('d');
    f.launches.requests.entrySha256 = f.launches.target.entrySha256;
    expect(f.review).toThrow(fail);
    f.launches.requests.entrySha256 = h('0');
    f.launches.target.environment.revision = h('e');
    await expect(f.confirm()).rejects.toThrow(fail);
  });

  it.each(['owner', 'route', 'sourceManifest', 'targetManifest', 'operationId', 'nodeId', 'stack', 'project'] as const)(
    'does not authorize a different %s', key => {
      const f = fixture();
      f.expected[key] = h('7');
      expect(f.review).toThrow(fail);
    });

  it('checks expiry again after the local reader returns', async () => {
    const f = fixture();
    const now = vi.spyOn(Date, 'now');
    try {
      f.grant.inspect.mockImplementation(challenge => {
        now.mockReturnValue(f.expected.expiresAt);
        return { ...f.observation, challenge, observedAt: Date.now() };
      });
      expect(f.review).toThrow(fail);
      await expect(f.confirm()).rejects.toThrow(fail);
    } finally { now.mockRestore(); }
  });

  it('rejects a replay or a stale, future or incomplete observation', () => {
    const f = fixture();
    const previous = f.grant.inspect.mock.results[0]!.value;
    f.grant.inspect.mockReturnValueOnce(previous);
    expect(f.review).toThrow(fail);
    for (const offset of [-60000, 60000]) {
      f.grant.inspect.mockImplementationOnce(challenge => ({ ...f.observation, challenge, observedAt: Date.now() + offset }));
      expect(f.review).toThrow(fail);
    }
    Object.assign(f.live.processes[0]!.environment, { complete: false });
    expect(f.review).toThrow(fail);
  });

  it('pins effective key sets and layer paths independently of the supplied revisions', async () => {
    const f = fixture();
    f.live.processes[0]!.environment.keys.reverse();
    await f.confirm();
    f.live.processes[0]!.environment.keys.push('OTHER');
    await expect(f.confirm()).rejects.toThrow(fail);
    f.live.processes[0]!.environment.keys.pop();
    f.launches.target.files['config/default.json'].paths.push('other');
    await expect(f.confirm()).rejects.toThrow(fail);
    f.launches.rollback.environment.keys.push('OTHER');
    expect(f.review).toThrow(fail);
  });

  it('requires launch identity and the public stack even on a plan without installed bindings', () => {
    const f = fixture();
    Reflect.deleteProperty(f.expected.source.apps[0]!, 'installed');
    f.grant.scope.source = structuredClone(f.expected.source);
    const { review } = f;
    expect(review()).toHaveProperty('protocol', 1);
    f.handle.entry.bootstrap += '.changed';
    expect(review).toThrow(fail);
    f.handle.entry.bootstrap = '/installed/first/app.js';
    for (const change of [{ env: { OMNITRON_STACK: 'wrong' } }, { env: { OMNITRON_STACK: 'staging', APP_STORE: 'unused' } },
      { name: 'sample/deployed/other' }]) {
      Object.assign(f.handle.entry, change);
      const entry = installedEntryRevision(f.handle.entry, f.expected.config, f.expected.cwd);
      f.launches.source.entrySha256 = f.launches.rollback.entrySha256 = entry;
      expect(review).toThrow(fail);
    }
  });

  it('matches all applications and rejects a process assigned to a different one', async () => {
    const a = fixture(), b = fixture('other', 10);
    const scope = a.grant.scope;
    for (const side of ['a', 'b'] as const) a.expected.slots[side].apps.push(...b.expected.slots[side].apps);
    scope.source.apps.push(...b.grant.scope.source.apps);
    a.grant.applications.push(b.rule);
    a.observation.applications.push(b.live);
    const owners = [a, b].map(item => item.expected.execution);
    const execution = {
      ...a.expected.execution, listHandleNames: () => [a.live.name, b.live.name],
      getApp: name => owners[0]!.getApp(name) ?? owners[1]!.getApp(name),
      getHandle: name => owners[0]!.getHandle(name) ?? owners[1]!.getHandle(name),
      getChildProcessInfo: id => owners[0]!.getChildProcessInfo(id) ?? owners[1]!.getChildProcessInfo(id),
      getWorkerHandle: id => owners[0]!.getWorkerHandle(id) ?? owners[1]!.getWorkerHandle(id),
    } satisfies OrchestratorControl;
    const input = { ...a.expected, ...scope, execution };
    const review = () => reviewManagedRollbackCompatibility(input);
    const proof = review();
    await requireManagedRollbackCompatibility(proof, input);
    b.rule.forbiddenSettings = [];
    expect(review).toThrow(fail);
    b.rule.forbiddenSettings = ['service.incompatible'];
    b.workers[2]!.name = a.workers[2]!.name;
    expect(review).toThrow(fail);
    b.workers[2]!.name = b.live.name + '/pool';
    b.live.processes[1]!.environment.keys.push('APP_STORE');
    expect(review).toThrow(fail);
    a.observation.applications.pop();
    expect(review).toThrow(fail);
  });

  it('checks both release inventories against the installed pair and the incumbent release', async () => {
    for (const side of ['a', 'b'] as const) {
      const f = fixture();
      const slot = f.expected.slots[side];
      slot.apps[0]!.directory += '-edited';
      await expect(f.confirm()).rejects.toThrow(fail);
      slot.apps[0]!.artifactSha256 = h('c');
      expect(f.review).toThrow(fail);
      slot.apps.pop();
      expect(f.review).toThrow(fail);
    }
    const f = fixture();
    f.expected.slots.a.identity.release = 'stale';
    expect(f.review).toThrow(fail);
  });

  it('refuses incomplete projections of a declared environment and malformed records', () => {
    const f = fixture();
    f.live.processes[2]!.environment.keys.pop();
    expect(f.review).toThrow(fail);
    const incomplete = fixture();
    incomplete.launches.target.environment.keys = [];
    expect(incomplete.review).toThrow(fail);
    const other = fixture();
    other.launches.target.environment.keys.push('ENV=value');
    expect(other.review).toThrow(fail);
    const noFacts = fixture();
    for (const proc of noFacts.live.processes) proc.environment.facts = [];
    for (const candidate of Object.values(noFacts.launches)) candidate.environment.facts = [];
    noFacts.rule.requiredFacts = [];
    expect(noFacts.review).toThrow(fail);
  });

  it('requires exclusive evidence and never forwards a local reader error', () => {
    const f = fixture();
    f.grant.inspect.mockImplementationOnce(() => { throw Error('sensitive failure'); });
    expect(f.review).toThrow(/^Managed rollback compatibility is unconfirmed$/);
    Object.assign(f.observation, { exclusive: false });
    expect(f.review).toThrow(fail);
  });

  it('does not accept a matching subset of the apps, children or replicas', () => {
    const f = fixture();
    f.names.push('sample/deployed/hidden');
    expect(f.review).toThrow(fail);
    f.names.pop();
    f.processes.pop();
    expect(f.review).toThrow(fail);
    const pool = fixture();
    pool.pool.pop();
    expect(pool.review).toThrow(fail);
    const process = fixture();
    process.live.processes.pop();
    expect(process.review).toThrow(fail);
    const missing = fixture();
    missing.observation.applications.pop();
    expect(missing.review).toThrow(fail);
  });

  it('refuses PID reuse, cross-app ownership, duplicate IDs and replacement during inspection', async () => {
    const f = fixture();
    f.workers[2]!.startTime++;
    expect(f.review).toThrow(fail);
    f.workers[2]!.startTime--;
    f.workers[2]!.pid = f.workers[1]!.pid;
    f.live.processes[2]!.pid = f.workers[2]!.pid;
    expect(f.review).toThrow(fail);
    const other = fixture();
    other.pool[1] = other.pool[0]!;
    expect(other.review).toThrow(fail);
    const moved = fixture();
    moved.grant.inspect.mockImplementation(challenge => {
      moved.info.generation = 'new';
      return { ...moved.observation, challenge, observedAt: Date.now() };
    });
    await expect(moved.confirm()).rejects.toThrow(fail);
  });
});
