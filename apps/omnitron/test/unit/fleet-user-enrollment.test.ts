import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { afterEach, expect, it, vi } from 'vitest';
import * as catalog from '../../src/services/fleet-receiver.js';
import { inspectUserEnrollment } from '../../src/services/fleet-user-enrollment.js';
import { adminStageCommand, stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';
import {
  encodeUserEnrollmentRequest, userEnrollmentPurpose, type UserEnrollmentRequest,
} from '../../src/shared/dto/user-enrollment.js';
import { fleetTransitionTiming } from '../../src/shared/fleet-transition-timing.js';
import { sha } from './fleet-user-transition.fixture.js';

afterEach(() => vi.restoreAllMocks());

function setup() {
  const target = { registrationId: randomUUID(), username: 'root', host: 'unit.invalid',
    expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43) };
  const recipient = stageFenceRecipient(target);
  const request: UserEnrollmentRequest = { schema: 1, scope: 'user', activationAuthorized: false,
    recipient, receiver: { inboxId: randomUUID(), manifest: sha('manifest'), review: sha('review') },
    observerArtifact: sha('observer'), current: sha('current') };
  const observation = { ...request, account: { uid: 101, gid: 102, homeSha256: sha('home') },
    revision: 3, machineIdSha256: sha('machine'), selectionSha256: sha('selection'), bootId: randomUUID() };
  const slot = { recipient, entry: { commit: sha('build').slice(0, 40), artifact: request.observerArtifact,
    archive: sha('archive'), bytes: 1, platform: 'linux' as const, arch: 'x64' as const, nodeVersion: 'v24.10.0' as const } };
  const verified = vi.spyOn(catalog, 'verifiedReceiver').mockResolvedValue(slot);
  const authority = { resolve: vi.fn(async () => target), confirm: vi.fn(async () => recipient),
    audit: vi.fn(async (_input: UserEnrollmentRequest, _phase: string) => {}) };
  const response = { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: observation }) + '\n' };
  let held = false;
  const channel = {
    admitMaintenanceRuntime: vi.fn(async () => {}),
    async underLease<T>(endpoint: unknown, purpose: string, work: () => Promise<T>, _kernel?: unknown, renew?: () => Promise<void>) {
      expect(endpoint).toEqual(target);
      expect(purpose).toBe(userEnrollmentPurpose(request));
      held = true;
      try { await renew!(); return await work(); } finally { held = false; }
    },
    confirmLease: vi.fn(async () => { expect(held).toBe(true); }),
    readReceiverOutput: vi.fn(async () => { expect(held).toBe(true); return response; }),
  };
  const run = (input = request) => inspectUserEnrollment(input, authority, channel, '/unit/registry');
  return { target, request, observation, verified, slot, authority, channel, response, run };
}

it('restricts enrollment to administrators', () => {
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'inspectUserEnrollment').roles).toEqual(['admin']);
});

it('reads only the pinned service command once under the recipient lease', async () => {
  const { run, target, request, verified, observation, authority, channel } = setup();
  await expect(run()).resolves.toEqual(observation);
  expect(verified).toHaveBeenCalledWith(request.receiver, '/unit/registry');
  expect(channel.admitMaintenanceRuntime).toHaveBeenCalledWith(target, request.observerArtifact);
  expect(channel.readReceiverOutput).toHaveBeenCalledTimes(1);
  expect(channel.readReceiverOutput).toHaveBeenCalledWith(target, adminStageCommand(request.observerArtifact,
    'user-enrollment --request ' + encodeUserEnrollmentRequest(request)), fleetTransitionTiming.inspection);
  expect(authority.audit.mock.calls).toEqual([[request, 'requested'], [request, 'confirmed']]);
});

it('refuses overrides and any other receiver, registration, administrative login or SSH identity before dispatch', async () => {
  const { run, request, target, slot, verified, authority, channel } = setup();
  for (const change of [{ command: 'install' }, { account: {} }, { activationAuthorized: true },
    { observerArtifact: request.current }]) await expect(run({ ...request, ...change } as UserEnrollmentRequest)).rejects.toThrow();
  expect(verified).not.toHaveBeenCalled();
  verified.mockRejectedValueOnce(Error('No installation receipt'));
  await expect(run()).rejects.toThrow();
  verified.mockResolvedValueOnce({ ...slot, recipient: { ...slot.recipient, nodeId: randomUUID() } });
  await expect(run()).rejects.toThrow(/receiver/);
  await expect(run({ ...request, observerArtifact: sha('other') })).rejects.toThrow(/receiver/);
  for (const change of [{ username: 'other' }, { host: 'other.invalid' },
    { expectedHostFingerprint: 'SHA256:' + 'b'.repeat(43) }]) {
    authority.resolve.mockResolvedValueOnce({ ...target, ...change });
    await expect(run()).rejects.toThrow(/endpoint/);
  }
  expect(channel.admitMaintenanceRuntime).not.toHaveBeenCalled();
  channel.admitMaintenanceRuntime.mockRejectedValueOnce(Error('Missing catalog observer'));
  await expect(run()).rejects.toThrow(/catalog/);
  expect(channel.readReceiverOutput).not.toHaveBeenCalled();
});

it('discards a reply after loss of registration or lease and never retries a failed read', async () => {
  const { run, request, channel, authority, response } = setup();
  channel.readReceiverOutput.mockImplementationOnce(async () => {
    authority.confirm.mockResolvedValueOnce({ ...request.recipient, endpointSha256: sha('other') });
    return response;
  }).mockImplementationOnce(async () => {
    channel.confirmLease.mockRejectedValueOnce(Error('expired'));
    return response;
  }).mockRejectedValueOnce(Error('private transport details'));
  for (let i = 1; i <= 3; i++) {
    await expect(run()).rejects.toThrow('Unable to confirm user enrollment on the registered receiver');
    expect(channel.readReceiverOutput).toHaveBeenCalledTimes(i);
    expect(authority.audit).toHaveBeenLastCalledWith(request, 'unconfirmed');
  }
});

it('accepts no foreign, malformed or oversized observations, including duplicated JSON keys', async () => {
  const { run, request, observation, channel, response } = setup();
  for (const change of [{ current: sha('new') }, { observerArtifact: sha('foreign') }, { activationAuthorized: true },
    { receiver: { ...request.receiver, manifest: sha('other') } }, { recipient: { ...request.recipient, nodeId: randomUUID() } },
    { account: { ...observation.account, uid: 0 } }, { revision: 0 }, { selectionSha256: undefined }, { extra: 'private' }]) {
    channel.readReceiverOutput.mockResolvedValueOnce({ ...response, stdout: JSON.stringify({ ok: true, data: { ...observation, ...change } }) });
    await expect(run()).rejects.toThrow(/Unable to confirm/);
  }
  for (const change of [{ code: 1 }, { stdout: ' '.repeat(4096) + response.stdout },
    { stdout: response.stdout.replace('{"ok"', '{"ok":false,"ok"') }, { stdout: 'not JSON' }]) {
    channel.readReceiverOutput.mockResolvedValueOnce({ ...response, ...change });
    await expect(run()).rejects.toThrow(/Unable to confirm/);
  }
});
