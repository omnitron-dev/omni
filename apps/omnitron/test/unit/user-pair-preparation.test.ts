import 'reflect-metadata';
import { afterEach, expect, it, vi } from 'vitest';
import { releaseCommand } from '@xec-sh/ops/release';
import * as fence from '../../src/commands/legacy-stage-fence.js';
import { withUserPairPreparationMaintenance } from '../../src/commands/user-pair-maintenance.js';
import { prepareReviewedUserPair, reviewedUserPair, userPairPreparationReview, userPairProposal } from '../../src/commands/user-pair-preparation.js';
import { prepareUserPairUpdate } from '../../src/commands/user-pair-update.js';
import { OMNITRON_HOME } from '../../src/config/defaults.js';
import { readPreparedRuntimeUpdate } from '../../src/daemon/runtime-update.js';
import { userPairBinding } from '../../src/services/user-pair-binding.js';
import { userPairMaintenanceReview } from '../../src/services/user-pair-maintenance-schema.js';
import { maintenanceBinding, sha } from './fleet-user-transition.fixture.js';

vi.mock('../../src/commands/user-pair-update.js', () => ({ prepareUserPairUpdate: vi.fn() }));
vi.mock('@xec-sh/ops/release', () => ({ releaseCommand: vi.fn() }));
vi.mock('../../src/daemon/runtime-update.js', () => ({
  readPreparedRuntimeUpdate: vi.fn(), readRuntimeUpdateReceipt: async () => null,
  runtimeUpdatePlanDigest: (input: unknown) => sha(JSON.stringify(input)),
}));
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.useRealTimers();
});

function setup() {
  const { recipient, machineIdSha256, receiverArtifact, qualification, account, maintenance, request, intent } =
    maintenanceBinding(OMNITRON_HOME);
  const { owner, guardian, backend, target, revision } = request;
  const { ownerId, epoch, ownerPid, guardianPid, backendPid } = intent;
  const scope = { project: 'sample', stack: 'deployed' };
  const input = userPairProposal.parse({
    scope: 'user', activationAuthorized: false, recipient, machineIdSha256, receiverArtifact, qualification,
    account, maintenance, request: { owner, guardian, backend, target, revision },
    generation: { ownerId, epoch, ownerPid, guardianPid, backendPid },
    stackReviews: [{ stack: 'sample/deployed', digest: sha('stop'), definitionSha256: sha('definition'), revision: 0 }],
  });
  const hostReview = userPairPreparationReview(input);
  const controller = new AbortController();
  const lease = { signal: controller.signal, check: vi.fn((_fresh?: boolean) => {}) };
  const site = maintenance.sites[0]!;
  const plan = {
    instance: OMNITRON_HOME, before: { scope: 'user', ...input.request }, target: { artifact: target },
    systemPair: { hostReview, residentReview: sha('resident'), userStops: structuredClone(input.stackReviews) },
    stacks: [{ ...scope, runtimeScope: scope, enabled: true, apps: [{ name: 'api' }],
      selection: { kind: 'release' }, infrastructureMode: 'preserve', startReview: sha('start'), infrastructureReview: sha('start') }],
    infrastructure: { containers: [
      { name: 'sample-test-redis', id: site.redis.id }, { name: 'sample-test-gateway', id: site.gateway.id },
    ] },
  };
  const prepared = { protocol: 1, digest: sha(JSON.stringify(plan)), plan };
  Object.defineProperty(process, 'platform', { value: 'linux' });
  for (const key of ['getuid', 'geteuid', 'getgid', 'getegid'] as const) vi.spyOn(process, key).mockReturnValue(account.uid);
  const read = vi.mocked(readPreparedRuntimeUpdate).mockResolvedValue(structuredClone(prepared) as never);
  const prepare = vi.mocked(prepareUserPairUpdate).mockImplementation(async (grant, request, stops) => {
    expect(grant.current()).toStrictEqual({ ...input.generation, hostReview, action: 'review' });
    expect(request).toStrictEqual({ ...input.request, hostReview });
    expect(stops).toStrictEqual(input.stackReviews);
    return prepared as never;
  });
  const run = () => prepareReviewedUserPair(input, lease);
  return { input, hostReview, controller, lease, prepared, read, prepare, run };
}

it('requires a live hold for a preparation and time for a separate execution after it', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { input } = setup();
  for (const k of ['getuid', 'geteuid'] as const) vi.mocked(process[k]!).mockReturnValue(0);
  const { maintenance, machineIdSha256 } = input;
  vi.spyOn(fence, 'readStageMachineIdentity').mockReturnValue({ bootId: maintenance.bootId, machineIdSha256 });
  const site = maintenance.sites[0]!;
  const since = Math.floor(Date.now() / 1000) - 30;
  const hold = JSON.stringify({ reason: 'deploy', release: 'by-hand', since, eta: since + 3600, probe: 'e'.repeat(48) });
  site.holdReview = sha(hold);
  let active = true;
  const docker = vi.mocked(releaseCommand).mockImplementation(async (_, _exe, args) => {
    if (args[2] === 'inspect') return [
      site.gateway.id + ' /sample-test-gateway ' + site.gateway.startedAt +
        ' true false false true gateway REDIS_DB=11 REDIS_PORT=6379 REDIS_HOST=sample-test-redis',
      site.redis.id + ' /sample-test-redis ' + site.redis.startedAt + ' true false false true redis',
    ].join('\n');
    if (args[4] === 'wget') return JSON.stringify({ active, reason: 'deploy' });
    if (args[9] === 'PTTL') return '3400000';
    if (args[9] === 'MGET') return JSON.stringify([hold, null]);
    throw Error('Unexpected operation');
  });
  const prepare = vi.fn(async () => 'candidate');
  await expect(withUserPairPreparationMaintenance(input, prepare)).resolves.toBe('candidate');
  expect(docker).toHaveBeenCalledTimes(12);
  active = false;
  await expect(withUserPairPreparationMaintenance(input, prepare)).rejects.toThrow(/maintenance is unconfirmed/);
  expect(prepare).toHaveBeenCalledTimes(1);
  active = true;
  await expect(withUserPairPreparationMaintenance(input, async () => {
    vi.setSystemTime(Date.now() + 1_000_000);
  })).rejects.toThrow(/insufficient remaining/);
  await expect(withUserPairPreparationMaintenance(input, prepare)).rejects.toThrow(/window/);
  expect(prepare).toHaveBeenCalledTimes(1);
});

