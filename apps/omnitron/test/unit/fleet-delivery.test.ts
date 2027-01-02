import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { afterEach, expect, it, vi } from 'vitest';
import { checkDeliveryReply, deliverToRegisteredHost } from '../../src/services/fleet-delivery.js';
import { previewRegisteredPair } from '../../src/services/fleet-system-preview.js';
import { previewFixture } from './systemd-preview.fixture.js';
import { importDelivery, loadDelivery, sha, type DeliveryRequest } from '../../src/services/fleet-delivery-inputs.js';
import { stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';
import { loadTransition, readTransitionJournal, runFleetTransition } from '../../src/services/fleet-system-transition.js';
import { loadSeal, runFleetSeal, loadRevalidation, runFleetRevalidation, checkedRevalidationReceipt } from '../../src/services/fleet-system-seal.js';
import { originalPrepare, sealEvidence, sealRequest, revalidateDigest, revalidateEvidence, revalidateRequest } from '../../src/shared/system-preview.js';
import { sealSlot } from '../../src/commands/systemd-pair-seal.js';
import { supervisedApply } from '../../src/services/fleet-transition-argv.js';
import type { FleetTransitionRequest } from '../../src/shared/dto/nodes.js';
import { runWithAuth } from '../../src/services/auth-context.js';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';
import type { RemoteDeployer } from '../../src/services/remote-deployer.service.js';
import { LeaseHeldError, LeaseUnavailableError } from '../../src/services/node-deploy-lease.js';
import { directPairFixture, systemPairHandoffFixture } from './systemd-pair-plan.fixture.js';

const local = vi.hoisted(() => ({ home: '' }));
vi.mock('../../src/config/defaults.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/config/defaults.js')>(),
  get OMNITRON_HOME() { return local.home; },
}));
const temp: string[] = [];
afterEach(() => { for (const dir of temp.splice(0)) fs.rmSync(dir, { recursive: true }); });
const compact = (value: unknown) => Buffer.from(JSON.stringify(value));
const pretty = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');

