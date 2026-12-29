import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { afterEach, expect, it, vi } from 'vitest';
import { checkDeliveryReply, deliverToRegisteredHost } from '../../src/services/fleet-delivery.js';
import { importDelivery, loadDelivery, sha, type DeliveryRequest } from '../../src/services/fleet-delivery-inputs.js';
import { stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';
import { loadTransition, readTransitionJournal, runFleetTransition } from '../../src/services/fleet-system-transition.js';
import type { FleetTransitionRequest } from '../../src/shared/dto/nodes.js';
import { runWithAuth } from '../../src/services/auth-context.js';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';
import type { RemoteDeployer } from '../../src/services/remote-deployer.service.js';
import { systemPairHandoffFixture } from './systemd-pair-plan.fixture.js';

const local = vi.hoisted(() => ({ home: '' }));
vi.mock('../../src/config/defaults.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/config/defaults.js')>(),
  get OMNITRON_HOME() { return local.home; },
}));
const temp: string[] = [];
afterEach(() => { for (const dir of temp.splice(0)) fs.rmSync(dir, { recursive: true }); });
const compact = (value: unknown) => Buffer.from(JSON.stringify(value));
const pretty = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');

async function setup(isPlan = false) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fleet-inputs-'));
  temp.push(home);
  const source = path.join(home, 'operator');
  fs.mkdirSync(source, { mode: 0o700 });
  const write = (file: string, bytes: Buffer) => {
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    return file;
  };
  const { raw } = systemPairHandoffFixture();
  const bytes = Buffer.from('opaque archive bytes');
  const operator = sha('operator').slice(0, 40), operatorDigest = sha('runtime');
  const native = compact({ schema: 1, commit: operator, previous: raw.candidate.commit, runId: 42, attempt: 1,
    node: raw.candidate.node, runtime: operatorDigest, platform: 'linux', arch: 'x64', archive: sha(bytes), bytes: bytes.length });
  const proof = pretty({ schema: 2, intent: randomUUID(), workflow: operator, run: '43', attempt: '2',
    mixed: { hostReview: sha('a'), review: sha('b'), stacks: 2, applications: 2, revisions: [10, 11, 12] },
    retained: { hostReview: sha('c'), review: sha('d'), stacks: 3, applications: 3, revisions: [13, 13, 13] },
    finalRevision: 14, operator, operatorDigest, builds: [raw.ownerBaseline, raw.baseline, raw.candidate],
    applied: true, restored: true, resultSha256: sha('result') });
  const descriptor = compact({ schema: 1, kind: 'system-transition-operator', activationAuthorized: false,
    operator, operatorDigest, nativeSha256: sha(native), archiveSha256: sha(bytes), bytes: bytes.length, proofSha256: sha(proof) });
  for (const [name, data] of Object.entries({ 'runtime.tgz': bytes, 'operator.json': descriptor,
    'NATIVE.json': native, 'system-transition-proof.json': proof })) write(path.join(source, name), data);
  const target = { registrationId: raw.host.nodeId, host: 'machine.invalid', username: 'root', expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43) };
  const pin = stageFenceRecipient(target);
  const hostReview = sha(compact(raw)), planSha256 = sha(pretty(raw));
  const plan = compact({ schema: 1, kind: 'system-transition-plan', activationAuthorized: false,
    operator, operatorDigest, planSha256, hostReview });
  const options = isPlan ? { planDescriptor: write(path.join(home, 'descriptor'), plan),
    hostPlan: write(path.join(home, 'host'), pretty(raw)) } : {};
  const inboxId = randomUUID(), receiverArtifact = sha('inspector'), operatorReview = sha(descriptor);
  const account = 'worker', state = '/srv/work', instance = '/srv/work';
  const binding = { schema: 1, inboxId, receiverArtifact, operatorReview, ...pin, account, state, instance,
    ...(isPlan && { planReview: sha(plan) }) };
  const file = write(path.join(home, 'binding'), pretty(binding));
  const { manifest } = await importDelivery(file, source, options, home);
  const recipient = { schema: 1, kind: 'system-delivery-recipient', activationAuthorized: false, ...pin, operatorReview,
    machineSha256: sha('machine'), account, uid: 1001, gid: 1001, group: 'group', instance, state, anchor: '1:22',
    ownerUnitSha256: sha('owner'), guardianUnitSha256: sha('guardian') };
  const review = sha(compact(recipient));
  const base = { activationAuthorized: false, review, recipient };
  const root = '/var/lib/omnitron-system-delivery/';
  const dir = root + 'operator-' + review;
  const final = { ...base, inboxId, operator, operatorDigest, node: dir + '/node', cli: dir + '/runtime/packages/0/dist/cli/omnitron.js',
    ...(isPlan ? { phase: 'plan-verified', planReview: sha(plan), hostReview, planSha256,
      planFile: root + 'plan-' + review + '-' + sha(plan) + '/host.json' } : { phase: 'operator-verified' }) };
  const steps: string[] = [];
  const authority = { confirm: vi.fn(async () => pin), resolve: vi.fn(async () => target), audit: vi.fn(async () => {}) };
  const respond = vi.fn((op: string) => {
    if (op === 'review') return { ...base, phase: 'reviewed' };
    if (op === 'inbox' || op === 'inbox-status') return { ...base, phase: 'inbox-ready', inboxId,
      ...(isPlan && { planReview: sha(plan) }) };
    return final;
  });
  const channel = {
    admitMaintenanceRuntime: vi.fn(async () => {}),
    underLease: async (_target, _purpose, run) => { steps.push('lease'); return run(); },
    readFromNode: async (_, cmd) => {
      expect(cmd).toContain('/root/.omnitron-maintenance/runtime/releases/' + receiverArtifact + '/node');
      const op = /service system-delivery ([-a-z]+)/.exec(cmd)![1]!;
      expect(cmd.includes('--inbox-id')).toBe(op.startsWith('inbox'));
      expect(cmd.includes('--input')).toBe(['operator', 'plan'].includes(op));
      steps.push(op);
      return { code: 0, stdout: JSON.stringify({ ok: true, data: respond(op) }), stderr: '' };
    },
    uploadToNode: async (_, local, remote) => {
      expect(remote).toBe('/var/lib/omnitron-system-inbox/' + inboxId + '/' + path.basename(local));
      expect(fs.statSync(local).mode & 0o7777).toBe(0o600);
      steps.push(path.basename(local));
    },
  } satisfies Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'uploadToNode' | 'readFromNode'>;
  const request: DeliveryRequest = { operation: isPlan ? 'plan' : 'operator', manifest, inboxId, review };
  const send = (override: Partial<DeliveryRequest> = {}) =>
    deliverToRegisteredHost({ ...request, ...override }, authority, channel, home);
  return { send, steps, authority, pin, target, request, respond, channel, home, final, file, source, options };
}

