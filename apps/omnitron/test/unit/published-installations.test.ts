import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { create } from 'tar';
import { verifyPublishedInstallations } from '../../src/release/published-installations.js';
import { residentApplicationRuntime } from '../../src/daemon/resident-application-runtime.js';
import { writePrivateRecord } from '../../src/daemon/execution-journal.js';
import { writeInstalledReleaseReceipt } from '../../src/release/installed-origin.js';
import { releaseArtifactOrigins, requestOnlyArtifactOrigins } from '../../src/release/origin.js';
import { targetRuntime } from '../../src/release/target-runtime.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { installationKey } from '../../src/services/remote-deployer.service.js';
import type { ReleaseManifest } from '../../src/release/manifest.js';

const host = vi.hoisted(() => ({ root: '', attest: vi.fn() }));
vi.mock('../../src/config/defaults.js', async original => ({
  ...await original<object>(), get OMNITRON_HOME() { return path.join(host.root, '.omnitron'); },
}));
vi.mock('../../src/daemon/managed-owner-build.js', () => ({ attestManagedOwnerRuntime: host.attest }));
vi.mock('../../src/daemon/managed-runtime.js', () => ({ readManagedRuntime: async () => ({ directory: path.join(host.root, 'journal') }) }));
vi.mock('../../src/services/remote-deployer.service.js', async original => ({
  ...await original<object>(),
  artifactDirOnNode: (project: string, app: string, dir: string) => path.join(host.root, 'artifacts', project, app, dir),
}));
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  host.attest.mockReset();
  if (host.root) await fs.rm(host.root, { recursive: true, force: true });
  host.root = '';
});
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => sha(JSON.stringify(value));
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

it('accepts only a bounded list of names and release settings before reading the managed owner', async () => {
  const request = { protocol: 1, project: 'fixture', releaseId: 'sample', manifestSha256: sha('manifest'), ownerSha256: sha('owner'),
    accountSha256: sha('account'), members: [{ app: 'worker', nodeOptions: '' }] };
  for (const changes of [{ executable: '/bin/sh' }, { project: '..' }, { releaseId: '../other' },
    { members: [] }, { members: [...request.members, ...request.members] }, { members: [{ app: 'worker', nodeOptions: '--import=x' }] },
    { members: [{ ...request.members[0], directory: '/tmp' }] }])
    await expect(verifyPublishedInstallations(encode({ ...request, ...changes }))).rejects.toThrow();
  for (const payload of [encode(request) + '=', 'a'.repeat(65537), '#'])
    await expect(verifyPublishedInstallations(payload)).rejects.toThrow();
  expect(host.attest).not.toHaveBeenCalled();
});