async function setup(isPlan = false, direct = false, seal?: { home?: string; nodeId?: string; renewal?: boolean }) {
  const home = seal?.home ?? fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fleet-inputs-'));
  if (!seal?.home) temp.push(home);
  const writer = seal?.renewal ? 'renewal' : seal?.home ? 'replacement' : 'operator';
  const source = path.join(home, writer);
  fs.mkdirSync(source, { mode: 0o700 });
  const write = (file: string, bytes: Buffer) => {
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    return file;
  };
  const prior = systemPairHandoffFixture().raw;
  const raw = direct ? directPairFixture().raw : prior;
  if (seal) {
    Reflect.deleteProperty(raw.pair, 'projects');
    raw.host.stacks = raw.host.stacks.slice(0, 1);
    raw.host.apps = raw.host.apps.slice(0, 1);
    raw.pair.stackReviews.stacks = raw.pair.stackReviews.stacks.slice(0, 1);
    if (seal.nodeId) Object.assign(raw.host, { nodeId: seal.nodeId });
  }
  const bytes = Buffer.from('opaque archive bytes');
  const operator = sha(writer).slice(0, 40);
  const operatorDigest = sha(writer + ' runtime');
  const native = compact({ schema: 1, commit: operator, previous: raw.candidate.commit, runId: 42, attempt: 1,
    node: raw.candidate.node, runtime: operatorDigest, platform: 'linux', arch: 'x64', archive: sha(bytes), bytes: bytes.length });
  const proof = pretty({ intent: randomUUID(), workflow: operator, run: '43', attempt: '2',
    ...(direct ? { schema: 3, builds: [raw.baseline, raw.candidate], finalRevision: 7,
      automaticReturn: { hostReview: sha('failed-host'), review: sha('failed-plan'), stacks: 3, applications: 3,
      revisions: [3, 4, 5], phase: 'rolled-back', unhealthyMs: 30_000, observations: 3, failedGenerationSha256: sha('failed') },
      direct: { hostReview: sha('direct'), review: sha('replacement'), stacks: 3, applications: 3, revisions: [5, 6, 7] } }
      : { schema: 2, builds: [prior.ownerBaseline, raw.baseline, raw.candidate], finalRevision: 14,
        mixed: { hostReview: sha('a'), review: sha('b'), stacks: 2, applications: 2, revisions: [10, 11, 12] },
        retained: { hostReview: sha('c'), review: sha('d'), stacks: 3, applications: 3, revisions: [13, 13, 13] } }),
    operator, operatorDigest,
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
  const file = write(path.join(home, seal?.home ? writer + '-binding' : 'binding'), pretty(binding));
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
    confirmLease: vi.fn(async () => {}),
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
  } satisfies Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'confirmLease' | 'uploadToNode' | 'readFromNode'>;
  const request: DeliveryRequest = { operation: isPlan ? 'plan' : 'operator', manifest, inboxId, review };
  const send = (override: Partial<DeliveryRequest> = {}) =>
    deliverToRegisteredHost({ ...request, ...override }, authority, channel, home);
  return { send, steps, authority, pin, target, request, respond, channel, home, final, file, source, options };
}

async function sealCase() {
  const original = await setup(true, true, {});
  const { home, pin, channel, authority, request, final } = original;
  const next = await setup(false, true, { home, nodeId: pin.nodeId });
  if (!('hostReview' in final)) throw Error('Missing test plan');
  await original.send();
  await next.send();
  const q = sealRequest.parse({ operation: 'review', inboxId: request.inboxId, manifest: request.manifest,
    recipientReview: request.review, revision: 6, hostReview: final.hostReview, operatorInbox: next.request.inboxId,
    operatorManifest: next.request.manifest, operatorRecipient: next.request.review });
  const initial = originalPrepare(q);
  const { delivery: { dir } } = await loadTransition(initial, home);
  const attempt = path.join(dir, 'transition-prepare-attempt.json');
  fs.writeFileSync(attempt, compact(initial), { mode: 0o600, flag: 'wx' });
  const input = await loadSeal(q, home);
  const { ownerUnitSha256, guardianUnitSha256 } = final.recipient;
  const evidence = sealEvidence.parse({ ...input.pin, stateSha256: sha('state'), priorReview: sha('prior'),
    priorHostReview: sha('prior host'), priorNativeReview: sha('native'), priorResidentReview: sha('resident'),
    sourceUnits: { ownerUnitSha256, guardianUnitSha256 }, boot: { source: input.source, mode: 'preserve', protocol: 1,
      savedStart: sha('old'), currentStart: sha('now') } });
  const slots = new Map<string, Buffer>();
  const journal = { read: (id: string) => slots.get(id), load: vi.fn(),
    append: vi.fn((id: string, bytes: Buffer) => { slots.set(id, bytes); }) };
  const calls: string[] = [];
  const faults = { lost: false, changed: false };
  const readFromNode = vi.fn<RemoteDeployer['readFromNode']>(async (_, command) => {
    const reply = (data: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' });
    if (command.includes('service system-delivery inspect'))
      return reply(command.includes(q.recipientReview) ? final : next.final);
    expect(command).toContain(next.final.cli);
    expect(command).not.toContain('system-transition');
    const encoded = /'--request' '([a-zA-Z0-9_-]+)'$/.exec(command)![1]!;
    const asked = sealRequest.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')));
    calls.push(asked.operation);
    const receipt = sealSlot(asked, evidence, journal);
    if (faults.lost) throw Error('reply unavailable');
    if (faults.changed) fs.writeFileSync(attempt, compact({ ...initial, revision: 7 }));
    return reply(receipt);
  });
  const run = (options = q) => runFleetSeal(options, authority, { ...channel, readFromNode }, home);
  return { q, calls, attempt, faults, journal, run, initial, home, dir, channel, authority, pin, original, next };
}

it('recovers a lost seal response by exact observation only, preserving the unconfirmed Fleet preparation', async () => {
  const { q, run, calls, faults, journal, initial, home, dir, channel } = await sealCase();
  const result = await run();
  expect(result.phase).toBe('reviewed');
  expect(journal.append).not.toHaveBeenCalled();
  const approved = { ...q, operation: 'seal' as const, sealReview: result.sealReview };
  faults.lost = true;
  await expect(run(approved)).rejects.toThrow('Unconfirmed preparation seal');
  faults.lost = false;
  await expect(run(approved)).rejects.toThrow();
  const observed = { ...approved, operation: 'observe' as const };
  await expect(run({ ...observed, sealReview: sha('other') })).rejects.toThrow();
  const receipt = await run(observed);
  expect(receipt).toEqual({ ...result, phase: 'sealed' });
  expect(await run(observed)).toEqual(receipt);
  expect(calls).toEqual(['review', 'seal', 'observe', 'observe']);
  expect(channel.confirmLease).toHaveBeenCalled();
  expect(journal.append).toHaveBeenCalledOnce();
  expect((await readTransitionJournal(initial, home)).pending).toBe('prepare');
  await expect(loadTransition(initial, home)).rejects.toThrow();
  expect(fs.readFileSync(path.join(dir, 'transition-seal-confirmed.json'))).toEqual(compact(receipt));
});

it('refuses a changed registration, changed attempt and a late Fleet preparation without certifying a seal', async () => {
  const { q, run, faults, journal, dir, initial, attempt } = await sealCase();
  await expect(run({ ...q, recipientReview: sha('different') })).rejects.toThrow();
  faults.changed = true;
  await expect(run()).rejects.toThrow();
  fs.writeFileSync(attempt, compact(initial));
  fs.writeFileSync(path.join(dir, 'transition-prepare-result.json'), '{}', { mode: 0o600 });
  await expect(run()).rejects.toThrow();
  expect(journal.append).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(dir, 'transition-seal-confirmed.json'))).toBe(false);
});

