import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import { admitRestartOnce, observeRestartProbe } from '../../src/daemon/runtime-update-host.js';
import { runtimeUpdatePlanDigest } from '../../src/daemon/runtime-update.js';
import type { BackendRuntimeStatus } from '../../src/shared/dto/backend.js';
import type { RuntimeRestartConfiguration, RuntimeUpdatePlan } from '../../src/shared/dto/runtime-update.js';

const plan: RuntimeUpdatePlan = {
  protocol: 1, instance: '/fixture', stackAdmissionProtocol: 1, backupOperations: [],
  target: { artifact: 'b'.repeat(64), commit: 'b'.repeat(40) },
  before: {
    backend: 'a'.repeat(64), owner: 'a'.repeat(64), guardian: 'a'.repeat(64), backendCommit: 'a'.repeat(40),
    ownerCommit: 'a'.repeat(40), scope: 'user', ownerId: 'incumbent', ownerPid: 21, ownerLifetime: 'fixture',
    guardianPid: 22, backendPid: 23, revision: 1, retiredPids: [], console: null, consoleCommit: null,
    processInventory: { epoch: 7, digest: 'd'.repeat(64) },
  },
  stacks: [], watches: [], excluded: [], infrastructure: { schemaScope: 'node', digest: 'e'.repeat(64), containers: [], database: null },
};

type Status = Awaited<ReturnType<Parameters<typeof observeRestartProbe>[1]>>;
function status(recovery: NonNullable<BackendRuntimeStatus['recovery']>['status'] = 'ready', backupOperations = 0): Status {
  const at = new Date(0).toISOString();
  return {
    pid: 23, instanceHome: '/fixture', retired: false, ticketId: null, runtimeRestartProtocol: 1,
    runtimeRestartAdmissionProtocol: 1, runtime: {
      mode: 'resident', handoffSupported: true, phase: 'active', epoch: 7,
      owner: { id: 'incumbent', pid: 21, startedAt: at },
      supervision: { type: 'independent', guardianPid: 22, ownerUnit: 'owner', backendUnit: 'backend' },
      connection: { status: 'connected', observedAt: at, error: null },
      recovery: { status: recovery, at, reason: recovery === 'ready' ? null : 'Checkpoint pending' },
      blockers: { backupOperations, terminalSessions: 0, fileTransfers: 0, pipelineRuns: 0, releaseBuilds: 0 },
    },
  };
}

// Unix RPC reconstructs a plain Error carrying the original enumerable fields.
const pending = (pid = 23, stage = 'controller') => Object.assign(new Error('Ownership observation pending'), {
  code: 'RUNTIME_OBSERVATION_PENDING', details: { stage, pid },
});

const configuration: RuntimeRestartConfiguration = {
  protocol: 1, ownerId: plan.before.ownerId, registryDigest: 'a'.repeat(64), inventoryDigest: 'd'.repeat(64),
  projects: [], stacks: [], watchConfig: { ...DEFAULT_ECOSYSTEM, apps: [] },
};

it('never retries an admission that reports a pending checkpoint after dispatch', async () => {
  const failure = pending();
  const service = {
    status: vi.fn(async () => status()),
    runtimeRestartPrepare: vi.fn(async () => configuration).mockRejectedValueOnce(failure),
  };
  await expect(admitRestartOnce(plan, runtimeUpdatePlanDigest(plan), configuration, service, vi.fn())).rejects.toBe(failure);
  expect(service.runtimeRestartPrepare).toHaveBeenCalledOnce();
  expect(service.status).toHaveBeenCalledOnce();
});

it('does not admit an altered plan, changed owner or unavailable certificate', async () => {
  const service = { status: vi.fn(async () => status('unavailable')), runtimeRestartPrepare: vi.fn(async () => configuration) };
  const digest = runtimeUpdatePlanDigest(plan);
  await expect(admitRestartOnce(plan, '0'.repeat(64), configuration, service, vi.fn())).rejects.toThrow();
  await expect(admitRestartOnce(plan, digest, { ...configuration, ownerId: 'other' }, service, vi.fn())).rejects.toThrow();
  expect(service.status).not.toHaveBeenCalled();
  await expect(admitRestartOnce(plan, digest, configuration, service, vi.fn())).rejects.toThrow();
  expect(service.status).toHaveBeenCalledOnce();
  expect(service.runtimeRestartPrepare).not.toHaveBeenCalled();
});

it('checks the incumbent again when a read races checkpoint invalidation', async () => {
  const read = vi.fn(async () => status()).mockResolvedValueOnce(status('pending'));
  const result = { proof: 'current' };
  const probe = vi.fn(async () => result).mockRejectedValueOnce(pending());
  await expect(observeRestartProbe(plan, read, probe, false, vi.fn(), 1000, 1)).resolves.toBe(result);
  expect(read).toHaveBeenCalledTimes(3);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(read.mock.invocationCallOrder[1]).toBeLessThan(probe.mock.invocationCallOrder[0]!);
  expect(read.mock.invocationCallOrder[2]).toBeLessThan(probe.mock.invocationCallOrder[1]!);
});

