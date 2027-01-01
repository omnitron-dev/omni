import 'reflect-metadata';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { afterEach, expect, it, vi } from 'vitest';
import * as receiverCatalog from '../../src/services/fleet-receiver.js';
import * as kernels from '../../src/services/kernel-catalog.js';
import { placement, placementInbox, placementReply, placementReview } from '../../src/services/user-operator-placement.js';
import { placeUserOperator, stagePlacement } from '../../src/services/fleet-user-operator.js';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';
import { userPairPreparationReview, userPairProposal } from '../../src/commands/user-pair-preparation.js';
import { userPairBinding } from '../../src/services/user-pair-binding.js';
import { approvedUserPair, importUserPair, prepareUserPair, stageUserPair, stageUserPairProposal } from '../../src/services/user-pair-import.js';
import { importReview, readUserPairOperator, userOperatorRoot, userPairInbox } from '../../src/services/user-pair-files.js';
import { userPairMaintenanceReview } from '../../src/services/user-pair-maintenance-schema.js';
import { setup, sha } from './fleet-user-transition.fixture.js';
import { directPairFixture } from './systemd-pair-plan.fixture.js';

function ready(scope: 'user' | 'system' | 'foreign' = 'user') {
  const { grant, input, home, channel, authority, target } = setup();
  const { baseline, candidate } = directPairFixture().raw;
  const write = (file: string, value: string) => fs.writeFileSync(file, value, { mode: 0o600 });
  const operator = sha('operator').slice(0, 40), operatorDigest = grant.receiverArtifact;
  const native = JSON.stringify({ schema: 1, commit: operator, previous: candidate.commit, runId: 42, attempt: 1,
    node: candidate.node, runtime: operatorDigest, platform: 'linux', arch: 'x64', archive: sha('arc'), bytes: 3 });
  const proof = JSON.stringify({ intent: randomUUID(), workflow: operator, run: '43', attempt: '2', schema: 3,
    builds: [baseline, candidate], finalRevision: 7, operator, operatorDigest, applied: true, restored: true,
    resultSha256: sha('result'), automaticReturn: { hostReview: sha('h'), review: sha('r'), stacks: 3, applications: 3,
      revisions: [3, 4, 5], phase: 'rolled-back', unhealthyMs: 30000, observations: 3, failedGenerationSha256: sha('f') },
    direct: { hostReview: sha('other'), review: sha('another'), stacks: 3, applications: 3, revisions: [5, 6, 7] },
    ...(scope !== 'system' && { userPair: { schema: 1, scope: 'user', owner: baseline.runtime, backend: candidate.runtime,
      operator: scope === 'foreign' ? sha('other') : operatorDigest, applied: true, restored: true, resultSha256: sha('user') } }),
  }, null, 2) + '\n';
  const descriptor = JSON.stringify({ schema: 1, kind: 'system-transition-operator', activationAuthorized: false,
    operator, operatorDigest, nativeSha256: sha(native), archiveSha256: sha('arc'), bytes: 3, proofSha256: sha(proof) });
  grant.qualification = sha(descriptor);
  grant.request.guardian = grant.request.owner = baseline.runtime;
  grant.request.backend = grant.request.target = candidate.runtime;
  grant.maintenanceReview = userPairMaintenanceReview(grant);
  const { commandId } = input, review = importReview(grant);
  const file = path.join(home, 'proposal.json');
  const dir = path.join(home, 'user-pair-operators', grant.qualification);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const evidence = { scope: 'user', schema: 1, operatorReview: grant.qualification, operator, operatorDigest,
    activationAuthorized: false };
  write(path.join(dir, 'operator.json'), descriptor);
  write(path.join(dir, 'NATIVE.json'), native);
  write(path.join(dir, 'system-transition-proof.json'), proof);
  write(path.join(dir, 'verified.json'), JSON.stringify(evidence));
  write(file, JSON.stringify(grant, null, 2) + '\n');
  const deployer = { ...channel, uploadToNode: vi.fn(async () => {}) };
  deployer.readReceiverOutput.mockImplementation(async (node, command) => {
    expect(node).toEqual(target);
    expect(command).toContain(userOperatorRoot(grant.qualification) + '/node');
    expect(command).toContain(' service user-pair-import --command-id ' + commandId + ' --review ' + review);
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: { commandId, review, imported: !command.endsWith('--inbox') } }) };
  });
  const stage = (inspect = false) => stageUserPair(file, review, inspect, home);
  const transfer = (inspect = false) =>
    importUserPair({ commandId, review, operation: inspect ? 'inspect' : 'import' }, authority, deployer, home);
  return { commandId, review, home, grant, evidence, file, dir, target, deployer, authority, stage, transfer };
}