async function revalidationCase() {
  const source = await sealCase();
  const { dir, home, authority, pin, channel, original, next } = source;
  const reviewed = await source.run();
  const seal = await source.run({ ...source.q, operation: 'seal', sealReview: reviewed.sealReview });
  const operator = await setup(false, true, { home, nodeId: pin.nodeId, renewal: true });
  await operator.send();
  const q = revalidateRequest.parse({ ...source.q, sealReview: seal.sealReview, renewalInbox: operator.request.inboxId,
    renewalManifest: operator.request.manifest, renewalRecipient: operator.request.review });
  const input = await loadRevalidation(q, home);
  const evidence = revalidateEvidence.parse({ seal, renewalInbox: q.renewalInbox, renewalManifest: q.renewalManifest,
    renewalRecipient: q.renewalRecipient, renewal: { protocol: 1, scope: input.scope, runtime: input.scope,
      previous: sha('previous'), current: sha('current'), launch: 'renew', applied: false, digest: sha('review'),
      savedStart: seal.evidence.boot.savedStart, currentStart: seal.evidence.boot.currentStart,
      containers: [{ ...input.resources.containers[0], changed: true }] } });
  const intent = path.join(dir, 'transition-revalidate-attempt.json');
  const confirmed = path.join(dir, 'transition-revalidate-confirmed.json');
  const sealed = path.join(dir, 'transition-seal-confirmed.json');
  const calls: string[] = [];
  const fault = { lost: false, target: false, scope: false, receipt: false, lease: false };
  const readFromNode = vi.fn<RemoteDeployer['readFromNode']>(async (_, command, timeout) => {
    const reply = (data: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' });
    if (command.includes('service system-delivery inspect')) {
      const site = [original, next, operator].find(row => command.includes(row.final.review))!;
      return reply(site === operator && fault.target ? next.final : site.final);
    }
    expect(command).toContain(operator.final.cli);
    expect(command).toContain("'service' 'system-revalidate'");
    expect(command).toContain("'--plan-review' '" + input.delivery.b.planReview + "'");
    const encoded = /'--request' '([a-zA-Z0-9_-]+)'$/.exec(command)![1]!;
    const asked = revalidateRequest.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')));
    calls.push(asked.operation);
    expect(timeout).toBe(asked.operation === 'apply' ? 1_200_000 : 600_000);
    if (asked.operation === 'apply') expect(fs.readFileSync(intent)).toEqual(compact(asked));
    if (fault.lost) throw Error('Lost response');
    if (fault.lease) channel.confirmLease.mockRejectedValueOnce(Error('Lease lost'));
    const changed = structuredClone(evidence);
    if (fault.scope) changed.renewal.scope = changed.renewal.runtime = { ...input.scope, stack: 'other' };
    if (fault.receipt) changed.renewal.containers[0]!.id = sha('replacement');
    return reply({ schema: 1, phase: asked.operation === 'review' ? 'reviewed' : 'confirmed', evidence: changed,
      revalidationReview: revalidateDigest(changed) });
  });
  const run = (options = q) => runFleetRevalidation(options, authority, { ...channel, readFromNode }, home);
  const apply = { ...q, operation: 'apply' as const, revalidationReview: revalidateDigest(evidence) };
  const observe = { ...apply, operation: 'observe' as const };
  return { source, q, run, apply, observe, input, fault, authority, readFromNode, calls, intent, confirmed, sealed, seal };
}

it('revalidates only a closed seal using a third verified operator, observing a lost apply without repeating it', async () => {
  const { source, run, apply, observe, fault, calls, intent, confirmed, sealed, seal, readFromNode } = await revalidationCase();
  const { home, initial, journal } = source;
  const reviewed = await run();
  expect(reviewed).toMatchObject({ phase: 'reviewed', revalidationReview: apply.revalidationReview });
  expect(readFromNode).toHaveBeenCalledTimes(4);
  expect(fs.existsSync(intent)).toBe(false);
  await expect(run(observe)).rejects.toThrow();
  const dispatch = await loadRevalidation(apply, home);
  fault.lost = true;
  await expect(run(apply)).rejects.toThrow('Unconfirmed system revalidation');
  expect(fs.existsSync(confirmed)).toBe(false);
  const expected = { ...reviewed, phase: 'confirmed' };
  await expect(checkedRevalidationReceipt(dispatch, expected, home)).rejects.toThrow();
  fault.lost = false;
  await expect(run(apply)).rejects.toThrow();
  await expect(run()).rejects.toThrow();
  await expect(run({ ...observe, revalidationReview: sha('other') })).rejects.toThrow();
  const result = await run(observe);
  expect(result).toEqual(expected);
  expect(await checkedRevalidationReceipt(dispatch, result, home)).toEqual(result);
  expect(await run(observe)).toEqual(result);
  expect(calls).toEqual(['review', 'apply', 'observe', 'observe']);
  expect(journal.append).toHaveBeenCalledOnce();
  expect(fs.readFileSync(confirmed)).toEqual(compact(result));
  expect(fs.readFileSync(sealed)).toEqual(compact(seal));
  expect((await readTransitionJournal(initial, home)).pending).toBe('prepare');
  await expect(loadTransition(initial, home)).rejects.toThrow();
});

it('refuses an open seal, caller-supplied commands, stale bindings and an unverified operator before dispatch', async () => {
  const { run, q, apply, source, readFromNode, intent, sealed, seal, fault, calls } = await revalidationCase();
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'revalidateSystemPreparation').roles)
    .toEqual(['admin']);
  for (const change of [{ command: 'other' }, { account: 'other' }, { sealReview: sha('other') }, { renewalInbox: q.operatorInbox },
    { renewalManifest: q.manifest }, { operation: 'apply' }, { operation: 'observe' }, { revalidationReview: sha('other') },
    { revision: q.revision + 1 }]) await expect(run({ ...q, ...change } as typeof q)).rejects.toThrow();
  fs.unlinkSync(sealed);
  await expect(run(apply)).rejects.toThrow();
  fs.writeFileSync(sealed, compact(seal), { mode: 0o600, flag: 'wx' });
  expect(readFromNode).not.toHaveBeenCalled();
  fault.target = true;
  await expect(run(apply)).rejects.toThrow();
  expect(calls).toEqual([]);
  expect(fs.existsSync(intent)).toBe(false);
  fault.target = false;
  fs.writeFileSync(path.join(source.dir, 'transition-prepare-result.json'), '{}', { mode: 0o600 });
  await expect(run(apply)).rejects.toThrow();
  expect(fs.existsSync(intent)).toBe(false);
});

it('refuses a self-consistent response for a different stack or allocation and a lost lease after apply', async () => {
  const { run, apply, intent, fault, confirmed, calls } = await revalidationCase();
  fault.scope = true;
  await expect(run()).rejects.toThrow();
  fault.scope = false;
  fault.receipt = true;
  await expect(run()).rejects.toThrow();
  fault.receipt = false;
  fault.lease = true;
  await expect(run(apply)).rejects.toThrow();
  await expect(run(apply)).rejects.toThrow();
  expect(fs.existsSync(intent)).toBe(true);
  expect(fs.existsSync(confirmed)).toBe(false);
  expect(calls).toEqual(['review', 'review', 'apply']);
});

