import 'reflect-metadata';
import { readFile } from 'node:fs/promises';
import { beforeEach, expect, it, vi } from 'vitest';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { validateAccessRequirements } from '@omnitron-dev/titan/netron/auth';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';
import { RemoteDeployer } from '../../src/services/remote-deployer.service.js';
import type { InstalledBundle } from '../../src/services/host-upgrade.js';
import type { FleetStaticAssetRequest } from '../../src/shared/dto/static-assets.js';
import { immutableAssetsRoot } from '../../src/services/static-carry-forward.js';

const lease = vi.hoisted(() => ({
  acquire: vi.fn(), confirm: vi.fn(), guard: vi.fn((_node: string, command: string) => 'guarded:' + command),
}));
vi.mock('../../src/services/node-deploy-lease.js', () => ({
  withNodeLeases: async (_targets: unknown, _purpose: unknown, _logger: unknown, work: (leases: unknown) => unknown) => {
    lease.acquire();
    return work({ has: () => true, confirm: lease.confirm, guard: lease.guard });
  },
}));
beforeEach(() => { vi.clearAllMocks(); });

const owner = { project: 'site', stack: 'production', app: 'api' };
const nodeId = 'registered-node';
const target = { registrationId: nodeId, host: 'internal.test', privateKey: 'private-sentinel', expectedHostFingerprint: 'pinned' };
const artifact = 'd'.repeat(64), instanceHome = '/srv/example/.omnitron';
const root = instanceHome + '/runtime/releases/' + artifact + '/packages/0';
const bundle: InstalledBundle = {
  root, commit: 'a'.repeat(40), version: '1.0.0',
  managed: { platform: 'linux', arch: 'x64', nodeVersion: 'v24', backendArtifact: artifact, backendPid: 33,
    ownerArtifact: artifact, ownerPid: 31, ownerId: 'owner', applicationAccount: { instanceHome, uid: 123, gid: 123 } },
  applicationRuntime: { root, executable: '/managed/node', commit: 'a'.repeat(40),
    execution: { mode: 'resident', protocol: 1, ownerId: 'owner', pid: 31, epoch: 1 } },
};
const source = { releaseId: 'web-2', binding: 'web', manifestSha256: 'b'.repeat(64), artifactSha256: 'c'.repeat(64),
  files: { 'chunks/logotype-9ab.svg': 'a'.repeat(64) } };
const request = { nodeId, owner, sources: [source] };
const stack = { name: owner.stack, runtimeScope: { project: owner.project, stack: owner.stack }, type: 'local',
  config: { type: 'local' }, apps: [{ name: owner.app, handleKey: 'site/production/api' }] };
const physical = '/mounted/store/.installed/' + source.manifestSha256 + '/' + source.artifactSha256 + '-' + 'f'.repeat(64) + '/dist/public';
const volume = { ...source, readonly: true, app: 'web', service: 'gateway', directory: 'dist/public', source: physical };
const check = { project: owner.project, stack: owner.stack, release: source.releaseId, ok: true };
const prepare = { ...check, prepared: true, preparedArtifactVolumes: [volume] };
const receipt = { assetsRoot: immutableAssetsRoot(owner), manifestSha256: 'f'.repeat(64), files: 9, added: 1, reused: 0, bytes: 124 };
const reply = (data: unknown, code = 0) => ({ stdout: JSON.stringify({ ok: true, data }), code, stderr: 'transport-sentinel' });