afterEach(() => vi.restoreAllMocks());

function placementFixture() {
  const f = ready();
  const { recipient, receiverArtifact, qualification, account, machineIdSha256 } = f.grant;
  const receiver = { inboxId: randomUUID(), manifest: sha('manifest'), review: sha('receiver') };
  const p = placement.parse({ schema: 1, scope: 'user', activationAuthorized: false,
    recipient, receiverArtifact, qualification, account, machineIdSha256, receiver });
  fs.writeFileSync(f.file, JSON.stringify(p));
  const commandId = placementReview(p);
  const slot = { recipient, entry: { commit: sha('receiver').slice(0, 40), artifact: sha('passive'),
    archive: sha('passive-archive'), bytes: 8, platform: 'linux' as const, arch: 'x64' as const, nodeVersion: 'v24.10.0' as const } };
  const source = vi.spyOn(receiverCatalog, 'verifiedReceiver').mockResolvedValue(slot);
  const kernel = vi.spyOn(kernels, 'resolveKernelBuild').mockResolvedValue({
    entry: { commit: f.evidence.operator, artifact: receiverArtifact, archive: sha('arc'), bytes: 3,
      platform: 'linux', arch: 'x64', nodeVersion: directPairFixture().raw.baseline.node },
    archive: path.join(f.home, 'runtime.tgz'),
  });
  const invoke = async (_target: unknown, command: string) => {
    expect(command).toContain('/' + slot.entry.artifact + '/node');
    expect(command).toMatch(/ service user-operator (inbox|place|inspect) --review [a-f0-9]{64}$/);
    expect(command.endsWith(commandId)).toBe(true);
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: placementReply(commandId, !command.includes(' inbox ')) }) };
  };
  f.deployer.readReceiverOutput.mockImplementation(invoke);
  const stage = (inspect = false) => stagePlacement(f.file, commandId, inspect, f.home);
  const dispatch = (inspect = false) => placeUserOperator({ commandId, operation: inspect ? 'inspect-placement' : 'place' },
    f.authority, f.deployer, f.home);
  return { ...f, commandId, p, source, slot, kernel, invoke, stage, dispatch };
}

it('previews a passive operator without publishing it or authorizing activation', () => {
  const f = placementFixture();
  expect(stagePlacement(f.file, undefined, false, f.home)).toMatchObject({ commandId: f.commandId, activationAuthorized: false });
  expect(fs.existsSync(path.join(f.home, 'user-operator-placements'))).toBe(false);
  expect(() => stagePlacement(f.file, undefined, true, f.home)).toThrow();
  for (const change of [{ activationAuthorized: true }, { machineIdSha256: sha('other') }, { unknown: 0 }]) {
    fs.writeFileSync(f.file, JSON.stringify({ ...f.p, ...change }));
    expect(() => f.stage()).toThrow();
  }
  expect(f.source).not.toHaveBeenCalled();
  expect(f.deployer.readReceiverOutput).not.toHaveBeenCalled();
});