it('requires the exact receiver in the Linux catalog before taking the deployment lease', async () => {
  const { channel, target, steps, send } = await setup();
  channel.admitMaintenanceRuntime.mockRejectedValueOnce(Error('unverified receiver'));
  await expect(send()).rejects.toThrow('unverified receiver');
  expect(channel.admitMaintenanceRuntime).toHaveBeenCalledExactlyOnceWith(target, sha('inspector'));
  expect(steps).toEqual([]);
});

it.each([false, true])('binds the checked CLI reply to the exact original inbox and operation (plan %s)', async isPlan => {
  const { request, home, final, respond, send } = await setup(isPlan);
  const input = await loadDelivery(request, home);
  expect(checkDeliveryReply(input, request.operation, final)).toEqual(final);
  for (const drift of [{ inboxId: randomUUID() }, { phase: 'reviewed' }, { planReview: sha('other') },
    { activationAuthorized: true }, { recipient: { ...final.recipient, account: 'other' } }]) {
    expect(() => checkDeliveryReply(input, request.operation, { ...final, ...drift })).toThrow();
  }
  const status = respond('inbox-status');
  expect(() => checkDeliveryReply(input, 'inbox-status', { ...status, inboxId: randomUUID() })).toThrow();
  const original = respond.getMockImplementation()!;
  respond.mockImplementation(op => op === 'inspect' ? { ...final, inboxId: randomUUID() } : original(op));
  await expect(send({ operation: 'inspect' })).rejects.toThrow('No verified');
});

