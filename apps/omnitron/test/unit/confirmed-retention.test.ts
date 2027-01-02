import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { jwtVerify } from 'jose';
import { EventEmitter as ServiceEvents } from '@omnitron-dev/eventemitter';
import { Public, Service } from '@omnitron-dev/titan/decorators';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { Netron } from '@omnitron-dev/titan/netron';
import { AuthenticationManager, AuthorizationManager } from '@omnitron-dev/titan/netron/auth';
import { TcpTransport } from '@omnitron-dev/titan/netron/transport/tcp';
import { mintServiceToken } from '../../src/cluster/mesh-link.js';
import { SlaveConnector } from '../../src/cluster/slave-connector.js';
import { createDaemonPrincipalValidator, createDaemonTokenValidator } from '../../src/services/daemon-authority.js';
import { retainConfirmedRelease, supersededReleases } from '../../src/release/confirmed-retention.js';
import { loadRelease } from '../../src/release/load.js';
import { listReleaseIds, readReleaseDetail } from '../../src/release/store.js';
import type { ReleaseManifest } from '../../src/release/manifest.js';
import { inspectInstalledArtifacts } from '../../src/release/installed-artifacts.js';
import { boundedInstalledNodeRead } from '../../src/release/installed-release.js';
import { ProjectService } from '../../src/services/project.service.js';
import { NodeStackStop } from '../../src/project/node-stack-stop.js';
import { captureStoppedInstallations } from '../../src/project/recipient-installations.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { releaseArtifactOrigins } from '../../src/release/origin.js';
import { writeInstalledReleaseReceipt } from '../../src/release/installed-origin.js';
import * as locks from '../../src/commands/legacy-stage-fence.js';
import * as deployer from '../../src/services/remote-deployer.service.js';
import { DEFAULT_LEASE_TIMING } from '../../src/services/node-deploy-lease.js';
import { ReleaseRpcService } from '../../src/services/release.rpc-service.js';
import { FileNode } from '../../src/files/file-node.js';
import { FileNodeRpcService } from '../../src/files/file-node.rpc-service.js';
import { FilesRpcService } from '../../src/files/files.rpc-service.js';
import { createAuthContextWrapper, getCurrentAuth, runWithAuth } from '../../src/services/auth-context.js';
import { beginPreparation } from '../../src/project/release-preparation.js';
import * as loader from '../../src/release/load.js';
import * as defaults from '../../src/config/defaults.js';

const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const payload = 'archive';
const sample = (minute: number, name = 'sample') => {
  const id = name + '-20261225120' + minute + '-aaaaaaaa-bbbbbbbb';
  const manifest: ReleaseManifest = {
    id, project: { repo: 'local-project', commit: 'a'.repeat(40) }, omni: { repo: 'local-sdk', commit: 'b'.repeat(40) },
    artifacts: [{ app: 'alpha', version: '1', bytes: payload.length, sha256: sha(payload),
      packageSource: { directory: 'app', manifestBlob: 'c'.repeat(40), migrations: {} }, closureSha256: 'd'.repeat(64) }],
    gates: [{ name: 'build', status: 'passed' }], builtWith: { omnitron: '1', packages: [],
      target: { platform: 'linux', arch: 'x64', node: 'v24.13.0', abi: '137', executableSha256: '1'.repeat(64), libc: 'glibc' } },
    builtAt: '2026-12-25T12:0' + minute + ':00.000Z', builtBy: 'builder',
  };
  return { id, manifest, digest: sha(JSON.stringify(manifest)) };
};
const rows = Array.from({ length: 7 }, (_, minute) => sample(minute));
const old = sample(0), prior = sample(1), latest = sample(6);
const event = { project: 'alias', stack: 'live', release: latest.id, manifestSha256: latest.digest, review: 'e'.repeat(64) };
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true });
});

function fixture(receiving = false, builds = rows) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'retention-test-')));
  roots.push(home);
  if (receiving) vi.spyOn(defaults, 'OMNITRON_HOME', 'get').mockReturnValue(home);
  const root = receiving ? path.join(home, 'releases') : home;
  for (const row of builds) {
    const dir = path.join(root, row.id);
    fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(row.manifest), { mode: 0o600 });
    for (const artifact of row.manifest.artifacts)
      fs.writeFileSync(path.join(dir, 'artifacts', artifact.app + '-' + artifact.version + '.tar.gz'), payload, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'build.log'), 'evidence');
  }
  const record = vi.fn(async (_candidate: unknown, _history: string) => {});
  const authority = {
    protectedIds: vi.fn(async () => [prior.id]),
    busy: false,
    withOwnership<T>(_candidate: unknown, work: () => T) { return this.busy ? undefined : work(); }, record,
  };
  const archive = path.join(root, old.id, 'artifacts', 'alpha-1.tar.gz');
  return { root, archive, authority };
}

it('uses the native project and its five newest successful builds, preserving failed and protected releases', () => {
  const other = sample(0, 'sample-extra');
  const failed = sample(7);
  const incomplete = { ...failed, manifest: { ...failed.manifest, gates: [] } };
  expect(supersededReleases(event, [...rows, other, incomplete], [prior.id])).toEqual([{ id: old.id, digest: old.digest }]);
  expect(supersededReleases({ ...event, manifestSha256: old.digest }, rows, [])).toEqual([]);
  expect(supersededReleases({ ...event, manifestSha256: old.digest, release: old.id }, rows, [])).toEqual([]);
  const otherSource = { ...old, manifest: { ...old.manifest, project: { ...old.manifest.project, directory: 'other' } } };
  expect(supersededReleases(event, [otherSource, ...rows.slice(1)], [])).toEqual([]);
});

it('retains imported origins across different projects', () => {
  const consumer = sample(0, 'foreign');
  const manifest = { ...consumer.manifest, imports: [{ manifestJson: JSON.stringify(old.manifest), sha256: old.digest }],
    artifacts: [{ ...old.manifest.artifacts[0]!, origin: { release: old.id, manifestSha256: old.digest, app: 'alpha' } }] };
  expect(supersededReleases(event, [...rows, { ...consumer, manifest }], [prior.id])).toEqual([]);
});

it('checks archive bytes and scopes unlink to the sealed history folder, leaving all evidence intact', async () => {
  const { root, archive, authority } = fixture();
  const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {});
  await retainConfirmedRelease(event, root, authority);
  expect(authority.record).toHaveBeenCalledOnce();
  const history = authority.record.mock.calls[0]![1];
  expect(unlink.mock.calls).toEqual([[path.join(root, history, path.basename(archive))]]);
  expect(fs.readFileSync(path.join(root, old.id, 'build.log'), 'utf8')).toBe('evidence');
  expect(fs.existsSync(path.join(root, old.id, 'manifest.json'))).toBe(true);
  expect(fs.existsSync(path.join(root, prior.id))).toBe(true);
  await retainConfirmedRelease(event, root, authority);
  expect(unlink).toHaveBeenCalledOnce();
});

it('reclaims only archives in a store where every release serves static files', async () => {
  const { root, archive, authority } = fixture();
  let digest = '';
  for (const row of rows) {
    const dir = path.join(root, row.id);
    const manifest = JSON.stringify({ ...row.manifest, statics: { stack: 'live', dir: 'web', files: 1, bytes: 4 } });
    fs.writeFileSync(path.join(dir, 'manifest.json'), manifest);
    if (row.id === event.release) digest = sha(manifest);
    fs.mkdirSync(path.join(dir, 'statics'), { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'statics', 'index.html'), 'home');
  }
  const home = path.join(root, old.id);
  const evidence = [home, path.join(home, 'manifest.json'), path.join(home, 'build.log'), path.join(home, 'statics', 'index.html')];
  const identities = () => evidence.map(file => fs.lstatSync(file).ino);
  const before = identities();
  const confirmed = { ...event, manifestSha256: digest };
  await retainConfirmedRelease(confirmed, root, authority);
  expect(identities()).toEqual(before);
  expect(fs.readFileSync(path.join(home, 'statics', 'index.html'), 'utf8')).toBe('home');
  expect(fs.existsSync(archive)).toBe(false);
  expect(fs.readdirSync(path.join(home, '.retired-artifacts'))).toEqual([]);
  expect(listReleaseIds(root).sort()).toEqual(rows.slice(1).map(row => row.id));
  expect(readReleaseDetail(old.id, root)).toMatchObject({ complete: false, manifest: { id: old.id } });
  await expect(loadRelease(old.id, root)).rejects.toThrow(/retired/);
  await retainConfirmedRelease(confirmed, root, authority);
  expect(authority.record).toHaveBeenCalledOnce();
  await expect(loadRelease(prior.id, root)).resolves.toMatchObject({ id: prior.id });
});