it('only contacts the enrolled endpoint through a distinct verified receiver with exact native bytes', async () => {
  const f = placementFixture();
  f.stage();
  f.source.mockResolvedValueOnce({ ...f.slot, entry: { ...f.slot.entry, artifact: f.p.receiverArtifact } });
  await expect(f.dispatch()).rejects.toThrow(/distinct/);
  f.source.mockResolvedValueOnce({ ...f.slot, recipient: { ...f.p.recipient, nodeId: randomUUID() } });
  await expect(f.dispatch()).rejects.toThrow(/distinct/);
  f.kernel.mockRejectedValueOnce(Error('Different native build'));
  await expect(f.dispatch()).rejects.toThrow(/native/);
  f.authority.confirm.mockResolvedValueOnce({ ...f.p.recipient, endpointSha256: sha('replacement') });
  await expect(f.dispatch()).rejects.toThrow(/approval changed/);
  expect(f.deployer.admitMaintenanceRuntime).not.toHaveBeenCalled();
  expect(f.deployer.uploadToNode).not.toHaveBeenCalled();
});

it('inspects an uncertain operator placement without retrying the archive transfer or selecting the build', async () => {
  const f = placementFixture();
  const { commandId, deployer, stage, dispatch } = f;
  stage();
  await expect(dispatch(true)).rejects.toThrow();
  expect(deployer.readReceiverOutput).not.toHaveBeenCalled();
  deployer.readReceiverOutput.mockImplementationOnce(f.invoke).mockRejectedValueOnce(Error('lost'));
  await expect(dispatch()).rejects.toThrow(/unconfirmed/);
  expect(() => stage()).toThrow();
  await expect(dispatch()).rejects.toThrow();
  stage(true);
  await expect(dispatch(true)).resolves.toEqual(placementReply(commandId, true));
  expect(deployer.readReceiverOutput).toHaveBeenCalledTimes(3);
  expect(deployer.readReceiverOutput.mock.calls[2]![1]).toContain(' user-operator inspect ');
  expect(deployer.uploadToNode).toHaveBeenCalledTimes(5);
  expect(deployer.uploadToNode).toHaveBeenLastCalledWith(f.target, path.join(f.home, 'runtime.tgz'), placementInbox(commandId) + '/runtime.tgz');
});

it('limits user-manager delivery and execution to administrators', () => {
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'placeUserOperator').roles).toEqual(['admin']);
  for (const name of ['transitionUserPair', 'importUserPair', 'prepareUserPair', 'inspectUserEnrollment'])
    expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, name).roles).toEqual(['admin']);
});

it('prepares a proposal without approving it, rejects foreign nonces and requires a separate explicit import', async () => {
  const { home, file, deployer, authority, grant } = ready();
  const { request, intent, account, recipient, machineIdSha256, qualification, receiverArtifact, maintenance } = grant;
  const { owner, guardian, backend, target, revision } = request;
  const { ownerId, epoch, ownerPid, guardianPid, backendPid, coldReview, review } = intent;
  const proposal = userPairProposal.parse({ scope: 'user', activationAuthorized: false, account, recipient,
    machineIdSha256, qualification, receiverArtifact, maintenance, request: { owner, guardian, backend, target, revision },
    generation: { ownerId, epoch, ownerPid, guardianPid, backendPid },
    stackReviews: [{ stack: 'sample/deployed', revision: 2, digest: sha('stop'), definitionSha256: sha('definition') }] });
  const hostReview = userPairPreparationReview(proposal);
  const commandId = sha(JSON.stringify(['user-pair-apply@1', hostReview, review, coldReview]));
  const body = { ...grant, request: { ...request, hostReview }, intent: { ...intent, hostReview, commandId } };
  const binding = userPairBinding.parse({ ...body, maintenanceReview: userPairMaintenanceReview(body) });
  fs.writeFileSync(file, JSON.stringify(proposal));
  const staged = stageUserPairProposal(file, hostReview, home);
  const prepare = () => prepareUserPair(staged.request, authority, deployer, home);
  let mismatched = true;
  deployer.readReceiverOutput.mockImplementation(async (_node, command) => {
    expect(command).toContain(' service user-pair-prepare --review ' + hostReview);
    const nonce = command.match(/--nonce ([0-9a-f-]+)/)![1];
    const data = command.endsWith('--inbox') ? { commandId: hostReview, nonce }
      : { nonce: mismatched ? randomUUID() : nonce, data: binding };
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data }) };
  });
  await expect(prepare()).rejects.toThrow(/unconfirmed/);
  mismatched = false;
  await expect(prepare()).resolves.toEqual({ binding, review: importReview(binding) });
  expect(() => approvedUserPair(commandId, home)).toThrow();
  expect(() => stageUserPair(file, hostReview, false, home)).toThrow();
  fs.writeFileSync(file, JSON.stringify(binding));
  expect(stageUserPair(file, importReview(binding), false, home).commandId).toBe(commandId);
  expect(() => approvedUserPair(commandId, home)).toThrow();
  expect(deployer.uploadToNode).toHaveBeenCalledTimes(2);
});

