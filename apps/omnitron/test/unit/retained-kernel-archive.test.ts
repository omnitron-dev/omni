import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { sha } from '../../src/services/fleet-delivery-inputs.js';
import { checkReceiverReply } from '../../src/services/fleet-receiver.js';
import { loadReceiver, receiverRequest } from '../../src/services/fleet-receiver-inputs.js';
import { stageFenceRecipient } from '../../src/services/legacy-stage-fence.js';
import * as catalog from '../../src/services/kernel-catalog.js';
import * as retained from '../../src/services/retained-kernel-archive.js';
import { stageCatalogRuntime } from '../../src/services/kernel-distribution.js';
import type { RemoteDeployer } from '../../src/services/remote-deployer.service.js';
import { retentionPurpose } from '../../src/shared/receiver-retention.js';

vi.mock(import('../../src/services/fleet-receiver-inputs.js'), async original => ({ ...await original(), loadReceiver: vi.fn() }));
const garbage: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  for (const dir of garbage.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kernel-reuse-'));
  garbage.push(home);
  const inboxId = randomUUID();
  const dir = path.join(home, 'system-receiver-inputs', inboxId);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const target = { registrationId: randomUUID(), username: 'root', host: 'machine.invalid', expectedHostFingerprint: 'SHA256:' + 'a'.repeat(43) };
  const b = { schema: 1 as const, inboxId, ...stageFenceRecipient(target), receiverReview: sha('inventory'),
    qualificationSha256: sha('proof'), operatorReview: sha('operator') };
  const entry = { commit: 'a'.repeat(40), platform: 'linux', arch: 'x64', nodeVersion: 'v24.10.0',
    artifact: sha('runtime'), archive: sha('archive'), bytes: 1234 };
  const manifest = sha(JSON.stringify(b));
  const review = sha(JSON.stringify({ schema: 1, kind: 'passive-receiver-install', binding: b, manifest,
    receiverArtifact: entry.artifact, activationAuthorized: false }));
  const request = { operation: 'install' as const, inboxId, manifest, review };
  const result = { phase: 'installed', activationAuthorized: false, selected: false, inboxId, receiverArtifact: entry.artifact, review };
  const input = { q: request, dir, b, descriptor: { entry, verifier: { sha256: sha('helper') },
    manifestSha256: sha('RUNTIME') } } as Awaited<ReturnType<typeof loadReceiver>>;
  checkReceiverReply(input, result);
  vi.mocked(loadReceiver).mockImplementation(async q => ({ ...input, q: receiverRequest.parse(q) }));
  const write = (name: string, value: unknown) => fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(value), { mode: 0o600 });
  write('manifest', b);
  write('attempt', request);
  write('verified', { request, result });
  const stage = '/root/.omnitron-receiver-' + inboxId;
  const file = stage + '/runtime.tgz';
  const replies = ['/root\n' + stage + '\n' + file, '0:0:700:directory\n0:0:700:directory',
    '0:0:600:regular file:1:1234', entry.archive + '  ' + file];
  const attached = (installed: boolean) => JSON.stringify({ installed, artifact: entry.artifact, revision: 7 });
  const respond = (stdout: string) => ({ stdout, code: 0, stderr: '' });
  const read = vi.fn<RemoteDeployer['readFromNode']>().mockResolvedValueOnce(respond(attached(false)));
  const previous = sha('previous');
  const managed = { ...entry, ownerId: 'owner', backendPid: 55, ownerPid: 72, ownerArtifact: previous, backendArtifact: previous };
  const sender = { inspectInstalledBundle: vi.fn().mockResolvedValue({ root: '/instance/runtime/releases/' + previous + '/packages/0',
    version: '1', commit: 'b'.repeat(40), managed }), readFromNode: read, uploadToNode: vi.fn() };
  vi.spyOn(catalog, 'resolveKernelBuild').mockResolvedValue({ entry, archive: '/catalog/runtime.tgz' });
  const select = retained.retainedKernelArchive;
  vi.spyOn(retained, 'retainedKernelArchive').mockImplementation((node, build, run) => select(node, build, run, home));
  return { entry, read, target, file, sender, replies, result, request, write, respond, attached, input, stage };
}