it('keeps the latest five builds and a separate rollback across repeated cleanups of 45 static releases', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'retention-scale-')));
  roots.push(root);
  const ids: string[] = [];
  let digest = '';
  for (let i = 0; i < 45; i++) {
    const minute = String(i).padStart(2, '0');
    const id = 'sample-2026122512' + minute + '-aaaaaaaa-bbbbbbbb';
    ids.push(id);
    const dir = path.join(root, id);
    fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, 'statics'), { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'statics', 'index.html'), 'home');
    const artifacts = Array.from({ length: 6 }, (_, n) => ({ ...old.manifest.artifacts[0]!, app: 'app' + n }));
    const data = JSON.stringify({ ...old.manifest, id, artifacts, builtAt: '2026-12-25T12:' + minute + ':00.000Z',
      statics: { stack: 'live', dir: 'web', files: 1, bytes: 4 } });
    digest = sha(data);
    fs.writeFileSync(path.join(dir, 'manifest.json'), data, { mode: 0o600 });
    for (const artifact of artifacts)
      fs.writeFileSync(path.join(dir, 'artifacts', artifact.app + '-1.tar.gz'), payload, { mode: 0o600 });
  }
  const authority = {
    protectedIds: async () => [ids[0]!],
    withOwnership<T>(_candidate: unknown, work: () => T) { return work(); },
    record: vi.fn(async () => {}),
  };
  const confirmed = { ...event, release: ids[44]!, manifestSha256: digest };
  await retainConfirmedRelease(confirmed, root, authority);
  expect(authority.record).toHaveBeenCalledTimes(39);
  expect(listReleaseIds(root).sort()).toEqual([ids[0], ...ids.slice(-5)]);
  for (const [index, id] of ids.entries()) {
    const dir = path.join(root, id);
    expect(fs.readFileSync(path.join(dir, 'statics', 'index.html'), 'utf8')).toBe('home');
    if (!index || index >= 40) expect(fs.readdirSync(path.join(dir, 'artifacts'))).toHaveLength(6);
    else expect(fs.readdirSync(path.join(dir, '.retired-artifacts'))).toHaveLength(0);
  }
  await retainConfirmedRelease(confirmed, root, authority);
  expect(authority.record).toHaveBeenCalledTimes(39);
}, 30_000);

it('refuses conflicting detached trees and never follows a redirected static directory', async () => {
  const { root, authority, archive } = fixture();
  const dir = path.join(root, old.id);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...old.manifest, statics: {
    stack: 'live', dir: 'web', files: 1, bytes: 4,
  } }));
  fs.symlinkSync(root, path.join(dir, 'statics'));
  await expect(retainConfirmedRelease(event, root, authority)).rejects.toThrow(/physical/);
  fs.mkdirSync(path.join(dir, '.retired-artifacts'), { mode: 0o700 });
  await expect(retainConfirmedRelease(event, root, authority)).rejects.toThrow(/Conflicting/);
  expect(fs.readFileSync(archive, 'utf8')).toBe(payload);
  expect(authority.record).not.toHaveBeenCalled();
});

it.each(['hash', 'size', 'missing', 'unexpected entry', 'shared file', 'ownership', 'references', 'manifest'])(
  'isolates a damaged old payload but stops the whole pass on uncertain authority or inventory (%s)', async fault => {
    const { root, archive: next, authority } = fixture();
    const archive = path.join(root, prior.id, 'artifacts', path.basename(next));
    authority.protectedIds.mockResolvedValue([]);
    if (fault === 'hash') fs.writeFileSync(archive, 'changed');
    if (fault === 'size') fs.writeFileSync(archive, 'truncated');
    if (fault === 'missing') fs.unlinkSync(archive);
    if (fault === 'unexpected entry') fs.writeFileSync(archive + '.extra', 'unknown');
    if (fault === 'shared file') fs.linkSync(archive, path.join(root, 'other'));
    if (fault === 'ownership') vi.spyOn(authority, 'withOwnership').mockImplementation(() => { throw Error('unknown'); });
    if (fault === 'references') authority.protectedIds.mockRejectedValue(Error('incomplete observations'));
    if (fault === 'manifest') fs.writeFileSync(path.join(root, old.id, 'manifest.json'), '{}');
    await expect(retainConfirmedRelease(event, root, authority)).rejects.toThrow();
    const local = ['hash', 'size', 'missing'].includes(fault);
    expect(fs.existsSync(next)).toBe(!local);
    expect(fs.existsSync(path.dirname(archive))).toBe(true);
    expect(authority.record.mock.calls.map(([item]) => item)).toEqual(local ? [{ id: old.id, digest: old.digest }] : []);
    for (const row of rows.slice(-5)) expect(fs.readFileSync(path.join(root, row.id, 'artifacts', path.basename(archive)), 'utf8')).toBe(payload);
  });

it.each(['new registration', 'writer', 'path swap', 'archive bytes', 'external link', 'unfinished', 'duplicate keys'])(
  'does not retire archives after %s', async variant => {
    const { root, archive, authority } = fixture();
    if (variant === 'new registration') authority.protectedIds.mockResolvedValueOnce([prior.id]).mockResolvedValue([old.id, prior.id]);
    if (variant === 'writer') authority.protectedIds.mockResolvedValueOnce([prior.id]).mockImplementation(async () => {
      authority.busy = true;
      return [prior.id];
    });
    if (variant === 'path swap') authority.protectedIds.mockResolvedValueOnce([prior.id]).mockImplementation(async () => {
      fs.renameSync(archive, archive + '.moved');
      fs.writeFileSync(archive, payload);
      return [prior.id];
    });
    if (variant === 'archive bytes') fs.writeFileSync(archive, 'changed');
    if (variant === 'external link') fs.linkSync(archive, path.join(root, '.link'));
    if (variant === 'unfinished') fs.mkdirSync(path.join(root, sample(8).id));
    if (variant === 'duplicate keys') fs.writeFileSync(path.join(root, old.id, 'manifest.json'),
      '{"id":"other",' + JSON.stringify(old.manifest).slice(1));
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {});
    const work = retainConfirmedRelease(event, root, authority);
    if (variant === 'new registration' || variant === 'writer') await work;
    else await expect(work).rejects.toThrow();
    expect(unlink).not.toHaveBeenCalled();
    expect(authority.record).not.toHaveBeenCalled();
    expect(fs.existsSync(archive)).toBe(true);
  });

function owner() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE state_kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const selected = { release: latest.id, manifestSha256: latest.digest, nodeId: 'recipient' };
  const confirmation = { ...selected, id: latest.id };
  const operation = { ...selected, rollbackRelease: prior.id, review: event.review, phase: 'confirmed' };
  const stack = { type: 'remote', name: 'live', status: 'running', selectedRelease: confirmation,
    launchConfirmation: confirmation, deploymentOperation: operation, apps: [] as object[] };
  const service = Object.assign(new EventEmitter(), {
    onConfirmation: (ProjectService.prototype as unknown as { afterReleaseConfirmed: (e: typeof event) => void }).afterReleaseConfirmed,
    withUnreferencedRelease: ProjectService.prototype.withUnreferencedRelease,
    daemonStateStore: { initSync: () => ({
      prepare: db.prepare.bind(db), transaction: (work: () => string) => ({ immediate: work }),
    }), kvGetSync: () => null },
    placement: () => ({ selected, confirmation, activated: true }), deploymentProgress: () => operation,
    captureRecoveryState: vi.fn(), listProjectRegistrations: () => [{ name: 'alias' }],
    getLoadedConfig: () => ({}), listStacks: () => [stack],
  });
  return { db, service, stack, operation };
}