it('confirms an apply only if the original local seal remains byte-identical across the audit', async () => {
  const { run, apply, authority, sealed, seal, confirmed, intent } = await revalidationCase();
  authority.audit.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => { fs.writeFileSync(sealed, pretty(seal)); });
  await expect(run(apply)).rejects.toThrow();
  expect(fs.existsSync(intent)).toBe(true);
  expect(fs.existsSync(confirmed)).toBe(false);
});

it('binds CLI approvals to the current administrator, durable Fleet audit and retained observation', async () => {
  const { source, q, apply, observe, calls, readFromNode, intent, confirmed } = await revalidationCase();
  const { home, channel, original } = source;
  local.home = home;
  const principal = { userId: 'admin', roles: ['admin'], metadata: { sessionId: 'primary' } };
  const validateSession = vi.fn(async () => ({ id: principal.userId, role: 'admin' }));
  const record = vi.fn(async () => {});
  const manager = { meshIdentity: () => 'stable', nodeToDeployTarget: async () => original.target };
  const rpc = new NodeManagerRpcService(manager as never, { record } as never, undefined, { validateSession } as never);
  rpc.setRemoteDeployer({ ...channel, readFromNode } as unknown as RemoteDeployer);
  const revalidateSystemPreparation = vi.fn((request: typeof q) =>
    runWithAuth(principal as never, () => rpc.revalidateSystemPreparation(request)));
  const service = vi.fn(async () => ({ revalidateSystemPreparation }));
  const disconnect = vi.fn();
  const connect = vi.spyOn(await import('../../src/daemon/daemon-client.js'), 'createDaemonClient')
    .mockReturnValue({ service, disconnect } as never);
  vi.spyOn(await import('../../src/commands/daemon-required.js'), 'requireDaemon').mockResolvedValue(true);
  const output = await import('../../src/commands/output.js');
  const emit = vi.spyOn(output, 'emitJson').mockReturnValue(true);
  const fail = vi.spyOn(output, 'emitError').mockReturnValue(true);
  const { fleetSystemRevalidation } = await import('../../src/commands/fleet-system-transition.js');
  const run = ({ inboxId, operation, revision, ...options }: typeof q) =>
    fleetSystemRevalidation(operation, inboxId, { ...options, revision: String(revision) });
  const saved = process.exitCode;
  try {
    await run(q);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ phase: 'reviewed', revalidationReview: apply.revalidationReview }));
    expect(service).toHaveBeenCalledWith('OmnitronNodes');
    expect(revalidateSystemPreparation).toHaveBeenCalledWith(q);
    record.mockImplementationOnce(async () => { principal.metadata.sessionId = 'changed'; });
    await run(apply);
    expect(fail).toHaveBeenCalledOnce();
    expect(fs.existsSync(intent)).toBe(false);
    expect(calls).toEqual(['review']);
    await run(apply);
    expect(revalidateSystemPreparation).toHaveBeenLastCalledWith(apply);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'node.system-transition.revalidate.apply', resourceId: q.inboxId, outcome: 'ok',
      details: expect.objectContaining({ phase: 'confirmed', revalidationReview: apply.revalidationReview,
        sealReview: q.sealReview, renewalInbox: q.renewalInbox }),
    }), true);
    expect(emit).toHaveBeenLastCalledWith(JSON.parse(fs.readFileSync(confirmed, 'utf8')));
    await run(apply);
    expect(fail).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledTimes(3);
    await run(observe);
    expect(disconnect).toHaveBeenCalledTimes(4);
    expect(calls).toEqual(['review', 'apply', 'observe']);
    expect(emit).toHaveBeenCalledTimes(3);
  } finally {
    process.exitCode = saved;
    vi.restoreAllMocks();
  }
});

async function previewSetup(direct = true) {
  const { request, final, home, channel, authority, pin, steps, target } = await setup(false, direct);
  const { data, scope, request: pair } = previewFixture();
  const q = { operation: 'preview' as const, manifest: request.manifest, inboxId: request.inboxId, review: request.review!, ...scope };
  const readFromNode = vi.fn<RemoteDeployer['readFromNode']>(async (_, cmd) => {
    const inspect = cmd.includes('service system-delivery inspect');
    steps.push(inspect ? 'inspect' : 'preview');
    return { code: 0, stdout: JSON.stringify({ ok: true, data: inspect ? final : data }), stderr: '' };
  });
  const confirmLease = vi.fn(async () => { steps.push('confirm'); });
  const preview = (options = {}) => previewRegisteredPair({ ...q, ...options }, authority,
    { ...channel, readFromNode, confirmLease }, home);
  return { q, final, target, pair, pin, data, steps, readFromNode, confirmLease, authority, preview };
}

it('previews only the installed direct operator, with one renewed lease and a verified recipient', async () => {
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'previewSystemPair').roles).toEqual(['admin']);
  const { q, final, target, pair, data, steps, readFromNode, confirmLease, authority, preview } = await previewSetup();
  await expect(preview()).resolves.toEqual(data);
  expect(steps).toEqual(['lease', 'inspect', 'preview', 'confirm']);
  expect(readFromNode.mock.calls.map(call => call[2])).toEqual([300_000, 390_000]);
  const command = readFromNode.mock.calls[1]![1];
  expect(command).toContain(["/usr/bin/env", '-i', 'HOME=/root', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
    final.node, final.cli, '--json', 'service', 'system-preview', '--account', 'worker',
    '--instance', '/srv/work', '--state', '/srv/work', '--baseline', pair.baseline, '--target', pair.target,
    '--project', q.project, '--stack', q.stack].map(word => "'" + word + "'").join(' '));
  expect(confirmLease).toHaveBeenCalledExactlyOnceWith(target, 'confirm both system previews');
  expect(authority.audit.mock.calls).toEqual([[q, 'requested'], [q, 'observed']]);
});