it('requires administrator authorization and never accepts a source or endpoint in RPC', async () => {
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'deliverSystemInputs').roles).toEqual(['admin']);
  const { send, steps, request, file, source, options, home } = await setup();
  await expect(send({ ...request, source } as DeliveryRequest)).rejects.toThrow();
  await expect(send({ inboxId: '../bad' })).rejects.toThrow();
  await expect(send({ manifest: sha('different') })).rejects.toThrow();
  await expect(send({ operation: 'plan' })).rejects.toThrow();
  await expect(importDelivery(file, source, options, home)).rejects.toThrow();
  expect(steps).toEqual([]);
});

it.each([false, true])('delivers exactly one inventory under one lease and independently inspects it (plan %s)', async isPlan => {
  const { send, steps, final } = await setup(isPlan);
  await expect(send({ operation: 'review', review: undefined })).resolves.toMatchObject({ phase: 'reviewed' });
  expect(steps.splice(0)).toEqual(['lease', 'review']);
  await expect(send()).resolves.toEqual(final);
  expect(steps.splice(0)).toEqual(['lease', 'review', 'inbox', ...(isPlan ? ['plan.json', 'host.json', 'plan'] :
    ['operator.json', 'NATIVE.json', 'system-transition-proof.json', 'runtime.tgz', 'operator']), 'inspect']);
  await expect(send()).rejects.toThrow('Do not resend');
  expect(steps).toEqual(['lease', 'review']);
});

it('stops if the registration changes mid-transfer and never invokes the installer', async () => {
  const { send, steps, channel, authority, pin } = await setup();
  const upload = channel.uploadToNode;
  channel.uploadToNode = async (...args) => {
    await upload(...args);
    authority.confirm.mockResolvedValue({ ...pin, endpointSha256: sha('drift') });
  };
  await expect(send()).rejects.toThrow('Unconfirmed');
  expect(steps).toEqual(['lease', 'review', 'inbox', 'operator.json']);
});

it('rejects revoked authority, a changed destination and a wrong review before inbox allocation', async () => {
  const { send, steps, target, authority } = await setup();
  authority.confirm.mockRejectedValueOnce(Error('expired'));
  await expect(send()).rejects.toThrow('expired');
  authority.resolve.mockResolvedValueOnce({ ...target, host: 'different.invalid' });
  await expect(send()).rejects.toThrow('endpoint');
  await expect(send({ review: sha('wrong') })).rejects.toThrow();
  expect(steps).toEqual(['lease', 'review']);
});

it('rejects an altered archive and a symlink before resolving a target', async () => {
  const { home, request, authority, send } = await setup();
  const { dir } = await loadDelivery(request, home);
  const file = path.join(dir, 'runtime.tgz');
  fs.writeFileSync(file, 'changed');
  await expect(send()).rejects.toThrow();
  fs.renameSync(file, file + '.old');
  fs.symlinkSync(file + '.old', file);
  await expect(send()).rejects.toThrow();
  expect(authority.confirm).not.toHaveBeenCalled();
});

it.each(['inbox', 'operator'])('a lost %s acknowledgement permits only observation', async lost => {
  const { respond, send, steps } = await setup();
  const original = respond.getMockImplementation()!;
  respond.mockImplementation(op => {
    if (op === lost) throw Error('lost');
    return original(op);
  });
  await expect(send()).rejects.toThrow();
  steps.splice(0);
  await expect(send()).rejects.toThrow();
  expect(steps.splice(0)).toEqual(['lease', 'review']);
  await send({ operation: lost === 'inbox' ? 'inbox-status' : 'inspect' });
  expect(steps).toEqual(['lease', 'review', lost === 'inbox' ? 'inbox-status' : 'inspect']);
});