it('enforces pending, rollback, receiving and detached journal ownership inside the writer fence', () => {
  const { service, db, operation } = owner();
  const effect = vi.fn(() => 'accepted');
  const apply = () => service.withUnreferencedRelease(event, old, effect);
  try {
    const built = { releaseId: old.id, manifestSha256: old.digest, state: 'done', finishedAt: old.manifest.builtAt,
      error: null, request: { publish: false } };
    db.prepare('INSERT INTO state_kv VALUES (?, ?)').run('release:build:complete', JSON.stringify(built));
    expect(apply()).toBe('accepted');
    for (const [key, value] of [
      ['release:build:pending', { ...built, state: 'running' }],
      ['release:build:unpublished', { ...built, request: { publish: true } }],
      ['release:build:workspace', { ...built, request: { keepSource: true } }],
      ['release:build:different', { ...built, manifestSha256: latest.digest }],
      ['release:prepare-attempt:other', { view: { state: 'checking' } }],
      ['release:remote-source:removed', { release: old.id }],
      ['release:private-migration:other', { proof: { rollback: old.digest } }],
      ['lifecycle:stack-targets:other', { consumers: [{ release: old.id }] }],
      ['stack:other:last-stop', { phase: 'stopping' }],
    ] as const) {
      db.prepare('INSERT INTO state_kv VALUES (?, ?)').run(key, JSON.stringify(value));
      expect(apply()).toBeUndefined();
      db.prepare('DELETE FROM state_kv WHERE key = ?').run(key);
    }
    operation.rollbackRelease = old.id;
    expect(apply()).toBeUndefined();
    operation.rollbackRelease = prior.id;
    operation.nodeId = 'replaced';
    expect(apply()).toBeUndefined();
    operation.nodeId = 'recipient';
    operation.phase = 'starting';
    expect(apply()).toBeUndefined();
    expect(effect).toHaveBeenCalledOnce();
  } finally { db.close(); }
});

it.each(['eligible', 'no binding', 'other grant', 'other stack', 'new owner', 'partial', 'import', 'five only'])(
  'rechecks an audited, deferred publication only on a later confirmed launch: %s', async variant => {
    vi.stubEnv('OMNITRON_RELEASES_DIR', undefined);
    const { root, archive } = fixture(), { service, db, stack } = owner();
    const first = { ...event, release: sample(5).id, manifestSha256: sample(5).digest, review: sha('first') };
    const initialGrant = randomUUID();
    let grant = initialGrant;
    const records: Array<{ action: string; resourceId: string; resourceType: string; details: Record<string, unknown> }> = [];
    const audit = { available: true,
      record: async (row: typeof records[number]) => { records.push(row); },
      latestPerResource: async (action: string, ids?: string[]) => records.filter(row =>
        row.action === action && ids?.includes(row.resourceId)),
    };
    const releases = { root: () => root, activeBuildCount: 0, builds: () => [] };
    const send = vi.fn(async (e: typeof event, _item: object, _upload: string) => e.review !== first.review);
    Object.assign(service, {
      withUnreferencedRelease: (_e: unknown, item: { id: string }, work: (id: string) => unknown) =>
        item.id === old.id ? work(grant) : undefined,
      notifyArchiveRetirement: (e: typeof event, item: object, upload: string, guard?: () => boolean) =>
        guard && !guard() ? Promise.resolve(false) : send(e, item, upload),
    });
    // A new service instance has only the durable audit and the current grant.
    const confirm = (e: typeof event) => (new ReleaseRpcService(releases as never, audit as never, service as never) as
      unknown as { afterConfirmation(next: typeof event): Promise<void> }).afterConfirmation(e);
    try {
      await confirm(first);
      expect(fs.existsSync(archive)).toBe(false);
      expect(records.map(row => row.action)).toEqual(['release.retention.archived', 'release.retention.recipient-deferred']);
      expect(JSON.stringify(records)).not.toContain(initialGrant);
      await confirm(first);
      expect(send).toHaveBeenCalledOnce();
      if (variant === 'no binding') delete records[0]!.details['publicationSha256'];
      if (variant === 'other grant') grant = randomUUID();
      if (variant === 'other stack') records[0]!.details['stack'] = 'other';
      if (variant === 'new owner') stack.apps.push({ name: 'consumer', release: { state: 'confirmed', releaseId: old.id } });
      if (variant === 'partial') fs.writeFileSync(path.join(root, old.id, loader.retiredArtifacts, 'fragment'), 'left');
      if (variant === 'import') {
        const item = sample(3);
        fs.writeFileSync(path.join(root, item.id, 'manifest.json'), JSON.stringify({ ...item.manifest,
          imports: [{ manifestJson: JSON.stringify(old.manifest), sha256: old.digest }] }));
      }
      if (variant === 'five only') for (const row of [sample(2), sample(3)]) {
        fs.writeFileSync(path.join(root, row.id, 'manifest.json'), JSON.stringify({ ...row.manifest, gates: [] }));
      }
      await confirm(event);
      if (variant === 'eligible') {
        expect(send).toHaveBeenLastCalledWith(event, { id: old.id, digest: old.digest }, grant);
        expect(records.at(-1)?.action).toBe('release.retention.recipient-archived');
        await confirm({ ...event, review: sha('third'), release: sample(4).id, manifestSha256: sample(4).digest });
      }
      expect(send).toHaveBeenCalledTimes(variant === 'eligible' ? 2 : 1);
      expect(records.filter(row => row.action === 'release.retention.archived')).toHaveLength(1);
    } finally { db.close(); }
  });

it('retains both receipt references on an installed receiver without an archive, never paths or launch authority', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'retention-owner-')));
  roots.push(root);
  const name = 'sample/live/alpha';
  const handle = { name, pid: 42, startedAt: 1234, generation: 'one',
    entry: { releaseRoot: root, bootstrap: path.join(root, 'bootstrap.js') } };
  const refreshObservation = vi.fn(async () => {});
  const read = () => inspectInstalledArtifacts({ getHandle: () => handle, refreshObservation } as never, [name]);
  const producer = { releaseId: old.id, manifestSha256: old.digest };
  const consumer = { releaseId: latest.id, manifestSha256: latest.digest };
  fs.writeFileSync(handle.entry.bootstrap, 'export default {}');
  fs.writeFileSync(path.join(root, '.omnitron-release.json'), JSON.stringify({
    version: 2, root, treeSha256: sha('tree'), target: latest.manifest.builtWith.target, ownerPackage: root, nodeOptions: '',
    installedFrameworkCommit: 'b'.repeat(40), artifactPayloadUnchanged: true, frameworkContentUnchanged: true,
    origin: { ...producer, app: 'alpha', artifactSha256: sha('fixture'), artifactBytes: 7, frameworkCommit: 'b'.repeat(40),
      runtimeOrigin: { projectCommit: 'a'.repeat(40), producerApp: 'original', consumer: { ...consumer, app: 'alpha' },
        entry: { mode: 'bootstrap', relativeFile: 'bootstrap.js' } } },
  }), { mode: 0o600 });
  const [report] = await boundedInstalledNodeRead(read);
  expect(report).toMatchObject({ state: 'observed', archives: [], retentionPins: [producer, consumer] });
  expect(JSON.stringify(report)).not.toContain(root);
  await expect(boundedInstalledNodeRead(async () => [{ ...report, retentionPins: [{ ...producer, root }] }]))
    .rejects.toThrow('Invalid inspection response');
  refreshObservation.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => { handle.generation = 'two'; });
  const [stale] = await boundedInstalledNodeRead(read);
  expect(stale?.state).toBe('changed-during-inspection');
  expect(stale?.retentionPins).toBeUndefined();
});