it('permits a pending checkpoint only for a review with active backups', async () => {
  const read = vi.fn(async () => status('pending', 1));
  const probe = vi.fn(async () => 'review');
  await expect(observeRestartProbe(plan, read, probe, true, vi.fn(), 1000, 1)).resolves.toBe('review');
  expect(read).toHaveBeenCalledOnce();
  expect(probe).toHaveBeenCalledOnce();
});

it('still waits for a pending checkpoint if the reviewed backup has already ended', async () => {
  const read = vi.fn(async () => status()).mockResolvedValueOnce(status('pending'));
  const probe = vi.fn(async () => 'ready');
  await expect(observeRestartProbe(plan, read, probe, true, vi.fn(), 1000, 1)).resolves.toBe('ready');
  expect(read).toHaveBeenCalledTimes(2);
  expect(probe).toHaveBeenCalledOnce();
  expect(read.mock.invocationCallOrder[1]).toBeLessThan(probe.mock.invocationCallOrder[0]!);
});

it.each([
  ['disallowed backup', status('ready', 1), false],
  ['unavailable checkpoint during backup', status('unavailable', 1), true],
  ['unavailable checkpoint', status('unavailable'), false],
] as const)('refuses %s before the probe', async (_, first, review) => {
  const read = vi.fn(async () => status()).mockResolvedValueOnce(first);
  const probe = vi.fn(async () => 'unexpected');
  await expect(observeRestartProbe(plan, read, probe, review, vi.fn(), 1000, 1)).rejects.toThrow();
  expect(read).toHaveBeenCalledOnce();
  expect(probe).not.toHaveBeenCalled();
});

const changes: Array<[string, (value: Status) => void]> = [
  ['controller PID', value => { value.pid++; }],
  ['instance', value => { value.instanceHome = '/different'; }],
  ['retirement', value => { value.retired = true; }],
  ['handoff ticket', value => { value.ticketId = 'active'; }],
  ['restart protocol', value => { value.runtimeRestartProtocol++; }],
  ['admission protocol', value => { value.runtimeRestartAdmissionProtocol++; }],
  ['owner', value => { value.runtime.owner!.id = 'replacement'; }],
  ['owner PID', value => { value.runtime.owner!.pid++; }],
  ['epoch', value => { value.runtime.epoch = 8; }],
  ['guardian', value => { value.runtime.supervision!.guardianPid++; }],
  ['connection', value => { value.runtime.connection!.status = 'owner-changed'; }],
  ['phase', value => { value.runtime.phase = 'retiring'; }],
  ['mode', value => { value.runtime.mode = 'coupled'; }],
  ['active transfer', value => { value.runtime.blockers.fileTransfers++; }],
  ['active rollout', value => { value.runtime.blockers.kernelRollouts = 1; }],
  ['missing counter', value => { delete value.runtime.blockers.backupOperations; }],
  ['invalid counter', value => { value.runtime.blockers.releasePreparations = -1; }],
];

it.each(changes)('stops retrying the read on a change to %s', async (_, change) => {
  const changed = status('pending');
  change(changed);
  const read = vi.fn(async () => status()).mockResolvedValueOnce(status()).mockResolvedValueOnce(changed);
  const probe = vi.fn(async () => 'unexpected').mockRejectedValueOnce(pending());
  await expect(observeRestartProbe(plan, read, probe, true, vi.fn(), 1000, 1)).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(2);
  expect(probe).toHaveBeenCalledOnce();
});

it.each([
  pending(24), pending(23, 'installation'), new Error('Ownership observation pending'),
  { code: 'RUNTIME_OBSERVATION_PENDING', details: { stage: 'controller', pid: 23 } },
  Object.assign(pending(), { code: 'RUNTIME_OBSERVATION_UNCONFIRMED' }),
  Object.assign(pending(), { details: { reported: pending().details } }),
  Object.assign(new Error('Connection lost'), { code: 'ECONNRESET' }),
])('does not replay a failed probe without matching private RPC evidence (%#)', async error => {
  const read = vi.fn(async () => status());
  const probe = vi.fn(async () => 'unexpected').mockRejectedValueOnce(error);
  await expect(observeRestartProbe(plan, read, probe, false, vi.fn(), 1000, 1)).rejects.toBe(error);
  expect(read).toHaveBeenCalledOnce();
  expect(probe).toHaveBeenCalledOnce();
});

it('never starts a probe after a late status even when the read eventually proves readiness', async () => {
  const response = Promise.withResolvers<Status>();
  const read = vi.fn(() => response.promise), probe = vi.fn(async () => 'unexpected');
  await expect(observeRestartProbe(plan, read, probe, false, vi.fn(), 25, 1))
    .rejects.toMatchObject({ code: 'RUNTIME_OBSERVATION_TIMEOUT' });
  response.resolve(status());
  await setImmediate();
  expect(read).toHaveBeenCalledOnce();
  expect(probe).not.toHaveBeenCalled();
});

it('treats failure to read status as unconfirmed even when the error resembles a pending probe', async () => {
  const read = vi.fn(async () => status()).mockRejectedValueOnce(pending());
  const probe = vi.fn(async () => 'unexpected');
  await expect(observeRestartProbe(plan, read, probe, false, vi.fn(), 1000, 1))
    .rejects.toMatchObject({ code: 'RUNTIME_OBSERVATION_UNCONFIRMED' });
  expect(read).toHaveBeenCalledOnce();
  expect(probe).not.toHaveBeenCalled();
});
