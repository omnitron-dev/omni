import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_DAEMON_CONFIG } from '../../src/config/defaults.js';
import { backendConfigurationDigest, type BackendBootRecord } from '../../src/daemon/backend-handoff-types.js';
import { backendInfrastructureDigest, backendInfrastructureInput, backendInfrastructureIntentDigest,
  previewColdInfrastructure, type ColdInfrastructurePreview } from '../../src/daemon/backend-infrastructure-preflight.js';
import type { BackendHandoffReview, BackendRecoveryRecord } from '../../src/daemon/backend-recovery-journal.js';
import { writePrivateRecord } from '../../src/daemon/execution-journal.js';
import { RuntimeObservationConflict } from '../../src/daemon/runtime-observation.js';
import { verifyForwardInfrastructure, verifyPairPreservation } from '../../src/daemon/system-pair-handoff.js';
import { preservationDigest, reviewExistingContainers } from '../../src/infrastructure/existing-containers.js';
import { saveRestartConfiguration } from '../../src/project/runtime-restart.js';
import { sha } from './system-pair-fixture.js';
import { example } from './system-pair-preservation-fixture.js';

const handoffReview = vi.hoisted(() => vi.fn<() => Promise<BackendHandoffReview>>());
vi.mock(import('../../src/daemon/backend-infrastructure-preflight.js'), async original => ({
  ...await original(), previewColdInfrastructure: vi.fn(),
}));
vi.mock(import('../../src/infrastructure/existing-containers.js'), async original => ({
  ...await original(), reviewExistingContainers: vi.fn(),
}));
vi.mock('../../src/daemon/system-pair-update-observation.js', () => ({
  withSystemPairControl: (_home: string, _pid: number, read: (rpc: { handoffReview: typeof handoffReview }) => unknown) =>
    read({ handoffReview }),
}));

let home: string;
beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'system-pair-handoff-')));
  vi.stubEnv('OMNITRON_RELEASES_DIR', undefined);
  handoffReview.mockReset();
  vi.mocked(previewColdInfrastructure).mockReset();
  vi.mocked(reviewExistingContainers).mockReset();
});
afterEach(async () => { vi.unstubAllEnvs(); await fs.rm(home, { recursive: true, force: true }); });

async function handoff() {
  const { old, next, plan, configuration, projects, wire } = example(home);
  const digest = await saveRestartConfiguration(home, configuration);
  const entry = (id: string) => path.join(home, 'runtime/releases', id, 'packages/0/dist/daemon/daemon-entry.js');
  const previous = sha('b'), target = plan.target.artifact;
  const { ownerId, processInventory } = plan.before;
  const ticket = { id: randomUUID(), ownerId,
    from: { ownerId, epoch: processInventory!.epoch - 1, controllerId: randomUUID() },
    to: { ownerId, epoch: processInventory!.epoch, controllerId: randomUUID() } };
  const checkpoint = path.join(home, 'execution', 'handoff-' + ticket.id + '.json');
  const pointer = path.join(home, 'execution/active-backend.json');
  const active = { protocol: 1, artifact: { entry: entry(target), runtimeHash: target }, checkpoint };
  const createdAt = new Date(0).toISOString();
  const base = { protocol: 1 as const, createdAt, cwd: home, environment: { OMNITRON_HOME: home },
    daemonConfig: { ...DEFAULT_DAEMON_CONFIG, role: 'slave' as const, executionHost: { enabled: true } } };
  const common = { protocol: 1 as const, watchConfig: configuration.watchConfig, infrastructure: null };
  const boot: BackendBootRecord = { ...base, previousEntry: entry(previous), previousPid: 17,
    state: { ...common, executionInventory: processInventory!.digest, ticket, projects: projects(old) } };
  const { registryDigest } = configuration;
  boot.configuration = { registryDigest, sha256: backendConfigurationDigest(boot, registryDigest) };
  await writePrivateRecord(checkpoint, boot);
  await writePrivateRecord(pointer, active);

  const current = { ...plan.before, owner: target, guardian: target, ownerCommit: plan.target.commit,
    ownerId: 'replacement', ownerPid: 61, guardianPid: 62, backendPid: 63, processInventory: { digest: sha('8'), epoch: 1 } };
  const record: BackendRecoveryRecord = { ...structuredClone(base), previousEntry: entry(target), previousPid: current.backendPid,
    registryDigest, runtimeHash: target, controller: { ownerId: current.ownerId, controllerId: randomUUID(), epoch: 1 },
    state: { ...common, executionInventory: current.processInventory.digest,
      projects: { ...projects(next.reverse()), restartConfiguration: digest } } };
  const observed = { ...structuredClone(plan.infrastructure), digest: backendInfrastructureIntentDigest(wire(next)) };
  const review: BackendHandoffReview = { record, admission: { backups: [],
    backend: { pid: record.previousPid, controller: structuredClone(record.controller) },
    configuration: { registryDigest, sha256: backendConfigurationDigest(record, registryDigest) } } };
  handoffReview.mockResolvedValue(review);
  const verify = () => verifyPairPreservation(plan, current, observed, previous);
  const preflight = () => verifyForwardInfrastructure(plan, previous);
  return { active, checkpoint, pointer, boot, current, observed, plan, record, review, verify, preflight, old, configuration };
}