it.each(['external store', 'new override', 'busy', 'unconfirmed', 'worker', 'history', 'other stack', 'cleanup failure', 'eligible'])(
  'observes the post-confirmation path once for %s without retrying the deployment', async variant => {
    const { service, db, operation, stack } = owner();
    const { root } = fixture();
    vi.stubEnv('OMNITRON_RELEASES_DIR', variant === 'external store' ? root : undefined);
    const retry = vi.fn();
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      if (variant === 'cleanup failure') throw Error('storage unavailable');
    });
    const audit = { available: true, record: vi.fn(async () => {}), latestPerResource: async () => {
      if (variant === 'new override') vi.stubEnv('OMNITRON_RELEASES_DIR', root);
      return variant === 'history' ? [{ resourceId: 'prior/other', details: { release: old.id } }] : [];
    } };
    if (variant === 'worker') stack.apps.push({ name: 'renderer', release: { state: 'confirmed', releaseId: old.id } });
    if (variant === 'other stack') stack.status = 'degraded';
    if (variant === 'unconfirmed') operation.phase = 'selected';
    const releases = { root: () => root, activeBuildCount: variant === 'busy' ? 1 : 0, builds: () => [] };
    new ReleaseRpcService(releases as never, audit as never, service as never);
    try {
      const deployed = Promise.resolve().then(() => { service.onConfirmation(event); return 'confirmed'; }).catch(retry);
      expect(await deployed).toBe('confirmed');
      await new Promise<void>(resolve => setImmediate(resolve));
      if (['cleanup failure', 'eligible'].includes(variant)) {
        await vi.waitFor(() => expect(audit.record).toHaveBeenCalledOnce());
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: variant === 'eligible'
          ? 'release.retention.archived' : 'release.retention.deferred' }), ...(variant === 'eligible' ? [true] : []));
        expect(unlink).toHaveBeenCalledOnce();
      } else expect(unlink).not.toHaveBeenCalled();
      expect(retry).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

@Service('OmnitronDaemon@1.0.0')
class Heartbeat {
  @Public({ auth: { allowAnonymous: true } })
  ping() { return { version: 'fixture' }; }
}

/** Only the tunnel is simulated. Two real Netron peers exchange signed,
 * disposable service identities on an ephemeral numeric loopback port. */
function localMesh(service: FileNodeRpcService) {
  const logger = createNullLogger(), server = new Netron(logger);
  const secret = randomBytes(32).toString('hex'), host = '127.0.0.1', pin = randomUUID();
  let subject = 'mesh:publisher', port: number;
  const connector = new SlaveConnector(logger, null, { dial: async target => {
    if (target.host !== host || target.port !== port) throw Error('Unexpected endpoint');
    return { via: 'ssh-tunnel', managementIdentity: pin, url: 'tcp://' + host + ':' + port,
      token: await mintServiceToken(secret, subject) };
  } });
  const connect = async (identity = 'mesh:publisher') => {
    if (port) await connector.removeSlave(host, port);
    subject = identity;
    port = (server.transportServers.get('tcp') as { port: number }).port;
    await connector.addSlave({ host, port, nodeId: 'recipient' });
    expect(await connector.waitUntilConnected(host, port, 3000)).toBe(true);
  };
  return {
    connector, connect,
    target: () => ({ host, port, managementIdentity: pin }),
    bind: (nodeId = 'recipient', identity = pin) =>
      connector.pinnedService(host, port, nodeId, identity, 'OmnitronFileNode'),
    async start() {
      server.configureAuth(new AuthenticationManager(logger, {
        authenticate: async () => { throw Error('Token required'); },
        validateToken: createDaemonTokenValidator(async token =>
          (await jwtVerify(token, new TextEncoder().encode(secret), { issuer: 'omnitron', algorithms: ['HS256'] })).payload, null),
      }), new AuthorizationManager(logger));
      server.registerTransport('tcp', () => new TcpTransport());
      server.registerTransportServer('tcp', { name: 'tcp', options: { host, port: 0,
        invocationWrapper: createAuthContextWrapper({ validatePrincipal: createDaemonPrincipalValidator(null) }) } });
      await server.start();
      await server.peer.exposeService(new Heartbeat());
      await server.peer.exposeService(service);
      await connect();
    },
    async close() {
      try { await connector.dispose(); } finally { await server.stop(); }
    },
  };
}

function memoryState() {
  const state = new DatabaseSync(':memory:');
  const beforeWriter = vi.fn(() => {});
  state.exec('CREATE TABLE state_kv(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  let clock = Date.now();
  const put = (key: string, value: unknown) => {
    clock = Math.max(Date.now(), clock) + 1;
    state.prepare('INSERT OR REPLACE INTO state_kv VALUES (?,?,?)').run(key, JSON.stringify(value), new Date(clock).toISOString());
  };
  const remove = (key: string) => state.prepare('DELETE FROM state_kv WHERE key = ?').run(key);
  return {
    beforeWriter, close: () => state.close(),
    kvSetSync: put, kvDeleteSync: remove,
    kvUpdateSync<T>(key: string, update: (value: T | null) => T) {
      const value = update(this.kvGetSync<T>(key));
      put(key, value);
      return value;
    },
    kvGetSync<T>(key: string): T | null {
      const row = state.prepare('SELECT value FROM state_kv WHERE key=?').get(key);
      return row ? JSON.parse(String(row['value'])) : null;
    },
    initSync: () => ({ get inTransaction() { return state.isTransaction; },
      prepare: state.prepare.bind(state), transaction: (work: () => unknown) => ({ immediate() {
      beforeWriter();
      state.exec('BEGIN IMMEDIATE');
      try { const result = work(); state.exec('COMMIT'); return result; }
      catch (error) { state.exec('ROLLBACK'); throw error; }
    } }) }),
  };
}

// Real files and SQLite. Redirect only Linux mount/guard observations and,
// on Darwin, the kernel's /proc/self/fd path translation to this fixture.
function isolatedLinux(root: string) {
  vi.spyOn(os, 'platform').mockReturnValue('linux');
  const join = path.join, statfs = fs.statfsSync(root, { bigint: true });
  vi.spyOn(fs, 'statfsSync').mockReturnValue({ ...statfs, type: 0xef53n });
  vi.spyOn(deployer, 'artifactDirOnNode').mockImplementation((...parts) => join(root, 'opt/omnitron/artifacts', ...parts));
  const dir = join(root, 'opt/omnitron/locks');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ['deploy.guard', 'deploy.execution.guard']) fs.writeFileSync(join(dir, name), '', { mode: 0o600 });
  const original = DEFAULT_LEASE_TIMING.dir;
  DEFAULT_LEASE_TIMING.dir = dir;
  const guard = vi.spyOn(locks, 'withExistingStageGuards').mockImplementation((file, uid, work) => {
    expect(file).toBe(dir);
    expect(uid).toBe(process.getuid!());
    return work();
  });
  const proc = { mount: '' }, read = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation((name, options) => {
    if (name === '/proc/self/mountinfo') return '1 2 8:1 / / rw - ext4 disk rw\n' + proc.mount;
    return read(name, options);
  });
  if (process.platform !== 'linux') {
    const paths = new Map<number, string>(), open = fs.openSync, list = fs.readdirSync;
    const source = (file: string) => {
      const fd = /^\/proc\/self\/fd\/(\d+)$/.exec(file);
      return fd ? paths.get(Number(fd[1]))! : file;
    };
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const fd = open(file, flags, mode);
      if (typeof file === 'string' && file.startsWith(root + '/')) paths.set(fd, file);
      return fd;
    });
    vi.spyOn(path, 'join').mockImplementation((base, ...parts) => join(source(base), ...parts));
    vi.spyOn(fs, 'readdirSync').mockImplementation((file, options) =>
      list(typeof file === 'string' ? source(file) : file, options));
  }
  return { guard, dir, proc, reset: () => { DEFAULT_LEASE_TIMING.dir = original; } };
}