function retiredUpload() {
  const f = fixture();
  const { inboxId: prior, manifest: priorManifest, review: priorReview } = f.request;
  const previous = { inboxId: prior, manifest: priorManifest, review: priorReview, artifact: f.entry.artifact };
  const inboxId = randomUUID();
  const dir = path.join(path.dirname(f.input.dir), inboxId);
  fs.mkdirSync(dir, { mode: 0o700 });
  const b = { ...f.input.b, inboxId, previous };
  const entry = { ...f.input.descriptor.entry, commit: 'b'.repeat(40), artifact: sha('next'), archive: sha('next-archive') };
  const manifest = sha(JSON.stringify(b));
  const review = sha(JSON.stringify({ schema: 1, kind: 'passive-receiver-install', binding: b, manifest,
    receiverArtifact: entry.artifact, activationAuthorized: false }));
  const request = { operation: 'install' as const, inboxId, manifest, review };
  const result = { ...f.result, inboxId, review, receiverArtifact: entry.artifact, previousArtifact: previous.artifact };
  const next = { ...f.input, b, dir, q: request, descriptor: { ...f.input.descriptor, entry },
    previous: { ...previous, dir: f.input.dir, b: f.input.b, descriptor: f.input.descriptor } };
  checkReceiverReply(next, result);
  vi.mocked(loadReceiver).mockImplementation(async q => ({
    ...(q.inboxId === inboxId ? next : f.input), q: receiverRequest.parse(q),
  }));
  const records = { manifest: b, attempt: request, 'install-requested': request, verified: { request, result } };
  for (const [name, data] of Object.entries(records))
    fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(data), { mode: 0o600 });
  const verifier = f.input.descriptor.verifier.sha256;
  const purpose = retentionPurpose({ inboxId, review, artifact: entry.artifact, sshFingerprint: b.sshFingerprint,
    prior: { inboxId: prior, review: priorReview, artifact: f.entry.artifact, archive: f.entry.archive,
      bytes: f.entry.bytes, verifier, manifest: f.input.descriptor.manifestSha256 } });
  const proof = { schema: 1, kind: 'passive-receiver-upload-retired', successor: { inboxId, manifest, review },
    purpose, reply: { ok: true, data: { retired: prior, retained: f.entry.artifact } } };
  f.write('upload-retired', proof);
  const helper = f.stage + '/verify-tree';
  return { ...f, proof, dir, helper, replies: ['/root\n' + f.stage + '\n' + helper, f.replies[1]!, f.stage, verifier + '  ' + helper] };
}

it('uses the pinned catalog only after confirming the acknowledged retirement and remaining verifier', async () => {
  const f = retiredUpload();
  for (const line of [...f.replies, 'absent', f.attached(true), '']) f.read.mockResolvedValueOnce(f.respond(line));
  await expect(stageCatalogRuntime(f.sender, f.target, f.entry.commit)).resolves.toBe(f.entry.artifact);
  expect(f.sender.uploadToNode).toHaveBeenCalledTimes(1);
  expect(f.sender.uploadToNode).toHaveBeenCalledWith(f.target, '/catalog/runtime.tgz', expect.stringContaining(f.entry.archive));
  expect(f.read.mock.calls[3]![1]).toContain('/usr/bin/find');
  expect(f.read.mock.calls[4]![1]).toContain(f.helper);
  expect(f.read.mock.calls.every(([, cmd]) => !cmd.includes(f.file))).toBe(true);
});

it.each(['purpose', 'reply', 'prior', 'successor', 'changed', 'leftover', 'verifier'])(
  'stops instead of staging when retirement proof disagrees (%s)', async fault => {
    const f = retiredUpload();
    if (fault === 'purpose') f.write('upload-retired', { ...f.proof, purpose: 'unrelated' });
    if (fault === 'reply') f.write('upload-retired', { ...f.proof, reply: null });
    if (fault === 'prior') f.write('attempt', { ...f.request, manifest: sha('other') });
    if (fault === 'successor') fs.unlinkSync(path.join(f.dir, 'verified.json'));
    if (fault === 'leftover') f.replies[2] = f.file;
    if (fault === 'verifier') f.replies[3] = sha('other') + '  ' + f.helper;
    for (const line of f.replies) f.read.mockImplementationOnce(async () => {
      if (fault === 'changed') f.write('upload-retired', {});
      return f.respond(line);
    });
    await expect(stageCatalogRuntime(f.sender, f.target, f.entry.commit)).rejects.toThrow();
    expect(f.read).toHaveBeenCalledTimes(['changed', 'verifier'].includes(fault) ? 5 : fault === 'leftover' ? 4 : 1);
    expect(f.sender.uploadToNode).not.toHaveBeenCalled();
  });

it('treats an absent archive with no retirement acknowledgement as an error', async () => {
  const f = fixture();
  f.read.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'missing' });
  await expect(stageCatalogRuntime(f.sender, f.target, f.entry.commit)).rejects.toThrow('Unconfirmed retained');
  expect(f.read).toHaveBeenCalledTimes(2);
  expect(f.sender.uploadToNode).not.toHaveBeenCalled();
});