function fixture(replies = [reply(stack), reply(check), reply(prepare), reply(stack)]) {
  const resolve = vi.fn(async (_id: string) => ({ ...target }));
  const audit = { record: vi.fn() };
  const rpc = new NodeManagerRpcService({ nodeToDeployTarget: resolve } as never, audit as never);
  const uploads: unknown[] = [];
  const execution = {
    uploadFile: vi.fn(async (_target: unknown, file: string) => { uploads.push(JSON.parse(await readFile(file, 'utf8'))); }),
    ssh: vi.fn().mockResolvedValue({ exitCode: 0, stdout: JSON.stringify({ ...receipt, extra: 'transport-sentinel' }), stderr: '' }),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child() { return this; } };
  const deployer = new RemoteDeployer(logger as never, execution as never);
  const inspect = vi.spyOn(deployer, 'inspectInstalledBundle').mockResolvedValue(bundle);
  const pending = vi.spyOn(deployer, 'assertNoPendingHostOperations').mockResolvedValue(undefined);
  const read = vi.spyOn(deployer, 'readFromNode').mockImplementation(async () => replies.shift()!);
  rpc.setRemoteDeployer(deployer);
  return { rpc, resolve, inspect, pending, read, execution, uploads, audit, logger };
}

it('enforces the deployment role at the Netron boundary', () => {
  const requirement = Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, NodeManagerRpcService.prototype, 'publishStaticAssets');
  expect(requirement).toBeDefined();
  for (const role of ['admin', 'operator', 'viewer', 'service_role'])
    expect(validateAccessRequirements({ roles: [role], permissions: [] }, requirement).allowed).toBe(['admin', 'operator'].includes(role));
});

it.each([true, false])('uses the installed owner CLI and one guarded publisher even when stop is required (%s)', async stop => {
  const admission = stop ? { ok: false, state: 'requires-stop' } : {};
  const f = fixture([reply(stack), reply({ ...check, ...admission }, stop ? 1 : 0), reply({ ...prepare, ...admission }), reply(stack)]);
  const result = await f.rpc.publishStaticAssets(request);
  expect(result).toEqual({ ...receipt, owner, nodeId });
  expect(f.resolve.mock.calls).toEqual([[nodeId], [nodeId]]);
  expect(f.inspect).toHaveBeenCalledTimes(2);
  expect(f.read.mock.calls.map(([, command]) => command)).toEqual(
    ['status', 'check-release', 'prepare-release', 'status'].map(action => expect.stringContaining(JSON.stringify([
      root + '/dist/cli/omnitron.js', '--json', 'stack', action, owner.project, owner.stack, ...(action === 'status' ? [] : [source.releaseId]),
    ]))),
  );
  expect(lease.acquire).toHaveBeenCalledOnce();
  expect(f.pending).toHaveBeenCalledOnce();
  expect(f.uploads).toEqual([{ owner, sources: [{ root: physical + '/assets', files: source.files }] }]);
  expect(f.execution.ssh.mock.calls[0]![1]).toMatch(/^guarded:/);
  expect(f.audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'ok', resourceId: nodeId,
    details: expect.objectContaining({ owner, confirmed: true, manifestSha256: receipt.manifestSha256 }) }));
  expect(JSON.stringify([result, f.audit.record.mock.calls, f.logger.info.mock.calls])).not.toMatch(/sentinel|logotype/);
});

it('validates both releases before committing one inventory and preserves the full retained pool on replay', async () => {
  const old = { ...source, releaseId: 'web-1', manifestSha256: '1'.repeat(64), artifactSha256: '2'.repeat(64),
    files: { ...source.files, 'old.js': '3'.repeat(64) } };
  const previous = physical.replace(source.manifestSha256, old.manifestSha256).replace(source.artifactSha256, old.artifactSha256);
  const oldCheck = { ...check, release: old.releaseId };
  const oldPrepare = { ...oldCheck, prepared: true, preparedArtifactVolumes: [{ ...volume, ...old, source: previous }] };
  const f = fixture([reply(stack), reply(oldCheck), reply(oldPrepare), reply(check), reply(prepare), reply(stack)]);
  f.execution.ssh.mockResolvedValue({ exitCode: 0, stdout: JSON.stringify({ ...receipt, added: 0, reused: 2 }), stderr: '' });
  await expect(f.rpc.publishStaticAssets({ ...request, sources: [old, source] })).resolves.toMatchObject({
    files: receipt.files, added: 0, reused: 2,
  });
  expect(f.uploads).toEqual([{ owner, sources: [
    { root: previous + '/assets', files: old.files }, { root: physical + '/assets', files: source.files },
  ] }]);
  expect(lease.acquire).toHaveBeenCalledOnce();
});

