import 'reflect-metadata';
import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { releaseCommand } from '@xec-sh/ops/release';
import * as fence from '../../src/commands/legacy-stage-fence.js';
import { checkUserMaintenanceWorkload, withUserPairMaintenance } from '../../src/commands/user-pair-maintenance.js';
import { OMNITRON_HOME } from '../../src/config/defaults.js';
import * as runtime from '../../src/daemon/runtime-update.js';
import { holdByHand } from '../../src/services/maintenance-lock.js';
import { userPairBinding } from '../../src/services/user-pair-binding.js';
import { userPairMaintenanceReview } from '../../src/services/user-pair-maintenance-schema.js';
import { maintenanceBinding, sha } from './fleet-user-transition.fixture.js';

vi.mock('@xec-sh/ops/release', () => ({ releaseCommand: vi.fn() }));
vi.mock('../../src/daemon/runtime-update.js', () => ({
  readPreparedRuntimeUpdate: vi.fn(), readRuntimeUpdateReceipt: vi.fn(),
  runtimeUpdatePlanDigest: (input: unknown) => sha(JSON.stringify(input)),
}));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function linux(uid: number) {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  for (const key of ['getuid', 'geteuid', 'getgid', 'getegid'] as const) vi.spyOn(process, key).mockReturnValue(uid);
}
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.useRealTimers();
});

async function host() {
  linux(0);
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  let value = '';
  const holdReview = await holdByHand({ prefix: 'sample-test', db: 11, release: 'by-hand', async run(command) {
    const match = command.match(/\{"reason":.*?\}/);
    if (match) value = match[0];
    return 'OK';
  } }, 60);
  expect(value).not.toBe('');
  expect(holdReview).toBe(sha(value));
  await vi.advanceTimersByTimeAsync(5000);
  const binding = maintenanceBinding(OMNITRON_HOME, randomUUID(), holdReview);
  const { maintenance } = binding;
  const site = maintenance.sites[0]!;
  const machine = { machineIdSha256: binding.machineIdSha256, bootId: maintenance.bootId };
  vi.spyOn(fence, 'readStageMachineIdentity').mockImplementation(() => machine);
  const state = { value, ttl: 3_550_000, notice: null as unknown, deploy: true, route: '11', later: false, fail: false };
  const run = vi.mocked(releaseCommand).mockImplementation(async (_cwd, exe, args, options) => {
    if (exe !== '/usr/bin/docker' || args[0] !== '--host' || args[1] !== 'unix:///run/docker.sock' ||
        options?.envMode !== 'replace' || !options.signal || state.fail) throw Error('sensitive output');
    if (args[2] === 'inspect' && args.at(-1) === site.redis.id && args.at(-2) === site.gateway.id)
      return [site.gateway.id + ' /sample-test-gateway ' + site.gateway.startedAt +
          ' true false false true gateway REDIS_DB=' + state.route + ' REDIS_PORT=6379 REDIS_HOST=sample-test-redis',
        site.redis.id + ' /sample-test-redis ' + (state.later ? new Date().toISOString() : site.redis.startedAt) +
          ' true false false true redis'].join('\n');
    if (args[2] === 'exec' && args[3] === site.gateway.id && args[4] === 'wget' && args.at(-1) === 'http://127.0.0.1/_/maintenance')
      return JSON.stringify({ active: state.deploy, reason: 'deploy', notice: null });
    if (args[2] === 'exec' && args[3] === site.redis.id && args[4] === 'redis-cli' && args[8] === '11') {
      if (args[9] === 'MGET') return JSON.stringify([state.value, state.notice]);
      if (args[9] === 'PTTL') return JSON.stringify(state.ttl);
    }
    throw Error('Unexpected command');
  });
  return { binding, machine, run, state };
}

it('checks exact manual holds before and after a phase without docker per lease challenge or leaking the probe', async () => {
  const { binding, run, state } = await host();
  expect(JSON.stringify(binding)).not.toContain(JSON.parse(state.value).probe);
  const result = await withUserPairMaintenance(binding, 'execute', async authority => {
    expect(run).toHaveBeenCalledTimes(6);
    for (let i = 0; i < 100; ++i) authority.check();
    expect(run).toHaveBeenCalledTimes(6);
    await authority.confirm();
    expect(run).toHaveBeenCalledTimes(12);
    return 'done';
  });
  expect(result).toBe('done');
  expect(run).toHaveBeenCalledTimes(18);
  expect(JSON.stringify(run.mock.calls)).not.toContain(JSON.parse(state.value).probe);
});

it.each(['boot', 'generation', 'redis', 'hold', 'notice', 'expiry', 'inactive', 'exception'])(
  'revokes the grant on %s without disclosing the observed lock', async failure => {
    const { binding, machine, state } = await host();
    const work = vi.fn(async () => {});
    switch (failure) {
      case 'boot': machine.bootId = randomUUID(); break;
      case 'generation': state.later = true; break;
      case 'redis': state.route = '12'; break;
      case 'hold': state.value += ' '; break;
      case 'notice': state.notice = '{}'; break;
      case 'expiry': state.ttl = 2_800_000; break;
      case 'inactive': state.deploy = false; break;
      case 'exception': state.fail = true; break;
      default: throw Error('Unknown synthetic fault');
    }
    await expect(withUserPairMaintenance(binding, 'execute', work)).rejects.toThrow(/^User pair maintenance is unconfirmed$/);
    expect(work).not.toHaveBeenCalled();
  });