it('does not admit mixed operators or arbitrary preview parameters', async () => {
  const { preview, steps } = await previewSetup(false);
  await expect(preview()).rejects.toThrow('original direct operator');
  for (const options of [{ project: 'p/other' }, { stack: '--stack' }, { node: 'other' }, { command: 'other' }])
    await expect(preview(options)).rejects.toThrow();
  expect(steps).toEqual([]);
});

it.each(['different receipt', 'nonzero', 'operator drift', 'unrelated target', 'lease lost', 'registration changed'])(
  'does not repeat or acknowledge a system preview after %s', async failure => {
    const { q, final, data, steps, readFromNode, confirmLease, authority, pin, preview } = await previewSetup();
    if (failure === 'different receipt') final.inboxId = randomUUID();
    if (failure === 'nonzero') readFromNode.mockResolvedValueOnce({ code: -1, stdout: '', stderr: 'unavailable' });
    if (failure === 'operator drift') final.cli = '/different/cli';
    if (failure === 'unrelated target') data.reports[1]!.backupWindow.target = sha('wrong-target');
    if (failure === 'lease lost') confirmLease.mockRejectedValueOnce(Error('lost'));
    if (failure === 'registration changed') {
      const respond = readFromNode.getMockImplementation()!;
      readFromNode.mockImplementationOnce(async (...args) => {
        authority.confirm.mockResolvedValueOnce({ ...pin, nodeId: randomUUID() });
        return respond(...args);
      });
    }
    await expect(preview()).rejects.toThrow('Unable to verify');
    expect(steps).toEqual(failure === 'unrelated target' ? ['lease', 'inspect', 'preview', 'confirm'] :
      failure === 'lease lost' ? ['lease', 'inspect', 'preview'] : failure === 'nonzero' ? ['lease'] : ['lease', 'inspect']);
    expect(authority.audit.mock.calls).toEqual([[q, 'requested'], [q, 'unconfirmed']]);
  });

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
  const reordered = Object.fromEntries(Object.entries(final.recipient).reverse());
  expect(checkDeliveryReply(input, request.operation, { ...final, recipient: reordered })).toEqual(final);
  for (const drift of [{ inboxId: randomUUID() }, { phase: 'reviewed' }, { planReview: sha('other') },
    { review: sha(compact(reordered)) }, { recipient: { ...final.recipient, extra: true } },
    { recipient: { ...final.recipient, ownerUnitSha256: sha('other') } },
    { recipient: { ...final.recipient, guardianUnitSha256: sha('other') } },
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
  steps.length = 0;
  await expect(send({ operation: 'inspect' })).resolves.toEqual(final);
  expect(steps).toEqual(['lease', 'review', 'inspect']);
});

async function interruptedPlan() {
  const ctx = await setup(true);
  const { request, home, respond, send, steps } = ctx;
  const { dir } = await loadDelivery(request, home);
  const original = respond.getMockImplementation()!;
  respond.mockImplementation(op => {
    if (op === 'plan') throw Error('Lost acknowledgement after publication');
    return original(op);
  });
  await expect(send()).rejects.toThrow('Do not resend');
  expect(steps.splice(0)).toEqual(['lease', 'review', 'inbox', 'plan.json', 'host.json', 'plan']);
  const attempt = path.join(dir, 'attempt.json'), verified = path.join(dir, 'verified.json');
  expect(fs.existsSync(verified)).toBe(false);
  const inspect = () => send({ operation: 'inspect' });
  const journal = () => readTransitionJournal({ operation: 'prepare', inboxId: request.inboxId,
    manifest: request.manifest, recipientReview: request.review!, revision: 24 }, home);
  return { ...ctx, attempt, verified, original, inspect, journal };
}

it('recovers a lost plan receipt by matching the original inbox and installed plan under one lease', async () => {
  const { steps, channel, final, attempt, verified, inspect, journal } = await interruptedPlan();
  const before = fs.readFileSync(attempt);
  await expect(journal()).rejects.toThrow();
  await expect(inspect()).resolves.toEqual(final);
  expect(steps.splice(0)).toEqual(['lease', 'review', 'inbox-status', 'inspect']);
  expect(channel.confirmLease).toHaveBeenCalledOnce();
  expect(fs.readFileSync(attempt)).toEqual(before);
  const saved = fs.statSync(verified, { bigint: true });
  expect(saved.mode & 0o777n).toBe(0o600n);
  await expect(journal()).resolves.toMatchObject({ phase: 'delivered', inboxId: final.inboxId });
  await expect(inspect()).resolves.toEqual(final);
  expect(steps).toEqual(['lease', 'review', 'inspect']);
  expect(fs.statSync(verified, { bigint: true }).ctimeNs).toBe(saved.ctimeNs);
});