it.each(['exact', 'canonical', 'unverified stop', 'other registration', 'owner generation', 'root swapped',
  'new file', 'mounted', 'busy lease', 'no guard', 'denied guard', 'directory debt', 'second grant',
  'redirected directory', 'extra link', 'pending operation', 'unknown allocation', 'active path', 'divergent config'])(
  'reclaims only the stopped immutable installation after the next confirmed launch (%s)', async fault => {
    vi.stubEnv('OMNITRON_RELEASES_DIR', undefined);
    const { root, archive } = fixture(true);
    const machine = isolatedLinux(path.dirname(root));
    const store = memoryState();
    try {
      const temporary = path.join(root, 'packed');
      fs.mkdirSync(path.join(temporary, 'dist'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(temporary, 'dist/main.js'), 'throw Error("inspection must never execute me")');
      fs.symlinkSync('main.js', path.join(temporary, 'dist/link.js'));
      const target = old.manifest.builtWith.target!;
      const closure = JSON.stringify({ protocol: 1, nodeOptions: '', runtime: target, payloadSha256: await releaseTreeDigest(temporary, true) });
      fs.writeFileSync(path.join(temporary, '.omnitron-closure.json'), closure);
      const closureSha256 = sha(closure);
      const manifest: ReleaseManifest = { ...old.manifest, artifacts: [{ ...old.manifest.artifacts[0]!, closureSha256,
        launch: { mode: 'script', file: 'dist/main.js', closureSha256 } }] };
      const digest = sha(JSON.stringify(manifest)), app = 'alpha', ownerPackage = path.join(root, 'runtime');
      fs.writeFileSync(path.join(root, old.id, 'manifest.json'), JSON.stringify(manifest));
      const { origin } = releaseArtifactOrigins(manifest, digest)[0]!;
      const base = '1-' + deployer.installationKey(origin, { root: ownerPackage }, '');
      const folder = (name: string) => deployer.artifactDirOnNode(event.project, app, name);
      const installed = folder(base + (fault === 'canonical' ? '' : '-' + randomUUID()));
      const neighbours = [folder(base + '-' + randomUUID()), folder('rollback'), folder('current'), path.join(root, '.installed', digest)];
      fs.mkdirSync(path.dirname(installed), { recursive: true, mode: 0o700 });
      fs.renameSync(temporary, installed);
      for (const dir of neighbours) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dir, 'keep'), 'unrelated');
      }
      const treeSha256 = await releaseTreeDigest(installed);
      await writeInstalledReleaseReceipt(installed, { version: 2, root: installed, origin, treeSha256, ownerPackage,
        installedFrameworkCommit: manifest.omni.commit, nodeOptions: '', target, frameworkContentUnchanged: true, artifactPayloadUnchanged: true });
      fs.writeFileSync(path.join(installed, '.artifact-sha256'), origin.artifactSha256);
      const pin = (file: string) => {
        const s = fs.lstatSync(file, { bigint: true });
        return { device: String(s.dev), inode: String(s.ino) };
      };
      const upload = randomUUID(), key = 'files:release-ack:' + upload;
      const peer = 'mesh:publisher', registration = '2026-01-01T00:00:00Z';
      store.kvSetSync(key, { peer, rootId: 'store', release: old.id, digest,
        directory: pin(path.join(root, old.id)), artifacts: pin(path.dirname(archive)) });
      const runtime = { project: event.project, stack: 'deployed' };
      const source = { project: event.project, stack: event.stack };
      const name = event.project + '/deployed/' + app;
      let number = 0, stopped = false;
      const launches = [old, prior, latest].map((item, i) => {
        const generation = randomUUID();
        return { name, generation, pid: 100 + i, status: 'online', release: { state: 'confirmed', basis: 'verified-launch',
          launchId: generation, releaseId: item.id, manifestSha256: i ? item.digest : digest, treeSha256, artifactSha256: origin.artifactSha256 } };
      });
      const row = () => launches[number]!;
      const inspectStackExecution = async () => ({ ...runtime, revision: number * 2 + (stopped ? 2 : 1),
        phase: stopped ? 'stopped' as const : 'running' as const, apps: [{ name, generation: row().generation }] });
      const execution = { list: () => [row()] as never, inspectStackExecution,
        stopStackExecution: async ({ operationId }: { operationId: string }) => {
          stopped = true;
          return { ...runtime, operationId, revision: 2 + 2 * number, stopped: [name], observedAt: new Date().toISOString() };
        } };
      const location = () => number === 0 || number === 2 && fault === 'active path' ? installed :
        folder(number === 1 ? 'rollback' : 'current');
      const entry = () => ({ name: app, cwd: location(), releaseRoot: location(), script: path.join(location(), 'dist/main.js') });
      const registered = () => ({ name: event.project, path: '/opt/omnitron/projects/' + event.project,
        registeredAt: number === 2 && fault === 'other registration' ? 'changed' : registration });
      const project = Object.assign(Object.create(ProjectService.prototype), {
        daemonStateStore: store, captureRecoveryState: vi.fn(),
        getLoadedConfig: () => ({ apps: [entry()] }),
        registry: { get: registered, recoveryDigest: vi.fn(),
          listRegistrations: () => number === 2 && fault === 'unknown allocation' ? [registered(), registered()] : [registered()] },
        resolveStacks: () => ({ deployed: { type: 'local', infrastructureOwnership: 'controller', managedOrigin: source } }),
        orchestrator: { ...execution, getHandle: () => ({ name, entry: {
          ...entry(), ...(number === 2 && fault === 'divergent config' && { cwd: installed }),
        } }) },
      }) as ProjectService;
      const definition = sha('one allocation');
      const stops = new NodeStackStop({ ...store, kvUpdateSync<T>(k: string, apply: (value: T | null) => T) {
        return store.initSync().transaction(() => store.kvUpdateSync(k, apply)).immediate() as T;
      } }, {
        execution, captureInstallations: (plan, release) => fault === 'unverified stop' ? undefined :
          captureStoppedInstallations(store as never, plan, release, () => project['applicationAllocation'](source)),
        definition: async () => ({ runtime, fingerprint: definition }), containers: async () => [],
        disableResume: vi.fn(), forgetInfrastructureHold: vi.fn(), retireInfrastructure: vi.fn(), removeContainer: vi.fn(),
      });
      Object.assign(project, { nodeStackStop: stops });
      const finish = async () => {
        const result = await stops.execute(await stops.prepare({ ...source, applications: true }));
        stopped = false;
        number++;
        return result;
      };
      await finish();
      const grant = () => store.kvGetSync<{ installations?: unknown; applicationRetention?: string }>(key)!;
      expect(!!grant().installations).toBe(fault !== 'unverified stop');
      expect(fs.existsSync(installed)).toBe(true);
      const { operationId: stop } = await finish();
      const request = { event, upload, digest, rollback: prior.id, stop, definition, revision: 4,
        apps: [{ handle: name, generation: row().generation, pid: row().pid }] };
      if (fault === 'mounted') machine.proc.mount = '2 1 8:1 /external ' + installed + '/dist rw - ext4 disk rw\n';
      if (fault === 'busy lease') fs.writeFileSync(path.join(machine.dir, 'deploy.lease'), 'busy');
      if (fault === 'no guard') fs.unlinkSync(path.join(machine.dir, 'deploy.execution.guard'));
      if (fault === 'denied guard') machine.guard.mockImplementation(() => { throw Error('EACCES'); });
      if (fault === 'directory debt') store.kvSetSync('lifecycle:saved', { cwd: installed });
      if (fault === 'second grant') store.kvSetSync('files:release-ack:' + randomUUID(), { digest });
      if (fault === 'pending operation') store.kvSetSync('pipeline:pending', { release: old.id });
      if (fault === 'extra link') fs.linkSync(path.join(installed, 'dist/main.js'), path.join(path.dirname(root), 'linked'));
      if (fault === 'root swapped') {
        fs.renameSync(installed, installed + '-moved');
        fs.cpSync(installed + '-moved', installed, { recursive: true });
      }
      if (fault === 'new file') fs.writeFileSync(path.join(installed, 'dist/runtime.dat'), 'user data');
      let reads = 0;
      const notify = () => project.confirmArchiveRetirement(request, () => peer, async () => {
        if (++reads !== 2) return;
        if (fault === 'owner generation') row().generation = randomUUID();
        if (fault === 'redirected directory') {
          fs.renameSync(path.join(installed, 'dist'), path.join(installed, 'moved'));
          fs.symlinkSync(neighbours[0]!, path.join(installed, 'dist'));
        }
      });
      const committed = !['pending operation', 'owner generation'].includes(fault);
      const beforeGuard = fs.statSync(installed, { bigint: true });
      if (fault === 'owner generation') await expect(notify()).rejects.toThrow('Launch confirmation changed');
      else expect(await notify()).toBe(committed);
      const cleaned = ['canonical', 'exact'].includes(fault);
      expect(fs.existsSync(archive)).toBe(!committed);
      expect(fs.existsSync(installed)).toBe(!cleaned);
      if (['no guard', 'denied guard', 'busy lease'].includes(fault)) {
        expect(machine.guard).toHaveBeenCalledTimes(fault === 'no guard' ? 0 : 1);
        expect(grant().applicationRetention).toBe('deferred');
        expect(fs.statSync(installed, { bigint: true }).ino).toBe(beforeGuard.ino);
        expect(await releaseTreeDigest(installed)).toBe(treeSha256);
        expect(fs.readdirSync(path.dirname(installed)).some(file => file.startsWith('.retired-'))).toBe(false);
      }
      if (cleaned) {
        expect(grant().applicationRetention).toBe('detached');
        expect(fs.readdirSync(path.dirname(installed)).filter(file => file.startsWith('.retired-'))).toEqual([]);
        fs.mkdirSync(installed, { mode: 0o700 });
        fs.writeFileSync(path.join(installed, 'keep'), 'new installation');
        expect(await notify()).toBe(true);
        expect(fs.readFileSync(path.join(installed, 'keep'), 'utf8')).toBe('new installation');
        expect(machine.guard).toHaveBeenCalledTimes(1);
      }
      for (const dir of neighbours) expect(fs.readFileSync(path.join(dir, 'keep'), 'utf8')).toBe('unrelated');
    } finally { machine.reset(); store.close(); }
  });