it('runs the administrative RPC through the enrolled endpoint with a required audit and session rechecks', async () => {
  const { home, target, request, channel, steps, final } = await setup();
  local.home = home;
  const record = vi.fn(async () => {});
  const principal = { userId: 'admin', roles: ['admin'], metadata: { sessionId: 'first' } };
  const validateSession = vi.fn(async () => ({ id: 'admin', role: 'admin' }));
  const manager = { meshIdentity: () => 'stable', nodeToDeployTarget: async () => target };
  const rpc = new NodeManagerRpcService(manager as never, { record } as never, undefined, { validateSession } as never);
  rpc.setRemoteDeployer(channel as unknown as RemoteDeployer);
  const invoke = () => runWithAuth(principal as never, () => rpc.deliverSystemInputs(request));
  record.mockRejectedValueOnce(Error('audit unavailable'));
  await expect(invoke()).rejects.toThrow('audit unavailable');
  expect(steps).toEqual([]);
  await expect(invoke()).resolves.toEqual(final);
  expect(validateSession.mock.calls.length).toBeGreaterThan(10);
  expect(record).toHaveBeenLastCalledWith(expect.objectContaining({
    action: 'node.system-delivery.operator', resourceId: request.inboxId, outcome: 'ok',
    details: expect.objectContaining({ phase: 'operator-verified' }),
  }), true);
  expect(steps.at(-1)).toBe('inspect');
});

it('requires a separately confirmed inspection and withholds success on a mismatched operator', async () => {
  const { respond, send, final, home, request } = await setup();
  const original = respond.getMockImplementation()!;
  respond.mockImplementation(op => op === 'inspect' ? { ...final, operatorDigest: sha('different') } : original(op));
  await expect(send()).rejects.toThrow('Unconfirmed delivery');
  const { dir } = await loadDelivery(request, home);
  expect(fs.existsSync(path.join(dir, 'attempt.json'))).toBe(true);
  expect(fs.existsSync(path.join(dir, 'verified.json'))).toBe(false);
});

async function transitionCase() {
  const { home, request, send, final, channel, authority, steps, pin } = await setup(true);
  await send();
  steps.length = 0;
  const { manifest, inboxId, review } = request;
  const prepare: FleetTransitionRequest = { operation: 'prepare', manifest, inboxId, recipientReview: review!, revision: 24 };
  const { binding } = await loadTransition(prepare, home);
  const result = { review: sha('transition'), residentReview: sha('resident'), nativeReview: sha('native'),
    hostReview: binding.hostReview, stacks: binding.stacks, applications: binding.apps.length,
    containers: binding.resources.containers.length };
  const apply = { ...prepare, operation: 'apply' as const, review: result.review };
  const recover = { ...apply, operation: 'recover' as const };
  const observe = vi.fn((op: string): unknown => op === 'inspect-return' ? { ...final, phase: 'return-verified' } : final);
  const issue = vi.fn((op: string) => ({ code: 0, data: { ...result, phase: op === 'prepare' ? 'prepared' :
    op === 'apply' ? 'accepted' : 'rolled-back' } }));
  const read: typeof channel.readFromNode = async (_, command) => {
    const inspect = /service system-delivery ([-a-z]+)/.exec(command);
    if (inspect) {
      steps.push(inspect[1]!);
      return { code: 0, stdout: JSON.stringify({ ok: true, data: observe(inspect[1]!) }), stderr: '' };
    }
    const op = /'system-transition' '(prepare|apply|recover)'/.exec(command)![1]!;
    expect(command).toContain("'" + final.node + "' '" + final.cli + "'");
    expect(command).toContain("'--revision' '24' '--plan' '" + ('planFile' in final && final.planFile) + "'");
    expect(command.includes("'--review' '" + result.review + "'")).toBe(op !== 'prepare');
    steps.push(op);
    const { code, data } = issue(op);
    return { code, stdout: JSON.stringify({ ok: true, data }), stderr: '' };
  };
  const run = (q: FleetTransitionRequest) => runFleetTransition(q, authority, { ...channel, readFromNode: read }, home);
  return { run, issue, observe, result, apply, prepare, recover, steps, home, authority, pin, final };
}

