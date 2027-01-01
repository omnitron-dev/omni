import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { releaseCommand } from '@xec-sh/ops/release';
import { ExecutionEngine } from '@xec-sh/core';
import { operateUserHold } from '../../src/commands/user-pair-hold.js';
import * as fence from '../../src/commands/legacy-stage-fence.js';
import { requestUserHold } from '../../src/services/user-pair-hold.js';
import { meshManagementIdentity } from '../../src/cluster/mesh-link.js';
import { StackTargets } from '../../src/project/stack-targets.js';
import { ProjectService } from '../../src/services/project.service.js';
import { userHoldOrigin, userHoldInput, userHoldBytes, userHoldPurpose, userHoldInvocation, readUserHold,
  type UserHoldInput } from '../../src/services/user-pair-hold-schema.js';
import { setup, sha } from './fleet-user-transition.fixture.js';

const fake = vi.hoisted(() => ({ dir: '', purpose: '', qualification: '' }));
vi.mock('@xec-sh/ops/release', () => ({ releaseCommand: vi.fn() }));
vi.mock('node:timers/promises', async original => ({
  ...await original<typeof import('node:timers/promises')>(),
  setTimeout: async (ms: number) => { vi.setSystemTime(Date.now() + ms); },
}));
vi.mock('../../src/commands/system-delivery-site.js', async original => ({
  ...await original<typeof import('../../src/commands/system-delivery-site.js')>(), adminDirectory() {},
}));
vi.mock('../../src/commands/system-delivery-runtime.js', () => ({ verifyOperatorRuntime: async () => {} }));
vi.mock('../../src/services/user-pair-files.js', async original => ({
  ...await original<typeof import('../../src/services/user-pair-files.js')>(),
  get userPairInbox() { return fake.dir; }, readUserPairOperator() { return {}; },
}));
vi.mock('../../src/commands/user-pair-operator.js', () => ({
  installedUserOperator: () => ({ qualification: fake.qualification }), verifyUserEnrollment() {},
  guarded: async (purpose: string, timeout: number, work: (check: () => void) => Promise<unknown>) => {
    expect(purpose).toBe(fake.purpose);
    expect(timeout).toBe(300_000);
    return work(() => { expect(fake.purpose).toBe(purpose); });
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.useRealTimers();
});

function gateway() {
  const f = setup();
  vi.useFakeTimers({ toFake: ['Date'] });
  const grant = f.grant;
  const site = grant.maintenance.sites[0]!;
  fake.dir = path.join(f.home, 'inbox');
  fake.qualification = grant.qualification;
  const origin = userHoldOrigin.parse({ recipient: grant.recipient, account: grant.account, qualification: grant.qualification,
    machineIdSha256: grant.machineIdSha256, receiverArtifact: grant.receiverArtifact, requestId: randomUUID(),
    request: { owner: grant.request.owner, target: grant.request.target }, remote: { project: 'sample', stack: 'test' },
    runtime: { project: site.project, stack: site.stack } });
  vi.spyOn(fence, 'readStageMachineIdentity').mockReturnValue({ bootId: grant.maintenance.bootId, machineIdSha256: grant.machineIdSha256 });
  const state = { value: '', loss: '', replace: '', gatewayId: site.gateway.id };
  const effects: string[] = [];
  vi.spyOn(ExecutionEngine.prototype, 'execute').mockImplementation(async input => {
    const { args, stdin } = input;
    if (!args || typeof stdin !== 'string' || args[3] !== '-i' || args[4] !== site.redis.id ||
        args[9] !== '11' || args[10] !== '-X' || args[12] !== 'EVAL' || JSON.stringify(args).includes(JSON.parse(stdin).probe))
      throw Error('Invalid CAS input');
    const argv = args.map(arg => arg === args[11] ? stdin : arg);
    const action = argv[17]!;
    if (state.replace === action) state.value = 'other';
    if (argv[18] !== state.value || argv[19] !== '') return { exitCode: 0, stdout: '-1' } as never;
    if (action === 'claim' && argv[21] === '3600') state.value = argv[20]!;
    else if (action === 'release') state.value = '';
    else throw Error('Unexpected Redis command');
    effects.push(action);
    if (state.loss === action) throw Error('sensitive raw output: ' + state.value);
    return { exitCode: 0, stdout: '1' } as never;
  });
  vi.mocked(releaseCommand).mockImplementation(async (_cwd, _exe, argv) => {
    if (argv[2] === 'inspect') {
      return [state.gatewayId + ' /sample-test-gateway ' + site.gateway.startedAt +
          ' true false false true gateway REDIS_DB=11 REDIS_PORT=6379 REDIS_HOST=sample-test-redis',
        site.redis.id + ' /sample-test-redis ' + site.redis.startedAt + ' true false false true redis'].join('\n');
    }
    if (argv[2] === 'exec' && argv[3] === site.gateway.id && argv[4] === 'wget')
      return JSON.stringify({ active: !!state.value, reason: state.value ? 'deploy' : null, notice: null });
    if (argv[2] !== 'exec' || argv[3] !== site.redis.id || argv[4] !== 'redis-cli' || argv[8] !== '11')
      throw Error('Unexpected command');
    switch (argv[9]) {
      case 'EXISTS': return state.value ? '1' : '0';
      case 'GET': return JSON.stringify(state.value);
      case 'PTTL': return '3595000';
      case 'MGET': return JSON.stringify([state.value || null, null]);
      default: throw Error('Unknown command');
    }
  });
  const channel = { ...f.channel, readReceiverOutput: vi.fn(async (_target: unknown, command: string) => {
    const args = command.match(/ service user-pair-maintenance --selector ([0-9a-f]+)$/)!;
    const invocation = readUserHold(userHoldInvocation, args[1]);
    expect(userHoldPurpose(invocation)).toBe(fake.purpose);
    const data = await operateUserHold(args[1]!);
    return { code: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' };
  }), async underLease<T>(_target: unknown, purpose: string, work: () => Promise<T>) {
    fake.purpose = purpose;
    try { return await work(); } finally { fake.purpose = ''; }
  }, async confirmLease() {} };
  async function run(operation: UserHoldInput['operation'], review?: string, holdReview?: string) {
    const userHold = userHoldBytes(userHoldInput.parse({ operation, origin, review, holdReview }));
    return (await requestUserHold('sample', 'test', site.prefix, { action: operation, userHold },
      async () => f.target, channel)).userHold!;
  }
  return { state, effects, run, origin, target: f.target, channel };
}

// Exercise the actual stack resolver. The credential lookup returns an
// SSHTarget, deliberately without the registration ID used by Fleet.
function registeredGateway() {
  const { origin, target, effects, channel } = gateway();
  const { host, username, expectedHostFingerprint, registrationId: nodeId } = target;
  const ssh = { host, port: 22, username, expectedHostFingerprint };
  const recipient = { host, port: 9700, sshPort: ssh.port, fingerprint: expectedHostFingerprint, pin: sha('enrollment'),
    managementIdentity: meshManagementIdentity(nodeId, ssh) };
  const selected = { nodeId, host, port: recipient.port, pin: recipient.pin };
  const record = { revision: 4, placement: { selected } };
  vi.spyOn(StackTargets.prototype, 'inspect').mockImplementation(() => structuredClone(record) as never);
  const node = { nodeId, host, port: recipient.port };
  const project: ProjectService = Object.assign(Object.create(ProjectService.prototype), {
    loadProjectConfig: async () => ({}), resolveStack: () => ({ type: 'remote', nodes: [node] }),
    deployer: channel,
  });
  project.setReleaseRecipientResolver(id => {
    expect(id).toBe(nodeId);
    return { ...recipient };
  });
  project.setNodeCredentialResolver(async () => ({ ...ssh }));
  const run = (action: UserHoldInput['operation'], review?: string, holdReview?: string) =>
    project.stackMaintenance('sample', 'test', {
      action, userHold: userHoldBytes(userHoldInput.parse({ operation: action, origin, review, holdReview })),
    });
  return { run, origin, record, node, ssh, recipient, effects, channel };
}

it('binds the registered stack to the reviewed user operator for the full hold lifecycle', async () => {
  const { run, origin, channel, effects } = registeredGateway();
  const review = (await run('review')).userHold!.review;
  expect(channel.admitMaintenanceRuntime).toHaveBeenCalledWith(expect.objectContaining({
    registrationId: origin.recipient.nodeId, expectedHostFingerprint: origin.recipient.sshFingerprint,
  }), origin.receiverArtifact);
  const held = (await run('hold', review)).userHold!;
  expect((await run('verify', review)).userHold).toEqual(held);
  expect((await run('release', review, held.maintenance!.sites[0]!.holdReview)).userHold?.state).toBe('released');
  expect(effects).toEqual(['claim', 'release']);
});

it.each(['policy', 'endpoint', 'node', 'enrollment', 'ssh', 'revision'])(
  'refuses a changed %s before sending a reviewed gateway hold', async change => {
    const { run, origin, record, node, ssh, recipient, effects, channel } = registeredGateway();
    const review = (await run('review')).userHold!.review;
    channel.readReceiverOutput.mockClear();
    const lease = vi.spyOn(channel, 'underLease');
    if (change === 'policy') origin.recipient.nodeId = randomUUID();
    if (change === 'endpoint') origin.recipient.endpointSha256 = sha('other endpoint');
    if (change === 'node') node.nodeId = randomUUID();
    if (change === 'enrollment') recipient.pin = sha('replacement');
    if (change === 'ssh') ssh.username = 'other';
    if (change === 'revision') channel.admitMaintenanceRuntime.mockImplementationOnce(async () => { record.revision++; });
    await expect(run('hold', review)).rejects.toThrow(/recipient|enrollment|registration|endpoint|account|release/i);
    expect(lease).not.toHaveBeenCalled();
    expect(channel.readReceiverOutput).not.toHaveBeenCalled();
    expect(effects).toEqual([]);
  });

it('checks the real RPC adapter, exact CLI selector, stable gateway and private before-effect records', async () => {
  const { state, effects, run } = gateway();
  const { review } = await run('review');
  const hold = await run('hold', review);
  expect(hold.state).toBe('held');
  const holdReview = sha(state.value);
  expect(hold.maintenance?.sites[0]?.holdReview).toBe(holdReview);
  expect(JSON.stringify(hold)).not.toContain(JSON.parse(state.value).probe);
  const records = fs.readdirSync(fake.dir);
  expect(records).toHaveLength(1);
  expect(fs.readFileSync(path.join(fake.dir, records[0]!), 'utf8')).not.toContain(JSON.parse(state.value).probe);
  await expect(run('verify', review)).resolves.toEqual(hold);
  await expect(run('release', review, sha('other'))).rejects.toThrow(/unconfirmed/);
  const result = await run('release', review, holdReview);
  expect(result.state).toBe('released');
  await expect(run('verify', review)).resolves.toEqual(result);
  await expect(run('hold', review)).rejects.toThrow(/unconfirmed/);
  await expect(run('release', review, holdReview)).rejects.toThrow(/unconfirmed/);
  expect(effects).toEqual(['claim', 'release']);
});

it('can confirm a lost Redis acknowledgement through the original record without revealing the private hold', async () => {
  const { state, effects, run } = gateway();
  const { review } = await run('review');
  state.loss = 'claim';
  await expect(run('hold', review)).rejects.toThrow(/^User gateway maintenance is unconfirmed\./);
  vi.setSystemTime(Date.now() + 5000);
  const held = await run('verify', review);
  expect(held.state).toBe('held');
  state.loss = 'release';
  await expect(run('release', review, sha(state.value))).rejects.toThrow(/^User gateway maintenance is unconfirmed\./);
  await expect(run('verify', review)).resolves.toMatchObject({ state: 'released' });
  expect(effects).toEqual(['claim', 'release']);
});

it.each(['claim', 'release'])('CAS cannot overwrite a competing hold during %s', async action => {
  const { state, effects, run } = gateway();
  const { review } = await run('review');
  state.replace = action;
  if (action === 'claim') await expect(run('hold', review)).rejects.toThrow();
  else {
    await run('hold', review);
    await expect(run('release', review, sha(state.value))).rejects.toThrow();
  }
  await expect(run('verify', review)).rejects.toThrow();
  expect(state.value).toBe('other');
  expect(effects).toEqual(action === 'claim' ? [] : ['claim']);
});

it('prevents admission after a changed recipient or gateway ID', async () => {
  const { state, effects, run, target } = gateway();
  const { review } = await run('review');
  state.gatewayId = sha('different');
  await expect(run('hold', review)).rejects.toThrow();
  target.registrationId = randomUUID();
  await expect(run('review')).rejects.toThrow(/endpoint/);
  expect(effects).toEqual([]);
});