it('retires only the exact acknowledged Netron publication behind the managed stop, launch and local writer fences', async () => {
  vi.stubEnv('OMNITRON_RELEASES_DIR', undefined);
  const manifest = { ...prior.manifest, artifacts: [...prior.manifest.artifacts, { ...prior.manifest.artifacts[0]!, app: 'beta' }] };
  const returned = { ...prior, manifest, digest: sha(JSON.stringify(manifest)) };
  const { root, archive } = fixture(true, rows.slice(2, -1)), builds = [old, returned, ...rows.slice(2)];
  const { root: source } = fixture(false, builds);
  // The peers share the runner, never a release store or state database.
  vi.spyOn(loader, 'releasesRoot').mockImplementation(() =>
    getCurrentAuth()?.metadata?.['principalType'] === 'service' ? root : source);
  const store = memoryState(), journal = memoryState();
  const { kvSetSync: put, kvDeleteSync: remove } = store;
  const sender = new FileNode([{ id: 'store', label: 'Source', path: source }], journal, path.join(source, '.cache'));
  const receiver = new FileNode([{ id: 'store', label: 'Target', path: root }], store);
  const runtime = { project: event.project, stack: 'deployed' }, origin = { project: event.project, stack: event.stack };
  const generation = randomUUID(), handle = event.project + '/deployed/alpha';
  const app = { name: handle, generation, pid: 1234, status: 'online',
    release: { state: 'confirmed', basis: 'verified-launch', launchId: generation, releaseId: latest.id, manifestSha256: latest.digest } };
  const run = { ...runtime, revision: 9, phase: 'running', apps: [{ name: handle, generation }] };
  const definition = sha('allocation');
  let revision = 8, previous = randomUUID();
  let former: typeof old = returned;
  const priorRun = { ...runtime, revision: revision - 1, phase: 'running' as const, apps: [{ name: handle, generation: previous }] };
  let stopped = false;
  const nodeStackStop = new NodeStackStop(store, {
    execution: {
      list: () => [{ ...app, status: 'online', generation: previous, release: { ...app.release, releaseId: former.id,
        manifestSha256: former.digest, launchId: previous } }] as never,
      inspectStackExecution: async () => stopped ? { ...priorRun, phase: 'stopped', revision } : priorRun,
      stopStackExecution: async ({ operationId }) => {
        stopped = true;
        return { ...runtime, operationId, revision, stopped: [handle], observedAt: new Date().toISOString() };
      },
    },
    definition: async () => ({ runtime, fingerprint: definition }), containers: async () => [],
    disableResume: vi.fn(), forgetInfrastructureHold: vi.fn(), retireInfrastructure: vi.fn(), removeContainer: vi.fn(),
  });
  const fresh = vi.fn(async () => {});
  const project = Object.assign(Object.create(ProjectService.prototype), {
    daemonStateStore: store, captureRecoveryState: vi.fn(), nodeStackStop,
    getLoadedConfig: () => ({}), registry: { get: () => ({ registeredAt: '2026-01-01T00:00:00Z' }) },
    resolveStacks: () => ({ deployed: { type: 'local', infrastructureOwnership: 'controller', managedOrigin: origin } }),
    orchestrator: { inspectStackExecution: async () => structuredClone(run), list: () => [app] },
  }) as ProjectService;
  const rpc = new FileNodeRpcService(receiver, (notice, guard) => project.confirmArchiveRetirement(notice, guard, fresh));
  const mesh = localMesh(rpc);
  const admin = { userId: 'operator', roles: ['admin'], permissions: [], metadata: { sessionId: 'session' } };
  const coordinator = () => new FilesRpcService(sender, async (node, actor, request) => mesh.bind(node)('invoke', { actor, request }),
    { validateSession: async () => ({ id: admin.userId, role: 'admin' }) } as never, { record: async () => {} }, journal);
  let files = coordinator();
  try {
    await mesh.start();
    const registration = sha('registered'), pin = sha('pinned'), nodeId = 'recipient';
    const publisher = Object.assign(Reflect.construct(ServiceEvents, [], ProjectService), {
      daemonStateStore: journal, captureRecoveryState: vi.fn(),
      getSlaveConnector: () => mesh.connector, placementRecipient: mesh.target,
      registeredRemoteScope: () => ({ fingerprint: registration }), findRegisteredRemoteScope: () => ({ fingerprint: registration }),
    }) as unknown as ProjectService;
    const writer = publisher as unknown as {
      retainPreparation(source: object, attempt: ReturnType<typeof beginPreparation>, installation: undefined, transfer: string): void;
      afterReleaseConfirmed(confirmed: typeof event): void;
    };
    const uploads = new Map<string, string>();
    let originalAttempt = '', originalTransfer = '';
    let priorSelection = sha('initial'), priorStop: string | null = null, rollback = { release: 'base', prepared: sha('base') };
    const publish = async ({ id, digest }: typeof old) => {
      if (id === latest.id) {
        await files.dispose();
        // A restarted coordinator sees two real publications and 98 unrelated jobs.
        // Its 101st transfer must evict the old plan, never the rollback.
        const index = journal.kvGetSync<string[]>('files:jobs:index')!;
        while (index.length < 100) {
          const other = randomUUID();
          journal.kvSetSync('files:job:' + other, { view: { id: other, state: 'cancelled' } });
          index.push(other);
        }
        journal.kvSetSync('files:jobs:index', index);
        files = coordinator();
        expect(journal.kvGetSync('files:job:' + index[0])).not.toBeNull();
      }
      const src = { nodeId: 'local', rootId: 'store', path: id };
      const identity = { ...origin, nodeId, release: id, manifestSha256: digest };
      const attempt = beginPreparation(journal as never, identity, registration, pin);
      attempt.producer(await loadRelease(id, source), source);
      const { version } = await runWithAuth(admin, () => files.stat(src));
      const copy = () => runWithAuth(admin, () => files.copy({ sources: [{ ...src, version }],
        destination: { nodeId, rootId: 'store', path: '' }, archive: { format: 'tar', output: 'directory', name: id } }));
      if (id === latest.id) {
        // The old job and its index entry must disappear together even if
        // writing job 101 fails. An unrelated broken row must not block Files.
        const badKey = 'release:prepare-attempt:other/stack:' + randomUUID();
        journal.initSync().prepare('INSERT INTO state_kv VALUES (?, ?, ?)').run(badKey, '{', new Date().toISOString());
        const write = journal.kvSetSync;
        const interrupted = vi.spyOn(journal, 'kvSetSync').mockImplementation((key, value) => {
          if (key.startsWith('files:job:')) throw Error('crash before the next transfer');
          write(key, value);
        });
        await expect(copy()).rejects.toThrow('crash before the next transfer');
        interrupted.mockRestore();
        expect(journal.kvGetSync('files:job:' + originalTransfer)).toBeNull();
        const index = journal.kvGetSync<string[]>('files:jobs:index')!;
        expect(index).toHaveLength(99);
        expect(index).not.toContain(originalTransfer);
        await files.dispose();
        files = coordinator();
        journal.kvDeleteSync(badKey);
      }
      const transfer = await copy();
      await vi.waitFor(async () => expect((await runWithAuth(admin, () => files.transfers())).find(t => t.id === transfer.id))
        .toMatchObject({ state: 'completed', publication: 'complete' }), { timeout: 3000 });
      const receipt = journal.kvGetSync<{ directoryReceipt: string }>('files:job:' + transfer.id)!.directoryReceipt;
      expect(receipt).toBeTruthy();
      expect(JSON.stringify(await runWithAuth(admin, () => files.transfers()))).not.toContain(receipt);
      uploads.set(id, receipt);
      attempt.publication(transfer.id, { nodeId, rootId: 'store', path: id });
      const prepared = sha('prepared-' + id), selectionDigest = sha('selection-' + id), stopId = randomUUID();
      const input = { nodeId, storeRoot: source, manifestSha256: digest, declarationsSha256: sha('declarations') };
      writer.retainPreparation({ receipt: { ...identity, digest: prepared }, record: { release: id, input, registration, recipient: pin } },
        attempt, undefined, transfer.id);
      if (id === old.id) {
        originalAttempt = 'release:prepare-attempt:alias/live:' + attempt.attemptId;
        originalTransfer = transfer.id;
      }
      const review = { ...origin, nodeId, release: id, digest: id === latest.id ? event.review : sha(id), prepared, rollback,
        stop: { digest: sha('stop-' + id), applications: ['alpha'], containers: [] } };
      journal.kvSetSync('release:deployment:alias/live:' + review.digest, {
        review, phase: 'confirmed', priorSelection, priorStop, stopId, selectionDigest,
      });
      priorStop = stopId;
      priorSelection = selectionDigest;
      rollback = { release: id, prepared };
    };
    for (const row of [old, returned, latest]) await publish(row);
    const upload = uploads.get(old.id)!;
    const history = journal.kvGetSync<string[]>('files:jobs:index')!;
    expect(history).toHaveLength(100);
    expect(journal.kvGetSync('files:job:' + history[0])).toMatchObject({ directoryReceipt: uploads.get(returned.id) });
    const retained = journal.kvGetSync<import('../../src/project/release-preparation.js').AttemptRecord>(originalAttempt)!;
    expect(retained.evictedPublication?.upload).toBe(upload);
    expect(JSON.stringify(retained.view)).not.toContain(upload);
    expect(journal.kvGetSync('files:job:' + originalTransfer)).toBeNull();
    expect(journal.kvGetSync('files:plan:' + originalTransfer)).toBeNull();
    await expect(runWithAuth(admin, () => files.controlTransfer({ id: originalTransfer, action: 'resume' })))
      .rejects.toThrow('Unknown transfer');
    const key = 'files:release-ack:' + upload;
    expect(store.kvGetSync(key)).toMatchObject({ peer: 'mesh:publisher', release: old.id, digest: old.digest });
    expect(store.kvGetSync('files:upload:' + upload)).toBeNull();
    const plan = await nodeStackStop.prepare({ ...origin, applications: true });
    const { operationId: stop } = await nodeStackStop.execute(plan);
    const notice = { event, upload, digest: old.digest, rollback: returned.id, stop, definition, revision,
      apps: [{ handle, generation, pid: app.pid }] };
    const stopKey = 'lifecycle:node-stack-stops:v1';
    const saved = store.kvGetSync<Record<string, object>>(stopKey)!['alias/live']!;
    expect(saved).toMatchObject({ archiveRollback: { id: returned.id, manifestSha256: returned.digest } });
    const send = (change = {}) => mesh.bind()('confirmArchiveRetirement', { ...notice, ...change });
    for (const row of [latest, returned]) expect(await send({ upload: uploads.get(row.id), digest: row.digest })).toBe(false);
    for (const change of [{ directory: 'injected' }, { upload: randomUUID() }, { digest: returned.digest }, { rollback: old.id }, { rollback: rows[3]!.id }, { stop: randomUUID() },
      { revision: 2 }, { definition: sha('other') }, { event: { ...event, stack: 'other' } },
      { apps: [{ handle, generation: randomUUID(), pid: app.pid }] }]) expect(await send(change)).toBe(false);
    expect(() => mesh.bind('other')).toThrow('verified management');
    expect(() => mesh.bind('recipient', randomUUID())).toThrow('verified management');
    const stale = mesh.bind();
    await mesh.connect('mesh:other');
    await expect(stale('confirmArchiveRetirement', notice)).rejects.toThrow('connection changed');
    expect(await send()).toBe(false);
    await mesh.connect();
    expect(await runWithAuth(admin, () => rpc.confirmArchiveRetirement(notice))).toBe(false);
    put(stopKey, { 'alias/live': { ...saved, phase: 'failed' } });
    expect(await send()).toBe(false);
    put(stopKey, { 'alias/live': { ...saved, archiveRollback: undefined } });
    expect(await send()).toBe(false);
    put(stopKey, { 'alias/live': saved });
    for (const debt of ['files:upload:pending', 'files:archive:partial', 'release:prepared:foreign', 'pipeline:job:pending']) {
      put(debt, { release: old.id });
      expect(await send()).toBe(false);
      remove(debt);
    }
    fresh.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('owner changed'));
    expect(await send()).toBe(false);
    // The second owner snapshot has the same generation, PID and handles.
    fresh.mockImplementationOnce(async () => { run.revision++; });
    expect(await send()).toBe(false);
    expect(run.revision).toBe(10);
    run.revision = 9;
    // An unchanged total size and a valid first archive do not prove rollback.
    const backup = path.join(root, returned.id, 'artifacts', 'beta-1.tar.gz');
    fs.writeFileSync(backup, 'damaged');
    expect(fs.statSync(backup).size).toBe(payload.length);
    expect(await send()).toBe(false);
    fs.writeFileSync(backup, payload);
    // An identical replacement after hashing is still a different file.
    const inode = fs.statSync(backup).ino;
    fresh.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      fs.writeFileSync(backup + '.new', payload, { mode: 0o600 });
      fs.renameSync(backup + '.new', backup);
    });
    expect(await send()).toBe(false);
    expect(fs.statSync(backup).ino).not.toBe(inode);
    expect(fs.readFileSync(archive, 'utf8')).toBe(payload);
    expect(store.kvGetSync(key)).not.toHaveProperty('retired');
    let duplicate: unknown;
    fresh.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      duplicate = await send();
      app.generation = randomUUID();
    });
    expect(await send()).toBe(false);
    expect(duplicate).toBe(false);
    expect(app.generation).not.toBe(generation);
    app.generation = generation;
    const folder = path.dirname(archive);
    fs.renameSync(folder, folder + '-saved');
    fs.cpSync(folder + '-saved', folder, { recursive: true });
    expect(await send()).toBe(false);
    fs.rmSync(folder, { recursive: true });
    fs.renameSync(folder + '-saved', folder);
    expect(fs.readFileSync(archive, 'utf8')).toBe(payload);
    const sourceStop = { id: priorStop, intentCommitted: true, phase: 'stopped', completedAt: new Date().toISOString(),
      nodes: [{ nodeId, outcome: 'stopped', operationId: stop, definition, execution: { ...runtime, revision } }] };
    journal.kvSetSync('stack:alias/live:last-stop', { ...sourceStop, deploymentReview: event.review });
    const confirmation = { id: latest.id, manifestSha256: latest.digest, nodeId, apps: notice.apps };
    const selected = { ...rollback, manifestSha256: latest.digest, nodeId, pin };
    Object.assign(publisher, {
      placement: () => ({ selected, confirmation, registration, activated: true, sourceStop,
        receipt: { digest: priorSelection, stopId: priorStop } }),
      getLoadedConfig: () => ({}), listProjectRegistrations: () => [{ name: origin.project }],
      listStacks: () => [{ name: origin.stack, type: 'remote', status: 'running', apps: [app], selectedRelease: confirmation,
        launchConfirmation: confirmation, deploymentOperation: { phase: 'confirmed', release: confirmation.id, rollbackRelease: former.id } }],
    });
    const audit: Array<{ action: string; resourceId: string; resourceType: string; details: Record<string, unknown> }> = [];
    new ReleaseRpcService({ root: () => source, activeBuildCount: 0, builds: () => [] } as never,
      { available: true, latestPerResource: async (action: string, ids?: string[]) => audit.filter(row =>
        row.action === action && ids?.includes(row.resourceId)), record: async (row: typeof audit[number]) => audit.push(row) } as never,
      publisher);
    // An unresolved reference on either side suppresses the automatic operation.
    journal.kvSetSync('pipeline:job:pending', { release: old.id });
    expect(publisher.withUnreferencedRelease(event, old, () => true)).toBeUndefined();
    journal.kvDeleteSync('pipeline:job:pending');
    expect(publisher.withUnreferencedRelease(event, old, id => id)).toBe(upload);
    const deliver = publisher.notifyArchiveRetirement.bind(publisher);
    const notify = vi.spyOn(publisher, 'notifyArchiveRetirement').mockImplementationOnce(async (...args) => {
      await deliver(...args);
      throw Error('reply lost after receipt commit');
    });
    writer.afterReleaseConfirmed(event);
    await vi.waitFor(() => expect(audit.map(row => row.action)).toEqual(['release.retention.archived', 'release.retention.recipient-deferred']),
      { timeout: 3000 });
    // A lost reply must be recoverable from the same authenticated notice.
    const unlink = vi.spyOn(fs, 'unlinkSync');
    const receipt = store.kvGetSync<Record<string, string>>(key)!;
    expect(await send()).toBe(true);
    expect(await send({ event: { ...event, review: sha('other') } })).toBe(false);
    expect(await send({ stop: randomUUID() })).toBe(false);
    expect(await send({ upload: randomUUID() })).toBe(false);
    for (const field of ['retired', 'successor', 'decision', 'acknowledgement']) {
      put(key, { ...receipt, [field]: undefined });
      expect(await send()).toBe(false);
    }
    put(key, receipt);
    run.revision++;
    expect(await send()).toBe(false);
    run.revision--;
    const fragment = path.join(root, old.id, loader.retiredArtifacts, 'fragment');
    // Another writer can create a fragment after eligibility was read but
    // before BEGIN IMMEDIATE grants the receiver its final check.
    store.beforeWriter.mockImplementationOnce(() => { fs.writeFileSync(fragment, 'partial'); });
    expect(await send()).toBe(false);
    expect(fs.existsSync(fragment)).toBe(true);
    expect(await send()).toBe(false);
    expect(unlink).not.toHaveBeenCalled();
    unlink.mockRestore();
    fs.unlinkSync(fragment);
    expect(receipt).toMatchObject({ retired: event.review, successor: latest.id });
    expect(fs.existsSync(archive)).toBe(false);
    expect(fs.existsSync(path.join(root, old.id, 'manifest.json'))).toBe(true);
    for (const dir of [source, root]) {
      expect(fs.readdirSync(path.join(dir, old.id, loader.retiredArtifacts))).toEqual([]);
      for (const row of builds.slice(1)) await expect(loadRelease(row.id, dir)).resolves.toMatchObject({ manifestSha256: row.digest });
    }
    // The normal scheduler revisits this receipt only on another confirmed
    // launch, with a different stop, rollback, deployment and generation.
    const next = sample(7), nextEvent = { ...origin, release: next.id, manifestSha256: next.digest, review: sha(next.id) };
    fs.renameSync(path.join(fixture(false, [next]).root, next.id), path.join(source, next.id));
    await publish(next);
    former = latest;
    previous = generation;
    revision += 2;
    stopped = false;
    Object.assign(priorRun, { revision: revision - 1, apps: [{ name: handle, generation }] });
    const held = await nodeStackStop.execute(await nodeStackStop.prepare({ ...origin, applications: true }));
    app.generation = randomUUID();
    Object.assign(app.release, { launchId: app.generation, releaseId: next.id, manifestSha256: next.digest });
    Object.assign(run, { revision: revision + 1, apps: [{ name: handle, generation: app.generation }] });
    Object.assign(sourceStop, { id: priorStop, nodes: [{ nodeId, outcome: 'stopped', operationId: held.operationId,
      definition, execution: { ...runtime, revision } }] });
    journal.kvSetSync('stack:alias/live:last-stop', { ...sourceStop, deploymentReview: nextEvent.review });
    journal.kvSetSync('pipeline:job:other', { protected: [returned.id, rows[2]!.id] });
    Object.assign(selected, rollback, { manifestSha256: next.digest });
    Object.assign(confirmation, { id: next.id, manifestSha256: next.digest, apps: [{ handle, generation: app.generation, pid: app.pid }] });
    const repeated = vi.spyOn(fs, 'unlinkSync');
    const original = { review: event.review, successor: event.release };
    const later = { event: nextEvent, rollback: latest.id, revision, apps: confirmation.apps, stop: held.operationId };
    expect(await send(later)).toBe(false);
    expect(await send({ ...later, previous: { ...original, review: sha('wrong') } })).toBe(false);
    expect(await send({ ...later, previous: { ...original, successor: returned.id } })).toBe(false);
    const checks = fresh.mock.calls.length;
    expect(await deliver(nextEvent, old, upload, () => true, { ...original, successor: returned.id })).toBe(false);
    expect(fresh.mock.calls).toHaveLength(checks);
    writer.afterReleaseConfirmed(nextEvent);
    await vi.waitFor(() => expect(audit.at(-1)?.action).toBe('release.retention.recipient-archived'), { timeout: 3000 });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(nextEvent, { id: old.id, digest: old.digest }, upload, expect.any(Function), original);
    expect(store.kvGetSync(key)).toEqual(receipt);
    expect(repeated).not.toHaveBeenCalled();
    repeated.mockRestore();
  } finally {
    await files.dispose();
    await mesh.close();
    await Promise.all([sender.dispose(), receiver.dispose()]);
    store.close();
    journal.close();
  }
});