it('reuses a complete passive installation through a read-only descriptor, with no upload or removal', async () => {
  const f = fixture();
  for (const line of f.replies) f.read.mockResolvedValueOnce(f.respond(line));
  f.read.mockResolvedValueOnce(f.respond(f.attached(true)));
  expect(await stageCatalogRuntime(f.sender, f.target, f.entry.commit)).toBe(f.entry.artifact);
  expect(loadReceiver).toHaveBeenCalledWith({ ...f.request, operation: 'inspect' }, expect.any(String));
  const steps = f.read.mock.calls;
  expect(steps.slice(1, 5).map(call => call[1].match(/\/usr\/bin\/(realpath|stat|sha256sum)/)?.[1]))
    .toEqual(['realpath', 'stat', 'stat', 'sha256sum']);
  expect(steps).toHaveLength(6);
  expect(steps[5]![1]).toContain(" < '" + f.file + "'");
  expect(f.sender.uploadToNode).not.toHaveBeenCalled();
  const scope = steps[5]![3]!;
  expect(scope).toMatch(/^[a-f0-9]{64}$/);
  f.read.mockReset().mockResolvedValueOnce(f.respond(f.attached(true)));
  expect(await stageCatalogRuntime(f.sender, f.target, f.entry.commit, undefined, scope)).toBe(f.entry.artifact);
  expect(f.read).toHaveBeenCalledTimes(1);
});

it('never transfers, removes or reinstalls after losing an install reply from a retained archive', async () => {
  const f = fixture();
  for (const line of f.replies) f.read.mockResolvedValueOnce(f.respond(line));
  f.read.mockRejectedValueOnce(Error('lost reply'));
  await expect(stageCatalogRuntime(f.sender, f.target, f.entry.commit)).rejects.toThrow('lost reply');
  const scope = f.read.mock.calls.at(-1)![3]!;
  expect(scope).toMatch(/^[a-f0-9]{64}$/);
  expect(f.read.mock.calls.at(-1)![1]).toContain(" < '" + f.file + "'");
  for (const response of [f.attached(false), JSON.stringify({ installed: true, artifact: f.entry.artifact, revision: 8 })]) {
    f.read.mockReset().mockResolvedValueOnce(f.respond(response));
    await expect(stageCatalogRuntime(f.sender, f.target, f.entry.commit, {}, scope)).rejects.toThrow('differs from the completed command');
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.read.mock.calls[0]![1]).not.toContain(f.file);
  }
  f.read.mockReset().mockResolvedValueOnce(f.respond(f.attached(true)));
  await expect(stageCatalogRuntime(f.sender, f.target, f.entry.commit, {}, scope)).resolves.toBe(f.entry.artifact);
  expect(f.read).toHaveBeenCalledTimes(1);
  expect(f.sender.uploadToNode).not.toHaveBeenCalled();
});

it('never accepts a sibling runtime profile with the same artifact identity', async () => {
  const f = fixture();
  const read = vi.fn();
  await expect(retained.retainedKernelArchive(f.target, { ...f.entry, nodeVersion: 'v22.23.4' }, read)).rejects.toThrow('differs');
  expect(read).not.toHaveBeenCalled();
});

it.each([0, 1, 2, 3])('refuses an unconfirmed local archive at step %i without a second transfer', async bad => {
  const f = fixture();
  for (const [i, line] of f.replies.entries()) f.read.mockResolvedValueOnce(f.respond(i === bad ? line + 'x' : line));
  await expect(stageCatalogRuntime(f.sender, f.target, f.entry.commit)).rejects.toThrow('Unconfirmed retained');
  expect(f.read).toHaveBeenCalledTimes(bad + 2);
  expect(f.sender.uploadToNode).not.toHaveBeenCalled();
});

it('stops before reading a host path if the node moved or installation evidence changed', async () => {
  const f = fixture();
  const read = vi.fn();
  const select = retained.retainedKernelArchive;
  await expect(select({ ...f.target, host: 'other.invalid' }, f.entry, read)).rejects.toThrow('differs');
  await expect(select(f.target, { ...f.entry, archive: sha('other') }, read)).rejects.toThrow('differs');
  f.write('verified', { request: f.request, result: { ...f.result, selected: true } });
  await expect(select(f.target, f.entry, read)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it('uses normal delivery for a different build and does not probe the private path as an application user', async () => {
  const f = fixture();
  const read = vi.fn();
  expect(await retained.retainedKernelArchive(f.target, { ...f.entry, artifact: sha('different') }, read)).toBeUndefined();
  expect(await retained.retainedKernelArchive({ ...f.target, username: 'service' }, f.entry, read)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  expect(loadReceiver).not.toHaveBeenCalled();
});