it.each(['attempt', 'missing', 'inbox', 'review', 'installed', 'changed', 'revoked', 'lease', 'existing'])(
  'never converts a conflicting %s observation into a verified plan', async fault => {
    const { attempt, verified, inspect, steps, request, respond, original, authority, pin, channel } = await interruptedPlan();
    const changed = compact({ ...request, review: sha('another') });
    if (fault === 'attempt') fs.writeFileSync(attempt, changed);
    if (fault === 'missing') fs.unlinkSync(attempt);
    if (fault === 'existing') fs.writeFileSync(verified, changed, { mode: 0o600 });
    if (fault === 'lease') channel.confirmLease.mockRejectedValueOnce(Error('No lease'));
    respond.mockImplementation(op => {
      const value = original(op);
      if (op === 'inbox-status' && fault === 'inbox') return { ...value, inboxId: randomUUID() };
      if (op === 'inbox-status' && fault === 'review') return { ...value, review: sha('drift') };
      if (op === 'inspect' && fault === 'installed') return { ...value, inboxId: randomUUID() };
      if (op === 'inspect' && fault === 'changed') fs.writeFileSync(attempt, changed);
      if (op === 'inspect' && fault === 'revoked') authority.confirm.mockResolvedValue({ ...pin, endpointSha256: sha('drift') });
      return value;
    });
    await expect(inspect()).rejects.toThrow('No verified');
    expect(steps.every(op => ['lease', 'review', 'inbox-status', 'inspect'].includes(op))).toBe(true);
    if (fault === 'existing') expect(fs.readFileSync(verified)).toEqual(changed);
    else expect(fs.existsSync(verified)).toBe(false);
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

it('retains the original registration check on operator upload renewals', async () => {
  const { channel, authority, pin, send, steps } = await setup();
  const original = channel.underLease;
  const transport: Pick<RemoteDeployer, 'underLease'> = channel;
  let checked = false;
  transport.underLease = async (node, purpose, run, _kernel, renew) => original(node, purpose, async () => {
    channel.uploadToNode = async () => {
      if (!renew) throw Error('missing renewal guard');
      authority.confirm.mockResolvedValueOnce({ ...pin, endpointSha256: sha('drift') });
      checked = true;
      await renew();
    };
    return run();
  });
  await expect(send()).rejects.toThrow();
  expect(checked).toBe(true);
  expect(steps).toEqual(['lease', 'review', 'inbox']);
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

it('passes a literal command to systemd 249 and rejects substitutions before dispatch', () => {
  const input = { operation: 'apply' as const, review: sha('review'), hostReview: sha('plan'), revision: 26,
    node: '/opt/operator/node', cli: '/opt/operator/cli.js', planFile: '/var/lib/plan.json',
    account: 'worker', instance: '/var/lib/worker', state: '/var/lib/state' };
  const command = supervisedApply(input, 90_000);
  expect(command.slice(command.indexOf('--') + 1)).toEqual([input.node, input.cli, '--json', 'service',
    'system-transition', 'apply', '--account', input.account, '--instance', input.instance, '--state', input.state,
    '--revision', '26', '--plan', input.planFile, '--host-review', input.hostReview, '--review', input.review]);
  for (const value of ['$HOME', '${HOME}', '%n', 'a b', 'a\nb', 'a\\b', '']) {
    for (const key of ['node', 'cli', 'planFile', 'account', 'instance', 'state', 'hostReview', 'review']) {
      expect(() => supervisedApply({ ...input, [key]: value }, 90_000)).toThrow('Invalid direct operator');
    }
  }
});

async function directCase(losePreparation: boolean | 'external' = false) {
  const { home, request, send, final, channel, authority, steps } = await setup(true, true);
  await send();
  steps.length = 0;
  const { manifest, inboxId, review } = request;
  const prepare = { operation: 'prepare', manifest, inboxId, recipientReview: review!, revision: 24 } as const;
  const { delivery, binding } = await loadTransition(prepare, home);
  const prepared = { review: sha('transition'), residentReview: sha('resident'), nativeReview: sha('native'),
    hostReview: binding.hostReview, stacks: binding.stacks, applications: binding.apps.length,
    containers: binding.resources.containers.length, phase: 'prepared' };
  const apply = { ...prepare, operation: 'apply', review: prepared.review } as const;
  const observe = { ...apply, operation: 'observe' } as const;
  const host = { lost: true, phase: 'accepted', reply: {} as object, pending: false, busy: false, diagnostic: undefined as string[] | undefined };
  const read: typeof channel.readFromNode = async (_, command) => {
    if (host.diagnostic && command.startsWith("'/usr/bin/env' '-i' 'PATH=/usr/bin:/bin' 'LC_ALL=C'")) {
      steps.push('diagnostic');
      return { code: 0, stdout: host.diagnostic.shift()!, stderr: '' };
    }
    const reply = (data: unknown, code = 0) => ({ code, stdout: JSON.stringify({ ok: true, data }), stderr: '' });
    const inspect = /service system-delivery ([-a-z]+)/.exec(command);
    if (inspect) {
      steps.push(inspect[1]!);
      if (host.busy) return reply({ phase: 'pending', review, planReview: delivery.b.planReview });
      return reply(inspect[1] === 'inspect-return' ? { ...final, phase: 'return-verified' } : final);
    }
    const op = /'system-transition' '(prepare|apply|observe|observe-prepare)'/.exec(command)![1]!;
    steps.push(op);
    expect(command).toContain("'" + final.node + "' '" + final.cli + "'");
    if (op === 'prepare' && losePreparation) throw Error('SSH disconnected');
    if (op === 'prepare') return reply(prepared);
    if (op === 'observe-prepare') {
      if (host.diagnostic) return { code: 1, stdout: '', stderr: 'private failure detail' };
      expect(command).not.toMatch(/--review|systemd-run/);
      return host.pending ? reply({ phase: 'pending' }) : reply({ ...prepared, ...host.reply });
    }
    expect(command).toContain("'--review' '" + prepared.review + "'");
    if (op === 'observe') {
      expect(command).not.toContain('systemd-run');
      return host.pending ? reply({ phase: 'pending' }) :
        reply({ ...prepared, phase: host.phase, ...host.reply }, host.phase === 'aborted' ? 1 : 0);
    }
    expect(command).toContain("'/usr/bin/systemd-run'");
    expect(command).not.toContain('--expand-environment');
    expect(command).not.toMatch(/[$%]/);
    expect(command).toContain("'--unit=omnitron-direct-" + prepared.review + ".service'");
    expect(command).not.toMatch(/--pipe|\/bin\/sh|base64/);
    if (host.lost) throw Error('SSH disconnected');
    return { code: host.phase === 'accepted' ? 0 : 1, stdout: '', stderr: '' };
  };
  const run = (q: FleetTransitionRequest) => runFleetTransition(q, authority, { ...channel, readFromNode: read }, home);
  if (losePreparation === true) await expect(run(prepare)).rejects.toThrow('unconfirmed');
  else if (!losePreparation) await run(prepare);
  return { steps, run, host, prepare, prepared, apply, observe, channel, authority, dir: delivery.dir,
    journal: () => readTransitionJournal(prepare, home) };
}

it('observes an accepted external direct installation without inventing a Fleet dispatch or allowing replay', async () => {
  const { steps, run, host, journal, apply, prepare, observe, prepared, authority, dir } = await directCase('external');
  const request = { ...apply, operation: 'observe-external' } as const;
  const result = { ...prepared, phase: 'accepted' };
  await expect(journal()).resolves.toMatchObject({ phase: 'delivered' });
  await expect(run(request)).resolves.toEqual(result);
  expect(steps).toEqual(['lease', 'inspect-return', 'observe']);
  expect(authority.audit).toHaveBeenCalledWith(request, 'accepted');
  expect(authority.audit).not.toHaveBeenCalledWith(apply, expect.anything());
  await expect(journal()).resolves.toMatchObject({ phase: 'accepted', externalReview: request.review, receipt: result });
  const records = fs.readdirSync(dir).filter(name => name.startsWith('transition-')).sort();
  expect(records).toEqual(['transition-observe-external-confirmed.json', 'transition-observe-external-result.json']);
  for (const q of [apply, prepare, observe, { ...apply, operation: 'recover' as const },
    { ...request, review: sha('wrong') }, { ...request, revision: 25 }]) await expect(run(q)).rejects.toThrow();
  expect(steps).toHaveLength(3);
  // A fresh observation still requires the current instance and its native supervisor.
  await expect(run(request)).resolves.toEqual(result);
  host.reply = { nativeReview: sha('changed') };
  await expect(run(request)).rejects.toThrow('external acceptance');
  expect(steps.filter(x => x === 'observe')).toHaveLength(3);
  const parent = path.dirname(dir);
  fs.unlinkSync(path.join(parent, fs.readdirSync(parent).find(file => file.startsWith('resident-'))!));
  await expect(journal()).rejects.toThrow();
});

it('retains exact external evidence across failed audit and refuses a conflicting receipt or controller attempt', async () => {
  const { run, host, journal, apply, prepare, authority, dir } = await directCase('external');
  const request = { ...apply, operation: 'observe-external' } as const;
  authority.audit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('audit unavailable'));
  await expect(run(request)).rejects.toThrow('external acceptance');
  await expect(journal()).resolves.toMatchObject({ phase: 'unconfirmed', pending: 'observe-external' });
  await expect(run(prepare)).rejects.toThrow();
  host.reply = { residentReview: sha('another resident') };
  await expect(run(request)).rejects.toThrow();
  host.reply = {};
  await expect(run(request)).resolves.toMatchObject({ phase: 'accepted' });
  fs.writeFileSync(path.join(dir, 'transition-prepare-attempt.json'), compact(prepare), { mode: 0o600 });
  await expect(journal()).rejects.toThrow('Conflicting');
  await expect(run(request)).rejects.toThrow('Conflicting');
});

it('accepts no pending, foreign, refused or unaudited native result as an external replacement', async () => {
  const { run, host, journal, apply, steps, channel, dir } = await directCase('external');
  const request = { ...apply, operation: 'observe-external' } as const;
  await expect(run({ ...request, review: undefined })).rejects.toThrow();
  host.pending = true;
  await expect(run(request)).resolves.toEqual({ phase: 'pending' });
  host.pending = false;
  for (const phase of ['aborted', 'rolled-back', 'prepared']) {
    host.phase = phase;
    await expect(run(request)).rejects.toThrow();
  }
  host.phase = 'accepted';
  for (const reply of [{ hostReview: sha('other') }, { review: sha('other') }, { applications: 42 }, { unrelated: true }]) {
    host.reply = reply;
    await expect(run(request)).rejects.toThrow();
  }
  host.reply = {};
  channel.confirmLease.mockRejectedValueOnce(Error('lease lost'));
  await expect(run(request)).rejects.toThrow();
  await expect(journal()).resolves.toMatchObject({ phase: 'delivered' });
  expect(fs.readdirSync(dir).some(file => file.startsWith('transition-'))).toBe(false);
  expect(steps.every(step => ['lease', 'inspect-return', 'observe'].includes(step))).toBe(true);
  const controller = await directCase(true);
  await expect(controller.run({ ...controller.apply, operation: 'observe-external' })).rejects.toThrow('controller attempts');
  const mixed = await setup(true);
  await mixed.send();
  await expect(loadTransition({ ...request, manifest: mixed.request.manifest, inboxId: mixed.request.inboxId,
    recipientReview: mixed.request.review! }, mixed.home)).rejects.toThrow('direct plan');
});

it.each(['exact', 'unknown', 'extra', 'revision', 'duplicate', 'changed', 'wrong file', 'mode'])(
  'projects only the matching preparation diagnostic without confirming or replaying (%s)', async kind => {
    const { host, run, prepare, prepared, journal, steps } = await directCase(true);
    const name = 'refusal-' + prepared.hostReview + '-' + randomUUID() + '.json';
    const location = 'worker system-pair-update:360 [restart-snapshot]';
    const raw = JSON.stringify({ operation: 'prepare', hostReview: prepared.hostReview,
      revision: kind === 'revision' ? 7 : prepare.revision, location: kind === 'unknown' ? 'private' : location,
      ...(kind === 'extra' && { data: 'private string' }) });
    const stat = '0:600:regular file:1:' + Buffer.byteLength(raw) + ':1:2:2026-11-11';
    host.diagnostic = ['/var/lib/omnitron-system-pair', '0:700:directory',
      kind === 'wrong file' ? '../private' : kind === 'duplicate' ? name + '\n' + name : name,
      kind === 'mode' ? stat.replace('600', '644') : stat, raw, kind === 'changed' ? stat + 'x' : stat, name];
    const error = await run({ ...prepare, operation: 'observe-prepare' }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('The original direct prepare could not be confirmed by its independent operator' +
      (kind === 'exact' ? '. Diagnostic for this host review and revision: ' + location : ''));
    expect(steps.filter(step => step === 'prepare')).toHaveLength(1);
    expect(steps).not.toContain('apply');
    expect(await journal()).toMatchObject({ phase: 'unconfirmed', pending: 'prepare' });
  });

it('confirms a lost native preparation under a new lease without preparing twice or consuming the selection', async () => {
  const { host, run, prepare, prepared, apply, journal, steps, authority } = await directCase(true);
  const observer = { ...prepare, operation: 'observe-prepare' } as const;
  await expect(run({ ...observer, review: prepared.review })).rejects.toThrow();
  await expect(run({ ...observer, revision: 25 })).rejects.toThrow();
  await expect(run(prepare)).rejects.toThrow();
  await expect(run(apply)).rejects.toThrow();
  host.busy = true;
  await expect(run(observer)).resolves.toEqual({ phase: 'pending' });
  host.busy = false;
  host.pending = true;
  await expect(run(observer)).resolves.toEqual({ phase: 'pending' });
  host.pending = false;
  host.reply = { hostReview: sha('wrong') };
  await expect(run(observer)).rejects.toThrow();
  expect(await journal()).toMatchObject({ phase: 'unconfirmed', pending: 'prepare' });
  host.reply = {};
  await expect(run(observer)).resolves.toEqual(prepared);
  expect(authority.audit).toHaveBeenCalledWith(prepare, 'prepared');
  expect(await journal()).toMatchObject({ phase: 'prepared', receipt: prepared });
  const before = [...steps];
  await expect(run(observer)).resolves.toEqual(prepared);
  expect(steps.filter(step => step === 'observe-prepare')).toEqual(before.filter(step => step === 'observe-prepare'));
  host.lost = false;
  await expect(run(apply)).resolves.toMatchObject({ phase: 'accepted' });
  await expect(run(observer)).rejects.toThrow();
  expect(steps.filter(step => step === 'prepare')).toHaveLength(1);
  expect(steps.filter(step => step === 'apply')).toHaveLength(1);
});

for (const phase of ['accepted', 'rolled-back', 'aborted']) {
  it.each([true, false])('certifies a direct ' + phase + ' once from systemd (SSH lost: %s)', async lost => {
    const { host, run, apply, observe, journal, steps, dir, authority } = await directCase();
    Object.assign(host, { phase, lost });
    await expect(run(observe)).rejects.toThrow();
    if (lost) {
      await expect(run(apply)).rejects.toThrow('unconfirmed');
      expect(await journal()).toMatchObject({ phase: 'unconfirmed', pending: 'apply' });
      await expect(run({ ...observe, review: sha('foreign') })).rejects.toThrow();
      await expect(run(observe)).resolves.toMatchObject({ phase });
      expect(steps).toContain('inspect-return');
      expect(authority.audit).toHaveBeenCalledWith(observe, phase);
    } else await expect(run(apply)).resolves.toMatchObject({ phase });
    expect(await journal()).toMatchObject({ phase, receipt: { phase } });
    await expect(run(apply)).rejects.toThrow();
    await expect(run(observe)).resolves.toMatchObject({ phase });
    expect(steps.filter(x => x === 'apply')).toEqual(['apply']);
    expect(steps.filter(x => x === 'observe')).toEqual(['observe']);
    expect(fs.readdirSync(dir).filter(name => name.includes('transition-observe'))).toEqual([]);
  });
}

it('keeps a pending direct apply across active leases, and refuses unresolved fences or changed evidence', async () => {
  const { run, apply, observe, journal, steps, channel, authority, host } = await directCase();
  await expect(run(apply)).rejects.toThrow('unconfirmed');
  const lease = vi.spyOn(channel, 'underLease');
  lease.mockRejectedValueOnce(new LeaseHeldError('node', null, 1, 120));
  await expect(run(observe)).resolves.toEqual({ phase: 'pending' });
  lease.mockRejectedValueOnce(new LeaseUnavailableError('node', 'unresolved'));
  await expect(run(observe)).rejects.toThrow();
  host.busy = true;
  await expect(run(observe)).resolves.toEqual({ phase: 'pending' });
  expect(steps.at(-1)).toBe('inspect-return');
  host.busy = false;
  host.pending = true;
  await expect(run(observe)).resolves.toEqual({ phase: 'pending' });
  host.pending = false;
  host.reply = { review: sha('foreign') };
  await expect(run(observe)).rejects.toThrow();
  host.reply = {};
  authority.audit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('audit unavailable'));
  await expect(run(observe)).rejects.toThrow();
  expect(await journal()).toMatchObject({ phase: 'unconfirmed', pending: 'apply' });
  host.phase = 'rolled-back';
  await expect(run(observe)).rejects.toThrow();
  host.phase = 'accepted';
  await expect(run(observe)).resolves.toMatchObject({ phase: 'accepted' });
  expect(steps.filter(x => x === 'apply')).toEqual(['apply']);
});