it('reconstructs the operation from the private controller journal without a second dispatch', async () => {
  const { run, steps, home, prepare, apply, recover, result } = await transitionCase();
  const read = () => readTransitionJournal(prepare, home);
  expect(await read()).toMatchObject({ phase: 'delivered', manifest: prepare.manifest, revision: 24 });
  expect(steps).toEqual([]);
  await run(prepare);
  expect(await read()).toMatchObject({ phase: 'prepared', receipt: { ...result, phase: 'prepared' } });
  await expect(readTransitionJournal({ ...prepare, revision: 25 }, home)).rejects.toThrow();
  await expect(readTransitionJournal({ ...prepare, manifest: sha('other') }, home)).rejects.toThrow();
  await run(apply);
  const confirmed = await read();
  expect(confirmed).toMatchObject({ phase: 'accepted', receipt: { ...result, phase: 'accepted' } });
  expect(await read()).toEqual(confirmed);
  expect(steps.filter(op => op === 'apply')).toHaveLength(1);
  await run(recover);
  expect(await read()).toMatchObject({ phase: 'rolled-back', receipt: { phase: 'rolled-back' } });
});

it('never selects another apply after a lost response or a crash between controller writes', async () => {
  const { run, home, issue, prepare, apply } = await transitionCase();
  const { delivery } = await loadTransition(prepare, home);
  await run(prepare);
  issue.mockImplementationOnce(() => { throw Error('disconnected'); });
  await expect(run(apply)).rejects.toThrow('unconfirmed');
  const read = () => readTransitionJournal(prepare, home);
  expect(await read()).toMatchObject({ phase: 'unconfirmed', pending: 'apply' });
  fs.unlinkSync(path.join(delivery.dir, 'transition-apply-attempt.json'));
  expect(await read()).toMatchObject({ phase: 'unconfirmed', pending: 'apply' });
  expect(issue).toHaveBeenCalledTimes(2);
});

it('retains an audited abort of a return before the first effect without authorizing another return', async () => {
  const { run, issue, prepare, apply, recover, result, home } = await transitionCase();
  await run(prepare);
  issue.mockImplementationOnce(() => { throw Error('lost'); });
  await expect(run(apply)).rejects.toThrow('unconfirmed');
  issue.mockReturnValueOnce({ code: 1, data: { ...result, phase: 'aborted' } });
  expect(await run(recover)).toMatchObject({ phase: 'aborted' });
  expect(await readTransitionJournal(prepare, home)).toMatchObject({ phase: 'aborted' });
  await expect(run(recover)).rejects.toThrow('already dispatched');
});

it('requires the final prepare audit even for direct apply', async () => {
  const { run, prepare, apply, home, steps, authority } = await transitionCase();
  authority.audit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('audit unavailable'));
  await expect(run(prepare)).rejects.toThrow('unconfirmed');
  await expect(run(apply)).rejects.toThrow();
  expect(await readTransitionJournal(prepare, home)).toMatchObject({ phase: 'unconfirmed', pending: 'prepare' });
  expect(steps).not.toContain('apply');
});

it('does not promote a native result after a failed final audit to an accepted transition', async () => {
  const { run, home, authority, prepare, apply, recover, steps } = await transitionCase();
  await run(prepare);
  authority.audit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('audit unavailable'));
  await expect(run(apply)).rejects.toThrow('unconfirmed');
  expect(await readTransitionJournal(prepare, home)).toMatchObject({
    phase: 'unconfirmed', pending: 'apply', receipt: { phase: 'prepared' },
  });
  await expect(run(apply)).rejects.toThrow('already dispatched');
  expect(steps.filter(op => op === 'apply')).toHaveLength(1);
  await run(recover);
  expect(await readTransitionJournal(prepare, home)).toMatchObject({ phase: 'rolled-back' });
});

it('rejects incomplete, forged and orphaned journal results', async () => {
  const { run, home, prepare, apply } = await transitionCase();
  const { delivery } = await loadTransition(prepare, home);
  const read = () => readTransitionJournal(prepare, home);
  await run(prepare);
  await run(apply);
  const output = path.join(delivery.dir, 'transition-apply-result.json');
  const original = fs.readFileSync(output, 'utf8');
  fs.writeFileSync(output, JSON.stringify({ ...JSON.parse(original), applications: 9999 }));
  await expect(read()).rejects.toThrow('receipt');
  fs.writeFileSync(output, original);
  fs.unlinkSync(path.join(delivery.dir, 'transition-apply-attempt.json'));
  await expect(read()).rejects.toThrow('Inconsistent');
  fs.unlinkSync(path.join(delivery.dir, 'verified.json'));
  await expect(read()).rejects.toThrow();
});