it('checks two physical bootstraps against the recipient archive and refuses collisions and rewritten receipts', async () => {
  host.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'published-pair-')));
  const account = os.userInfo();
  vi.spyOn(os, 'userInfo').mockReturnValue({ ...account, homedir: host.root });
  const home = path.join(host.root, '.omnitron');
  const store = path.join(home, 'releases');
  vi.stubEnv('OMNITRON_RELEASES_DIR', store);
  const owner = { id: 'test-owner', pid: 42, startedAt: new Date().toISOString() };
  await writePrivateRecord(path.join(host.root, 'journal/controller.json'), {
    protocol: 1, owner, grant: { ownerId: owner.id, epoch: 7, controllerId: 'controller' },
  });
  const runtime = { build: { commit: 'a'.repeat(40), dirty: false }, executable: process.execPath,
    packageRoot: path.join(host.root, 'owner'), target: await targetRuntime(), lifetime: 'fixture:42' };
  host.attest.mockResolvedValue(runtime);
  const binding = residentApplicationRuntime(runtime.packageRoot, runtime.executable, runtime.build.commit, runtime.target, owner, 7, runtime.lifetime);
  const project = 'fixture', app = 'worker', releaseId = 'sample', nodeOptions = '--max-old-space-size=512';
  const source = path.join(host.root, 'source'), release = path.join(store, releaseId);
  for (const name of ['dist/main.js', 'dist/requests.js', 'node_modules/@omnitron-dev/omnitron/index.js',
    'node_modules/@omnitron-dev/omnitron/orchestrator/bootstrap-process.js', 'node_modules/@omnitron-dev/titan/index.js']) {
    await fs.mkdir(path.dirname(path.join(source, name)), { mode: 0o700, recursive: true });
    await fs.writeFile(path.join(source, name), 'throw Error("must not run")');
  }
  const closure = JSON.stringify({ protocol: 1, runtime: runtime.target, nodeOptions, payloadSha256: await releaseTreeDigest(source, true) });
  await fs.writeFile(path.join(source, '.omnitron-closure.json'), closure);
  const closureSha256 = sha(closure);
  await fs.mkdir(path.join(release, 'artifacts'), { recursive: true, mode: 0o700 });
  const archive = path.join(release, 'artifacts/worker-1.tar.gz');
  await create({ file: archive, cwd: source, gzip: true }, await fs.readdir(source));
  const bytes = await fs.readFile(archive);
  const manifest: ReleaseManifest = { id: releaseId, project: { repo: 'fixture', commit: '1'.repeat(40) },
    omni: { repo: 'platform', commit: '2'.repeat(40) }, builtAt: '', builtBy: 'fixture', gates: [{ name: 'build', status: 'passed' }],
    builtWith: { omnitron: 'fixture', packages: [], target: runtime.target },
    artifacts: [{ app, version: '1', bytes: bytes.length, sha256: sha(bytes), closureSha256,
      launch: { mode: 'bootstrap', file: 'dist/main.js', closureSha256 },
      requestOnlyLaunch: { mode: 'bootstrap', file: 'dist/requests.js', closureSha256 } }] };
  await fs.writeFile(path.join(release, 'manifest.json'), JSON.stringify(manifest));
  const manifestSha256 = digest(manifest);
  const request = { protocol: 1, project, releaseId, manifestSha256, members: [{ app, nodeOptions }],
    accountSha256: digest({ uid: account.uid, gid: account.gid, instanceHome: home }), ownerSha256: digest(binding) };
  const inspect = () => verifyPublishedInstallations(encode(request));
  const install = async ({ origin }: ReturnType<typeof releaseArtifactOrigins>[number]) => {
    const directory = '1-' + installationKey(origin, binding, nodeOptions);
    const root = path.join(host.root, 'artifacts', project, app, directory);
    await fs.mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
    await fs.cp(source, root, { recursive: true });
    const treeSha256 = await releaseTreeDigest(root);
    const receipt = { version: 2 as const, root, origin, nodeOptions, target: runtime.target, treeSha256,
      ownerPackage: runtime.packageRoot, installedFrameworkCommit: origin.frameworkCommit,
      artifactPayloadUnchanged: true, frameworkContentUnchanged: true };
    await writeInstalledReleaseReceipt(root, receipt);
    return { root, receipt, directory, treeSha256 };
  };
  const primary = await install(releaseArtifactOrigins(manifest, manifestSha256)[0]!);
  await expect(inspect()).rejects.toThrow(/ENOENT/);
  const listener = await install(requestOnlyArtifactOrigins(manifest, manifestSha256)[0]!);
  await expect(inspect()).resolves.toEqual({ protocol: 1, requestSha256: digest(request), members: [{ app,
    directory: primary.directory, treeSha256: primary.treeSha256, requestDirectory: listener.directory,
    requestTreeSha256: listener.treeSha256 }] });
  await expect(verifyPublishedInstallations(encode({ ...request, accountSha256: sha('foreign') }))).rejects.toThrow(/account/);
  await expect(verifyPublishedInstallations(encode({ ...request, ownerSha256: sha('foreign') }))).rejects.toThrow(/owner/);
  for (const entry of [path.dirname(listener.root), archive]) {
    const mode = (await fs.stat(entry)).mode & 0o777;
    await fs.chmod(entry, mode | 0o020);
    await expect(inspect()).rejects.toThrow(/Untrusted physical publication/);
    await fs.chmod(entry, mode);
  }
  for (const { root } of [primary, listener]) {
    const collision = root + '-00000000-0000-4000-8000-000000000000';
    await fs.mkdir(collision);
    await expect(inspect()).rejects.toThrow(/Ambiguous/);
    await fs.rmdir(collision);
  }
  await fs.appendFile(path.join(listener.root, 'dist/requests.js'), '// edited');
  await fs.writeFile(path.join(listener.root, '.omnitron-release.json'),
    JSON.stringify({ ...listener.receipt, treeSha256: await releaseTreeDigest(listener.root) }));
  await expect(inspect()).rejects.toThrow(/files differ from the admitted payload/);
  await fs.appendFile(archive, 'changed');
  await expect(inspect()).rejects.toThrow(/bytes/);
});
