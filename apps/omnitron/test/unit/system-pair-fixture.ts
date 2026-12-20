import path from 'node:path';
import { vi } from 'vitest';
import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from '../../src/commands/service-units.js';
import { createSystemPairAdmission, type SystemPairAdmissionControl } from '../../src/daemon/system-pair-admission.js';
import { runtimeUpdatePlanDigest } from '../../src/daemon/runtime-update.js';
import { writePrivateRecord } from '../../src/daemon/execution-journal.js';
import type { RuntimeRestartConfiguration, RuntimeUpdateIdentity, RuntimeUpdatePlan, RuntimeUpdateReceipt } from '../../src/shared/dto/runtime-update.js';

export const sha = (letter: string) => letter.repeat(64);
export const stamp = (commit: string) => ({ commit, dirty: false, builtAt: new Date(0).toISOString() });

export function fixture(home: string, count = 2) {
  const directory = path.join(home, 'runtime/local-updates');
  const scopes = Array.from({ length: count }, (_, i) => ({ project: 'example-' + i, stack: 'production' }));
  const release = { id: 'fixture', manifestSha256: sha('d') };
  const selection = { kind: 'release' as const, ...release };
  const handle = ({ project, stack }: typeof scopes[number]) => project + '/' + stack + '/api';
  const definition = { type: 'local' as const, apps: ['api'] };
  const plan: RuntimeUpdatePlan = {
    protocol: 1, instance: home, stackAdmissionProtocol: 1, backupOperations: [],
    systemPair: { restartSha256: '', intentSha256: '', nativeReview: sha('1'), hostReview: sha('2'), residentReview: sha('3') },
    before: {
      owner: sha('a'), guardian: sha('a'), backend: sha('b'), backendCommit: 'b'.repeat(40), ownerCommit: 'a'.repeat(40),
      scope: 'system', ownerId: 'incumbent', ownerPid: 21, guardianPid: 22, backendPid: 23, revision: 3,
      ownerLifetime: '01234567-0000-0000-0000-000000000001:1234', retiredPids: [22, 23, ...scopes.map((_, i) => 31 + i)],
      processInventory: { epoch: 7, digest: sha('4') }, console: null, consoleCommit: null,
    },
    target: { artifact: sha('c'), commit: 'c'.repeat(40) }, excluded: [], watches: [],
    infrastructure: { schemaScope: 'node', database: null, digest: sha('5'), containers: [],
      coldStackAdmissionProtocol: 1, runtimeRestartProtocol: 1 },
    stacks: scopes.map((scope, i) => ({ ...scope, runtimeScope: { ...scope }, enabled: true, status: 'running',
      path: path.join(home, scope.project), selection, savedSelection: selection, startReview: '',
      infrastructureMode: 'preserve', infrastructureReview: sha('6'),
      apps: [{ name: 'api', handleKey: handle(scope), generation: 'worker-' + i, pid: 31 + i, health: 'healthy', status: 'online', release }] })),
  };
  const live: RuntimeUpdateIdentity = structuredClone(plan.before);
  const configuration = {
    protocol: 1, ownerId: live.ownerId, inventoryDigest: live.processInventory!.digest, registryDigest: sha('7'),
    watchConfig: { ...DEFAULT_ECOSYSTEM, apps: [] },
    projects: scopes.map(({ project }) => [project, { loadedAt: 1, config: { stacks: { production: definition } } }]),
    stacks: scopes.map(scope => ({ ...scope, definition, selection: release, registeredAt: '2026-01-01',
      path: path.join(home, scope.project), environment: { api: { EXAMPLE: 'private-fixture-value' } },
      entries: [{ name: 'api' }], launches: [{ name: handle(scope) }], declarations: [],
      review: { ...scope, protocol: 1, infrastructure: 'preserve', checkedAt: '', digest: sha('6'),
        targets: [{ node: 'local' }], deferred: [] } })),
  } as unknown as RuntimeRestartConfiguration;
  const blockers = { terminalSessions: 0, fileTransfers: 0, pipelineRuns: 0, releaseBuilds: 0, backupOperations: 0 };
  const control = {
    status: vi.fn(async () => ({
      pid: live.backendPid, instanceHome: home, daemonSocket: path.join(home, 'daemon.sock'), ticketId: null, retired: false,
      entry: path.join(home, 'runtime/releases', live.backend, 'packages/0/dist/daemon/daemon-entry.js'),
      runtimeRestartProtocol: 1, runtimeRestartAdmissionProtocol: 1, runtimeRollbackAdmissionProtocol: 1,
      backupHandoffProtocol: 1, backendHandoffReviewProtocol: 1, applicationStopBackupWindowProtocol: 1,
      schemaScope: 'node' as const, build: stamp(live.backendCommit),
      runtime: {
        mode: 'resident' as const, handoffSupported: true, phase: 'active', epoch: live.processInventory!.epoch,
        owner: { id: live.ownerId, pid: live.ownerPid, startedAt: new Date(0).toISOString() },
        ownerBuild: stamp(live.ownerCommit), supervision: { type: 'independent' as const, guardianPid: live.guardianPid,
          guardianBuild: stamp(live.ownerCommit), ownerUnit: OWNER_SYSTEMD_UNIT, backendUnit: SYSTEMD_UNIT },
        connection: { status: 'connected' as const, observedAt: null, error: null },
        recovery: { status: 'ready' as const, at: null, reason: null }, blockers,
      },
    })),
    runtimeRestartReview: vi.fn(async () => ({ configuration: structuredClone(configuration), backups: [] })),
    runtimeRestart: vi.fn(async () => structuredClone(configuration)),
    runtimeRestartPrepare: vi.fn(async () => structuredClone(configuration)),
    runtimeRestartRelease: vi.fn(async () => {}),
  } satisfies SystemPairAdmissionControl;
  const admission = createSystemPairAdmission(control);
  function change(direction: 'target' | 'previous') {
    const forward = direction === 'target';
    Object.assign(live, { ownerId: direction, ownerPid: forward ? 61 : 81, guardianPid: forward ? 62 : 82,
      backendPid: forward ? 63 : 83, owner: forward ? plan.target.artifact : plan.before.owner,
      guardian: forward ? plan.target.artifact : plan.before.guardian, backend: forward ? plan.target.artifact : plan.before.backend,
      ownerLifetime: '01234567-0000-0000-0000-000000000001:' + (forward ? '2266' : '3366'),
      ownerCommit: forward ? plan.target.commit : plan.before.ownerCommit, backendCommit: forward ? plan.target.commit : plan.before.backendCommit,
      revision: forward ? 4 : 5, processInventory: { epoch: 1, digest: forward ? sha('8') : sha('9') } });
    configuration.ownerId = live.ownerId;
    configuration.inventoryDigest = live.processInventory!.digest;
    for (const [, project] of configuration.projects) project.loadedAt++;
  }
  async function journal(reviewed: RuntimeUpdatePlan, phase: RuntimeUpdateReceipt['phase'] = 'draining') {
    const digest = runtimeUpdatePlanDigest(reviewed);
    await writePrivateRecord(path.join(directory, 'current.json'), { protocol: 1, digest, phase, plan: reviewed,
      ...(phase === 'restoring' && { restoreAttempted: true }), updatedAt: new Date().toISOString() });
    return digest;
  }
  return { control, configuration, blockers, plan, admission, scopes, directory, journal, change, live };
}