it('requires a distinct qualification for exactly the tested user manager and installed recipient', () => {
  expect(() => ready('system').stage()).toThrow();
  expect(() => ready('foreign').stage()).toThrow();
  const { dir, grant, evidence, review, file, home } = ready();
  const { recipient, account, machineIdSha256 } = grant;
  fs.writeFileSync(path.join(dir, 'recipient.json'), JSON.stringify({ ...evidence, recipient, account, machineIdSha256 }), { mode: 0o600 });
  expect(readUserPairOperator(dir, grant, true).operatorDigest).toBe(grant.receiverArtifact);
  expect(() => readUserPairOperator(dir, { ...grant, account: { ...account, gid: account.gid + 1 } }, true)).toThrow();
  expect(() => stageUserPair(file, sha('unconfirmed'), false, home)).toThrow();
  fs.chmodSync(file, 0o644);
  expect(() => stageUserPair(file, review, false, home)).toThrow();
});

it('keeps a lost reply unconfirmed until inspection and never uploads the same request again', async () => {
  const { home, commandId, review, grant, stage, transfer, deployer, target } = ready();
  stage();
  await expect(transfer(true)).rejects.toThrow();
  expect(deployer.readReceiverOutput).not.toHaveBeenCalled();
  const receive = deployer.readReceiverOutput.getMockImplementation()!;
  deployer.readReceiverOutput.mockImplementationOnce(receive).mockRejectedValueOnce(Error('lost'));
  await expect(transfer()).rejects.toThrow(/--inspect/);
  expect(() => approvedUserPair(commandId, home)).toThrow();
  expect(() => stage()).toThrow();
  await expect(transfer()).rejects.toThrow();
  expect(deployer.readReceiverOutput).toHaveBeenCalledTimes(2);
  stage(true);
  await expect(transfer(true)).resolves.toEqual({ commandId, review, imported: true });
  expect(approvedUserPair(commandId, home)).toEqual(grant);
  expect(deployer.readReceiverOutput.mock.calls[2]![1]).toMatch(/ --inspect$/);
  expect(deployer.uploadToNode).toHaveBeenCalledTimes(1);
  expect(deployer.uploadToNode).toHaveBeenCalledWith(target, path.join(home, 'user-pair-transitions', commandId + '.binding.json'),
    userPairInbox + '/inbox-' + commandId + '/binding.json');
});

it('refuses a changed registration or qualification before contacting a host', async () => {
  const { stage, transfer, dir, grant, deployer, authority } = ready();
  stage();
  authority.confirm.mockResolvedValueOnce({ ...grant.recipient, nodeId: randomUUID() });
  await expect(transfer()).rejects.toThrow();
  fs.writeFileSync(path.join(dir, 'verified.json'), '{}');
  await expect(transfer()).rejects.toThrow();
  expect(deployer.admitMaintenanceRuntime).not.toHaveBeenCalled();
  expect(deployer.uploadToNode).not.toHaveBeenCalled();
});