async function forward() {
  const state = await handoff();
  const preview: ColdInfrastructurePreview = {
    protocol: 1, digest: backendInfrastructureDigest(backendInfrastructureInput(state.boot.state, false)),
    containers: state.plan.infrastructure.containers.map(item => ({ ...item, action: 'retain' })),
  };
  const native = state.configuration.stacks.map(stack => structuredClone(stack.review.targets[0]!.infrastructure!));
  vi.mocked(previewColdInfrastructure).mockResolvedValue(preview);
  for (const observation of native) vi.mocked(reviewExistingContainers).mockResolvedValueOnce(observation);
  return { ...state, preview, native };
}

it('proves both retained groups without a running backend or a new owner grant', async () => {
  const { boot, old, native, preflight } = await forward();
  await preflight();
  expect(previewColdInfrastructure).toHaveBeenCalledWith(Buffer.from(backendInfrastructureInput(boot.state, false)));
  expect(reviewExistingContainers).toHaveBeenCalledTimes(old.length);
  old.forEach((item, index) => {
    expect(reviewExistingContainers).toHaveBeenNthCalledWith(index + 1, item.containers, undefined, native[index]!.scope);
  });
  expect(handoffReview).not.toHaveBeenCalled();
});

it.each(['generation', 'health', 'owner', 'missing', 'extra', 'start', 'limits', 'id', 'digest', 'binding', 'store', 'source', 'probe'] as const)(
  'blocks %s drift before granting a forward boot', async fault => {
    const { old, preview, native, boot, checkpoint, pointer, preflight } = await forward();
    const current = native[1]!;
    switch (fault) {
      case 'generation':
        current.containers[0]!.fingerprint = sha('a');
        current.digest = preservationDigest(old[1]!.containers, current);
        break;
      case 'health': current.checks[0]!.state = 'blocked'; break;
      case 'owner': current.scope!.project = 'other'; break;
      case 'missing': current.containers.pop(); break;
      case 'extra': preview.containers.push({ name: 'foreign', id: sha('9'), action: 'retain' }); break;
      case 'start': preview.containers[0]!.action = 'start'; break;
      case 'limits': preview.containers[0]!.action = 'update-limits'; break;
      case 'id': preview.containers[0]!.id = sha('a'); break;
      case 'digest': preview.digest = sha('9'); break;
      case 'binding': boot.configuration!.sha256 = sha('9'); await writePrivateRecord(checkpoint, boot); break;
      case 'store': vi.stubEnv('OMNITRON_RELEASES_DIR', path.join(home, 'different')); break;
      case 'source':
        vi.mocked(previewColdInfrastructure).mockImplementationOnce(async () => { await fs.unlink(pointer); return preview; });
        break;
      case 'probe': vi.mocked(previewColdInfrastructure).mockRejectedValueOnce(Error('private-fixture-value')); break;
      default: throw Error('Unknown handoff case');
    }
    await expect(preflight()).rejects.toThrow(RuntimeObservationConflict);
    expect(handoffReview).not.toHaveBeenCalled();
  });