it.each([
  { host: 'elsewhere' }, { nodeId: '' }, { owner: { ...owner, app: '../outside' } }, { sources: [] },
  { sources: [{ ...source, root: '/private' }] }, { sources: [{ ...source, releaseId: '../release' }] },
  { sources: [{ ...source, files: {} }] }, { sources: [{ ...source, files: { '../key': 'e'.repeat(64) } }] },
  { sources: [{ ...source, files: { 'app.js': 'bad-digest' } }] },
  { sources: [source, { ...source, releaseId: 'web-1', files: { 'chunks/logotype-9ab.svg': 'c'.repeat(64) } }] },
])('rejects untrusted request %# before resolving credentials', async change => {
  const f = fixture();
  await expect(f.rpc.publishStaticAssets({ ...request, ...change } as FleetStaticAssetRequest)).rejects.toThrow();
  expect(f.resolve).not.toHaveBeenCalled();
  expect(lease.acquire).not.toHaveBeenCalled();
});

it.each([
  [reply({ ...stack, type: 'remote' })], [reply({ ...stack, apps: [] })],
  [reply({ ...stack, apps: [{ name: owner.app, handleKey: 'another/production/api' }] })],
  [reply({ ...stack, config: { type: 'local', apps: ['other'] } })],
  [reply({ ...stack, runtimeScope: { ...stack.runtimeScope, project: 'other' } })],
  [reply({ ...stack, config: { type: 'local', managedOrigin: stack.runtimeScope } })],
  [reply(stack), reply({ ...check, ok: false, state: 'unprepared' }, 1)],
  [reply(stack), reply({ ...check, deployment: {} })], [reply(stack), reply(check), reply({ ...prepare, prepared: false })],
  [reply(stack), reply(check), reply({ ...prepare, preparedArtifactVolumes: [volume, volume] })],
  ...[{ readonly: false }, { releaseId: 'old' }, { binding: 'other' }, { manifestSha256: '1'.repeat(64) },
    { artifactSha256: '2'.repeat(64) }, { source: '/other/dist/public' }, { directory: '../public' }].map(change =>
    [reply(stack), reply(check), reply({ ...prepare, preparedArtifactVolumes: [{ ...volume, ...change }] })]),
  [reply(stack), reply(check), reply(prepare), reply({ ...stack, apps: [] })],
].map(replies => ({ replies })))('refuses invalid or stale evidence %# before uploading', async ({ replies }) => {
  const f = fixture(replies);
  const count = replies.length;
  await expect(f.rpc.publishStaticAssets(request)).rejects.toThrow();
  expect(f.read).toHaveBeenCalledTimes(count);
  expect(f.uploads).toEqual([]);
  expect(f.audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
});

it.each(['registration', 'runtime', 'lease', 'transport', 'receipt'])('fails closed on a lost %s without reflecting transport data', async cause => {
  const f = fixture();
  if (cause === 'registration') f.resolve.mockResolvedValueOnce(target).mockResolvedValueOnce({ ...target, host: 'other' });
  if (cause === 'runtime') f.inspect.mockResolvedValueOnce(bundle).mockResolvedValueOnce({ ...bundle, commit: '1'.repeat(40) });
  if (cause === 'lease') f.pending.mockRejectedValue(Error('private-sentinel'));
  if (cause === 'transport') f.read.mockRejectedValue(Error('transport-sentinel'));
  if (cause === 'receipt') f.execution.ssh.mockResolvedValue({ exitCode: 0, stdout: JSON.stringify({ ...receipt, added: 2 }), stderr: '' });
  await expect(f.rpc.publishStaticAssets(request)).rejects.toThrow(/changed|unconfirmed/);
  expect(f.uploads.length).toBe(cause === 'receipt' ? 1 : 0);
  expect(JSON.stringify(f.audit.record.mock.calls)).not.toMatch(/sentinel|logotype/);
});