it('cannot claim a successful transition after the held generation changed', async () => {
  const { binding, state } = await host();
  await expect(withUserPairMaintenance(binding, 'execute', async () => {
    state.later = true;
    return 'confirmed';
  })).rejects.toThrow(/maintenance is unconfirmed/);
});

it('latches a periodic refusal without releasing or reacquiring after a lost response', async () => {
  const { binding, run, state } = await host();
  await expect(withUserPairMaintenance(binding, 'observe', async authority => {
    state.deploy = false;
    await vi.advanceTimersByTimeAsync(3100);
    expect(authority.signal.aborted).toBe(true);
    state.deploy = true;
    expect(() => authority.check()).toThrow(/unconfirmed/);
    await authority.confirm();
  })).rejects.toThrow(/maintenance is unconfirmed/);
  expect(run.mock.calls.every(([, , args]) => !args.includes('SET') && !args.includes('DEL'))).toBe(true);
});

it('fails closed after a long event-loop pause even before periodic polling runs', async () => {
  const { binding } = await host();
  await expect(withUserPairMaintenance(binding, 'execute', async authority => {
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 11_000);
    authority.check();
  })).rejects.toThrow(/maintenance is unconfirmed/);
});

it('refuses a changed cold review, duplicate gateway, unknown field and short manual hold', async () => {
  const { binding, run } = await host();
  const maintenance = binding.maintenance;
  expect(() => userPairBinding.parse({ ...binding, intent: { ...binding.intent, coldReview: sha('other') } })).toThrow();
  expect(() => userPairBinding.parse({ ...binding, intent: { ...binding.intent, epoch: 42 } })).toThrow();
  expect(() => userPairBinding.parse({ ...binding, request: { ...binding.request, revision: 7 } })).toThrow();
  expect(() => userPairBinding.parse({ ...binding, maintenance: { ...maintenance, sites: [
    ...maintenance.sites, { ...maintenance.sites[0], stack: 'other', prefix: 'second', holdReview: sha('other') },
  ] } })).toThrow();
  expect(() => userPairBinding.parse({ ...binding, maintenance: { ...maintenance, probe: 'unexpected' } })).toThrow();
  maintenance.expiresAt = Date.now() + 900_000;
  binding.maintenanceReview = userPairMaintenanceReview(binding);
  await expect(withUserPairMaintenance(binding, 'execute', async () => {})).rejects.toThrow(/window/);
  expect(run).not.toHaveBeenCalled();
});

function worker() {
  linux(1001);
  const binding = maintenanceBinding(OMNITRON_HOME);
  const { request, intent } = binding;
  const scope = { project: 'sample', stack: 'deployed' };
  const plan = {
    instance: OMNITRON_HOME, before: { scope: 'user', ...request }, target: { artifact: request.target },
    systemPair: { hostReview: request.hostReview, residentReview: intent.review, userStops: [{ stack: 'sample/deployed' }] },
    stacks: [{ ...scope, runtimeScope: scope, enabled: true, apps: [{ name: 'api' }],
      selection: { kind: 'release' }, infrastructureMode: 'preserve', startReview: sha('start'),
      infrastructureReview: sha('start') as string | null }],
    infrastructure: { containers: [
      { name: 'sample-test-redis', id: sha('redis') }, { name: 'sample-test-gateway', id: sha('gateway') },
    ] },
  };
  const seal = () => {
    const digest = sha(JSON.stringify(plan));
    binding.intent.coldReview = digest;
    binding.maintenanceReview = userPairMaintenanceReview(binding);
    return { plan, digest };
  };
  vi.mocked(runtime.readRuntimeUpdateReceipt).mockResolvedValue(null);
  const prepared = vi.mocked(runtime.readPreparedRuntimeUpdate).mockImplementation(async () => seal() as never);
  seal();
  return { binding, plan, prepared, seal };
}

it('ties the worker to every stopped user release, including the exact gateway and redis', async () => {
  const { binding, plan, seal } = worker();
  await checkUserMaintenanceWorkload(binding);
  plan.systemPair.userStops[0]!.stack = 'sample/different';
  seal();
  await expect(checkUserMaintenanceWorkload(binding)).rejects.toThrow(/coverage/);
});

it('rechecks the saved acceptance instead of substituting a later prepared plan on return', async () => {
  const { binding, plan, prepared, seal } = worker();
  binding.intent = { ...binding.intent, action: 'restore', applyCommandId: binding.intent.commandId, commandId: sha('return') };
  vi.mocked(runtime.readRuntimeUpdateReceipt).mockResolvedValue({ ...seal(), phase: 'accepted' } as never);
  await checkUserMaintenanceWorkload(binding);
  plan.infrastructure.containers[1]!.id = sha('other');
  vi.mocked(runtime.readRuntimeUpdateReceipt).mockResolvedValue({ ...seal(), phase: 'accepted' } as never);
  await expect(checkUserMaintenanceWorkload(binding)).rejects.toThrow(/inventory/);
  expect(prepared).not.toHaveBeenCalled();
});

it('requires the actual one-time cold admission for a previously reconciled deployment', async () => {
  const { binding, plan, seal } = worker();
  const stack = plan.stacks[0]!;
  stack.infrastructureMode = 'reconcile';
  stack.infrastructureReview = null;
  seal();
  await expect(checkUserMaintenanceWorkload(binding)).rejects.toThrow(/one-time admission/i);
  Object.assign(plan.infrastructure, { coldStackAdmissionProtocol: 1 });
  seal();
  await checkUserMaintenanceWorkload(binding);
});