it('binds the cold owner to the selected private handoff and the retained start without rewriting either receipt', async () => {
  const { plan, checkpoint, pointer, observed, verify } = await handoff();
  const receipts = () => Promise.all([checkpoint, pointer].map(file => fs.readFile(file, 'utf8')));
  const before = await receipts();
  expect(observed.digest).not.toBe(plan.infrastructure.digest);
  await verify();
  expect(handoffReview).toHaveBeenCalledOnce();
  expect(await receipts()).toEqual(before);
});

it.each(['missing', 'public', 'symbolic', 'pointer', 'target', 'previous', 'ticket', 'epoch', 'owner', 'grant', 'home', 'role'] as const)(
  'rejects %s checkpoint evidence before asking the new owner', async fault => {
    const { active, boot, checkpoint, pointer, verify } = await handoff();
    const ticket = boot.state.ticket;
    switch (fault) {
      case 'missing': await fs.unlink(checkpoint); break;
      case 'public': await fs.chmod(checkpoint, 0o644); break;
      case 'symbolic':
        await fs.rename(checkpoint, checkpoint + '.original');
        await fs.symlink(checkpoint + '.original', checkpoint);
        break;
      case 'pointer': await fs.unlink(pointer); break;
      case 'target': active.artifact.runtimeHash = sha('d'); await writePrivateRecord(pointer, active); break;
      default:
        switch (fault) {
          case 'previous': boot.previousEntry = active.artifact.entry; break;
          case 'ticket': ticket.id = randomUUID(); break;
          case 'epoch': ticket.from.epoch--; ticket.to.epoch--; break;
          case 'owner': ticket.to.ownerId = 'other'; break;
          case 'grant': ticket.to.controllerId = ticket.from.controllerId; break;
          case 'home': boot.environment['OMNITRON_HOME'] = path.join(home, 'other'); break;
          case 'role': boot.daemonConfig.role = 'master'; break;
          default: throw Error('Unexpected checkpoint mutation');
        }
        await writePrivateRecord(checkpoint, boot);
    }
    await expect(verify()).rejects.toThrow(RuntimeObservationConflict);
    expect(handoffReview).not.toHaveBeenCalled();
  });

it.each(['inventory', 'registry', 'restart', 'backups', 'epoch', 'pid', 'admission', 'resource', 'digest', 'original'] as const)(
  'refuses independent %s drift even with a matching current handoff digest', async fault => {
    const { record, review, observed, boot, checkpoint, verify } = await handoff();
    const { admission } = review;
    switch (fault) {
      case 'inventory': record.state.executionInventory = sha('e'); break;
      case 'registry': admission.configuration.registryDigest = record.registryDigest = sha('f'); break;
      case 'restart': record.state.projects.restartConfiguration = sha('c'); break;
      case 'backups':
        admission.backups.push({ id: 'copy', protocol: 1, kind: 'backup', revision: 1, state: 'running',
          createdAt: record.createdAt, updatedAt: record.createdAt, inputDigest: sha('d'), resources: [] });
        break;
      case 'epoch': record.controller.epoch++; admission.backend.controller.epoch++; break;
      case 'pid': record.previousPid++; admission.backend.pid++; break;
      case 'admission': admission.backend.controller.controllerId = randomUUID(); break;
      case 'resource': observed.containers[0]!.id = sha('e'); break;
      case 'digest': observed.digest = sha('d'); break;
      case 'original':
        boot.state.projects.infrastructure[1]!.infrastructure.janitorNetworks = [];
        boot.configuration!.sha256 = backendConfigurationDigest(boot, boot.configuration!.registryDigest);
        await writePrivateRecord(checkpoint, boot);
        break;
      default: throw Error('Unexpected mutation');
    }
    admission.configuration.sha256 = backendConfigurationDigest(record, record.registryDigest);
    await expect(verify()).rejects.toThrow(RuntimeObservationConflict);
  });

it('does not include private controller diagnostics in an observation failure', async () => {
  const { verify } = await handoff();
  handoffReview.mockRejectedValueOnce(Error('private-fixture-value'));
  const check = verify();
  await expect(check).rejects.toThrow(RuntimeObservationConflict);
  await expect(check).rejects.not.toThrow('private-fixture-value');
});