it.each(['confirmed', 'lost reply', 'audit failed', 'new build'])('publishes a retirement only after the controller audit, %s', async outcome => {
  vi.stubEnv('OMNITRON_RELEASES_DIR', undefined);
  const { root, archive } = fixture(), { service, db } = owner();
  const upload = randomUUID(), actions: string[] = [];
  const releases = { root: () => root, activeBuildCount: 0, builds: () => [] };
  const audit = { available: true, latestPerResource: async () => [],
    record: async ({ action }: { action: string }) => {
      actions.push(action);
      if (action === 'release.retention.archived' && outcome === 'audit failed') throw Error('audit unavailable');
      if (action === 'release.retention.archived' && outcome === 'new build') releases.activeBuildCount++;
    } };
  const send = vi.fn(async () => {
    expect(fs.existsSync(archive)).toBe(false);
    expect(actions).toEqual(['release.retention.archived']);
    if (outcome === 'lost reply') throw Error('lost reply');
    return true;
  });
  Object.assign(service, {
    withUnreferencedRelease: (_event: unknown, candidate: { id: string }, commit: (id: string) => unknown) =>
      candidate.id === old.id ? commit(upload) : undefined,
    notifyArchiveRetirement: send,
  });
  new ReleaseRpcService(releases as never, audit as never, service as never);
  try {
    service.onConfirmation(event);
    const result = outcome === 'confirmed' ? 'recipient-archived' : outcome === 'audit failed' ? 'deferred' : 'recipient-deferred';
    await vi.waitFor(() => expect(actions).toEqual(['release.retention.archived', 'release.retention.' + result]));
    if (outcome === 'audit failed' || outcome === 'new build') expect(send).not.toHaveBeenCalled();
    else expect(send).toHaveBeenCalledExactlyOnceWith(event, { id: old.id, digest: old.digest }, upload);
  } finally { db.close(); }
});
