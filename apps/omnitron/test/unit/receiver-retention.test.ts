import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { retireReceiverUpload } from '../../src/commands/receiver-retention.js';
import { sealRuntimeArtifact } from '../../src/shared/runtime-artifact.js';
import { retentionPurpose } from '../../src/shared/receiver-retention.js';

const host = vi.hoisted(() => ({ receiver: vi.fn(), open: vi.fn(), check: vi.fn(), purpose: '', mounts: '' }));
vi.mock('../../src/commands/user-operator-delivery.js', () => ({ passiveReceiver: host.receiver }));
vi.mock('../../src/commands/user-pair-operator.js', () => ({
  guarded: (purpose: string, _timeout: number, work: (check: () => void) => Promise<unknown>) => {
    if (purpose !== host.purpose) throw Error('Wrong lease');
    return work(host.check);
  },
}));
vi.mock('../../src/commands/system-delivery-site.js', async original => ({
  ...await original<typeof import('../../src/commands/system-delivery-site.js')>(),
  checkHostPin: vi.fn(),
  adminDirectory(dir: string) {
    if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) throw Error('Redirect');
  },
}));
vi.mock('../../src/daemon/runtime-installation.js', () => ({ RuntimeInstallation: { openReadOnly: host.open } }));

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
let base: string;
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  if (base) fs.rmSync(base, { recursive: true, force: true });
});

async function fixture() {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'receiver-retain-')));
  const home = path.join(base, '.omnitron-maintenance'), directory = path.join(home, 'runtime');
  const releases = path.join(directory, 'releases'), priorInbox = randomUUID();
  const stage = path.join(base, '.omnitron-receiver-' + priorInbox);
  const source = path.join(stage, 'source'), archive = path.join(stage, 'runtime.tgz');
  const current = hash('successor');
  fs.mkdirSync(path.join(releases, current), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(directory, 'state.db'), 'registry');
  fs.mkdirSync(path.join(source, 'packages'), { recursive: true, mode: 0o755 });
  fs.writeFileSync(archive, 'upload', { mode: 0o600 });
  fs.writeFileSync(path.join(stage, 'verify-tree'), 'verifier', { mode: 0o500 });
  fs.writeFileSync(path.join(source, 'node'), 'fixture', { mode: 0o500 });
  fs.symlinkSync('../node', path.join(source, 'packages/alias'));
  const prior = (await sealRuntimeArtifact(source, 1)).sha256;
  const installed = path.join(releases, prior);
  fs.cpSync(source, installed, { recursive: true, verbatimSymlinks: true });
  const passive = vi.fn();
  host.receiver.mockReturnValue(current);
  host.open.mockResolvedValue({ home, directory, releases, releasePath: (id: string) => path.join(releases, id),
    assertOrdinaryReceiver: passive, close: vi.fn() });
  host.mounts = '10 0 1:1 / / rw - ext4 /dev/disk rw\n';
  const read = fs.readFileSync.bind(fs);
  vi.spyOn(fs, 'readFileSync').mockImplementation(((f: string, enc: BufferEncoding) =>
    f === '/proc/self/mountinfo' ? host.mounts : read(f, enc)) as typeof fs.readFileSync);
  const q = { inboxId: randomUUID(), review: hash('review'), artifact: current, sshFingerprint: 'SHA256:' + 'b'.repeat(43),
    prior: { inboxId: priorInbox, review: hash('prior'), artifact: prior, archive: hash('upload'), bytes: 6,
      verifier: hash('verifier'), manifest: hash(read(path.join(installed, 'RUNTIME.json'))) } };
  host.purpose = retentionPurpose(q);
  const run = () => retireReceiverUpload(Buffer.from(JSON.stringify(q)).toString('base64url'));
  return { stage, archive, source, installed, releases, q, run, passive, current, prior };
}

it('removes the prior duplicate, keeps both installations, the prior proof and the verifier', async () => {
  const { run, q, stage, installed, releases, current, prior } = await fixture();
  await expect(run()).resolves.toEqual({ retired: q.prior.inboxId, retained: prior });
  expect(fs.readdirSync(stage)).toEqual(['verify-tree']);
  expect(fs.readFileSync(path.join(installed, 'node'), 'utf8')).toBe('fixture');
  expect(fs.readdirSync(releases).sort()).toEqual([current, prior].sort());
  await expect(run()).rejects.toThrow();
});

it.each(['lease', 'completion', 'successor', 'source', 'installed', 'archive', 'verifier', 'bind', 'extra', 'hardlink', 'redirect'])(
  'fails closed on %s before touching the prior upload', async fault => {
    const { run, stage, source, installed, archive, passive } = await fixture();
    if (fault === 'lease') host.check.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw Error('expired'); });
    if (fault === 'completion') passive.mockImplementationOnce(() => { throw Error('held'); });
    if (fault === 'successor') host.receiver.mockReturnValue(hash('other'));
    if (fault === 'source') fs.writeFileSync(path.join(source, 'packages/other'), 'new');
    if (fault === 'installed') fs.writeFileSync(path.join(installed, 'packages/other'), 'new');
    if (fault === 'archive') fs.writeFileSync(archive, 'forged');
    if (fault === 'verifier') fs.renameSync(path.join(stage, 'verify-tree'), path.join(stage, 'other'));
    if (fault === 'bind') host.mounts += '11 0 1:1 /source ' + source + '/packages rw - ext4 /dev/disk rw\n';
    if (fault === 'extra') fs.mkdirSync(path.join(source, 'extra'));
    if (fault === 'hardlink') fs.linkSync(path.join(source, 'node'), path.join(base, 'owner'));
    if (fault === 'redirect') { fs.renameSync(source, source + '-saved'); fs.symlinkSync(installed, source); }
    await expect(run()).rejects.toThrow('Unconfirmed');
    expect([archive, source, path.join(installed, 'node')].every(f => fs.existsSync(f))).toBe(true);
  });
