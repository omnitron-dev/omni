import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { create } from 'tar';
import { afterEach, expect, it, vi } from 'vitest';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import { attestManagedOwnerRuntime } from '../../src/daemon/managed-owner-build.js';
import { verifyForwardReleases } from '../../src/daemon/system-pair-releases.js';
import { saveRestartConfiguration } from '../../src/project/runtime-restart.js';
import { CLOSURE_FILE } from '../../src/release/application-closure.js';
import { importReleaseArtifacts } from '../../src/release/import-artifacts.js';
import { loadRelease } from '../../src/release/load.js';
import { inspectLocalReleaseInstallation } from '../../src/release/local-installation.js';
import type { ReleaseManifest } from '../../src/release/manifest.js';
import { sha256File } from '../../src/release/portable-archive.js';
import { RELEASE_RECEIPT, releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { targetRuntime } from '../../src/release/target-runtime.js';
import { fixture, stamp } from './system-pair-fixture.js';

// Only the systemd owner is synthetic. The current process supplies the measured
// Node image and lifetime, and both physical installations use the real verifier.
vi.mock('../../src/daemon/managed-owner-build.js', () => ({ attestManagedOwnerRuntime: vi.fn() }));
let home: string;
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.mocked(attestManagedOwnerRuntime).mockReset();
  if (home) await fs.rm(home, { recursive: true, force: true });
});

async function installed() {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pair-releases-')));
  const { configuration, plan } = fixture(home, 1);
  const store = path.join(home, 'releases'), payload = path.join(home, 'payload');
  const artifacts = (id: string) => path.join(store, id, 'artifacts');
  for (const dir of [payload, artifacts('producer'), artifacts('consumer')]) await fs.mkdir(dir, { recursive: true });
  vi.stubEnv('OMNITRON_RELEASES_DIR', store);
  vi.stubEnv('NODE_OPTIONS', '');
  vi.stubEnv('NODE_PATH', '');
  const target = await targetRuntime();
  await fs.writeFile(path.join(payload, 'main.js'), 'throw Error("application must not run");');
  const closure = path.join(payload, CLOSURE_FILE);
  await fs.writeFile(closure, JSON.stringify({ protocol: 1, runtime: target, nodeOptions: '',
    payloadSha256: await releaseTreeDigest(payload, true, false, [CLOSURE_FILE]) }));
  const archive = path.join(artifacts('producer'), 'worker-1.tar.gz');
  await create({ gzip: true, file: archive, cwd: payload, portable: true }, ['main.js', CLOSURE_FILE]);
  const producer: ReleaseManifest = {
    id: 'producer', project: { repo: 'https://example.invalid/product.git', commit: 'a'.repeat(40) },
    omni: { repo: 'https://example.invalid/framework.git', commit: 'b'.repeat(40) },
    artifacts: [{ app: 'worker', version: '1', sha256: await sha256File(archive), bytes: (await fs.stat(archive)).size,
      launch: { mode: 'script', file: 'main.js', closureSha256: await sha256File(closure) },
      packageSource: { directory: 'worker', manifestBlob: 'd'.repeat(40), migrations: {} } }],
    gates: [{ name: 'test', status: 'passed' }], builtWith: { omnitron: 'fixture', packages: [], target },
    builtAt: '2026-01-01T00:00:00Z', builtBy: 'fixture',
  };
  const bytes = JSON.stringify(producer);
  await fs.writeFile(path.join(store, 'producer/manifest.json'), bytes);
  const releaseFrom = { release: producer.id, app: 'worker', manifestSha256: createHash('sha256').update(bytes).digest('hex') };
  const entry = { name: 'api', releaseFrom };
  const imported = await importReleaseArtifacts([entry], artifacts('consumer'), store);
  await fs.writeFile(path.join(store, 'consumer/manifest.json'), JSON.stringify({ ...producer, id: 'consumer', ...imported }));
  const release = await loadRelease('consumer', store);
  const saved = configuration.stacks[0]!, stack = plan.stacks[0]!;
  configuration.projects[0]![1].config = { ...DEFAULT_ECOSYSTEM, stacks: { production: saved.definition },
    apps: [entry, { name: 'excluded', script: 'other.js' }, { name: 'disabled', enabled: false, script: 'other.js' }] };
  saved.selection = { id: release.id, manifestSha256: release.manifestSha256 };
  stack.apps[0]!.release = saved.selection;
  stack.savedSelection = stack.selection = { kind: 'release', ...saved.selection };
  plan.before.backend = plan.target.artifact;
  plan.before.backendCommit = plan.target.commit;
  const root = (id: string) => path.join(home, 'runtime/releases', id, 'packages/0');
  const install = async (id: string) => {
    await fs.mkdir(root(id), { recursive: true });
    return inspectLocalReleaseInstallation(release, stack.stack, [{ ...entry, env: { ...saved.environment['api']! } }],
      { prepare: true, ownerPid: process.pid, ownerPackage: root(id), runtime: target });
  };
  saved.entries = await install(plan.before.owner);
  const [actual] = await install(plan.target.artifact);
  const life = readProcessLifetime(process.pid);
  if (life.state !== 'alive') throw Error('Missing test process lifetime');
  const owner = { ownerId: 'target', ownerPid: process.pid, ownerLifetime: life.identity };
  vi.mocked(attestManagedOwnerRuntime).mockResolvedValue({ lifetime: life.identity, target, build: stamp(plan.target.commit),
    executable: path.join(home, 'runtime/releases', plan.target.artifact, 'node'), packageRoot: root(plan.target.artifact) });
  async function verify() {
    const digest = await saveRestartConfiguration(home, configuration);
    plan.configuration = { basis: 'retained-next-start', sha256: digest };
    plan.systemPair!.restartSha256 = digest;
    await verifyForwardReleases(plan, owner);
  }
  return { verify, actual: actual!, saved, release, releaseFrom, owner };
}

it('revalidates an imported alias at the new physical owner and refuses drift without repairing it', async () => {
  const { verify, actual, saved, releaseFrom, owner } = await installed();
  const receipt = path.join(actual.releaseRoot!, RELEASE_RECEIPT);
  const initial = await fs.readFile(receipt);
  expect(saved.entries[0]!.releaseRoot).not.toBe(actual.releaseRoot);
  expect(saved.entries[0]!.releaseFrom).toBeUndefined();
  await verify();
  expect(await fs.readFile(receipt)).toEqual(initial);
  owner.ownerLifetime += '0';
  await expect(verify()).rejects.toThrow('execution owner');
  owner.ownerLifetime = owner.ownerLifetime.slice(0, -1);
  releaseFrom.app = 'other';
  await expect(verify()).rejects.toThrow('installed payload');
  releaseFrom.app = 'worker';
  saved.environment['api']!['EXAMPLE'] = 'different';
  expect(saved.entries[0]!.env?.['EXAMPLE']).not.toBe('different');
  await expect(verify()).rejects.toThrow('launch intent');
  await fs.unlink(receipt);
  await expect(verify()).rejects.toThrow('installed payload');
  await expect(fs.stat(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
}, 30_000);

it('refuses installed content drift and checks the physical archive independently', async () => {
  const { verify, actual, release } = await installed();
  await fs.writeFile(actual.script!, 'altered');
  await expect(verify()).rejects.toThrow('installed payload');
  const file = release.files[0]!;
  await fs.writeFile(file.path, Buffer.alloc(file.bytes));
  await expect(verify()).rejects.toThrow('release archive');
  await expect(fs.readFile(actual.script!, 'utf8')).resolves.toBe('altered');
}, 30_000);