it('creates only a review lease, then binds both local reviews, the run command and the hold without placeholders', async () => {
  const { input, hostReview, lease, prepared, read, prepare, run } = setup();
  expect(userPairBinding.safeParse(input).success).toBe(false);
  const result = await run();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(lease.check.mock.calls.filter(([fresh]) => fresh)).toHaveLength(3);
  expect(userPairProposal.safeParse(result).success).toBe(false);
  const review = prepared.plan.systemPair.residentReview;
  const commandId = sha(JSON.stringify(['user-pair-apply@1', hostReview, review, prepared.digest]));
  expect(result.intent).toStrictEqual({ ...input.generation, action: 'apply', hostReview, review,
    coldReview: prepared.digest, commandId });
  expect(result.maintenanceReview).toBe(userPairMaintenanceReview(result));
  expect(reviewedUserPair(input, JSON.parse(JSON.stringify(result)))).toStrictEqual(result);
  expect(await run()).toStrictEqual(result);
});

it('refuses supplied reviews, authorization, missing scopes, ambiguous PIDs or foreign releases', () => {
  const { input } = setup();
  for (const diff of [
    { activationAuthorized: true }, { hostReview: sha('foreign') }, { intent: {} }, { maintenanceReview: sha('x') },
    { request: { ...input.request, hostReview: sha('wrong') } }, { request: { ...input.request, guardian: sha('x') } },
    { stackReviews: [] }, { stackReviews: [...input.stackReviews, ...input.stackReviews] },
    { stackReviews: [{ ...input.stackReviews[0], stack: 'sample/remote' }] },
    { generation: { ...input.generation, ownerPid: input.generation.backendPid } },
  ]) expect(userPairProposal.safeParse({ ...input, ...diff }).success).toBe(false);
});

it('compares pinned facts at the operator and refuses a relabelled reply', async () => {
  const { input, hostReview, run } = setup();
  const result = await run();
  for (const change of [
    { qualification: sha('other') }, { receiverArtifact: sha('other') }, { machineIdSha256: sha('other') },
    { account: { ...input.account, uid: 700 } }, { generation: { ...input.generation, epoch: 6 } },
    { request: { ...input.request, revision: 10 } }, { maintenance: { ...input.maintenance, expiresAt: input.maintenance.expiresAt - 1 } },
    { stackReviews: [{ ...input.stackReviews[0]!, definitionSha256: sha('other') }] },
  ]) {
    const other = { ...input, ...change };
    expect(userPairPreparationReview(other)).not.toBe(hostReview);
    expect(() => reviewedUserPair(other, result)).toThrow();
  }
  for (const diff of [{ commandId: sha('another') }, { action: 'restore' as const, applyCommandId: sha('previous') },
    { coldReview: sha('other') }, { review: sha('other') }]) {
    const reply = { ...result, intent: { ...result.intent, ...diff } };
    reply.maintenanceReview = userPairMaintenanceReview(reply);
    expect(() => reviewedUserPair(input, reply)).toThrow(/Different user pair/);
  }
});

it('refuses a replaced stop or a changed retained document before exporting its digest', async () => {
  const { run, prepared, read } = setup();
  const stop = prepared.plan.systemPair.userStops[0]!;
  stop.revision++;
  await expect(run()).rejects.toThrow(/stop approvals/);
  expect(read).not.toHaveBeenCalled();
  stop.revision--;
  read.mockResolvedValue({ ...prepared, digest: sha('other') } as never);
  await expect(run()).rejects.toThrow(/maintenance workload/);
});

it('checks the full stored workload including a foreign gateway even with a matching cold digest', async () => {
  const { run, prepared, read } = setup();
  prepared.plan.infrastructure.containers[1]!.id = sha('foreign');
  prepared.digest = sha(JSON.stringify(prepared.plan));
  read.mockResolvedValue(prepared as never);
  await expect(run()).rejects.toThrow(/inventory/);
});

it('does not return a grant after a lease revocation or scope change during preparation', async () => {
  const { controller, lease, input, prepared, read, run } = setup();
  lease.check.mockImplementation(fresh => { if (fresh) input.generation.epoch++; });
  await expect(run()).rejects.toThrow(/preparation changed/);
  input.generation.epoch--;
  lease.check.mockReset();
  read.mockImplementationOnce(async () => { controller.abort(Error('revoked')); return prepared as never; });
  await expect(run()).rejects.toThrow(/revoked/);
  await expect(run()).rejects.toThrow(/revoked/);
});