it('binds every issued transition to its own passive inspection and prepared receipt', async () => {
  const { run, result, steps, prepare, apply, recover } = await transitionCase();
  await expect(run(apply)).rejects.toThrow();
  await expect(run(prepare)).resolves.toEqual({ ...result, phase: 'prepared' });
  await expect(run(prepare)).rejects.toThrow('already dispatched');
  await expect(run({ ...apply, revision: 25 })).rejects.toThrow();
  await expect(run({ ...apply, review: sha('other') })).rejects.toThrow();
  await expect(run(recover)).rejects.toThrow();
  await expect(run(apply)).resolves.toEqual({ ...result, phase: 'accepted' });
  await expect(run(recover)).resolves.toEqual({ ...result, phase: 'rolled-back' });
  await expect(run(recover)).rejects.toThrow('already dispatched');
  expect(steps).toEqual(['lease', 'inspect', 'prepare', 'lease', 'inspect', 'apply', 'lease', 'inspect-return', 'recover', 'inspect']);
});

it('withholds recovery success until the original units pass the normal inspection again', async () => {
  const { run, prepare, apply, recover, observe, final, issue } = await transitionCase();
  await run(prepare);
  await run(apply);
  observe.mockReturnValueOnce({ ...final, phase: 'return-verified' }).mockReturnValueOnce({ ...final, phase: 'return-verified' });
  await expect(run(recover)).rejects.toThrow('Do not repeat');
  await expect(run(recover)).rejects.toThrow('already dispatched');
  expect(issue).toHaveBeenCalledTimes(3);
});

it.each(['lost', 'native', 'instance', 'inventory'])('blocks replay after an unconfirmed application (%s)', async reason => {
  const { run, prepare, apply, recover, issue, result, steps } = await transitionCase();
  await run(prepare);
  issue.mockImplementationOnce(() => {
    if (reason === 'lost') throw Error('lost reply');
    return { code: 0, data: { ...result, phase: 'accepted', ...(reason === 'native' ? { nativeReview: sha('other') } :
      reason === 'instance' ? { residentReview: sha('new') } : { applications: 99 }) } };
  });
  await expect(run(apply)).rejects.toThrow('Do not repeat');
  await expect(run(apply)).rejects.toThrow('already dispatched');
  await expect(run(recover)).resolves.toMatchObject({ phase: 'rolled-back' });
  expect(steps.filter(s => s === 'apply')).toHaveLength(1);
});

it.each(['aborted', 'rolled-back'])('preserves an unsuccessful terminal receipt (%s)', async phase => {
  const { run, issue, prepare, apply, recover, result } = await transitionCase();
  await run(prepare);
  issue.mockReturnValueOnce({ code: 1, data: { ...result, phase } });
  await expect(run(apply)).resolves.toEqual({ ...result, phase });
  await expect(run(recover)).rejects.toThrow('already stopped or returned');
});

it('checks the registration after inspection and refuses an unbound return', async () => {
  const { run, prepare, apply, recover, observe, issue, authority, pin, final } = await transitionCase();
  observe.mockImplementationOnce(() => {
    authority.confirm.mockResolvedValueOnce({ ...pin, nodeId: randomUUID() });
    return final;
  });
  await expect(run(prepare)).rejects.toThrow('before dispatch');
  expect(issue).not.toHaveBeenCalled();
  await run(prepare);
  await run(apply);
  observe.mockReturnValueOnce(final);
  await expect(run(recover)).rejects.toThrow('before dispatch');
  observe.mockReturnValueOnce({ ...final, phase: 'return-verified', inboxId: randomUUID() });
  await expect(run(recover)).rejects.toThrow('before dispatch');
  expect(issue).toHaveBeenCalledTimes(2);
});
