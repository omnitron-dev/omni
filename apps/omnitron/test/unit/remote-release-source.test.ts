import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { create } from 'tar';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { StateStore } from '../../src/daemon/state-store.js';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';
import * as containers from '../../src/infrastructure/container-runtime.js';
import { gatewayDelta } from '../../src/infrastructure/gateway-lua.js';
import { nodeConfigRoot, type ConfigFile } from '../../src/infrastructure/config-payload.js';
import { previewGatewayModule, selectGatewayModule } from '../../src/infrastructure/gateway-lua-selection.js';
import { observeGateway, reloadGateway, type GatewayWorkers } from '../../src/infrastructure/gateway-reload.js';
import { resolveGateway } from '../../src/infrastructure/service-resolver.js';
import { homeDir, resetEnvCache, setEnvOverride } from '../../src/shared/env-config.js';
import { StackTargets } from '../../src/project/stack-targets.js';
import { topologyRevision } from '../../src/project/topology-plan.js';
import type { HandoffRequest, HandoffExecution } from '../../src/project/release-handoff.js';
import { BootstrapMetadataStore, readBootstrapMetadata } from '../../src/project/bootstrap-metadata.js';
import { InstallationIncomplete, verifyDeploymentMigrations, verifyRegisteredDeploymentMigrations } from '../../src/project/remote-release-deployment.js';
import { FrontendNotDeliveredError, ProjectService } from '../../src/services/project.service.js';
import { ProjectRpcService } from '../../src/services/project.rpc-service.js';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { validateAccessRequirements } from '@omnitron-dev/titan/netron/auth';
import { captureRemoteSource, readCapturedSource, sourceFileDigest } from '../../src/release/source-capture.js';
import { loadRelease } from '../../src/release/load.js';
import { releaseMigrationSources } from '../../src/release/migrations.js';
import { validateRecoveryQualification } from '../../src/services/recovery-qualification.js';
import {
  cleanRegisteredCommit, committedStackDeclaration, confirmRegisteredReleaseNode, confirmReleaseRecipient,
  previousStackDeclaration, registeredStackAtCommit, verifyRemoteSourceTree,
} from '../../src/release/remote-source.js';
import { resolveProjectStacks } from '../../src/config/project-stacks.js';
import type { GatewayModuleRequest, PlacementProvisionIntent, PreparedRemoteReleaseSource } from '../../src/shared/dto/project.js';
import type { StoppedReleaseEvidence } from '../../src/project/node-stack-stop.js';
import type { InspectPhysicalRestore, PhysicalRestoreEvidence } from '../../src/shared/dto/physical-restore.js';
import type { RehearsalCopyPlan, RehearsalCopyReceipt } from '../../src/shared/dto/first-write.js';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const root = await vi.hoisted(async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-release-source-')));
});
vi.mock('../../src/config/defaults.js', async original => ({
  ...await original<typeof import('../../src/config/defaults.js')>(), OMNITRON_HOME: root,
}));
vi.mock(import('../../src/infrastructure/gateway-reload.js'), async original => ({
  ...await original(), observeGateway: vi.fn(), reloadGateway: vi.fn(),
}));
const original = path.join(root, 'serving'), source = path.join(root, 'qualified'), store = path.join(root, 'releases');
const marker = path.join(root, 'bootstrap-reads');
const sentinel = 'fixture-value-never-in-a-capture';
const settings = { appEnv: { main: { APP_BINDING: { secret: 'fixture-reference' } } } };
const id = 'sample-release', nodeId = 'replacement', stableFingerprint = 'SHA256:' + 'A'.repeat(43);
const platform = { platform: 'linux', arch: 'x64', node: 'v22.23.4', abi: '127', executableSha256: 'f'.repeat(64), libc: '2.39' };
const candidateNode = { host: 'candidate.invalid', port: 9700, nodeId, role: 'app' as const };
const oldNode = { host: 'serving.invalid', port: 9700, nodeId: 'incumbent', role: 'app' as const };
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgSign=false',
    ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function stacks(node: typeof candidateNode) {
  return { dev: { type: 'local', apps: 'all' }, test: { type: 'remote', apps: 'all', nodes: [node], settings, release: { mode: 'required' } } };
}
let declarationsSha: string, manifestSha: string, releaseCommit: string, originalCommit: string;
beforeAll(async () => {
  fs.mkdirSync(original); git(original, 'init', '-q');
  fs.writeFileSync(path.join(original, 'omnitron.config.mjs'), [
    "import {existsSync} from 'node:fs';",
    "export default ({phase}) => { if (phase !== 'release' || process.env.OMNI_FIXTURE_PRIVATE || !process.env.APP_BINDING || !existsSync('omnitron.config.mjs')) throw Error('unsafe reader');",
    "return {apps:[{name:'main',bootstrap:'apps/main/src/bootstrap.mjs',env:{APP_BINDING:process.env.APP_BINDING}}]} }",
  ].join('\n'));
  fs.mkdirSync(path.join(original, 'apps/main/src'), { recursive: true });
  fs.writeFileSync(path.join(original, 'apps/main/src/bootstrap.mjs'), [
    "import {appendFileSync} from 'node:fs';", 'appendFileSync(' + JSON.stringify(marker) + ",'x');",
    "if(process.env.OMNI_FIXTURE_PRIVATE || !process.env.APP_BINDING) throw Error('unsafe bootstrap reader');",
    "export default {name:'main',version:'1',processes:[{name:'api'}]};",
  ].join('\n'));
  fs.writeFileSync(path.join(original, 'omnitron.stacks.json'), JSON.stringify(stacks(oldNode)));
  git(original, 'add', '.'); git(original, 'commit', '-qm', 'incumbent'); originalCommit = git(original, 'rev-parse', 'HEAD');
  git(root, 'clone', '-q', '--no-local', original, source);
  fs.writeFileSync(path.join(source, 'omnitron.stacks.json'), JSON.stringify(stacks(candidateNode)));
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'replacement'); releaseCommit = git(source, 'rev-parse', 'HEAD');
  const artifact = path.join(store, id, 'artifacts/main-0.0.1.tar.gz');
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  const packageRoot = path.join(root, 'built');
  fs.mkdirSync(path.join(packageRoot, 'config'), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'config/default.json'), JSON.stringify({ omnitron: { infrastructure: {
    existing: { provisioning: 'bareMetal', env: {}, ports: {} },
  } } }));
  await create({ file: artifact, cwd: packageRoot, gzip: true }, ['config/default.json']);
  const body = fs.readFileSync(artifact);
  const manifest = { id, project: { repo: 'qualified-private-mirror', commit: releaseCommit, onRemote: false },
    omni: { repo: 'sdk', commit: 'c'.repeat(40), onRemote: true }, builtWith: { omnitron: '1.0.0', packages: [], target: platform },
    gates: [{ name: 'build', status: 'passed', durationMs: 42, output: sentinel }], builtBy: 'producer', builtAt: '2026-01-01T00:00:00.000Z',
    artifacts: [{ app: 'main', version: '0.0.1', bytes: body.length, sha256: sha(body),
      launch: { mode: 'bootstrap', file: 'dist/bootstrap.js', closureSha256: 'e'.repeat(64) } }] };
  const raw = JSON.stringify(manifest); manifestSha = sha(raw); fs.writeFileSync(path.join(store, id, 'manifest.json'), raw);
  vi.stubEnv('OMNI_FIXTURE_PRIVATE', sentinel);
  try { declarationsSha = (await captureRemoteSource('sample', 'test', id, source, store)).declarationsSha256; }
  finally { vi.unstubAllEnvs(); }
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture() {
  const records = new Map<string, unknown>();
  let pin = 'a'.repeat(64);
  const registration = { name: 'sample', path: original, registeredAt: '2026-01-01T00:00:00.000Z' };
  const recipient = () => ({ host: candidateNode.host, port: candidateNode.port, fingerprint: stableFingerprint, pin, managementIdentity: 'fixture-management',
    registeredAt: '2026-01-01T00:00:00Z', sshPort: 22 });
  const owner = vi.fn(async () => ({ applicationRuntime: { root: '/runtime/packages/0', executable: '/runtime/node',
    commit: 'd'.repeat(40), target: platform, execution: { mode: 'resident', protocol: 1, ownerId: 'resident', pid: 42, epoch: 2 } } }));
  const credentials = vi.fn(async (_host: string, _port: number, _id: string) => ({ host: candidateNode.host, port: 22, username: 'fixture', expectedHostFingerprint: stableFingerprint }));
  const service: ProjectService = Object.assign(Object.create(ProjectService.prototype), {
    registry: { get: (name: string) => name === 'sample' ? registration : undefined,
      resolveStack: (scope: { project: string; stack: string }) => scope },
    getLoadedConfig: () => ({ apps: [] }), resolveStacks: () => resolveProjectStacks({}, original),
    logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() }, releaseRunningOn: async () => null,
    assertStartAuthority: vi.fn(), resolveNodeCredentials: credentials, deployer: { inspectInstalledBundle: owner },
    daemonStateStore: { kvKeys: async (prefix: string) => [...records.keys()].filter(key => key.startsWith(prefix)),
      kvGetSync: (key: string) => records.get(key), kvSetSync: (key: string, value: unknown) => records.set(key, value),
      kvUpdateSync: (key: string, update: (previous: unknown) => unknown) => records.set(key, update(records.get(key))) },
  });
  service.setReleaseRecipientResolver(recipient);
  const input = { sourceRoot: source, storeRoot: store, manifestSha256: manifestSha, declarationsSha256: declarationsSha, nodeId };
  return { service, records, registration, recipient, credentials, owner, input, rotate: () => { pin = 'b'.repeat(64); } };
}

describe('prepared source of one registered remote release', () => {
  it.each(['sha1', 'sha256'] as const)('preserves the full Git %s project identity across divergent nested checkouts', async format => {
    const repo = path.join(root, format + '-registered'), copy = path.join(root, format + '-source');
    const dir = 'nested', registration = path.join(repo, dir), checkout = path.join(copy, dir);
    const file = 'omnitron.stacks.json';
    fs.mkdirSync(registration, { recursive: true });
    git(repo, 'init', '-q', '--object-format=' + format);
    fs.writeFileSync(path.join(registration, file), JSON.stringify(stacks(oldNode)));
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'common');
    const common = git(repo, 'rev-parse', 'HEAD');
    git(root, 'clone', '-q', '--no-local', repo, copy);
    for (const [folder, message] of [[registration, 'registered'], [checkout, 'released']] as const) {
      fs.writeFileSync(path.join(folder, file), JSON.stringify(stacks(candidateNode)));
      git(folder, 'commit', '-qam', message);
    }
    const registered = git(repo, 'rev-parse', 'HEAD'), commit = git(copy, 'rev-parse', 'HEAD');
    expect(commit).toHaveLength(format === 'sha256' ? 64 : 40);
    expect(commit).not.toBe(registered);
    const declaration = await registeredStackAtCommit(registration, registered, 'test');
    expect(declaration).toEqual(stacks(candidateNode).test);
    expect(await committedStackDeclaration(registration, 'test', declaration)).toBe(registered);
    expect(await previousStackDeclaration(registration, 'test', [registered], prior =>
      prior.nodes?.[0]?.nodeId === oldNode.nodeId)).toBe(common);
    expect(await cleanRegisteredCommit(registration)).toBe(registered);
    await expect(verifyRemoteSourceTree(checkout, registration, commit, dir)).resolves.toBeUndefined();
    await expect(verifyRemoteSourceTree(checkout, registration, commit)).rejects.toThrow(/project directory/);
    await expect(verifyRemoteSourceTree(checkout, registration, common, dir)).rejects.toThrow(/project directory/);
    if (format === 'sha256') {
      // Git itself resolves this 40-character abbreviation. Approval must not.
      const partial = commit.slice(0, 40);
      expect(git(copy, 'rev-parse', '--verify', partial)).toBe(commit);
      await expect(registeredStackAtCommit(checkout, partial, 'test')).rejects.toThrow(/exact prior/);
      await expect(verifyRemoteSourceTree(checkout, registration, partial, dir)).rejects.toThrow(/project directory/);
    }
    for (const other of ['sha1', 'sha256']) {
      const unrelated = path.join(root, format + '-other-' + other);
      fs.mkdirSync(path.join(unrelated, dir), { recursive: true });
      git(unrelated, 'init', '-q', '--object-format=' + other);
      git(unrelated, 'commit', '--allow-empty', '-qm', 'unrelated');
      await expect(verifyRemoteSourceTree(checkout, path.join(unrelated, dir), commit, dir))
        .rejects.toThrow(format === other ? /no verified history/ : /project directory/);
    }
    fs.writeFileSync(path.join(repo, 'untracked'), 'untracked');
    expect(await cleanRegisteredCommit(registration)).toBeNull();
    // The immutable declaration remains readable amid unrelated workspace edits.
    expect(await committedStackDeclaration(registration, 'test', declaration)).toBe(registered);
    fs.writeFileSync(path.join(checkout, file), 'changed');
    await expect(verifyRemoteSourceTree(checkout, registration, commit, dir)).rejects.toThrow(/immutable commit/);
    git(checkout, 'update-index', '--assume-unchanged', file);
    expect(git(copy, 'diff', '--name-only', commit)).toBe('');
    await expect(verifyRemoteSourceTree(checkout, registration, commit, dir)).rejects.toThrow(/hidden entries/);
    expect(await cleanRegisteredCommit(checkout)).toBeNull();
    git(checkout, 'update-index', '--no-assume-unchanged', file);
    git(checkout, 'add', file);
    fs.writeFileSync(path.join(checkout, file), JSON.stringify(stacks(candidateNode)));
    await expect(verifyRemoteSourceTree(checkout, registration, commit, dir)).rejects.toThrow(/immutable commit/);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(registered);
  });

  it('resolves file activity only for a registered remote stack at its enrolled endpoint', async () => {
    const f = fixture();
    f.registration.path = source;
    const scope = { project: 'sample', stack: 'test' };
    await expect(f.service.stackFileRecipient(scope)).resolves.toEqual({ nodeId, registeredAt: f.recipient().registeredAt });
    await expect(f.service.stackFileRecipient({ ...scope, project: 'other' })).rejects.toThrow(/registered remote stack/);
    await expect(f.service.stackFileRecipient({ ...scope, stack: 'dev' })).rejects.toThrow(/registered remote stack/);
    f.service.setReleaseRecipientResolver(() => ({ ...f.recipient(), host: 'unrelated.invalid' }));
    await expect(f.service.stackFileRecipient(scope)).rejects.toThrow(/enrolled endpoint/);
  });
  it('reads older migration inventories from the exact source and rejects either incompatible direction', async () => {
    const newer = path.join(root, 'migration-change');
    git(root, 'clone', '-q', '--no-local', original, newer);
    const dir = path.join(newer, 'apps/main/migrations');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '002.sql'), 'SELECT 2;');
    git(newer, 'add', 'apps/main/migrations/002.sql'); git(newer, 'commit', '-qm', 'add migration');
    const { manifest } = await loadRelease(id, store);
    const base = { root: original, manifest: { ...manifest, project: { ...manifest.project, commit: originalCommit } } };
    const more = { root: newer, manifest: { ...manifest, project: { ...manifest.project, commit: git(newer, 'rev-parse', 'HEAD') } } };
    await expect(verifyDeploymentMigrations(base, more, ['main'])).rejects.toThrow(/return release.*002.sql/);
    await expect(verifyDeploymentMigrations(more, base, ['main'])).rejects.toThrow(/candidate changes.*002.sql/);
    await expect(verifyDeploymentMigrations(base, more, ['main'])).rejects.toMatchObject({
      history: { kind: 'added-migrations', total: 1, entries: ['apps/main/migrations/002.sql'] },
    });
    await expect(verifyDeploymentMigrations(more, base, ['main'])).rejects.toMatchObject({ history: { kind: 'existing-history-changed' } });
    await expect(verifyDeploymentMigrations(base, { ...more, manifest: { ...more.manifest, migrations: {} } }, ['main']))
      .rejects.toMatchObject({ history: { kind: 'provenance-unavailable', entries: ['apps/main/migrations/002.sql'] } });
    const registered = { root: original, commit: originalCommit };
    await expect(verifyRegisteredDeploymentMigrations(registered, more, ['main'], false))
      .rejects.toMatchObject({ history: { kind: 'added-migrations' } });
    await expect(verifyRegisteredDeploymentMigrations(registered, more, ['main'], true))
      .rejects.toMatchObject({ history: { kind: 'existing-history-changed' } });
    // A registered working tree has no release inventory naming the old application's packages.
    const outside = 'packages/storage/migrations/001.sql';
    fs.mkdirSync(path.dirname(path.join(newer, outside)), { recursive: true });
    fs.writeFileSync(path.join(newer, outside), 'SELECT 1;');
    git(newer, 'add', outside); git(newer, 'commit', '-qm', 'add storage package migration');
    await expect(verifyRegisteredDeploymentMigrations(registered,
      { ...more, manifest: { ...more.manifest, project: { ...more.manifest.project, commit: git(newer, 'rev-parse', 'HEAD') } } }, ['main'], false))
      .rejects.toMatchObject({ history: { total: 2, entries: ['apps/main/migrations/002.sql', outside] } });
  });
  it.each(['return', 'partial', 'realigned', 'renew'])('checks both enrolled nodes through placement and full stop (%s)', async mode => {
    const f = fixture(), dir = fs.mkdtempSync(path.join(root, 'passive-placement-'));
    const log = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, child() { return this; } };
    const stores: DaemonStateStore[] = [];
    const make = async (name: string) => {
      const db = new DaemonStateStore(log as never, path.join(dir, name, 'state.db')); stores.push(db);
      const state = new StateStore(db); await state.init();
      return new ProjectService(log as never, new OrchestratorService(log as never, {} as never, state, dir), db);
    };
    const footprint: { id: string; name: string }[] = [];
    const inventory = vi.spyOn(containers, 'inspectStackContainers').mockImplementation(async () => structuredClone(footprint));
    const removal = vi.spyOn(containers, 'removeContainer').mockImplementation(async id => {
      const i = footprint.findIndex(c => c.id === id); if (i < 0) throw Error('foreign container'); footprint.splice(i, 1);
    });
    try {
      const controller = await make('controller'), donor = await make('donor'), receiver = await make('receiver');
      const scope = { project: 'sample', stack: 'test' };
      const expectedOld = { ...f.recipient(), host: oldNode.host, pin: 'b'.repeat(64), managementIdentity: 'original-management' };
      const enrolled = (n: string) => n === oldNode.nodeId ? expectedOld : f.recipient();
      controller.setReleaseRecipientResolver(enrolled);
      controller.setNodeCredentialResolver(f.credentials as never);
      vi.spyOn(Reflect.get(controller, 'deployer'), 'inspectInstalledBundle').mockImplementation(f.owner);
      const registered = path.join(dir, 'registered');
      git(root, 'clone', '-q', '--no-local', original, registered);
      await controller.addProject(scope.project, registered);
      const originalConfig = { apps: [{ name: 'main', bootstrap: 'apps/main/src/bootstrap.mjs' }] };
      Object.assign(controller, { getLoadedConfig: () => originalConfig, loadProjectConfig: async () => originalConfig,
        releaseRunningOn: async () => null, assertStartAuthority: async () => {} });
      for (const [node, sub] of [[donor, 'donor'], [receiver, 'receiver']] as const) {
        const p = path.join(dir, sub, 'allocation'); fs.mkdirSync(p);
        const config = { name: scope.project, apps: [{ name: 'main', script: 'unstarted.mjs', enabled: false }],
          stacks: { deployed: { type: 'local', apps: ['main'], infrastructureOwnership: 'controller', managedOrigin: scope, release: { mode: 'required' } } } };
        await expect(node.inspectNodeStackStop({ ...scope, applications: true })).rejects.toThrow('no verified source-stack binding');
        fs.writeFileSync(path.join(p, 'omnitron.config.mjs'), 'export default ' + JSON.stringify(config));
        await node.addProject(scope.project, p); await node.listProjects();
      }
      const allocation = { project: scope.project, stack: 'deployed' };
      const policyInput = { origin: scope, runtime: allocation };
      await expect(receiver.inspectNodeStartPolicy(policyInput)).resolves.toEqual({ protocol: 1, ...policyInput, mode: 'reconcile' });
      await expect(receiver.inspectNodeStartPolicy({ origin: allocation, runtime: allocation })).rejects.toThrow();
      await expect(receiver.inspectNodeStartPolicy({ origin: scope, runtime: scope })).rejects.toThrow();
      const invoke = (node: ProjectService, method: string, payload: unknown) => {
        if (!['inspectNodeStackStop', 'prepareNodeStackStop', 'executeNodeStackStop'].includes(method)) throw Error('unexpected node method ' + method);
        return Reflect.get(node, method).call(node, payload);
      };
      controller.setSlaveConnector({
        getConnections: () => [],
        invokeOnSlave: async (host: string, _port: number, _service: string, method: string, args: unknown[]) => {
          expect(host).toBe(oldNode.host); return invoke(donor, method, args[0]);
        },
        pinnedService: (host: string, port: number, node: string, identity: string, service: string) => {
          const old = node === oldNode.nodeId; expect([host, port, identity, service]).toEqual(
            [old ? oldNode.host : candidateNode.host, 9700, old ? expectedOld.managementIdentity : f.recipient().managementIdentity, 'OmnitronProject']);
          return (method: string, payload: unknown) => invoke(old ? donor : receiver, method, payload);
        },
      } as never);
      const reviewedStop = async () => {
        const review = await controller.reviewStackStop(scope.project, scope.stack);
        expect(review.targets).toHaveLength(1); expect(review.digest, JSON.stringify(review.targets)).toBeTruthy();
        return controller.stopStack(scope.project, scope.stack, review.digest!);
      };
      const admitted = await controller.prepareRemoteReleaseSource(scope.project, scope.stack, id, f.input);
      const forward = { ...scope, fromNodeId: oldNode.nodeId, destination: { release: id, prepared: admitted.digest } };
      const rpc = new ProjectRpcService(controller);
      expect(await rpc.preflightRemotePlacement(forward)).toMatchObject({ fromNodeId: oldNode.nodeId, toNodeId: nodeId, release: id });
      await reviewedStop();
      const first = await controller.reviewRemotePlacement(forward); await controller.selectRemotePlacement({ ...forward, review: first.digest });
      const back = { ...scope, fromNodeId: nodeId, destination: { registered: true as const } };
      await expect(controller.reviewRemotePlacement(back)).rejects.toThrow(/full stop/);
      if (mode === 'realigned') {
        const journal = new StackTargets(stores[0]!);
        const stateBefore = journal.inspect(scope);
        const file = path.join(registered, 'omnitron.stacks.json');
        const declarations = stacks(candidateNode);
        fs.writeFileSync(file, JSON.stringify(declarations));
        const prepared = await controller.prepareRemoteReleaseSource(scope.project, scope.stack, id, f.input);
        const request = { ...scope, fromNodeId: nodeId, previousDeclarationCommit: originalCommit,
          destination: { release: id, prepared: prepared.digest } };
        await expect(rpc.preflightRemotePlacement(request)).rejects.toThrow(/committed Git declaration/);
        git(registered, 'commit', '-qam', 'align the registered recipient');
        const head = git(registered, 'rev-parse', 'HEAD');
        await expect(rpc.preflightRemotePlacement({ ...request, previousDeclarationCommit: head })).rejects.toThrow(/does not match/);
        await expect(rpc.preflightRemotePlacement({ ...request, fromNodeId: oldNode.nodeId })).rejects.toThrow(/same-recipient/);
        const preflight = await rpc.preflightRemotePlacement(request);
        expect(preflight).toMatchObject({ fromNodeId: nodeId, toNodeId: nodeId, release: id, sshFingerprint: stableFingerprint,
          registrationChange: { previous: stateBefore.placement!.registration, previousDeclarationCommit: originalCommit, currentDeclarationCommit: head },
          source: { project: scope.project, stack: 'deployed' } });
        expect(preflight.registrationChange!.current).toBe(preflight.registration);
        expect(preflight).not.toHaveProperty('digest');
        expect(journal.inspect(scope)).toEqual(stateBefore);
        await expect(rpc.reviewRemotePlacement(request)).rejects.toThrow(/full stop/);
        await expect(rpc.selectRemotePlacement({ ...request, review: preflight.registration })).rejects.toThrow(/full stop/);
        await reviewedStop();
        const review = await rpc.reviewRemotePlacement(request);
        expect(review.registrationChange).toEqual(preflight.registrationChange);
        const stoppedState = journal.inspect(scope);
        controller.setReleaseRecipientResolver(n => ({ ...enrolled(n), pin: 'e'.repeat(64) }));
        await expect(rpc.selectRemotePlacement({ ...request, review: review.digest })).rejects.toThrow(/registration or approved SSH/);
        expect(journal.inspect(scope)).toEqual(stoppedState);
        controller.setReleaseRecipientResolver(enrolled);
        expect(await rpc.selectRemotePlacement({ ...request, review: review.digest })).toEqual(review);
        expect(await rpc.selectRemotePlacement({ ...request, review: review.digest })).toEqual(review);
        expect(journal.inspect(scope).placement?.origin.nodeId).toBe(oldNode.nodeId);
        expect(controller.getStack(scope.project, scope.stack).config.nodes?.[0]?.nodeId).toBe(nodeId);
        return;
      }
      if (mode === 'partial') footprint.push({ id: 'f'.repeat(64), name: 'fixture-partially-provisioned' });
      const stopped = await reviewedStop();
      expect(stopped.stopOperation?.nodes[0]?.execution).toMatchObject({ project: scope.project, stack: 'deployed', revision: 1 });
      expect(footprint).toEqual([]); expect(removal).toHaveBeenCalledTimes(mode === 'partial' ? 1 : 0);
      if (mode === 'renew') {
        const renewal = { ...forward, fromNodeId: nodeId };
        const review = await rpc.reviewRemotePlacement(renewal);
        expect(review.generation).toBeGreaterThan(first.generation);
        expect(review.stopId).toBe(stopped.stopOperation!.id);
        expect(await rpc.selectRemotePlacement({ ...renewal, review: review.digest })).toEqual(review);
        await expect(rpc.reviewRemotePlacement(renewal)).rejects.toThrow(/newer full stop/);
        return;
      }
      const restored = await controller.reviewRemotePlacement(back); await controller.selectRemotePlacement({ ...back, review: restored.digest });
      expect(controller.getStack(scope.project, scope.stack).config.nodes?.[0]?.nodeId).toBe(oldNode.nodeId);
    } finally {
      inventory.mockRestore(); removal.mockRestore(); await Promise.all(stores.map(store => store.dispose()));
    }
  });

  it('binds an aligned node to the enrolled endpoint and the effective node declaration in the admitted release', () => {
    const recipient = fixture().recipient();
    const release = { type: 'remote' as const, nodes: [candidateNode] };
    const node = { host: candidateNode.host, nodeId, role: candidateNode.role };
    expect(() => confirmRegisteredReleaseNode({ ...release, nodes: [{ ...node, label: 'Current node' }] }, release, nodeId, recipient)).not.toThrow();
    for (const changed of [{ ...node, nodeId: 'other' }, { host: node.host, role: node.role }, { ...node, host: oldNode.host }, { ...node, port: 9800 },
      { ...node, role: 'worker' as const }, { ...node, apps: ['other'] }, { ...node, ssh: { user: 'different' } }, { ...node, ssh: { privateKey: 'unused' } }]) {
      expect(() => confirmRegisteredReleaseNode({ ...release, nodes: [changed] }, release, nodeId, recipient)).toThrow();
    }
    expect(() => confirmRegisteredReleaseNode({ ...release, nodes: [node, oldNode] }, release, nodeId, recipient)).toThrow();
  });

  it('reads the producer release mode, captures only the detached bootstrap and observes exclusively its pinned owner', async () => {
    const f = fixture();
    const reads = fs.readFileSync(marker, 'utf8');
    const receipt = await f.service.prepareRemoteReleaseSource('sample', 'test', id, f.input);
    expect(receipt).toMatchObject({ release: id, manifestSha256: manifestSha, commit: releaseCommit, nodeId, sshFingerprint: stableFingerprint });
    expect(receipt.digest).toMatch(/^[a-f0-9]{64}$/);
    await expect(f.service.checkRemoteReleaseSource('sample', 'test', id, receipt.digest)).resolves.toEqual({
      ...receipt, omniCommit: 'c'.repeat(40),
    });
    expect(fs.readFileSync(marker, 'utf8')).toBe(reads);
    expect(f.credentials.mock.calls.every(call => call[0] === candidateNode.host && call[2] === nodeId)).toBe(true);
    expect(f.owner).toHaveBeenCalledTimes(2);
    expect([...f.records.keys()].filter(key => key.startsWith('release:remote-source:'))).toHaveLength(1);
    expect(git(original, 'rev-parse', 'HEAD')).toBe(originalCommit);
    expect(git(original, 'status', '--porcelain')).toBe('');
    expect(JSON.parse(fs.readFileSync(path.join(original, 'omnitron.stacks.json'), 'utf8'))).toEqual(stacks(oldNode));
    await expect(f.service.checkRemoteReleaseSource('sample', 'dev', id, receipt.digest)).rejects.toThrow(/No prepared/);
    f.rotate();
    await expect(f.service.checkRemoteReleaseSource('sample', 'test', id, receipt.digest)).rejects.toThrow(/registration or recipient changed/);
    expect(f.owner).toHaveBeenCalledTimes(2);
  });

  it('rejects a different manifest, declared node, source checkout, dirty source and foreign registration before any owner call', async () => {
    const f = fixture();
    for (const changed of [{ manifestSha256: 'f'.repeat(64) }, { nodeId: 'other' }, { sourceRoot: original }])
      await expect(f.service.prepareRemoteReleaseSource('sample', 'test', id, { ...f.input, ...changed })).rejects.toThrow();
    fs.writeFileSync(path.join(source, 'unexpected'), 'dirty');
    try { await expect(f.service.prepareRemoteReleaseSource('sample', 'test', id, f.input)).rejects.toThrow(/differs from its immutable commit/); }
    finally { fs.unlinkSync(path.join(source, 'unexpected')); }
    const foreign = path.join(root, 'unrelated'); fs.mkdirSync(foreign); git(foreign, 'init', '-q'); git(foreign, 'commit', '--allow-empty', '-qm', 'unrelated');
    await expect(verifyRemoteSourceTree(source, foreign, releaseCommit)).rejects.toThrow(/no verified history/);
    expect(f.owner).not.toHaveBeenCalled(); expect([...f.records.keys()].some(key => key.startsWith('release:remote-source:'))).toBe(false);
    expect(() => confirmReleaseRecipient({ type: 'remote', nodes: [candidateNode, oldNode] }, nodeId, f.recipient())).toThrow(/one declared recipient/);
    expect(() => confirmReleaseRecipient({ type: 'remote', nodes: [candidateNode] }, nodeId, { ...f.recipient(), fingerprint: '' })).toThrow(/SSH host key/);
    expect(() => confirmReleaseRecipient({ type: 'remote', nodes: [{ ...candidateNode, ssh: { privateKey: '/unapproved' } }] }, nodeId, f.recipient())).toThrow();
    expect((await loadRelease(id, store)).manifestSha256).toBe(manifestSha);
  });

  it('produces a portable capture with only the committed symbolic binding and checks each bootstrap digest', async () => {
    const f = fixture();
    const originalBytes = fs.readFileSync(path.join(store, '.remote-sources', declarationsSha + '.json'), 'utf8');
    for (const value of [sentinel, source, 'omnitron-capture-']) expect(originalBytes).not.toContain(value);
    const capture = await readCapturedSource(store, declarationsSha, source);
    expect(capture.config.stacks?.['test']?.settings).toEqual(settings);
    expect(capture.config.apps[0]?.env).toEqual({});
    expect(capture.config.apps[0]?.cwd).toBe(source);
    for (const rewrite of [
      (c: typeof capture) => { c.declarations[0]!.sha256 = '0'.repeat(64); },
      (c: typeof capture) => { c.config.stacks!['test']!.nodes![0]!.host = 'other.invalid'; },
      (c: typeof capture) => { c.project = 'foreign'; },
    ]) {
      // Rewrite portable bytes, so each negative case has its own authentic digest.
      const data = JSON.parse(originalBytes); rewrite(data);
      const bytes = JSON.stringify(data), digest = sourceFileDigest(bytes);
      fs.writeFileSync(path.join(store, '.remote-sources', digest + '.json'), bytes);
      await expect(f.service.prepareRemoteReleaseSource('sample', 'test', id, { ...f.input, declarationsSha256: digest })).rejects.toThrow();
    }
    await expect(f.service.prepareRemoteReleaseSource('sample', 'test', id, { ...f.input, unexpected: sentinel } as typeof f.input)).rejects.toThrow();
    expect(f.owner).not.toHaveBeenCalled();
    expect([...f.records.keys()].some(key => key.startsWith('release:remote-source:'))).toBe(false);
  });

  it('retains separate producer and recipient evidence through refusal, retry, and re-enrollment', async () => {
    const f = fixture(), scope = { project: 'sample', stack: 'test' };
    const file = path.join(store, id, 'logs', 'gates.log');
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'first\nsecond\n');
    try {
      let terminate!: () => void, entered!: () => void;
      const inspecting = new Promise<void>(resolve => { entered = resolve; });
      f.owner.mockImplementationOnce(async () => {
        entered();
        await new Promise<void>(resolve => { terminate = resolve; });
        throw Error('installation lease ' + sentinel);
      });
      expect(f.service.activeReleasePreparationCount).toBe(0);
      const first = f.service.prepareRemoteReleaseSource(scope.project, scope.stack, id, f.input);
      const rejected = expect(first).rejects.toThrow(/lease/);
      await inspecting;
      const pending = await f.service.listRemoteReleasePreparations(scope);
      expect(pending).toHaveLength(1);
      expect(f.service.activeReleasePreparationCount).toBe(1);
      expect(pending[0]).toMatchObject({ ...scope, state: 'checking', release: id, nodeId, manifestSha256: manifestSha,
        producer: { builtAt: '2026-01-01T00:00:00.000Z', gates: [{ name: 'build', status: 'passed', durationMs: 42 }], logs: ['gates.log'] } });
      terminate(); await rejected;
      expect(f.service.activeReleasePreparationCount).toBe(0);
      const receipt = await f.service.prepareRemoteReleaseSource(scope.project, scope.stack, id, f.input);
      expect(f.service.activeReleasePreparationCount).toBe(0);
      const attempts = await f.service.listRemoteReleasePreparations(scope);
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toMatchObject({ state: 'prepared', preparedDigest: receipt.digest });
      expect(attempts[1]).toMatchObject({ attemptId: pending[0]!.attemptId, state: 'refused', reason: expect.stringMatching(/lease/) });
      expect(attempts[0]!.attemptId).not.toBe(attempts[1]!.attemptId);
      expect(JSON.stringify(attempts)).not.toContain(store);
      expect(JSON.stringify([...f.records.values()])).not.toContain(sentinel);
      const read = () => f.service.readRemoteReleasePreparationLog(scope, attempts[1]!.attemptId, 'gates.log', 1);
      expect(read().tail).toBe('second');
      expect(() => f.service.readRemoteReleasePreparationLog(scope, attempts[1]!.attemptId, '../manifest.json')).toThrow();
      const manifest = path.join(store, id, 'manifest.json'), raw = fs.readFileSync(manifest);
      try { fs.appendFileSync(manifest, '\n'); expect(read).toThrow(/source changed/); }
      finally { fs.writeFileSync(manifest, raw); }
      const originalRegistration = f.registration.registeredAt;
      try {
        f.registration.registeredAt = '2026-02-01T00:00:00Z';
        expect(await f.service.listRemoteReleasePreparations(scope)).toEqual([]); expect(read).toThrow();
      } finally { f.registration.registeredAt = originalRegistration; }
      f.rotate();
      expect(await f.service.listRemoteReleasePreparations(scope)).toEqual([]); expect(read).toThrow();
    } finally { fs.unlinkSync(file); }
  });

  it('retains accepted producer evidence without linking a foreign transfer or issuing a source receipt', async () => {
    const f = fixture(), scope = { project: 'sample', stack: 'test' };
    await expect(f.service.prepareRemoteReleaseSource(scope.project, scope.stack, id, f.input, 'unknown')).rejects.toThrow(/Files/);
    const [row] = await f.service.listRemoteReleasePreparations(scope);
    expect(row).toMatchObject({ state: 'refused', producer: { gates: [{ name: 'build' }] } });
    expect(row).not.toHaveProperty('fileTransferId'); expect(f.owner).not.toHaveBeenCalled();
    expect([...f.records.keys()].some(key => key.startsWith('release:remote-source:'))).toBe(false);
  });

  it.each(['legacy', 'unclassified', 'receiver', 'lost-ack', 'post-write-drift'])(
    'readmits only the reviewed work on a paired installation refusal (%s)', async mode => {
    const f = fixture(), scope = { project: 'sample', stack: 'test' };
    const gateway = mode !== 'legacy';
    const release = 'paired-' + mode, sourceRoot = path.join(root, release);
    git(root, 'clone', '-q', '--no-local', source, sourceRoot);
    const config = path.join(sourceRoot, 'omnitron.config.mjs');
    fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace("bootstrap:'apps/main", "requestOnlyEntry:'dist/requests.js',bootstrap:'apps/main"));
    if (gateway) {
      const setup = stacks(candidateNode);
      Object.assign(setup.test, { infrastructure: { gateway: { staticDir: 'frontend', port: 8080 } } });
      fs.writeFileSync(path.join(sourceRoot, 'omnitron.stacks.json'), JSON.stringify(setup));
      fs.mkdirSync(path.join(store, release, 'statics'), { recursive: true });
      fs.writeFileSync(path.join(store, release, 'statics/index.html'), 'B');
    }
    git(sourceRoot, 'commit', '-qam', 'paired entry');
    const commit = git(sourceRoot, 'rev-parse', 'HEAD');
    const base = (await loadRelease(id, store)).manifest;
    const manifest = { ...base, id: release, project: { ...base.project, commit },
      ...(gateway && { statics: { stack: 'test', dir: 'frontend', files: 1, bytes: 1 } }), artifacts: base.artifacts.map(a => ({
      ...a, requestOnlyLaunch: { ...a.launch, file: 'dist/requests.js' },
    })) };
    fs.cpSync(path.join(store, id, 'artifacts'), path.join(store, release, 'artifacts'), { recursive: true });
    const raw = JSON.stringify(manifest);
    fs.writeFileSync(path.join(store, release, 'manifest.json'), raw);
    const { declarationsSha256 } = await captureRemoteSource(scope.project, scope.stack, release, sourceRoot, store);
    const input = { ...f.input, sourceRoot, manifestSha256: sha(raw), declarationsSha256,
      ...(gateway && { stageDirectGateway: true as const, stageGatewayLua: true as const }) };
    const db = new DaemonStateStore({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never, path.join(root, release + '.db'));
    const [{ FileNode }, { FilesRpcService }, { runWithAuth }, { meshManagementIdentity }] = await Promise.all([
      import('../../src/files/file-node.js'), import('../../src/files/files.rpc-service.js'), import('../../src/services/auth-context.js'),
      import('../../src/cluster/mesh-link.js'),
    ]);
    const dir = path.join(root, release + '-output'); fs.mkdirSync(dir);
    const from = new FileNode([{ id: 'store', label: 'Source', path: store }], db, path.join(root, release + '-src-cache'));
    const to = new FileNode([{ id: 'store', label: 'Target', path: dir }], db, path.join(root, release + '-dst-cache'));
    const admin = { userId: 'tester', roles: ['admin'], permissions: [], metadata: { sessionId: 'session' } };
    const files = new FilesRpcService(from, async (_, actor, req) => to.invoke(actor, req),
      { validateSession: async () => ({ id: 'tester', role: 'admin' }) } as never, { record: async () => {} }, db);
    try {
      const src = { nodeId: 'local', rootId: 'store', path: release };
      const { version } = await runWithAuth(admin, () => files.stat(src));
      const transfer = await runWithAuth(admin, () => files.copy({ sources: [{ ...src, version }],
        destination: { nodeId, rootId: 'store', path: '' }, archive: { format: 'tar', output: 'directory', name: release } }));
      await vi.waitFor(async () => expect(await runWithAuth(admin, () => files.transfers())).toMatchObject([
        { id: transfer.id, state: 'completed', publication: 'complete' },
      ]), { timeout: 10_000 });
      const managementIdentity = meshManagementIdentity(nodeId, await f.credentials(candidateNode.host, candidateNode.port, nodeId));
      f.service.setReleaseRecipientResolver(() => ({ ...f.recipient(), managementIdentity }));
      const selected = { nodeId, release: id, manifestSha256: manifestSha };
      const placement = { activated: true, selected, receipt: { digest: sha('prior') },
        confirmation: { id, nodeId, manifestSha256: manifestSha, apps: [{ name: 'main', pid: 123, generation: randomUUID() }] } };
      const pair = { app: 'main', directory: 'first', requestDirectory: 'second', treeSha256: sha('installed'),
        requestTreeSha256: sha('request') };
      const prepare = vi.fn().mockResolvedValue([pair]);
      if (!gateway) prepare.mockRejectedValueOnce(Error('installation refused'));
      const { GatewayPublicationRefused } = await import('../../src/infrastructure/gateway-upload.js');
      const archive = sha('web');
      const stage = vi.fn().mockRejectedValueOnce(mode === 'lost-ack' ? Error('no reply') :
        new GatewayPublicationRefused(archive)).mockResolvedValue(archive.slice(0, 16));
      const verify = vi.fn().mockResolvedValue([pair]);
      const inspect = vi.fn().mockResolvedValue({ archive, proof: sha('old selector') });
      Object.assign(f.service, { daemonStateStore: db, placement: () => structuredClone(placement),
        startsInFlight: new Set(), stopsInFlight: new Set(), nodeStackStop: { assertMutable: vi.fn() },
        secrets: { get: vi.fn().mockResolvedValue(sentinel) },
        deployer: { inspectInstalledBundle: async () => ({ ...await f.owner(), managed: {
          applicationAccount: { uid: 1111, gid: 1111, instanceHome: '/home/service' },
        } }), checkRecipientApplicationArchives: vi.fn(), preparePublishedApplications: prepare,
        underLease: async (_target: unknown, _purpose: string, run: () => Promise<unknown>) => run(),
        stageDirectGateway: stage, verifyPublishedApplications: verify, reviewGatewayRefusal: inspect } });
      await expect(f.service.prepareRemoteReleaseSource(scope.project, scope.stack, release, input, transfer.id))
        .rejects.toThrow(/installation refused|Gateway upload refused|no reply/);
      const [failed] = await f.service.listRemoteReleasePreparations(scope);
      const request = { ...scope, release, input, fileTransferId: transfer.id, predecessorAttemptId: failed!.attemptId, commit, review: sha('review') };
      await expect(f.service.retryPublishedApplications(request)).rejects.toThrow(/unique refused/);
      // Reproduce the previous controller's on-disk schema in this private SQLite fixture.
      const [key] = await db.kvKeys('release:prepare-attempt:');
      if (gateway) {
        if (mode === 'unclassified') {
          db.initSync().prepare("UPDATE state_kv SET value=json_set(json_remove(value, '$.gatewayFailure'), '$.protocol', 1, '$.controller', ?) WHERE key=?")
            .run(randomUUID(), key!);
          const other = randomUUID(), competing = key!.replace(request.predecessorAttemptId, other);
          const original = db.kvGetSync<{ view: typeof failed }>(key!)!;
          db.kvSetSync(competing, { ...original, view: { ...original.view, attemptId: other, fileTransferId: randomUUID() } });
          expect((await f.service.listRemoteReleasePreparations(scope)).some(row => row.gatewayReviewable)).toBe(false);
          db.kvDeleteSync(competing);
        }
        const before = db.kvGetSync(key!);
        const { review: _review, ...examine } = request;
        if (mode === 'lost-ack') {
          await expect(f.service.reviewGatewayPreparation(examine)).rejects.toThrow(/unique refused/);
          expect(verify).not.toHaveBeenCalled();
          expect(failed).not.toHaveProperty('gatewayReviewable');
          return;
        }
        const { stageDirectGateway: _direct, ...withoutDirect } = input;
        await expect(f.service.reviewGatewayPreparation({ ...examine, input: withoutDirect }))
          .rejects.toThrow(/exact reviewed/);
        const { gatewayReview } = await f.service.reviewGatewayPreparation(examine);
        expect(inspect.mock.lastCall?.[4]).toEqual(mode === 'unclassified' ?
          { startedAt: failed!.startedAt, finishedAt: failed!.finishedAt } : undefined);
        expect(await db.kvKeys('release:installation-successor:')).toEqual([]);
        expect(stage).toHaveBeenCalledTimes(1);
        const retry = () => f.service.retryPublishedApplications({ ...request, gatewayReview });
        if (mode === 'post-write-drift') {
          stage.mockImplementationOnce(async () => {
            verify.mockResolvedValue([{ ...pair, treeSha256: sha('modified while staging') }]);
            return archive.slice(0, 16);
          });
          await expect(retry()).rejects.toThrow(/changed before acceptance/);
          const rows = await f.service.listRemoteReleasePreparations(scope);
          expect(rows).toHaveLength(2);
          const next = rows.find(row => row.predecessorAttemptId === failed!.attemptId);
          expect(next).toMatchObject({ state: 'refused', gatewayReview, installationReview: request.review });
          expect(next).not.toHaveProperty('preparedDigest');
          expect(rows.some(row => row.gatewayReviewable || row.retryableInstallation)).toBe(false);
          expect(await db.kvKeys('release:installations:')).toEqual([]);
          expect(await db.kvKeys('release:installation-successor:')).toHaveLength(1);
          expect(db.kvGetSync(key!)).toEqual(before);
          await expect(retry()).rejects.toThrow(/unique refused/);
          expect(prepare).toHaveBeenCalledTimes(1);
          expect(stage).toHaveBeenCalledTimes(2);
          return;
        }
        verify.mockResolvedValueOnce([{ ...pair, requestTreeSha256: sha('changed') }]);
        await expect(retry()).rejects.toThrow(/changed/);
        inspect.mockResolvedValueOnce({ archive, proof: sha('moved selector') });
        await expect(retry()).rejects.toThrow(/changed/);
        expect(await db.kvKeys('release:installation-successor:')).toEqual([]);
        expect(stage).toHaveBeenCalledTimes(1);
        const result = await retry();
        expect(result.publication?.fileTransferId).toBe(transfer.id);
        expect(stage.mock.lastCall?.[3]).toBe(archive);
        expect(db.kvGetSync(key!)).toEqual(before);
        expect(await f.service.listRemoteReleasePreparations(scope)).toMatchObject([
          { state: 'prepared', gatewayReview, predecessorAttemptId: request.predecessorAttemptId,
            installationReview: request.review, preparedDigest: result.digest }, { state: 'refused' },
        ]);
        await expect(retry()).rejects.toThrow(/unique refused/);
        expect(stage).toHaveBeenCalledTimes(2);
        expect(prepare).toHaveBeenCalledTimes(1);
        return;
      }
      db.initSync().prepare("UPDATE state_kv SET value=json_set(json_remove(value, '$.protocol'), '$.controller', ?) WHERE key=?")
        .run(randomUUID(), key!);
      const before = db.kvGetSync(key!);
      await expect(f.service.retryPublishedApplications({ ...request, commit: 'f'.repeat(40) })).rejects.toThrow(/legacy installation/);
      await expect(f.service.retryPublishedApplications({ ...request, review: '' })).rejects.toThrow(/reviewed/);
      expect(prepare).toHaveBeenCalledTimes(1);
      const pending = f.service.retryPublishedApplications(request);
      await expect(f.service.retryPublishedApplications(request)).rejects.toThrow(/in progress|unique refused/);
      const receipt = await pending;
      expect(receipt.publication?.fileTransferId).toBe(transfer.id);
      expect(prepare.mock.lastCall?.[3]).toMatchObject([{ requestOnly: { launch: { file: 'dist/requests.js' } } }]);
      await expect(f.service.retryPublishedApplications(request)).rejects.toThrow(/unique refused/);
      await expect(f.service.prepareRemoteReleaseSource(scope.project, scope.stack, release, input, transfer.id)).rejects.toThrow(/already issued/);
      expect(db.kvGetSync(key!)).toEqual(before);
      expect(await f.service.listRemoteReleasePreparations(scope)).toMatchObject([
        { state: 'prepared', predecessorAttemptId: request.predecessorAttemptId, installationReview: request.review }, failed,
      ]);
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(f.service.activeReleasePreparationCount).toBe(0);
    } finally { await files.dispose(); await from.dispose(); await to.dispose(); await db.dispose(); }
  });

  it('binds a completed Files publication and commits the prepared digest together with its grant', async () => {
    const f = fixture(), scope = { project: 'sample', stack: 'test' };
    const db = new DaemonStateStore({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never, path.join(root, 'attempt-files.db'));
    Object.assign(f.service, { daemonStateStore: db });
    const [{ FileNode }, { FilesRpcService }, { runWithAuth }] = await Promise.all([
      import('../../src/files/file-node.js'), import('../../src/files/files.rpc-service.js'), import('../../src/services/auth-context.js'),
    ]);
    const output = path.join(root, 'file-publication'); fs.mkdirSync(output);
    const from = new FileNode([{ id: 'store', label: 'Producer', path: store }], db, path.join(root, 'file-source-cache'));
    const to = new FileNode([{ id: 'store', label: 'Receiver', path: output }], db, path.join(root, 'file-target-cache'));
    const admin = { userId: 'tester', roles: ['admin'], permissions: [], metadata: { sessionId: 'session' } };
    const files = new FilesRpcService(from, async (node, actor, request) => {
      expect(node).toBe(nodeId); return to.invoke(actor, request);
    }, { validateSession: async () => ({ id: 'tester', role: 'admin' }) } as never, { record: async () => {} }, db);
    try {
      const sourceFile = { nodeId: 'local', rootId: 'store', path: id };
      const { version } = await runWithAuth(admin, () => files.stat(sourceFile));
      const transfer = await runWithAuth(admin, () => files.copy({ sources: [{ ...sourceFile, version }],
        destination: { nodeId, rootId: 'store', path: '' }, archive: { format: 'tar', output: 'directory', name: id } }));
      await vi.waitFor(async () => {
        const [row] = await runWithAuth(admin, () => files.transfers());
        expect(row).toMatchObject({ id: transfer.id, state: 'completed', publication: 'complete' });
      }, { timeout: 10_000 });
      expect(sha(fs.readFileSync(path.join(output, id, 'manifest.json')))).toBe(manifestSha);
      const observed = await f.owner();
      const managed = { ...observed, managed: { applicationAccount: { uid: 1111, gid: 1111, instanceHome: '/home/service' } } };
      const members = [{ app: 'main', directory: 'isolated-installation', treeSha256: sha('installed') }];
      const prepare = vi.fn().mockResolvedValue(members);
      const checkRecipient = vi.fn();
      Object.assign(f.service, {
        secrets: { get: vi.fn().mockResolvedValue(sentinel) },
        deployer: { inspectInstalledBundle: async () => managed, checkRecipientApplicationArchives: checkRecipient,
          preparePublishedApplications: prepare },
      });
      const { meshManagementIdentity } = await import('../../src/cluster/mesh-link.js');
      const managementIdentity = meshManagementIdentity(nodeId, await f.credentials(candidateNode.host, candidateNode.port, nodeId));
      f.service.setReleaseRecipientResolver(() => ({ ...f.recipient(), managementIdentity }));
      db.initSync().exec("CREATE TRIGGER reject_grant BEFORE INSERT ON state_kv WHEN NEW.key LIKE 'release:remote-source:%' BEGIN SELECT RAISE(ABORT, 'synthetic grant failure'); END;");
      await expect(f.service.prepareRemoteReleaseSource(scope.project, scope.stack, id, f.input, transfer.id)).rejects.toThrow(/synthetic grant failure/);
      expect(await db.kvKeys('release:remote-source:')).toEqual([]);
      expect(await db.kvKeys('release:prepared-applications:')).toEqual([]);
      const [refusal] = await f.service.listRemoteReleasePreparations(scope);
      expect(refusal).toMatchObject({ state: 'refused', fileTransferId: transfer.id, manifestSha256: manifestSha });
      expect(refusal).not.toHaveProperty('preparedDigest');
      db.initSync().exec('DROP TRIGGER reject_grant');
      prepare.mockRejectedValueOnce(Error('installation refused'));
      await expect(f.service.prepareRemoteReleaseSource(scope.project, scope.stack, id, f.input, transfer.id)).rejects.toThrow(/installation refused/);
      expect(await db.kvKeys('release:remote-source:')).toEqual([]);
      const [failed] = await f.service.listRemoteReleasePreparations(scope);
      expect(failed).toMatchObject({ state: 'refused', fileTransferId: transfer.id });
      expect(failed).not.toHaveProperty('preparedDigest');
      const receipt = await f.service.prepareRemoteReleaseSource(scope.project, scope.stack, id, f.input, transfer.id);
      const [prepared, retainedFailure, retained] = await f.service.listRemoteReleasePreparations(scope);
      expect(retainedFailure).toEqual(failed);
      expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ host: candidateNode.host, expectedHostFingerprint: stableFingerprint }),
        managed, { ...scope, operationId: prepared!.attemptId, releaseId: id, manifestSha256: manifestSha },
        [{ artifact: expect.objectContaining({ app: 'main', release: expect.objectContaining({ releaseId: id }) }), nodeOptions: '' }],
        expect.any(Function));
      expect(JSON.stringify(prepare.mock.calls)).not.toContain(sentinel);
      expect(checkRecipient).toHaveBeenCalledBefore(prepare);
      await f.service.checkRemoteReleaseSource(scope.project, scope.stack, id, receipt.digest);
      expect(prepare).toHaveBeenCalledTimes(3);
      expect(db.kvGetSync('release:prepared-applications:' + receipt.digest)).toStrictEqual({
        accountDigest: sha(JSON.stringify(managed.managed.applicationAccount)), members,
      });
      expect(JSON.stringify(receipt)).not.toContain(members[0]!.directory);
      expect(prepared).toMatchObject({ state: 'prepared', fileTransferId: transfer.id, preparedDigest: receipt.digest });
      expect(receipt.publication).toEqual({ attemptId: prepared!.attemptId, fileTransferId: transfer.id });
      expect(retained).toEqual(refusal);
      // A publication option is not part of the source identity. This
      // release has no configured static gateway and needs no new command.
      const staged = { ...f.input, stageDirectGateway: true as const };
      await expect(f.service.prepareRemoteReleaseSource(scope.project, scope.stack, id, staged)).rejects.toThrow(/Files publication/);
      await expect(f.service.prepareRemoteReleaseSource(scope.project, scope.stack, id, staged, transfer.id))
        .resolves.toMatchObject({ digest: receipt.digest });
      await expect(f.service.checkRemoteReleaseSource(scope.project, scope.stack, id, receipt.digest))
        .resolves.toMatchObject({ digest: receipt.digest });
      expect(await db.kvKeys('release:prepared-gateway:')).toEqual([]);
    } finally { await files.dispose(); await from.dispose(); await to.dispose(); await db.dispose(); }
  });

  it('uses the candidate archive for the preserve dry run and retains the missing host evidence refusal', async () => {
    const f = fixture();
    const receipt = await f.service.prepareRemoteReleaseSource('sample', 'test', id, f.input);
    const report = await f.service.reviewPreparedStackStart('sample', 'test', id, receipt.digest);
    expect(report.selection).toEqual({ release: id, preparedSource: receipt.digest, nodeId });
    expect(report.digest).toBeNull();
    expect(report.targets).toEqual([{ node: 'preflight', reason: 'A host resource has no verifiable native preservation identity' }]);
    await expect(f.service.reviewPreparedHostBindings('sample', 'test', id, receipt.digest, 'incumbent')).rejects.toThrow(/different prepared recipient/);
  });

  it('makes a replacement infrastructure observation only on the enrolled management connection', async () => {
    const f = fixture();
    const result = { protocol: 1, mode: 'preserve', digest: 'a'.repeat(64), containers: [], checks: [] };
    const invoke = vi.fn(async () => result), pinnedService = vi.fn(() => invoke);
    const connector = { pinnedService, addSlave: vi.fn(), invokeOnSlave: vi.fn() };
    f.service.setSlaveConnector(connector as never);
    const review = Reflect.get(f.service, 'reviewNodeInfrastructure').bind(f.service);
    await expect(review(candidateNode, {}, {}, { project: 'sample', stack: 'test' }, source, undefined, 'fixture-management')).resolves.toEqual(result);
    expect(pinnedService).toHaveBeenCalledWith(candidateNode.host, candidateNode.port, nodeId, 'fixture-management', 'OmnitronInfra');
    expect(invoke).toHaveBeenCalledWith('reviewStack', expect.objectContaining({ infrastructure: 'preserve' }));
    pinnedService.mockImplementationOnce(() => { throw Error('enrollment changed'); });
    await expect(review(candidateNode, {}, {}, { project: 'sample', stack: 'test' }, source, undefined, 'fixture-management')).rejects.toThrow(/enrollment/);
    expect(connector.addSlave).not.toHaveBeenCalled();
    expect(connector.invokeOnSlave).not.toHaveBeenCalled();
  });

  it('sends the first reconcile through provisionStack on the enrolled recipient', async () => {
    const f = fixture();
    const apply = vi.fn(async () => ({ ready: true, running: ['sample-test-db'] }));
    const mesh = { pinnedService: vi.fn(() => apply), addSlave: vi.fn(), invokeOnSlave: vi.fn() };
    const provision = Reflect.get(f.service, 'provisionNodeInfrastructure').bind(f.service);
    const owner = { project: 'sample', stack: 'test' };
    const placement = { placementDigest: 'b'.repeat(64), stopOperationId: 'confirmed-node-stop' };
    const authority = { mode: 'reconcile', managementIdentity: 'fixture-management', placement };
    await expect(provision(mesh, candidateNode, {}, {}, owner, source, undefined, authority)).resolves.toMatchObject({ ready: true });
    expect(mesh.pinnedService).toHaveBeenCalledWith(candidateNode.host, candidateNode.port, nodeId, authority.managementIdentity, 'OmnitronInfra');
    expect(apply).toHaveBeenCalledWith('provisionStack', expect.objectContaining({ ...owner, infrastructure: 'reconcile', placement }));
    expect(mesh.addSlave).not.toHaveBeenCalled();
    expect(mesh.invokeOnSlave).not.toHaveBeenCalled();
  });

  describe('first native health probes on a release recipient', () => {
    const scope = { project: 'sample', stack: 'test' };
    const waiting = { name: 'search', status: 'running', error: 'container health probe is starting' };
    const pending = { ready: false, failed: [waiting], missing: [] };
    const container = { ...scope, name: 'search', containerId: 'f'.repeat(64), status: 'running', health: 'healthy' };
    const full = { ready: true, detail: 'all services ready' };
    function reconcile(responses: unknown[], confirmLease = vi.fn(async () => {})) {
      const apply = vi.fn(async (_method: string, _request: unknown) => responses.shift());
      const progress = vi.fn();
      const service = fixture().service;
      const provision = Reflect.get(service, 'provisionNodeInfrastructure').bind(service);
      const result = provision({ pinnedService: () => apply }, candidateNode, {}, {}, scope, source, undefined,
        { mode: 'reconcile', managementIdentity: 'fixture-management', progress, confirmLease });
      return { result, apply, progress, confirmLease };
    }
    const queued = { ...pending, failed: [], pendingHostUnits: ['index.service'] };
    const activating = { unit: 'index.service', state: 'pending' };
    const active = { ...activating, state: 'active' };
    it('waits on the same peer for a queued systemd start, with no second start on confirmation', async () => {
      vi.useFakeTimers();
      try {
        const { result, apply, progress, confirmLease } = reconcile([queued, [activating], [active], full]);
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
        expect(confirmLease).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2000);
        await expect(result).resolves.toEqual(full);
        expect(apply.mock.calls.map(([method]) => method)).toEqual(['provisionStack', 'observeHostStartup', 'observeHostStartup', 'provisionStack']);
        expect(apply).toHaveBeenLastCalledWith('provisionStack', expect.objectContaining({ confirmHostServices: true }));
        expect(confirmLease).toHaveBeenCalledOnce();
        expect(progress).toHaveBeenCalledWith(expect.stringContaining(activating.unit));
      } finally { vi.useRealTimers(); }
    });
    it('requires both the cold container and the host job before confirming placement', async () => {
      const { result, apply } = reconcile([{ ...queued, failed: [waiting] }, [container], [active], full]);
      await expect(result).resolves.toEqual(full);
      expect(apply.mock.calls.map(([method]) => method)).toEqual(['provisionStack', 'listContainers', 'observeHostStartup', 'provisionStack']);
    });
    it.each([[], [{ ...active, unit: 'unrelated' }], [{ ...active, state: 'failed' }], [active, active]].map(rows => ({ rows })))(
      'rejects an incomplete, failed or mismatched host observation %# before repeating provision', async ({ rows }) => {
        const { result, apply } = reconcile([queued, rows]);
        await expect(result).resolves.toMatchObject({ ready: false });
        expect(apply).toHaveBeenCalledTimes(2);
      });
    it('keeps the host deadline finite across repeated pending observations', async () => {
      vi.useFakeTimers();
      try {
        const { result, apply } = reconcile([queued, ...Array.from({ length: 301 }, () => [activating])]);
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(600_000);
        await expect(result).resolves.toMatchObject({ ready: false, detail: expect.stringContaining('deadline expired') });
        expect(apply.mock.calls.filter(([method]) => method === 'provisionStack')).toHaveLength(1);
      } finally { vi.useRealTimers(); }
    });
    it('checks the same IDs until healthy, then requires a fresh complete recipient verdict', async () => {
      vi.useFakeTimers();
      try {
        const { result, apply } = reconcile([pending, [{ ...container, health: 'starting' }], [container], full]);
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(2000);
        await expect(result).resolves.toEqual(full);
        expect(apply.mock.calls.map(([method]) => method)).toEqual(['provisionStack', 'listContainers', 'listContainers', 'provisionStack']);
      } finally { vi.useRealTimers(); }
    });
    it.each([
      ['missing', { ...pending, missing: ['db'] }], ['host failed', { ...pending, failed: [waiting, { name: 'db', status: 'failed' }] }],
      ['unhealthy', { ...pending, failed: [{ ...waiting, error: 'container health probe is unhealthy' }] }],
    ])('preserves the initial %s refusal', async (_name, report) => {
      const { result, apply } = reconcile([report]);
      await expect(result).resolves.toMatchObject({ ready: false });
      expect(apply).toHaveBeenCalledTimes(1);
    });
    it.each([[], [{ ...container, stack: 'other' }], [{ ...container, health: 'unhealthy' }], [container, container]].map(observed => ({ observed })))(
      'rejects an incomplete or conflicting observation %#', async ({ observed }) => {
        const { result, apply } = reconcile([pending, observed]);
        await expect(result).resolves.toMatchObject({ ready: false });
        expect(apply).toHaveBeenCalledTimes(2);
      });
    it('refuses to continue after the same name acquires another container ID', async () => {
      vi.useFakeTimers();
      try {
        const { result, apply } = reconcile([pending, [{ ...container, health: 'starting' }], [{ ...container, containerId: 'a'.repeat(64) }]]);
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(2000);
        await expect(result).resolves.toMatchObject({ ready: false });
        expect(apply).toHaveBeenCalledTimes(3);
      } finally { vi.useRealTimers(); }
    });
    it('refuses a replacement between provisioning and the very first health observation', async () => {
      const report = { ...pending, failed: [{ ...waiting, containerId: 'b'.repeat(64) }] };
      const { result, apply } = reconcile([report, [container], full]);
      await expect(result).resolves.toMatchObject({ ready: false });
      expect(apply.mock.calls.map(([method]) => method)).toEqual(['provisionStack', 'listContainers']);
    });
    const startedAt = '2026-03-01T10:11:12.000Z';
    const justCreated = { ...waiting, containerId: container.containerId, createdContainerStartedAt: startedAt };
    const unhealthy = { ...container, startedAt, health: 'unhealthy' };
    it('never promotes an unverified initial report to a new generation during polling', async () => {
      vi.useFakeTimers();
      try {
        const { result, apply } = reconcile([pending, [{ ...unhealthy, health: 'starting' }], [unhealthy], [{ ...container, startedAt }], full]);
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(2000);
        await expect(result).resolves.toMatchObject({ ready: false });
        expect(apply).toHaveBeenCalledTimes(3);
      } finally { vi.useRealTimers(); }
    });
    it('enforces each service deadline and rejects regression of an already ready service', async () => {
      vi.useFakeTimers();
      try {
        const fast = { ...justCreated, startupRemainingMs: 3000 };
        const slow = { ...justCreated, name: 'cache', containerId: 'c'.repeat(64), startupRemainingMs: 1_800_000 };
        const report = { ...pending, failed: [slow, fast] };
        const cache = { ...unhealthy, name: slow.name, containerId: slow.containerId };
        for (const initial of [unhealthy, { ...container, startedAt }]) {
          const { result, apply } = reconcile([report, [cache, initial], [cache, unhealthy], full]);
          await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
          await vi.advanceTimersByTimeAsync(3000);
          await expect(result).resolves.toMatchObject({ ready: false });
          expect(apply).toHaveBeenCalledTimes(3);
        }
      } finally { vi.useRealTimers(); }
    });
    it('observes a 20 minute recovery on the same ID and waits for the full receiver verdict', async () => {
      vi.useFakeTimers();
      try {
        const report = { ...pending, failed: [{ ...justCreated, startupRemainingMs: 1_500_000 }] };
        const { result, apply, progress, confirmLease } = reconcile([report, ...Array.from({ length: 602 }, () => [unhealthy]), [{ ...container, startedAt }], full]);
        await vi.advanceTimersByTimeAsync(1_300_000);
        await expect(result).resolves.toMatchObject({ ready: true });
        expect(apply.mock.calls.filter(([method]) => method === 'provisionStack')).toHaveLength(2);
        expect(progress).toHaveBeenCalledWith(expect.stringContaining('search (unhealthy)'));
        expect(progress.mock.calls.length).toBeLessThan(90);
        expect(confirmLease).toHaveBeenCalledOnce();
      } finally { vi.useRealTimers(); }
    });
    it('does not reapply a declaration after losing the lease during warmup', async () => {
      const confirmLease = vi.fn(async () => {}).mockRejectedValueOnce(Error('lease lost'));
      const { result, apply } = reconcile([pending, [container], full], confirmLease);
      await expect(result).resolves.toMatchObject({ ready: false, detail: expect.stringContaining('lease lost') });
      expect(apply.mock.calls.map(([method]) => method)).toEqual(['provisionStack', 'listContainers']);
    });
    it.each([0, -1, 0.1, NaN, 86_400_001])('rejects unusable native startup deadlines (%s)', async startupRemainingMs => {
      const { result, apply } = reconcile([{ ...pending, failed: [{ ...justCreated, startupRemainingMs }] }, [{ ...container, startedAt }], full]);
      await expect(result).resolves.toMatchObject({ ready: false });
      expect(apply).toHaveBeenCalledTimes(1);
    });
    it.each(['starting', 'unhealthy'])('waits for the first successful probe of a newly created %s generation', async initial => {
      vi.useFakeTimers();
      try {
        const report = { ...pending, failed: [{ ...justCreated, error: 'container health probe is ' + initial }] };
        const { result, apply } = reconcile([report, [unhealthy], [{ ...container, startedAt }], full]);
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(2000);
        await expect(result).resolves.toEqual(full);
        expect(apply.mock.calls.map(([method]) => method)).toEqual(['provisionStack', 'listContainers', 'listContainers', 'provisionStack']);
      } finally { vi.useRealTimers(); }
    });
    it('refuses a restarted process even when its container ID matches and it is now healthy', async () => {
      const { result, apply } = reconcile([{ ...pending, failed: [justCreated] }, [{ ...container, startedAt: '2026-03-01T10:12:13.000Z' }]]);
      await expect(result).resolves.toMatchObject({ ready: false });
      expect(apply).toHaveBeenCalledTimes(2);
    });
    it('keeps applications stopped when the same new container remains unhealthy throughout the observation', async () => {
      vi.useFakeTimers();
      try {
        const { result, apply } = reconcile([{ ...pending, failed: [justCreated] }, ...Array.from({ length: 61 }, () => [unhealthy])]);
        await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(120_000);
        await expect(result).resolves.toMatchObject({ ready: false });
        expect(apply.mock.calls.filter(([method]) => method === 'provisionStack')).toHaveLength(1);
      } finally { vi.useRealTimers(); }
    });
    it('keeps a subsequent host or setup failure', async () => {
      const { result } = reconcile([pending, [container], { ready: false, detail: 'host service failed', failed: [], missing: [] }]);
      await expect(result).resolves.toEqual({ ready: false, detail: 'host service failed' });
    });
  });

  it('rejects release topology derived from a secret even when the project returns only its hash', async () => {
    const derived = path.join(root, 'derived'), scope = path.join(root, 'derived-store');
    git(root, 'clone', '-q', '--no-local', source, derived);
    const config = path.join(derived, 'omnitron.config.mjs');
    fs.writeFileSync(config, "import {createHash} from 'node:crypto'; export default { apps:[{name:'main',bootstrap:'apps/main/src/bootstrap.mjs',env:{DERIVED:createHash('sha256').update(process.env.APP_BINDING).digest('hex')}}] };");
    git(derived, 'add', 'omnitron.config.mjs'); git(derived, 'commit', '-qm', 'derived topology');
    fs.cpSync(path.join(store, id), path.join(scope, id), { recursive: true });
    const file = path.join(scope, id, 'manifest.json'), manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.project.commit = git(derived, 'rev-parse', 'HEAD'); fs.writeFileSync(file, JSON.stringify(manifest));
    await expect(captureRemoteSource('sample', 'test', id, derived, scope)).rejects.toThrow(/depend on runtime bindings/);
    expect(fs.existsSync(path.join(scope, '.remote-sources'))).toBe(false);
  });

  async function publishGatewayRelease(db: DaemonStateStore, directory: string, release: string, manifest: string) {
    const [{ FileNode }, { FilesRpcService }, { runWithAuth }] = await Promise.all([
      import('../../src/files/file-node.js'), import('../../src/files/files.rpc-service.js'), import('../../src/services/auth-context.js'),
    ]);
    const output = directory + '-publication';
    fs.mkdirSync(output);
    const from = new FileNode([{ id: 'store', label: 'Producer', path: directory }], db, directory + '-source-cache');
    const to = new FileNode([{ id: 'store', label: 'Receiver', path: output }], db, directory + '-target-cache');
    const admin = { userId: 'tester', roles: ['admin'], permissions: [], metadata: { sessionId: 'session' } };
    const files = new FilesRpcService(from, async (node, actor, request) => {
      expect(node).toBe(nodeId); return to.invoke(actor, request);
    }, { validateSession: async () => ({ id: 'tester', role: 'admin' }) } as never, { record: async () => {} }, db);
    try {
      const sourceFile = { nodeId: 'local', rootId: 'store', path: release };
      const { version } = await runWithAuth(admin, () => files.stat(sourceFile));
      const transfer = await runWithAuth(admin, () => files.copy({ sources: [{ ...sourceFile, version }],
        destination: { nodeId, rootId: 'store', path: '' }, archive: { format: 'tar', output: 'directory', name: release } }));
      await vi.waitFor(async () => {
        const [row] = await runWithAuth(admin, () => files.transfers());
        expect(row).toMatchObject({ id: transfer.id, state: 'completed', publication: 'complete' });
      }, { timeout: 10_000 });
      expect(sha(fs.readFileSync(path.join(output, release, 'manifest.json')))).toBe(manifest);
      return transfer.id;
    } finally { await files.dispose(); await from.dispose(); await to.dispose(); }
  }

  async function exercisePlacement(registrationMode: string) {
    const f = fixture();
    const service = f.service;
    const holdCandidate = (held: boolean) => service.setPlacementFleet({
      listDrainingEndpoints: async () => held ? [{ address: candidateNode.host, port: candidateNode.port }] : [],
    });
    const handoff = registrationMode === 'seamless';
    const qualified = registrationMode === 'qualified' || registrationMode === 'cold-refusal';
    const gatewayRoundTrip = registrationMode === 'retained-gateway-roundtrip';
    const gatewayLua = registrationMode === 'retained-gateway' || gatewayRoundTrip;
    const directGateway = registrationMode === 'retained-installation' || gatewayLua;
    let managementIdentity = f.recipient().managementIdentity;
    const partial = registrationMode === 'retained-partial';
    const restart = registrationMode === 'retained-restart';
    const retainedDeployment = registrationMode === 'retained' || restart || partial || directGateway || handoff;
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const store = new DaemonStateStore(log as never, path.join(root, 'placement-' + registrationMode + '.db'));
    Object.assign(service, { daemonStateStore: store });
    delete (service as unknown as { resolveStacks?: unknown }).resolveStacks;
    const serving = {
      host: oldNode.host,
      port: 9700,
      fingerprint: 'SHA256:' + 'B'.repeat(43),
      pin: 'c'.repeat(64),
      managementIdentity: 'serving-pinned-management',
      registeredAt: '2026-01-01T00:00:00Z', sshPort: 22,
    };
    service.setReleaseRecipientResolver((key) => (key === oldNode.nodeId ? serving : f.recipient()));
    const incumbent = { ...oldNode };
    delete (incumbent as { nodeId?: string }).nodeId;
    // A pre-pinned mutating registry was not required when this old incumbent was first deployed.
    const registeredSource = path.join(root, 'legacy-serving-' + registrationMode);
    git(root, 'clone', '-q', '--no-local', original, registeredSource);
    fs.writeFileSync(path.join(registeredSource, 'omnitron.stacks.json'), JSON.stringify(stacks(incumbent as typeof oldNode)));
    if (registrationMode === 'legacy') {
      const bootstrap = path.join(registeredSource, 'apps/main/src/bootstrap.mjs');
      fs.writeFileSync(bootstrap, "export default {name:'main',version:'1',processes:[{name:'api'}]};");
      git(registeredSource, 'add', 'apps/main/src/bootstrap.mjs');
      const metadata = new BootstrapMetadataStore(store);
      metadata.save((await readBootstrapMetadata(bootstrap)).metadata);
      Object.assign(service, { bootstrapMetadata: metadata, bootstrapTopology: new Map() });
    }
    git(registeredSource, 'add', 'omnitron.stacks.json');
    git(registeredSource, 'commit', '-qm', 'legacy recipient');
    f.registration.path = registeredSource;
    const inv = {
      protocol: 1,
      project: 'sample',
      stack: 'test',
      applications: true,
      definition: 'b'.repeat(64),
      containers: [] as Array<{ id: string; name: string }>,
      execution: {
        project: 'sample',
        stack: 'deployed',
        phase: 'stopped',
        revision: 9,
        apps: [{ name: 'sample/deployed/main', generation: 'generation-A' }],
      },
    };
    let launched: { id: string; manifestSha256: string; artifactSha256: string } | undefined;
    let observedPid = 102;
    let unhealthyRelease: string | null = null;
    let loseLaunchReply = false;
    let failInstallation = false;
    let failFrontend = false;
    let retained: StoppedReleaseEvidence | undefined;
    let receiverMode: 'reconcile' | 'preserve' = 'reconcile';
    let cold = false;
    let nativeReview = 'd'.repeat(64);
    let overlap: { owner: string; inventory: string } | undefined;
    let route = '4'.repeat(64);
    const handoffReceipts = new Map<string, object>();
    let attempts = 0;
    const expiresAt = Date.now() + 120_000;
    const builds = path.join(root, 'gateway-builds-' + registrationMode), link = 'current-sample-test', a = '1'.repeat(16), b = '2'.repeat(16);
    const modulePath = 'lua/rule.lua', configDir = 'infra/nginx';
    const moduleChanges: GatewayModuleRequest[] = [];
    const receiver = path.join(root, registrationMode + '-receiver');
    const gatewayScope = { project: 'sample', stack: 'test' };
    const member = { id: '8'.repeat(64), fingerprint: 'a'.repeat(64) };
    const mounted = nodeConfigRoot(receiver, gatewayScope.project, gatewayScope.stack, 'gateway');
    const mountedModule = path.join(mounted, modulePath);
    const directDigest = (build: string) => (build === a ? 'd' : 'e').repeat(64);
    const read = vi.fn(async (method: string, body?: { operationId: string; stoppedReleaseFor?: string; keepInfrastructure?: boolean;
      staticDigests?: { gateway?: string }; previewGatewayTree?: string; previewGatewayLua?: ConfigFile[];
      configFiles?: { gateway?: ConfigFile[] } }) => {
      if ((handoff || qualified) && method === 'getHealth') {
        const unhealthy = inv.execution.stack === 'deployed-b' || launched?.id === unhealthyRelease;
        return { apps: Object.fromEntries(inv.execution.apps.map(app =>
          [app.name, { generation: app.generation, status: unhealthy ? 'unhealthy' : 'healthy', checks: [] }])) };
      }
      if (handoff && method === 'inspectNodeHandoff') {
        if (!overlap) throw Object.assign(Error('Unknown operation'), { code: 'PEER_METHOD_NOT_FOUND' });
        return { protocol: 1, project: 'sample', stack: 'test', definition: inv.definition, membership: '6'.repeat(64),
          owner: overlap.owner, inventory: overlap.inventory, route, runtime: inv.execution.stack,
          revision: inv.execution.revision, manifestSha256: launched?.manifestSha256 };
      }
      if (handoff && method === 'reviewNodeHandoff') {
        const pair = body as unknown as HandoffRequest;
        const back = inv.execution.stack === 'deployed-b';
        return { request: topologyRevision(['omnitron/installed-handoff/request/v1', pair]),
          operationId: back ? 'aaabbbcc-2222-4555-8999-000000000001' : 'aaabbbcc-2222-4555-8999-000000000000',
          digest: (back ? '8' : '2').repeat(64),
          previousRoute: (back ? '5' : '3').repeat(64), nextRoute: (back ? '3' : '5').repeat(64), expiresAt };
      }
      if (handoff && method === 'executeNodeHandoff') {
        const { request: pair, ticket } = body as unknown as HandoffExecution;
        if (handoffReceipts.has(ticket.operationId)) return handoffReceipts.get(ticket.operationId);
        attempts++;
        const back = inv.execution.stack === 'deployed-b';
        const destination = back ? 'deployed' : 'deployed-b';
        inv.execution = { ...inv.execution, stack: destination, revision: back ? 12 : 1,
          apps: [{ name: 'sample/' + destination + '/main', generation: back ? 'returned-launch' : 'second-launch' }] };
        route = (back ? 'a' : '9').repeat(64);
        observedPid++;
        launched = { ...launched!, id: pair.target.release, manifestSha256: pair.target.manifestSha256 };
        handoffReceipts.set(ticket.operationId, { operationId: ticket.operationId, from: pair.route, to: route,
          plan: inv.execution, digest: ticket.digest });
        throw Error('Lost the handoff reply');
      }
      if (gatewayLua && method === 'selectGatewayModule') {
        const change = body as unknown as GatewayModuleRequest;
        moduleChanges.push(change);
        const result = gatewayRoundTrip ? await selectGatewayModule(change, async () => {
          expect(inv.execution.phase).toBe('stopped');
          expect(change.stop).toBe('reviewed-stop-' + (inv.execution.revision - 1));
        }) : { operation: change.operation, phase: 'refused' };
        if (moduleChanges.length === 1) throw Error('Lost gateway selection reply');
        return result;
      }
      const projected = directDigest(nativeReview === directDigest(a) ? b : a);
      let gatewayPair;
      if (body?.previewGatewayLua) {
        const old = body.previewGatewayLua, next = body.configFiles!.gateway!;
        const delta = gatewayRoundTrip
          ? await previewGatewayModule(gatewayScope, resolveGateway({ port: 8080, configDir: '.' },
            { host: 'cache', port: 6379, db: 0 }, mounted), member, old, next)
          : { ...gatewayDelta(old, next), generation: sha('initial workers') };
        gatewayPair = { file: delta.file, from: delta.from, to: delta.to, container: member.id, native: member.fingerprint,
          generation: delta.generation, previousInfrastructure: nativeReview, infrastructure: projected };
      }
      if (method === 'reviewStack') return { protocol: 1, mode: 'preserve', scope: { project: 'sample', stack: 'test' },
        digest: nativeReview, checks: [], containers: inv.containers.map(c => ({ ...c, fingerprint: 'a'.repeat(64) })),
        ...(gatewayPair && { gatewayLua: gatewayPair }),
        ...(body?.previewGatewayTree && { gatewayPreview: { sourceTree: body.staticDigests?.gateway, targetTree: body.previewGatewayTree,
          previousInfrastructure: nativeReview, infrastructure: projected } }) };
      if (method === 'status') {
        const generation = inv.execution.apps[0]!.generation;
        return { apps: launched && inv.execution.phase === 'running' ? [{
          name: inv.execution.apps[0]!.name, pid: observedPid, status: 'online', generation, instances: 1, cpu: 0, memory: 0, restarts: 0, uptime: 5000,
          release: { state: 'confirmed', basis: 'verified-launch', releaseId: launched.id, manifestSha256: launched.manifestSha256,
            artifactSha256: launched.artifactSha256, launchId: generation, observedAt: new Date().toISOString() },
        }] : [] };
      }
      if (method === 'getState') return { services: {} };
      if (method === 'inspectNodeStartPolicy') return { protocol: 1, mode: receiverMode,
        origin: { project: 'sample', stack: 'test' }, runtime: { project: 'sample', stack: 'deployed' },
        ...(receiverMode === 'preserve' && { saved: retainedDeployment && inv.execution.phase === 'running' ? '6'.repeat(64) : null,
          current: retainedDeployment && inv.execution.phase === 'running' ? '6'.repeat(64) : null, refreshDeclarations: false }) };
      const hold = body?.keepInfrastructure ? { keepInfrastructure: true } : {};
      if (method === 'inspectNodeStackStop') return { ...structuredClone(inv), ...hold,
        ...(cold && { execution: { ...inv.execution, apps: [] } }),
        ...(body?.stoppedReleaseFor && retained && { stoppedRelease: retained }) };
      if (method === 'prepareNodeStackStop') return { ...structuredClone(inv),
        ...hold, operationId: qualified || directGateway || partial || restart || ['deployment', 'retained'].includes(registrationMode) ? 'reviewed-stop-' + inv.execution.revision : 'replacement-stop' };
      if (method === 'executeNodeStackStop') {
        if (body?.keepInfrastructure) receiverMode = 'preserve';
        inv.execution.revision++;
        inv.execution.phase = 'stopped';
        return {
          protocol: 1,
          project: 'sample',
          stack: 'test',
          operationId: body!.operationId,
          outcome: 'stopped',
          observedAt: '2026-01-01T00:03:00Z',
          applications: {
            project: 'sample',
            stack: 'deployed',
            operationId: body!.operationId,
            revision: inv.execution.revision,
            stopped: ['sample/deployed/main'],
          },
          removedContainers: [],
          ...hold, ...(body?.keepInfrastructure && { keptContainers: inv.containers.map(c => c.id) }),
        };
      }
      return {};
    });
    const pinnedService = vi.fn(() => read),
      invokeOnSlave = vi.fn();
    const base = { apps: [{ name: 'main', bootstrap: 'apps/main/src/bootstrap.mjs' }] };
    const nativeResolve = Reflect.get(ProjectService.prototype, 'resolveStacks').bind(service);
    const launches: Array<{ root?: string; host: string; commit: string; config: unknown; provisioning?: PlacementProvisionIntent | undefined }> = [];
    const enable = vi.fn(),
      audit = vi.fn();
    Object.assign(service, {
      stackStates: new Map(),
      startsInFlight: new Map(),
      stopsInFlight: new Map(),
      readColdBatch: async () => null,
      configRegistry: new Map([['sample', { config: base }]]),
      getLoadedConfig: () => base,
      loadProjectConfig: async () => base,
      orchestrator: { list: () => [], getHandle: () => undefined },
      infraManager: { getInstance: () => undefined },
      updateEnabledStacks: enable,
      assertStackMutable: vi.fn(),
      nodeStackStop: { assertMutable: vi.fn() },
      emit: vi.fn(),
      audit: { record: audit },
      logger: { ...Reflect.get(service, 'logger'), debug: vi.fn() },
      startRemoteStack: async (
        _p: string,
        _s: string,
        cfg: { nodes: Array<{ host: string }> },
        ecosystem: unknown,
        release: { placement: { root: string; recheck(): Promise<void>; provisioning?: PlacementProvisionIntent }; manifestSha256: string;
          manifest: { id: string; project: { commit: string }; artifacts: { sha256: string }[] } },
      ) => {
        await release.placement.recheck();
        if (retainedDeployment && receiverMode === 'preserve') expect(inv.execution.phase).toBe('stopped');
        if (failFrontend) throw new FrontendNotDeliveredError(candidateNode.host, 'EACCES');
        if (failInstallation) throw new InstallationIncomplete('Artifact installation incomplete');
        if (qualified || retainedDeployment || ['deployment', 'migration', 'legacy', 'unacknowledged'].includes(registrationMode)) {
          inv.execution.phase = 'running';
          inv.execution.revision++;
          inv.execution.apps[0]!.generation = 'launch-' + inv.execution.revision;
          launched = { id: release.manifest.id, manifestSha256: release.manifestSha256, artifactSha256: release.manifest.artifacts[0]!.sha256 };
        }
        launches.push({
          root: release.placement.root,
          provisioning: release.placement.provisioning,
          host: cfg.nodes[0]!.host,
          commit: release.manifest.project.commit,
          config: ecosystem,
        });
        if (loseLaunchReply) {
          loseLaunchReply = false;
          throw Error('Recipient launched, transport lost the reply');
        }
        return { nodes: 1, reached: 1, skipped: [] };
      },
    });
    service.setSlaveConnector({ pinnedService, invokeOnSlave, getConnections: () => [] } as never);
    const saved = (node: typeof oldNode, revision = 9) => ({
      id: 'stop-' + node.nodeId,
      phase: 'stopped',
      intentCommitted: true,
      completedAt: '2026-01-01T00:02:00Z',
      nodes: [
        {
          node: node.host + ':9700',
          nodeId: node.nodeId,
          outcome: 'stopped',
          operationId: 'source-operation',
          observedAt: '2026-01-01T00:02:00Z',
          definition: inv.definition,
          execution: { project: 'sample', stack: 'deployed', revision },
        },
      ],
    });
    const stopKey = 'stack:sample/test:last-stop';
    async function qualifiedSource(name: string, dir: string) {
      const published = name === id ? f.input.storeRoot : path.join(root, registrationMode + '-store-' + name);
      const target = path.join(published, name);
      fs.cpSync(path.join(storeRoot, id), target, { recursive: true });
      const file = path.join(target, 'manifest.json'), manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      const commit = git(dir, 'rev-parse', 'HEAD');
      const built = path.join(root, registrationMode + '-packed-' + name), program = 'export const migrate = () => 220;';
      fs.cpSync(path.join(root, 'built'), built, { recursive: true });
      fs.mkdirSync(path.join(built, 'dist'));
      fs.writeFileSync(path.join(built, 'dist/bootstrap.js'), 'export const build = ' + JSON.stringify(name) + ';');
      fs.writeFileSync(path.join(built, 'dist/migrate.js'), program);
      const archive = path.join(target, 'artifacts/main-0.0.1.tar.gz');
      await create({ file: archive, cwd: built, gzip: true }, ['config', 'dist']);
      const packed = fs.readFileSync(archive);
      const inventory = await releaseMigrationSources(dir, commit, ['apps/main'], [{ directory: 'apps/main',
        mode: 'script', source: 'src/bootstrap.mjs', release: 'dist/migrate.js', releaseSha256: sha(program) }]);
      manifest.project.commit = commit;
      manifest.id = name;
      manifest.migrations = inventory.migrations;
      manifest.artifacts[0].packageSource = inventory.packages.get('apps/main');
      manifest.artifacts[0].bytes = packed.length;
      manifest.artifacts[0].sha256 = sha(packed);
      const raw = JSON.stringify(manifest);
      fs.writeFileSync(file, raw);
      const captured = await captureRemoteSource('sample', 'test', name, dir, published);
      return { ...f.input, storeRoot: published, sourceRoot: dir, manifestSha256: sha(raw), declarationsSha256: captured.declarationsSha256 };
    }
    const storeRoot = f.input.storeRoot;
    if (retainedDeployment) {
      const dir = path.join(root, 'container-release');
      f.input.storeRoot = path.join(root, 'container-store-' + registrationMode);
      const target = path.join(f.input.storeRoot, id);
      fs.cpSync(path.join(storeRoot, id), target, { recursive: true });
      fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'config/default.json'), JSON.stringify({ omnitron: { infrastructure: {
        redis: { docker: { image: 'redis:7' }, ports: { default: 6379 } },
      } } }));
      const archive = path.join(target, 'artifacts/main-0.0.1.tar.gz');
      await create({ file: archive, cwd: dir, gzip: true }, ['config/default.json']);
      const file = path.join(target, 'manifest.json'), manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      const bytes = fs.readFileSync(archive);
      Object.assign(manifest.artifacts[0], { sha256: sha(bytes), bytes: bytes.length });
      if (directGateway) {
        const { meshManagementIdentity } = await import('../../src/cluster/mesh-link.js');
        managementIdentity = meshManagementIdentity(nodeId, await f.credentials(candidateNode.host, candidateNode.port, nodeId));
        service.setReleaseRecipientResolver(key => key === oldNode.nodeId ? serving : { ...f.recipient(), managementIdentity });
        const dir = path.join(root, 'direct-release-' + registrationMode);
        git(root, 'clone', '-q', '--no-local', source, dir);
        const infra = { gateway: { staticDir: 'frontend', port: 8080, ...(gatewayLua && { configDir }) } };
        if (gatewayLua) {
          const module = path.join(dir, configDir, modulePath);
          fs.mkdirSync(path.dirname(module), { recursive: true });
          fs.writeFileSync(module, 'return "old"\n');
          fs.chmodSync(module, 0o644);
          if (gatewayRoundTrip) {
            for (const file of ['nginx.conf', 'docker-entrypoint.sh', 'maintenance.html']) {
              const location = path.join(dir, configDir, file);
              fs.writeFileSync(location, file + '\n');
              fs.chmodSync(location, 0o644);
            }
            fs.cpSync(path.join(dir, configDir), mounted, { recursive: true });
            // The receiver installs the declared modes. A local copy can inherit the runner's umask.
            for (const file of [modulePath, 'nginx.conf', 'docker-entrypoint.sh', 'maintenance.html'])
              fs.chmodSync(path.join(mounted, file), 0o644);
          }
          git(dir, 'add', configDir);
          const managed = { ...await f.owner(), managed: { applicationAccount: { uid: 1111, gid: 1111, instanceHome: '/home/service' } } };
          Object.assign(Reflect.get(service, 'deployer'), {
            inspectInstalledBundle: async () => managed,
            checkRecipientApplicationArchives: async (_: unknown, _owner: unknown, artifacts: unknown[]) => {
              expect(artifacts).toMatchObject([{ app: 'main', size: bytes.length, tarballSha256: sha(bytes) }]);
            },
            preparePublishedApplications: async () => [{ app: 'main', directory: 'installation', treeSha256: sha('installed') }],
            stageDirectGateway: async (_: unknown, folder: string) => {
              expect(fs.readFileSync(path.join(folder, 'index.html'), 'utf8')).toBe('B');
              return b;
            },
          });
        }
        const config = stacks(candidateNode);
        Object.assign(config.test, { infrastructure: infra });
        fs.writeFileSync(path.join(dir, 'omnitron.stacks.json'), JSON.stringify(config));
        git(dir, 'commit', '-qam', 'serve immutable frontend');
        f.input.sourceRoot = dir;
        manifest.project.commit = git(dir, 'rev-parse', 'HEAD');
        manifest.statics = { stack: 'test', dir: 'frontend', files: 1, bytes: 1 };
        fs.mkdirSync(path.join(target, 'statics'));
        fs.writeFileSync(path.join(target, 'statics/index.html'), 'A');
        for (const build of [a, b]) {
          fs.mkdirSync(path.join(builds, build), { recursive: true });
          fs.writeFileSync(path.join(builds, build, 'index.html'), build === a ? 'A' : 'B');
          fs.chmodSync(path.join(builds, build), 0o755);
          fs.chmodSync(path.join(builds, build, 'index.html'), 0o644);
        }
        fs.symlinkSync(a, path.join(builds, link));
        const { selectDirectGatewayBuild } = await import('../../src/infrastructure/gateway-static-selector.js');
        let lost = false;
        Object.assign(Reflect.get(service, 'deployer'), {
          directGatewayPair: async (_: unknown, name: string, pair: { digest: string; sourceTree: string; targetTree: string },
            commit?: { previous: string; sourceGeneration: string; verify(): Promise<void>; check(): void }) => {
            await commit?.verify();
            commit?.check();
            const result = await selectDirectGatewayBuild(builds, name, undefined, {
              targetBuild: pair.digest, sourceTree: pair.sourceTree, targetTree: pair.targetTree,
              ...(commit ? { previous: commit.previous, sourceGeneration: commit.sourceGeneration } : { check: true }),
            });
            if (commit) {
              nativeReview = directDigest(pair.digest);
              if (!lost) { lost = true; throw Error('Lost selector reply'); }
            }
            return result;
          },
        });
      }
      const raw = JSON.stringify(manifest);
      fs.writeFileSync(file, raw);
      f.input.manifestSha256 = sha(raw);
      f.input.declarationsSha256 = (await captureRemoteSource('sample', 'test', id, f.input.sourceRoot, f.input.storeRoot)).declarationsSha256;
      Object.assign(service, { stackEnvFor: async () => ({}), resolveOverrideSecrets: async () => ({}) });
    }
    const before = fs.readFileSync(marker, 'utf8');
    if (qualified) {
      f.input.storeRoot = path.join(root, registrationMode + '-release-store');
      const dir = path.join(root, registrationMode + '-incumbent');
      git(root, 'clone', '-q', '--no-local', source, dir);
      fs.writeFileSync(path.join(dir, 'apps/main/package.json'), '{"name":"main","version":"0.0.1"}');
      git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'attribute package');
      Object.assign(f.input, await qualifiedSource(id, dir));
    }
    try {
      if (gatewayRoundTrip) {
        setEnvOverride({ HOME: receiver });
        expect(homeDir()).toBe(receiver);
        const bytes = () => sha(fs.readFileSync(mountedModule));
        let workers: GatewayWorkers = { id: member.id, file: modulePath, sha256: bytes(), masterPid: 91, masterStart: '123',
          startedAt: '2026-01-01T00:00:00Z', workers: [{ pid: 52, start: '124' }], configSha256: sha('rendered') };
        vi.mocked(observeGateway).mockImplementation(async (id, file, digest) => {
          expect([id, file, digest]).toEqual([member.id, modulePath, bytes()]);
          return { ...workers, sha256: digest };
        });
        vi.mocked(reloadGateway).mockImplementation(async (id, file, digest, before) => {
          expect([id, file, digest, before]).toEqual([member.id, modulePath, bytes(), workers]);
          workers = { ...workers, sha256: digest, workers: [{ pid: workers.workers[0]!.pid + 1, start: String(Date.now()) }] };
          return workers;
        });
      }
      const ready = await service.prepareRemoteReleaseSource('sample', 'test', id, f.input);
      const req = {
        project: 'sample',
        stack: 'test',
        fromNodeId: oldNode.nodeId,
        destination: { release: id, prepared: ready.digest },
      };
      await expect(service.reviewRemotePlacement(req)).rejects.toThrow(/full stop/);
      store.kvSetSync(stopKey, { ...saved(oldNode), keepInfrastructure: true });
      await expect(service.reviewRemotePlacement(req)).rejects.toThrow(/full stop/);
      store.kvSetSync(stopKey, saved(oldNode, 8));
      await expect(service.reviewRemotePlacement(req)).rejects.toThrow(/generation/);
      store.kvSetSync(stopKey, saved(oldNode));
      const obsolete = await service.reviewRemotePlacement(req);
      const journal = new StackTargets(store);
      journal.remember(req, []);
      await expect(service.selectRemotePlacement({ ...req, review: obsolete.digest })).rejects.toThrow(/review changed/);
      const review = await service.reviewRemotePlacement(req);
      expect(nativeResolve(base, 'sample').test.nodes[0].host).toBe(oldNode.host);
      const route = await service.selectRemotePlacement({ ...req, review: review.digest });
      expect(route).toEqual(review);
      await expect(service.selectRemotePlacement({ ...req, review: review.digest })).resolves.toEqual(route);
      expect(new StackTargets(store).inspect(req).placement?.receipt).toEqual(route);
      expect(journal.inspect({ project: 'sample', stack: 'dev' })).toEqual({ version: 1, revision: 0, nodes: [] });
      // Recreate the exact old digest and stored shape from the actual full stop and selection.
      const legacy = (prepared: PreparedRemoteReleaseSource | null) => {
        const state = journal.inspect(req), placement = state.placement!, stop = placement.sourceStop, [ack] = stop.nodes;
        const { migrationBaseline, ...receipt } = placement.receipt;
        expect(migrationBaseline).toBeDefined();
        const { nodeId, host, port, pin } = placement.selected ?? placement.origin;
        const contents = [req.project, req.stack, receipt.generation - 1, placement.registration, placement.originCommit,
          placement.from, { nodeId, host, port, pin }, prepared, stop.id, stop.completedAt, ack!.operationId, ack!.definition,
          ack!.execution!.project, ack!.execution!.stack, ack!.execution!.revision, inv.execution.apps.map(a => [a.name, a.generation])];
        receipt.digest = sha(JSON.stringify(['omnitron/remote-placement/v1', contents]));
        store.kvSetSync('lifecycle:stack-targets:sample/test', { ...state, placement: { ...placement, receipt } });
        return ack!;
      };
      if (registrationMode === 'legacy') {
        const scope = { project: 'sample', stack: 'test' }, rpc = new ProjectRpcService(service);
        const selected = { ...scope, release: id }, repeat = { ...req, fromNodeId: nodeId };
        const sourceStop = legacy(ready);
        const adopt = (ack: typeof sourceStop, release: string, manifestSha256: string, artifactSha256: string) => ({
          operationId: ack.operationId!, observedAt: ack.observedAt!, release, manifestSha256,
          apps: inv.execution.apps.map(app => ({ ...app, artifactSha256 })),
        });
        await expect(rpc.checkRelease(selected)).resolves.toMatchObject({ ok: false, state: 'replacement-unavailable', because: expect.stringMatching(/older pending/) });
        await expect(rpc.preflightRemotePlacement(repeat)).rejects.toThrow(/older pending/);
        await expect(service.startStack(scope.project, scope.stack, { release: id })).rejects.toThrow(/older pending/);
        expect(launches).toHaveLength(0);
        f.credentials.mockImplementation(async (host: string) => ({ host, port: 22, username: 'fixture',
          expectedHostFingerprint: host === oldNode.host ? serving.fingerprint : stableFingerprint }));
        const artifact = (await loadRelease(id, f.input.storeRoot)).files[0]!.sha256;
        for (const added of [true, false]) {
          const name = added ? 'legacy-incompatible' : 'legacy-compatible', dir = path.join(root, name);
          git(root, 'clone', '-q', '--no-local', original, dir);
          if (added) {
            fs.mkdirSync(path.join(dir, 'apps/main/migrations'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'apps/main/migrations/002.sql'), 'SELECT 2;');
            git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'historical migration');
          }
          const folder = path.join(f.input.storeRoot, name);
          fs.cpSync(path.join(f.input.storeRoot, id), folder, { recursive: true });
          const file = path.join(folder, 'manifest.json'), payload = JSON.parse(fs.readFileSync(file, 'utf8'));
          payload.id = name; payload.project.commit = git(dir, 'rev-parse', 'HEAD');
          const raw = JSON.stringify(payload);
          fs.writeFileSync(file, raw);
          const captured = await captureRemoteSource(scope.project, scope.stack, name, dir, f.input.storeRoot);
          await service.prepareRemoteReleaseSource(scope.project, scope.stack, name, { ...f.input, nodeId: oldNode.nodeId,
            sourceRoot: dir, manifestSha256: sha(raw), declarationsSha256: captured.declarationsSha256 });
          retained = adopt(sourceStop, name, sha(raw), artifact);
          if (added) {
            await expect(rpc.checkRelease(selected)).resolves.toMatchObject({ ok: false, migrationHistory: { kind: 'existing-history-changed' } });
            await expect(rpc.preflightRemotePlacement(repeat)).rejects.toThrow(/candidate changes existing migration history/);
          }
        }
        await expect(rpc.checkRelease(selected)).resolves.toMatchObject({ ok: true });
        await expect(rpc.preflightRemotePlacement(repeat)).resolves.toMatchObject({ release: id });
        expect(launches).toHaveLength(0);
        expect(read.mock.calls.filter(([method]) => method === 'executeNodeStackStop')).toHaveLength(0);
        await service.startStack(scope.project, scope.stack, { source: 'operator', infrastructure: 'reconcile' });
        expect(launches).toHaveLength(1);
        const review = await service.reviewStackStop(scope.project, scope.stack);
        await service.stopStack(scope.project, scope.stack, review.digest!);
        const restore = { ...scope, fromNodeId: nodeId, destination: { registered: true as const } };
        const back = await rpc.reviewRemotePlacement(restore);
        await rpc.selectRemotePlacement({ ...restore, review: back.digest });
        const returnStop = legacy(null);
        await expect(rpc.preflightRemotePlacement(req)).rejects.toThrow(/older pending/);
        retained = adopt(returnStop, id, manifestSha, artifact);
        await expect(rpc.preflightRemotePlacement(req)).resolves.toMatchObject({ release: id });
        expect(launches).toHaveLength(1);
        expect(read.mock.calls.filter(([method]) => method === 'executeNodeStackStop')).toHaveLength(1);
        Object.assign(service, { releaseStore: async () => f.input.storeRoot });
        const registeredRelease = 'legacy-original-release', dir = path.join(f.input.storeRoot, registeredRelease);
        fs.cpSync(path.join(f.input.storeRoot, id), dir, { recursive: true });
        const file = path.join(dir, 'manifest.json'), manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        manifest.id = registeredRelease; manifest.project.commit = git(registeredSource, 'rev-parse', 'HEAD');
        fs.writeFileSync(file, JSON.stringify(manifest));
        const check = await rpc.checkRelease({ ...scope, release: registeredRelease });
        expect(check, check.because).toMatchObject({ ok: true });
        await service.startStack(scope.project, scope.stack, { source: 'operator', release: registeredRelease, infrastructure: 'reconcile' });
        expect(launches[1]).toMatchObject({ root: registeredSource, commit: manifest.project.commit, host: oldNode.host });
        return;
      }
      if (qualified) {
        const scope = { project: 'sample', stack: 'test' }, rpc = new ProjectRpcService(service);
        const history = vi.fn(async (action: string) =>
          audit.mock.calls.map(([row]) => row).filter(row => row.action === action).reverse().slice(0, 1));
        Object.assign(service, {
          releaseStore: async () => path.join(root, 'empty-controller-store'),
          releaseRunningOn: Reflect.get(ProjectService.prototype, 'releaseRunningOn'),
          audit: { record: audit, latestPerResource: history },
        });
        await service.startStack(scope.project, scope.stack, { source: 'operator', infrastructure: 'reconcile' });
        const name = 'schema-220', fallback = 'schema-220-return', added = ['apps/main/migrations/219.sql', 'apps/main/migrations/220.sql'];
        const dir = path.join(root, registrationMode + '-migrated');
        git(root, 'clone', '-q', '--no-local', f.input.sourceRoot, dir);
        fs.mkdirSync(path.dirname(path.join(dir, added[0]!)), { recursive: true });
        for (const file of added) fs.writeFileSync(path.join(dir, file), 'SELECT 1;');
        fs.mkdirSync(path.join(dir, '.omnitron'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'scripts/rehearse-post-write.py'), 'print("probe fixture")');
        fs.writeFileSync(path.join(dir, '.omnitron/recovery-qualification.json'), JSON.stringify({
          protocol: 1, image: 'sha256:' + 'a'.repeat(64), recordSets: ['awards'] }));
        git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'new schema');
        const probeCommit = git(dir, 'rev-parse', 'HEAD');
        git(registeredSource, 'switch', '-qc', 'registered');
        git(registeredSource, 'fetch', '--no-tags', dir, 'HEAD');
        git(registeredSource, 'update-ref', 'refs/heads/main', probeCommit);
        const next = await service.prepareRemoteReleaseSource(scope.project, scope.stack, name, await qualifiedSource(name, dir));
        const back = await service.prepareRemoteReleaseSource(scope.project, scope.stack, fallback, await qualifiedSource(fallback, dir));
        history.mockResolvedValueOnce([{ resourceId: 'sample/test', details: { release: id, releaseManifestSha256: 'f'.repeat(64) } }]);
        await expect(service.checkRemoteReleaseSource(scope.project, scope.stack, name, next.digest)).rejects.toThrow(/prior release/);
        const runId = '25de7711-0c0e-4c40-bf90-2e96844fd674', wrongRun = '25de7711-0c0e-4c40-bf90-2e96844fd675';
        const recovery = { runId, release: fallback, probeCommit };
        const request = { ...scope, release: name, recovery };
        const stopCount = () => read.mock.calls.filter(([method]) => method === 'executeNodeStackStop').length;
        let expireAfterStop = true;
        const proof = '5'.repeat(64);
        service.setRecoveryQualificationProvider({ recoveryQualificationDefinition: vi.fn(),
          inspectRecoveryQualification: vi.fn(async (run, expected) => {
            validateRecoveryQualification(expected);
            expect(expected.candidate.artifacts.main).not.toBe(expected.recovery.artifacts.main);
            if (run !== runId || expected.incumbent.id !== id || expected.candidate.id !== name || expected.recovery.id !== fallback)
              throw Error('The Pipeline journal does not cover this run and release triple');
            expect(expected).toMatchObject({ ...scope, nodeId, addedMigrations: added,
              candidate: { manifestSha256: next.manifestSha256 }, recovery: { manifestSha256: back.manifestSha256 } });
            return expireAfterStop && inv.execution.phase === 'stopped' ? 'e'.repeat(64) : proof;
          }) });
        await expect(rpc.checkRelease({ ...scope, release: name })).resolves.toMatchObject({ ok: false, migrationHistory: { kind: 'added-migrations' } });
        await expect(rpc.checkRelease({ ...request, recovery: { ...recovery, runId: wrongRun } })).resolves.toMatchObject({ ok: false });
        await expect(rpc.checkRelease({ ...request, release: fallback, recovery: { ...recovery, release: name } })).resolves.toMatchObject({ ok: false });
        const checked = await rpc.checkRelease(request);
        expect(checked, checked.because).toMatchObject({ ok: true, deployment: { release: name, prepared: next.digest,
          rollback: { release: fallback, prepared: back.digest }, postWriteRecovery: { incumbent: { release: id, prepared: ready.digest }, runId, proofDigest: proof } } });
        const confirm = { ...request, review: checked.deployment!.digest };
        await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/qualification evidence changed/);
        expect(stopCount()).toBe(1);
        expect(journal.inspect(scope).placement?.selected?.release).toBe(id);
        const stopped = (await rpc.getStack(scope)).deploymentOperation;
        expect(stopped).toEqual({ review: confirm.review, phase: 'stopped', nodeId, release: name,
          rollbackRelease: fallback, recoveryRunId: runId, stopId: expect.any(String) });
        await expect(rpc.deployReviewedRelease({ ...confirm, recovery: { ...recovery, runId: wrongRun } })).rejects.toThrow(/recovery/i);
        const change = { ...scope, fromNodeId: nodeId, destination: { release: name, prepared: next.digest } };
        const injected = { ...change, recovery, deployment: confirm.review };
        await expect(rpc.reviewRemotePlacement(injected)).rejects.toThrow(/return release cannot preserve/);
        await expect(rpc.selectRemotePlacement({ ...change, review: confirm.review })).rejects.toThrow();
        expect(journal.inspect(scope).placement?.selected?.release).toBe(id);
        expireAfterStop = false;
        if (registrationMode === 'cold-refusal') {
          failFrontend = true;
          await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(FrontendNotDeliveredError);
          failFrontend = false;
          const after = await rpc.getStack(scope);
          expect(after.deploymentOperation).toMatchObject({ phase: 'starting', startRefusal: 'frontend',
            review: confirm.review, recoveryRunId: runId, rollbackRelease: fallback });
          expect(after.launchConfirmation).toBeFalsy();
          expect(inv.execution.phase).toBe('stopped');
          await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/failed before launch/);
          expect(launches).toHaveLength(1);
          const returning = { ...scope, release: fallback };
          await expect(rpc.checkRelease({ ...scope, release: id })).resolves.toMatchObject({ ok: false });
          const accepted = await rpc.checkRelease(returning);
          expect(accepted, accepted.because).toMatchObject({ ok: true, deployment: {
            recoveryOf: confirm.review, prepared: back.digest, rollback: { release: name, prepared: next.digest },
          } });
          const reverse = { ...returning, review: accepted.deployment!.digest };
          expireAfterStop = true;
          await expect(rpc.deployReviewedRelease(reverse)).rejects.toThrow(/qualification evidence changed/);
          expireAfterStop = false;
          inv.execution.revision++;
          await expect(rpc.deployReviewedRelease(reverse)).rejects.toThrow(/stopped deployment/);
          inv.execution.revision--;
          inv.containers.push({ name: 'unknown', id: 'f'.repeat(64) });
          await expect(rpc.deployReviewedRelease(reverse)).rejects.toThrow(/inventory/);
          inv.containers.pop();
          const stop = after.stopOperation!;
          store.kvSetSync(stopKey, { ...stop, supersededAt: new Date().toISOString() });
          await expect(rpc.deployReviewedRelease(reverse)).rejects.toThrow(/stopped deployment/);
          store.kvSetSync(stopKey, stop);
          expect(stopCount()).toBe(1);
          expect(launches).toHaveLength(1);
          loseLaunchReply = true;
          await expect(rpc.deployReviewedRelease(reverse)).rejects.toThrow(/lost the reply/);
          await expect(rpc.deployReviewedRelease(reverse)).resolves.toMatchObject({
            selectedRelease: { id: fallback }, deploymentOperation: { phase: 'confirmed', review: reverse.review },
          });
          await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/superseded/);
          expect(launches).toHaveLength(2);
          expect(stopCount()).toBe(2);
          return;
        }
        // A conclusive install refusal is different from a lost launch reply.
        // The next explicit submission must keep the original stop and recovery.
        failInstallation = true;
        await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/installation incomplete/i);
        expect((await rpc.getStack(scope)).deploymentOperation).toMatchObject({ phase: 'selected', startRefusal: 'installation' });
        failInstallation = false;
        await expect(rpc.deployReviewedRelease({ ...confirm, observeRefusal: true })).rejects.toThrow(/failed before launch/);
        await expect(rpc.checkRelease({ ...scope, release: fallback })).resolves.toMatchObject({
          ok: true, deployment: { recoveryOf: confirm.review },
        });
        expect(launches).toHaveLength(1);
        expect(stopCount()).toBe(1);
        await expect(rpc.checkRelease(request)).resolves.toMatchObject({
          deploymentPhase: 'selected', deployment: { digest: confirm.review, rollback: { release: fallback } },
        });
        await expect(rpc.deployReviewedRelease({ ...confirm, recovery: { ...recovery, runId: wrongRun } })).rejects.toThrow(/recovery/i);
        failInstallation = false;
        loseLaunchReply = true;
        await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/reply/);
        expect((await rpc.getStack(scope)).deploymentOperation?.startRefusal).toBeUndefined();
        expect(launches).toHaveLength(2);
        await expect(rpc.deployReviewedRelease(confirm)).resolves.toMatchObject({ selectedRelease: { id: name } });
        expect(stopCount()).toBe(1);
        expect(launches).toHaveLength(2);
        // A confirmed candidate can fail readiness while its original processes still own the release.
        const confirmed = await rpc.getStack(scope);
        const launch = confirmed.launchConfirmation!;
        expect(confirmed).toMatchObject({
          deploymentOperation: { phase: 'confirmed', review: confirm.review, release: name, rollbackRelease: fallback, recoveryRunId: runId },
          launchConfirmation: { id: name, manifestSha256: next.manifestSha256, nodeId, observedAt: expect.any(String) },
          health: { status: 'healthy' },
        });
        const { pid, generation } = launch.apps[0]!;
        unhealthyRelease = name;
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          for (let sample = 1; sample <= 3; sample++) {
            const observed = new Date(Date.parse(launch.observedAt!) + sample * 5000);
            vi.setSystemTime(observed);
            const info = await rpc.getStack(scope);
            expect(info.launchConfirmation).toEqual(launch);
            expect(info.deploymentOperation).toEqual(confirmed.deploymentOperation);
            expect(info).toMatchObject({
              status: 'running', infrastructure: { ready: true },
              selectedRelease: { id: name, manifestSha256: next.manifestSha256 },
              apps: [{ name: 'main', status: 'online', pid, generation, health: 'unhealthy',
                release: { state: 'confirmed', launchId: generation, releaseId: name, manifestSha256: next.manifestSha256 } }],
              health: { status: 'unhealthy', observedAt: observed.toISOString(),
                apps: [{ name: 'main', node: launch.node, status: 'unhealthy' }] },
            });
          }
        } finally { vi.useRealTimers(); }
        // The original schema cannot be selected. The qualified return needs a fresh, ordinary review.
        await expect(rpc.checkRelease({ ...scope, release: id })).resolves.toMatchObject({
          ok: false, migrationHistory: { kind: 'existing-history-changed' },
        });
        const returning = await rpc.checkRelease({ ...scope, release: fallback });
        expect(returning, returning.because).toMatchObject({ ok: true, deployment: {
          nodeId, release: fallback, prepared: back.digest, rollback: { release: name, prepared: next.digest },
          stop: { digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
        } });
        expect(returning.deployment!.digest).not.toBe(confirm.review);
        expect(returning.deployment!.recoveryOf).toBeUndefined();
        expect(returning.deployment!.postWriteRecovery).toBeUndefined();
        expect(journal.inspect(scope).placement?.selected?.release).toBe(name);
        expect(stopCount()).toBe(1);
        expect(launches).toHaveLength(2);
        await expect(rpc.deployReviewedRelease({ ...scope, release: fallback, review: returning.deployment!.digest }))
          .resolves.toMatchObject({ selectedRelease: { id: fallback }, status: 'running' });
        expect(stopCount()).toBe(2);
        expect(launches).toHaveLength(3);
        return;
      }
      if (registrationMode === 'migration') {
        const scope = { project: 'sample', stack: 'test' }, rpc = new ProjectRpcService(service);
        await service.startStack(scope.project, scope.stack, { source: 'operator', infrastructure: 'reconcile' });
        const extended = 'sample-with-migration', added = 'apps/main/migrations/003.sql';
        const extendedSource = path.join(root, 'extended-source');
        git(root, 'clone', '-q', '--no-local', source, extendedSource);
        fs.mkdirSync(path.dirname(path.join(extendedSource, added)), { recursive: true });
        fs.writeFileSync(path.join(extendedSource, added), 'SELECT 3;\n');
        git(extendedSource, 'add', added); git(extendedSource, 'commit', '-qm', 'add migration history');
        const extendedRelease = path.join(f.input.storeRoot, extended);
        fs.cpSync(path.join(f.input.storeRoot, id), extendedRelease, { recursive: true });
        const file = path.join(extendedRelease, 'manifest.json'), manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        manifest.id = extended;
        manifest.project.commit = git(extendedSource, 'rev-parse', 'HEAD');
        const raw = JSON.stringify(manifest);
        fs.writeFileSync(file, raw);
        const captured = await captureRemoteSource(scope.project, scope.stack, extended, extendedSource, f.input.storeRoot);
        const observed = await service.prepareRemoteReleaseSource(scope.project, scope.stack, extended, { ...f.input,
          sourceRoot: extendedSource, manifestSha256: sha(raw), declarationsSha256: captured.declarationsSha256 });
        const change = { ...scope, fromNodeId: nodeId, destination: { release: extended, prepared: observed.digest } };
        const stopCount = () => read.mock.calls.filter(([method]) => method === 'executeNodeStackStop').length;
        const verifyRunId = '25de7711-0c0e-4c40-bf90-2e96844fd674', firstWrite = { ...scope, release: extended, verifyRunId };
        const physical = vi.fn<(_request: InspectPhysicalRestore) => Promise<PhysicalRestoreEvidence>>();
        const materialize = vi.fn<(plan: RehearsalCopyPlan, previous?: RehearsalCopyReceipt) => Promise<RehearsalCopyReceipt>>();
        service.setPhysicalRestoreInspector(physical, materialize);
        const initialJournal = journal.inspect(scope);
        const live = await rpc.inspectFirstWrite(firstWrite);
        expect(live).toMatchObject({ writeAdmission: 'withheld', incumbent: { release: id, digest: ready.digest },
          candidate: { release: extended, digest: observed.digest }, owner: { nodeId, phase: 'running', apps: [{
            name: inv.execution.apps[0]!.name, generation: inv.execution.apps[0]!.generation, artifactSha256: launched!.artifactSha256 }] },
          physical: { state: 'unverified' } });
        expect(live.missing.map(item => item.authority)).toEqual(['writer-fence','pre-write-return','candidate-rehearsal','write-decision','post-write-recovery']);
        await expect(rpc.inspectFirstWrite({ ...firstWrite, writerFence: true } as typeof firstWrite)).rejects.toThrow(/Only the project/);
        expect(journal.inspect(scope)).toEqual(initialJournal);
        expect(physical).not.toHaveBeenCalled();
        await expect(rpc.checkRelease({ ...scope, release: extended })).resolves.toMatchObject({ ok: false, state: 'replacement-unavailable',
          migrationHistory: { kind: 'added-migrations', total: 1, entries: [added] } });
        await expect(rpc.preflightRemotePlacement(change)).rejects.toThrow(/return release/);
        expect(stopCount()).toBe(0);
        const reviewedStop = await service.reviewStackStop(scope.project, scope.stack);
        await service.stopStack(scope.project, scope.stack, reviewedStop.digest!);
        await expect(rpc.inspectFirstWrite(firstWrite)).rejects.toThrow(/retained launch closures/);
        const applied = store.kvGetSync<import('../../src/shared/dto/project.js').StackStopProgress>(stopKey)!, ack = applied.nodes[0]!;
        retained = { operationId: ack.operationId!, observedAt: ack.observedAt!, release: id, manifestSha256: ready.manifestSha256,
          apps: inv.execution.apps.map(app => ({ ...app, artifactSha256: launched!.artifactSha256 })) };
        const stopped = await rpc.inspectFirstWrite({ ...scope, release: extended });
        expect(stopped.owner).toMatchObject({ phase: 'stopped', stop: { id: applied.id, nodeOperationId: ack.operationId } });
        expect(stopped.physical.state).toBe('unverified');
        expect(physical).not.toHaveBeenCalled();
        const pin = (n: string, target: typeof serving) => ({ nodeId: n, host: target.host, daemonPort: target.port,
          fingerprint: target.fingerprint, sshPort: 22, registeredAt: '2026-01-01T00:00:00Z' });
        const hash = 'a'.repeat(64), time = new Date().toISOString();
        const proof: PhysicalRestoreEvidence = { ...scope, protocol: 1, kind: 'physical-service-data', verifyRunId,
          seed: 'ff481165-ecdb-4c03-8603-720225f83c1c', sourceStop: applied.id, source: pin(nodeId, f.recipient()), receiver: pin(oldNode.nodeId, serving),
          reviewDigest: hash, proofDigest: hash, definitionRevision: hash, runCompletedAt: time, observedFrom: time, verifiedAt: time,
          volumes: ['postgres-data','nominatim-data','nominatim-flatnode','nominatim-merged','redis-data','minio-data'].map((tag, i) => ({
            tag, volume: tag, files: 1, bytes: 12, sha256: hash, metadataSha256: hash, source: { device: '1', inode: String(i + 1) },
            receiver: { device: '2', inode: String(i + 1) }, sourceGeneration: hash, receiverGeneration: hash })),
          postgres: { postgres: { systemIdentifier: '123', controlSha256: hash }, nominatim: { systemIdentifier: '456', controlSha256: hash } },
          minio: { formatSha256: hash } };
        physical.mockResolvedValue(proof);
        const closed = await rpc.inspectFirstWrite(firstWrite);
        expect(closed).toMatchObject({ owner: stopped.owner, writeAdmission: 'withheld', physical: { state: 'verified-closed-copy', evidence: proof } });
        expect(closed).not.toHaveProperty('deployment');
        expect(physical).toHaveBeenCalledExactlyOnceWith({ ...scope, verifyRunId });
        expect((await rpc.inspectFirstWrite(firstWrite)).physical).toEqual(closed.physical);
        const operationId = '7b09c5dd-9c83-402c-86b5-7ee6010ed4ac', request = { ...firstWrite, operationId };
        await expect(rpc.prepareRehearsal({ ...request, path: '/other' } as typeof request)).rejects.toThrow('exact release');
        const preview = await rpc.prepareRehearsal(request);
        expect(preview).toMatchObject({ state: 'awaiting-confirmation', plan: { operationId, prepared: observed.digest,
          manifestSha256: observed.manifestSha256, proofDigest: proof.proofDigest, logicalBytes: 24, sourceStop: applied.id } });
        expect(preview.plan.volumes.map(v => v.tag)).toEqual(['postgres-data', 'minio-data']);
        const appliedCopy = { ...request, review: preview.plan.digest }, key = 'release:private-rehearsal:' + operationId;
        await expect(rpc.prepareRehearsal({ ...request, review: hash })).rejects.toThrow('review changed');
        expect(store.kvGetSync(key)).toBeNull();
        expect(materialize).not.toHaveBeenCalled();
        const receipt = { operationId, review: preview.plan.digest, copies: preview.plan.volumes.map((v, i) =>
          ({ tag: v.tag, device: '22', inode: String(i + 1), generation: hash })) };
        materialize.mockRejectedValueOnce(Error('response was lost')).mockResolvedValue(receipt);
        await expect(rpc.prepareRehearsal(appliedCopy)).rejects.toThrow('response was lost');
        expect(store.kvGetSync(key)).toEqual({ plan: preview.plan });
        const completeCopy = { state: 'prepared', plan: preview.plan, receipt };
        await expect(rpc.prepareRehearsal(appliedCopy)).resolves.toEqual(completeCopy);
        await expect(rpc.prepareRehearsal(appliedCopy)).resolves.toEqual(completeCopy);
        expect(store.kvGetSync(key)).toEqual({ plan: preview.plan, receipt });
        expect(materialize).toHaveBeenCalledTimes(3);
        expect(materialize).toHaveBeenLastCalledWith(preview.plan, receipt);
        const changedProof = { ...proof, proofDigest: 'e'.repeat(64) };
        physical.mockResolvedValue(changedProof);
        const different = await rpc.prepareRehearsal(request);
        await expect(rpc.prepareRehearsal({ ...request, review: different.plan.digest })).rejects.toThrow('owns this operation');
        expect(materialize).toHaveBeenCalledTimes(3);
        physical.mockResolvedValue(proof);
        await expect(rpc.deployReviewedRelease({ ...scope, release: extended, review: proof.proofDigest })).rejects.toThrow(/return release/);
        physical.mockResolvedValueOnce({ ...proof, sourceStop: 'different-stop' });
        await expect(rpc.inspectFirstWrite(firstWrite)).rejects.toThrow(/this selected source/);
        physical.mockResolvedValueOnce({ ...proof, receiver: { ...proof.receiver, fingerprint: proof.source.fingerprint } });
        await expect(rpc.inspectFirstWrite(firstWrite)).rejects.toThrow(/fleet registration/);
        physical.mockResolvedValueOnce({ ...proof, receiver: { ...proof.receiver, registeredAt: 'another-enrollment' } });
        await expect(rpc.inspectFirstWrite(firstWrite)).rejects.toThrow(/fleet registration/);
        physical.mockImplementationOnce(async () => { inv.execution.revision++; return proof; });
        await expect(rpc.inspectFirstWrite(firstWrite)).rejects.toThrow(/stopped execution generation/);
        inv.execution.revision--;
        await expect(rpc.reviewRemotePlacement(change)).rejects.toThrow(/return release/);
        await expect(rpc.selectRemotePlacement({ ...change, review: 'a'.repeat(64) })).rejects.toThrow(/return release/);
        expect(journal.inspect(scope).placement?.selected?.release).toBe(id);
        expect(stopCount()).toBe(1);
        expect(launches).toHaveLength(1);
        return;
      }
      inv.execution.phase = 'running';
      await expect(service.startStack('sample', 'test', { source: 'operator' })).rejects.toThrow(/stopped execution/);
      expect(launches).toHaveLength(0);
      inv.execution.phase = 'stopped';
      const checks = await service.checkRelease('sample', 'test', id);
      expect(checks.ok).toBe(true);
      const preserve = await service.reviewStackStart('sample', 'test', { infrastructure: 'preserve' });
      expect(preserve.selection).toEqual({ release: id, preparedSource: ready.digest, nodeId });
      expect(nativeResolve(base, 'sample').test.nodes[0]).toEqual(candidateNode);
      expect(nativeResolve(base, 'sample').dev.type).toBe('local');
      if (registrationMode === 'original') {
        const inspection = { project: 'sample', stack: 'test', units: ['fixture-worker.service'],
          services: { unrelated: {} }, overrides: { unrelated: {} } };
        const readings = await service.inspectStackHost(inspection);
        expect(readings[0]?.inspection).toBeDefined();
        expect(pinnedService).toHaveBeenLastCalledWith(candidateNode.host, 9700, nodeId, 'fixture-management', 'OmnitronInfra');
        expect(read).toHaveBeenLastCalledWith('inspectHostServices', expect.objectContaining({ units: inspection.units }));
        expect(read.mock.lastCall?.[1]).not.toMatchObject({ services: inspection.services });
        expect(read.mock.lastCall?.[1]).not.toMatchObject({ overrides: inspection.overrides });
        pinnedService.mockImplementationOnce(() => { throw Error('Enrollment changed'); });
        await expect(service.inspectStackHost(inspection)).resolves.toEqual([{ node: candidateNode.host + ':9700', error: 'Enrollment changed' }]);
        expect(invokeOnSlave).not.toHaveBeenCalled();
      }
      const wrong = await service
        .startStack('sample', 'test', { source: 'operator', release: 'some-other-release' })
        .catch((error) => error);
      expect(wrong.message).toMatch(/different immutable release/);
      const call = Reflect.get(service, 'callStackTarget').bind(service);
      await call({ project: 'sample', stack: 'test' }, candidateNode, 'OmnitronDaemon', 'status');
      expect(pinnedService).toHaveBeenLastCalledWith(candidateNode.host, 9700, nodeId, managementIdentity, 'OmnitronDaemon');
      await expect(
        call({ project: 'sample', stack: 'test' }, oldNode, 'OmnitronProject', 'prepareNodeStackStop', {}),
      ).rejects.toThrow(/outside/);
      pinnedService.mockClear();
      const fresh = await service.getStackStatus('sample', 'test');
      expect(fresh).toMatchObject({ connectedNodes: 1, totalNodes: 1, totalApps: 1, onlineApps: 0 });
      expect(service.getStack('sample', 'test').selectedRelease).toEqual({ id, manifestSha256: f.input.manifestSha256 });
      await expect(service.stackFileRecipient({ project: 'sample', stack: 'test' })).resolves.toMatchObject({ nodeId, registeredAt: f.recipient().registeredAt });
      await service.startStack('sample', 'test', { source: 'boot' });
      expect(pinnedService.mock.calls.length).toBeGreaterThan(1);
      expect(pinnedService.mock.calls.every((args) => (args as unknown[])[2] === nodeId)).toBe(true);
      expect(launches).toHaveLength(0);
      await service.startStack('sample', 'test', { source: 'operator', infrastructure: 'reconcile' });
      expect(launches).toHaveLength(1);
      expect(launches[0]).toMatchObject({ root: f.input.sourceRoot, host: candidateNode.host, commit: git(f.input.sourceRoot, 'rev-parse', 'HEAD') });
      expect(launches[0]!.provisioning).toBeUndefined();
      expect(fs.readFileSync(marker, 'utf8')).toBe(before);
      if (registrationMode === 'unacknowledged') {
        const scope = { project: 'sample', stack: 'test' }, rpc = new ProjectRpcService(service);
        const confirmation = { ...scope, release: id, manifestSha256: manifestSha, nodeId };
        await expect(rpc.confirmServingRelease(confirmation)).rejects.toThrow(/original enrolled recipient/);
        const stop = await service.reviewStackStop(scope.project, scope.stack);
        await service.stopStack(scope.project, scope.stack, stop.digest!);
        const same = { ...req, fromNodeId: nodeId };
        const next = await rpc.reviewRemotePlacement(same);
        await rpc.selectRemotePlacement({ ...same, review: next.digest });
        const prior = legacy(ready);
        retained = { operationId: prior.operationId!, observedAt: prior.observedAt!, release: id, manifestSha256: manifestSha,
          apps: inv.execution.apps.map(app => ({ ...app, artifactSha256: launched!.artifactSha256 })) };
        loseLaunchReply = true;
        await expect(service.startStack(scope.project, scope.stack, { source: 'operator', release: id })).rejects.toThrow(/lost the reply/);
        const unconfirmed = journal.inspect(scope);
        expect(unconfirmed.placement?.activated).toBe(false);
        expect((await rpc.checkRelease({ ...scope, release: id })).ok).toBe(false);
        await expect(rpc.confirmServingRelease({ ...confirmation, manifestSha256: 'f'.repeat(64) })).rejects.toThrow(/exact immutable/);
        const actual = launched!.artifactSha256;
        launched!.artifactSha256 = '0'.repeat(64);
        await expect(rpc.confirmServingRelease(confirmation)).rejects.toThrow(/selected artifact/);
        expect(journal.inspect(scope)).toEqual(unconfirmed);
        launched!.artifactSha256 = actual;
        await expect(rpc.confirmServingRelease(confirmation)).resolves.toMatchObject({ selectedRelease: { id, manifestSha256: manifestSha } });
        const complete = journal.inspect(scope);
        expect(complete.placement?.activated).toBe(true);
        expect(complete.placement?.confirmation).toMatchObject({ id, manifestSha256: manifestSha, nodeId,
          apps: [expect.objectContaining({ name: 'main', generation: expect.any(String) })] });
        expect(service.getStack(scope.project, scope.stack).launchConfirmation).toEqual(complete.placement?.confirmation);
        const launchScope = { ...scope, id, manifestSha256: manifestSha, nodeId };
        await expect(rpc.getReleaseStartupLogs({ ...launchScope, nodeId: 'another-node' })).rejects.toThrow(/confirmed release/);
        await expect(rpc.getReleaseStartupLogs({ ...launchScope, manifestSha256: 'f'.repeat(64) })).rejects.toThrow(/confirmed release/);
        const logPage = { entries: [], earlier: null };
        read.mockResolvedValueOnce(logPage as never);
        await expect(rpc.getReleaseStartupLogs(launchScope)).resolves.toEqual(logPage);
        expect(pinnedService).toHaveBeenLastCalledWith(candidateNode.host, 9700, nodeId, 'fixture-management', 'OmnitronLogs');
        expect(read).toHaveBeenLastCalledWith('readLocalLaunchLogs', { handles: ['sample/deployed/main'],
          from: complete.placement!.sourceStop.completedAt, to: complete.placement!.confirmation!.confirmedAt, before: undefined });
        expect((await rpc.checkRelease({ ...scope, release: id })).ok).toBe(true);
        await rpc.confirmServingRelease(confirmation);
        expect(journal.inspect(scope)).toEqual(complete);
        const runId = 'defa97f2-5c50-43b4-a174-af903b6a22fc';
        const run = { id: runId, review: { projects: [] }, completedAt: new Date().toISOString() };
        const getRunStatus = vi.fn(async () => run as never);
        service.setRecoveryQualificationProvider({ getRunStatus, inspectRecoveryQualification: vi.fn(), recoveryQualificationDefinition: vi.fn() });
        await rpc.confirmServingRelease({ ...confirmation, journalRuns: [runId] });
        const linked = journal.inspect(scope);
        expect(linked.placement?.confirmation).toEqual({ ...complete.placement!.confirmation, journalRuns: [runId] });
        await rpc.confirmServingRelease({ ...confirmation, journalRuns: [runId] });
        expect(journal.inspect(scope)).toEqual(linked);
        getRunStatus.mockResolvedValueOnce({ ...run, review: { projects: ['other'] } } as never);
        await expect(rpc.confirmServingRelease({ ...confirmation, journalRuns: [runId] })).rejects.toThrow('another release');
        expect(journal.inspect(scope)).toEqual(linked);
        expect(launches).toHaveLength(2);
        expect(read.mock.calls.filter(([method]) => method === 'executeNodeStackStop')).toHaveLength(1);
        return;
      }
      if (registrationMode === 'deployment' || retainedDeployment) {
        const second = 'sample-next', secondSource = path.join(root, 'second-release-' + registrationMode);
        git(root, 'clone', '-q', '--no-local', f.input.sourceRoot, secondSource);
        if (gatewayLua) {
          const module = path.join(secondSource, configDir, modulePath);
          fs.writeFileSync(module, 'return "new"\n');
          fs.chmodSync(module, 0o644);
          if (gatewayRoundTrip) for (const file of ['nginx.conf', 'docker-entrypoint.sh', 'maintenance.html'])
            fs.chmodSync(path.join(secondSource, configDir, file), 0o644);
          git(secondSource, 'add', configDir);
        }
        fs.writeFileSync(path.join(secondSource, 'revision.txt'), 'second revision');
        git(secondSource, 'add', 'revision.txt');
        git(secondSource, 'commit', '-qm', 'new release');
        const originalRelease = path.join(f.input.storeRoot, id), newRelease = path.join(f.input.storeRoot, second);
        fs.cpSync(originalRelease, newRelease, { recursive: true });
        const file = path.join(newRelease, 'manifest.json'), manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        manifest.id = second;
        manifest.project.commit = git(secondSource, 'rev-parse', 'HEAD');
        if (directGateway) fs.writeFileSync(path.join(newRelease, 'statics/index.html'), 'B');
        const raw = JSON.stringify(manifest);
        fs.writeFileSync(file, raw);
        const captured = await captureRemoteSource('sample', 'test', second, secondSource, f.input.storeRoot);
        const priorCommit = git(registeredSource, 'rev-parse', 'HEAD');
        if (!retainedDeployment) {
          fs.writeFileSync(path.join(registeredSource, 'omnitron.stacks.json'), JSON.stringify(stacks(candidateNode)));
          git(registeredSource, 'commit', '-qam', 'register selected recipient');
        }
        const rpc = new ProjectRpcService(service);
        const scope = { project: 'sample', stack: 'test' }, request = { ...scope, release: second };
        const stopCount = () => read.mock.calls.filter(([method]) => method === 'executeNodeStackStop').length;
        await expect(rpc.checkRelease(request)).resolves.toMatchObject({ ok: false, state: 'replacement-unavailable' });
        const transfer = gatewayLua ? await publishGatewayRelease(store, f.input.storeRoot, second, sha(raw)) : undefined;
        const incoming = await service.prepareRemoteReleaseSource('sample', 'test', second, { ...f.input, sourceRoot: secondSource,
          manifestSha256: sha(raw), declarationsSha256: captured.declarationsSha256,
          ...(gatewayLua && { stageDirectGateway: true, stageGatewayLua: true }) }, transfer);
        if (retainedDeployment) {
          inv.containers.push({ name: 'sample-test-redis', id: '7'.repeat(64) });
          if (gatewayLua) inv.containers.push({ name: 'sample-test-gateway', id: member.id });
          const keep = { ...request, infrastructure: 'preserve' as const };
          if (gatewayLua) {
            expect(await service.listRemoteReleasePreparations(scope)).toContainEqual(expect.objectContaining({
              stageGatewayLua: true, state: 'prepared', fileTransferId: transfer, preparedDigest: incoming.digest,
            }));
            expect(fs.readlinkSync(path.join(builds, link))).toBe(a);
            expect(stopCount()).toBe(0);
          } else if (directGateway) {
            await expect(rpc.checkRelease(keep)).resolves.toMatchObject({ ok: false, because: expect.stringMatching(/Stage the changed gateway/) });
            expect(stopCount()).toBe(0);
            store.kvSetSync('release:prepared-gateway:' + incoming.digest, b);
          }
          const inspected = await rpc.checkRelease(keep);
          expect(inspected, inspected.because).toMatchObject({ ok: true, deployment: { preservation: {
            mode: 'applications-only', continuity: 'interrupted', sourcePlacement: journal.inspect(scope).placement!.receipt.digest,
            forward: expect.stringMatching(/^[a-f0-9]{64}$/), rollback: expect.stringMatching(/^[a-f0-9]{64}$/),
            infrastructure: directGateway ? directDigest(b) : nativeReview, inventory: expect.any(String), owner: expect.any(String),
          }, rollback: { release: id, prepared: ready.digest } } });
          const plan = inspected.deployment!, proof = plan.preservation!;
          if (handoff) {
            const live = { ...request, infrastructure: 'seamless' as const };
            const first = journal.inspect(scope);
            expect(first.placement?.activated).toBe(true);
            if (!first.placement?.confirmation) {
              const { launchConfirmation } = await import('../../src/project/remote-release-deployment.js');
              journal.activated(scope, first.placement!.receipt.digest, launchConfirmation(await rpc.getStack(scope),
                { id, manifestSha256: f.input.manifestSha256 }, nodeId, new Date().toISOString()));
            }
            await expect(rpc.checkRelease(live)).resolves.toMatchObject({ ok: false, because: expect.stringMatching(/receiver lacks/) });
            overlap = { inventory: proof.inventory, owner: proof.owner };
            const admitted = await rpc.checkRelease(live);
            expect(admitted, admitted.because).toMatchObject({ ok: true, deployment: { stop: { applications: [], containers: [] },
              preservation: { mode: 'overlap', continuity: 'uninterrupted' } } });
            const review = admitted.deployment!.digest;
            await expect(rpc.deployReviewedRelease({ ...live, review: plan.digest })).rejects.toThrow(/changed/);
            holdCandidate(true);
            await expect(rpc.deployReviewedRelease({ ...live, review })).rejects.toThrow(/draining/);
            expect(attempts).toBe(0);
            expect(stopCount()).toBe(0);
            expect((await rpc.getStack(scope)).deploymentOperation).toBeUndefined();
            holdCandidate(false);
            await expect(rpc.deployReviewedRelease({ ...live, review })).rejects.toThrow('Lost the handoff reply');
            await expect(rpc.checkRelease(keep)).resolves.toMatchObject({ ok: false });
            await expect(rpc.checkRelease(live)).resolves.toMatchObject({ deploymentPhase: 'starting', deployment: { digest: review } });
            await expect(rpc.deployReviewedRelease({ ...keep, review })).rejects.toThrow(/handoff/);
            const confirm = () => rpc.deployReviewedRelease({ ...live, review });
            holdCandidate(true);
            await expect(confirm()).rejects.toThrow(/draining/);
            expect(read.mock.calls.filter(([method]) => method === 'executeNodeHandoff')).toHaveLength(1);
            holdCandidate(false);
            await expect(confirm()).resolves.toMatchObject({ deploymentOperation: { phase: 'confirmed', review },
              selectedRelease: { id: second }, launchConfirmation: { apps: [{ handle: 'sample/deployed-b/main' }] } });
            holdCandidate(true);
            await expect(confirm()).resolves.toMatchObject({ deploymentOperation: { phase: 'confirmed', review } });
            holdCandidate(false);
            expect(stopCount()).toBe(0);
            expect(attempts).toBe(1);
            expect(launches).toHaveLength(1);
            const reverse = { ...live, release: id };
            const back = await rpc.checkRelease(reverse);
            const forwardProof = admitted.deployment!.preservation!;
            expect(back, back.because).toMatchObject({ ok: true, deployment: { preservation: {
              mode: 'overlap', forward: forwardProof.rollback, rollback: forwardProof.forward, infrastructure: forwardProof.infrastructure,
            } } });
            const recover = () => rpc.deployReviewedRelease({ ...reverse, review: back.deployment!.digest });
            await expect(recover()).rejects.toThrow('Lost the handoff reply');
            await expect(recover()).resolves.toMatchObject({ deploymentOperation: { phase: 'confirmed' },
              selectedRelease: { id }, launchConfirmation: { apps: [{ handle: 'sample/deployed/main', generation: 'returned-launch' }] } });
            await expect(recover()).resolves.toMatchObject({ selectedRelease: { id } });
            expect(stopCount()).toBe(0);
            expect(attempts).toBe(2);
            expect(launches).toHaveLength(1);
            return;
          }
          expect(plan.stop.containers).toEqual([]);
          expect(plan.stop.retainedContainers?.toSorted()).toEqual(inv.containers.map(item => item.name).sort());
          const confirm = { ...keep, review: plan.digest };
          if (partial) {
            const back = { ...keep, release: id };
            const containers = structuredClone(inv.containers);
            loseLaunchReply = true;
            await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/transport lost/i);
            const failed = await rpc.getStack(scope);
            expect(failed.deploymentOperation).toMatchObject({ phase: 'starting', review: plan.digest });
            expect(failed.launchConfirmation).toBeFalsy();
            // The healthy launch has merely lost its reply. A new deployment cannot take ownership.
            await expect(rpc.checkRelease(back)).resolves.toMatchObject({ ok: false });
            const intended = launched!;
            launched = { ...intended, id: 'unexpected-release' };
            await expect(rpc.checkRelease(back)).resolves.toMatchObject({ ok: false });
            launched = undefined;
            const revision = inv.execution.revision;
            inv.execution.revision--;
            await expect(rpc.checkRelease(back)).resolves.toMatchObject({ ok: false });
            inv.execution.revision = revision;
            inv.execution.apps.push({ name: 'sample/deployed/foreign', generation: 'extra' });
            await expect(rpc.checkRelease(back)).resolves.toMatchObject({ ok: false });
            inv.execution.apps.pop();
            const recover = await rpc.checkRelease(back);
            expect(recover, recover.because).toMatchObject({ ok: true, deployment: { recoveryOf: plan.digest,
              release: id, preservation: { owner: proof.owner, inventory: proof.inventory, forward: proof.rollback, rollback: proof.forward } } });
            expect(recover.deployment!.reuseStopId).toBeUndefined();
            const undo = { ...back, review: recover.deployment!.digest };
            launched = intended;
            await expect(rpc.deployReviewedRelease(undo)).rejects.toThrow();
            expect(stopCount()).toBe(1);
            launched = undefined;
            await expect(rpc.deployReviewedRelease(undo)).resolves.toMatchObject({
              deploymentOperation: { phase: 'confirmed', review: undo.review }, launchConfirmation: { id },
            });
            expect(stopCount()).toBe(2);
            expect((await rpc.getStack(scope)).stopOperation?.id).not.toBe(failed.stopOperation!.id);
            expect(launches.map(start => start.commit)).toEqual([ready.commit, incoming.commit, ready.commit]);
            expect(inv.containers).toEqual(containers);
            return;
          }
          if (gatewayLua) {
            expect(proof.gatewayLua).toMatchObject({ file: modulePath, previousInfrastructure: directDigest(a), infrastructure: directDigest(b) });
            expect(proof).toMatchObject({ direct: { previous: a, digest: b } });
            const before = structuredClone(inv.containers);
            const reverse = { ...keep, release: id };
            await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow('Lost gateway selection reply');
            const pending = await rpc.getStack(scope);
            expect(pending.deploymentOperation?.phase).toBe('selected');
            expect(pending.deploymentOperation?.startRefusal).toBeUndefined();
            await expect(rpc.checkRelease(reverse)).resolves.toMatchObject({ ok: false });
            expect(launches).toHaveLength(1);
            expect(stopCount()).toBe(1);
            expect(fs.readlinkSync(path.join(builds, link))).toBe(a);
            if (gatewayRoundTrip) {
              if (proof.mode !== 'applications-only' || !proof.direct || !proof.gatewayLua) throw Error('Missing gateway pair');
              expect(fs.readFileSync(mountedModule, 'utf8')).toBe('return "new"\n');
              expect(reloadGateway).toHaveBeenCalledTimes(1);
              // The next response is lost after the static link CAS. Both
              // selectors have committed, so another submission only observes them.
              await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow('Lost selector reply');
              expect(fs.readlinkSync(path.join(builds, link))).toBe(b);
              expect(reloadGateway).toHaveBeenCalledTimes(1);
              await expect(rpc.deployReviewedRelease(confirm)).resolves.toMatchObject({
                deploymentOperation: { phase: 'confirmed' }, selectedRelease: { id: second },
                launchConfirmation: { id: second, manifestSha256: incoming.manifestSha256 },
              });
              expect(moduleChanges).toStrictEqual([moduleChanges[0], moduleChanges[0], moduleChanges[0]]);
              expect(reloadGateway).toHaveBeenCalledTimes(1);
              const inspect = () => service.reviewStackStart(scope.project, scope.stack, { infrastructure: 'preserve' });
              expect((await inspect()).digest).toBe(proof.forward);
              const inverse = await rpc.checkRelease(reverse);
              expect(inverse, inverse.because).toMatchObject({ ok: true, deployment: { preservation: {
                forward: proof.rollback, rollback: proof.forward, owner: proof.owner, inventory: proof.inventory,
                infrastructure: proof.gatewayLua.previousInfrastructure,
                gatewayLua: { from: proof.gatewayLua.to, to: proof.gatewayLua.from, previousInfrastructure: proof.infrastructure },
                direct: { previous: b, digest: a, sourceTree: proof.direct.targetTree, targetTree: proof.direct.sourceTree },
              } } });
              const back = inverse.deployment!.preservation!;
              if (back.mode !== 'applications-only' || !back.direct || !back.gatewayLua) throw Error('Missing inverse gateway pair');
              expect(back.direct.sourceGeneration).not.toEqual(proof.direct.sourceGeneration);
              expect(back.gatewayLua.generation).not.toEqual(proof.gatewayLua.generation);
              const undo = { ...reverse, review: inverse.deployment!.digest };
              await expect(rpc.deployReviewedRelease(undo)).resolves.toMatchObject({
                deploymentOperation: { phase: 'confirmed' }, selectedRelease: { id }, launchConfirmation: { id },
              });
              await expect(rpc.deployReviewedRelease(undo)).resolves.toMatchObject({ selectedRelease: { id } });
              expect((await inspect()).digest).toBe(back.forward);
              expect(fs.readlinkSync(path.join(builds, link))).toBe(a);
              expect(fs.readFileSync(mountedModule, 'utf8')).toBe('return "old"\n');
              const fresh = await rpc.checkRelease(keep);
              expect(fresh, fresh.because).toMatchObject({ ok: true, deployment: { prepared: incoming.digest, preservation: {
                forward: proof.forward, rollback: proof.rollback, owner: proof.owner, inventory: proof.inventory,
                gatewayLua: { from: proof.gatewayLua.from, to: proof.gatewayLua.to }, direct: { previous: a, digest: b },
              } } });
              const next = fresh.deployment!.preservation!;
              if (next.mode !== 'applications-only' || !next.direct || !next.gatewayLua) throw Error('Missing fresh gateway pair');
              expect(new Set([proof.direct, back.direct, next.direct].map(pair => pair.sourceGeneration)).size).toBe(3);
              expect(new Set([proof.gatewayLua, back.gatewayLua, next.gatewayLua].map(pair => pair.generation)).size).toBe(3);
              expect(fresh.deployment!.digest).not.toBe(plan.digest);
              await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/superseded/i);
              expect(reloadGateway).toHaveBeenCalledTimes(2);
              expect(moduleChanges).toHaveLength(4);
              expect(launches.map(start => start.commit)).toEqual([ready.commit, incoming.commit, ready.commit]);
              expect(inv.containers).toStrictEqual(before);
              expect(stopCount()).toBe(2);
              return;
            }
            await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/verified restoration before reload/);
            const failed = await rpc.getStack(scope);
            expect(failed.deploymentOperation).toMatchObject({ phase: 'selected', startRefusal: 'gateway', review: plan.digest });
            expect(failed.stopOperation).toMatchObject({ id: pending.stopOperation!.id, phase: 'stopped', keepInfrastructure: true });
            expect(moduleChanges[0]).toMatchObject({ pair: proof.gatewayLua, operation: plan.digest, inventory: proof.inventory,
              stop: failed.stopOperation!.nodes[0]!.operationId, target: [{ path: modulePath, content: 'return "new"\n' }] });
            expect(moduleChanges[1]).toStrictEqual(moduleChanges[0]);
            await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/failed before launch/);
            const inverse = await rpc.checkRelease(reverse);
            expect(inverse, inverse.because).toMatchObject({ ok: true, deployment: { recoveryOf: plan.digest,
              reuseStopId: failed.stopOperation!.id, preservation: { forward: proof.rollback, rollback: proof.forward,
                owner: proof.owner, inventory: proof.inventory, unchangedGateway: plan.digest, infrastructure: directDigest(a) } } });
            expect(inverse.deployment!.preservation).not.toHaveProperty('direct');
            expect(inverse.deployment!.preservation).not.toHaveProperty('gatewayLua');
            const undo = { ...reverse, review: inverse.deployment!.digest };
            await expect(rpc.deployReviewedRelease(undo)).resolves.toMatchObject({
              deploymentOperation: { phase: 'confirmed' }, selectedRelease: { id } });
            await expect(rpc.deployReviewedRelease(undo)).resolves.toMatchObject({ selectedRelease: { id } });
            expect(launches.map(start => start.commit)).toEqual([ready.commit, ready.commit]);
            expect(journal.inspect(scope).placement?.sourceStop).toMatchObject({
              id: pending.stopOperation!.id, returnedFrom: plan.digest, deploymentReview: undo.review, keepInfrastructure: true,
            });
            expect(moduleChanges).toHaveLength(2);
            expect(stopCount()).toBe(1);
            expect(inv.containers).toStrictEqual(before);
            expect(fs.readlinkSync(path.join(builds, link))).toBe(a);
            return;
          }
          if (directGateway) {
            failInstallation = true;
            await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/Lost selector reply/);
            expect(fs.readlinkSync(path.join(builds, link))).toBe(b);
            expect(launches).toHaveLength(1);
            await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/installation incomplete/i);
            const failure = await rpc.getStack(scope);
            expect(failure.deploymentOperation).toMatchObject({ phase: 'selected', startRefusal: 'installation' });
            expect(failure.stopOperation).toMatchObject({ phase: 'stopped', keepInfrastructure: true });
            failInstallation = false;
            await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/failed before launch/);
            const inverse = await rpc.checkRelease({ ...keep, release: id });
            expect(inverse, inverse.because).toMatchObject({ ok: true, deployment: { recoveryOf: plan.digest,
              reuseStopId: failure.stopOperation!.id, preservation: { forward: proof.rollback, rollback: proof.forward } } });
            const undo = { ...keep, release: id, review: inverse.deployment!.digest };
            await expect(rpc.deployReviewedRelease(undo)).resolves.toMatchObject({
              deploymentOperation: { phase: 'confirmed' }, selectedRelease: { id } });
            await expect(rpc.deployReviewedRelease(undo)).resolves.toMatchObject({ selectedRelease: { id } });
            expect(stopCount()).toBe(1);
            expect(launches).toHaveLength(2);
            expect(inv.containers.map(item => item.id)).toEqual(['7'.repeat(64)]);
            expect(fs.readlinkSync(path.join(builds, link))).toBe(a);
            return;
          }
          expect(proof.forward).not.toBe(proof.rollback);
          await expect(rpc.deployReviewedRelease({ ...request, review: plan.digest })).rejects.toThrow(/review changed/i);
          nativeReview = 'e'.repeat(64);
          await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/review changed/i);
          nativeReview = proof.infrastructure;
          expect(stopCount()).toBe(0);
          const inspect = vi.fn(Reflect.get(service, 'inspectRemotePlacement').bind(service));
          Object.assign(service, { inspectRemotePlacement: inspect });
          loseLaunchReply = true;
          await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/transport lost/i);
          expect(inspect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            destination: { release: second, prepared: plan.prepared },
          }), plan.digest);
          expect(stopCount()).toBe(1);
          expect(launches).toHaveLength(2);
          expect(launches[1]!.provisioning).toBeUndefined();
          expect(journal.inspect(scope).nodes).toEqual([{ host: candidateNode.host, port: 9700, nodeId, applications: true }]);
          expect(journal.inspect(scope).placement?.sourceStop).toMatchObject({ keepInfrastructure: true, deploymentReview: plan.digest });
          await expect(rpc.checkRelease(keep)).resolves.toMatchObject({ deploymentPhase: 'starting', deployment: plan });
          nativeReview = 'e'.repeat(64);
          await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/changed during launch confirmation/);
          expect(launches).toHaveLength(2);
          nativeReview = proof.infrastructure;
          await expect(rpc.deployReviewedRelease(confirm)).resolves.toMatchObject({ deploymentOperation: { phase: 'confirmed' } });
          expect(inspect).toHaveBeenCalledOnce();
          expect(launches).toHaveLength(2);
          if (restart) {
            const review = () => service.reviewStackStart(scope.project, scope.stack, { release: second, infrastructure: 'preserve' });
            const before = await review();
            const shutdown = await service.reviewStackStop(scope.project, scope.stack, true);
            await service.stopStack(scope.project, scope.stack, shutdown.digest!, true);
            const held = store.kvGetSync<import('../../src/shared/dto/project.js').StackStopProgress>(stopKey)!;
            expect(held.nodes[0]!.retainedInventory).toBe(shutdown.targets[0]!.inventorySha256);
            const previous = await review();
            expect(previous.digest).toBeTruthy();
            expect(previous.digest).not.toBe(before.digest);
            const name = inv.execution.apps[0]!.name;
            inv.execution.apps[0]!.name = 'sample/deployed/extra';
            expect((await review()).digest).toBeNull();
            inv.execution.apps[0]!.name = name;
            // The new execution owner has the durable stopped intent but no old app handles.
            cold = true;
            const next = await f.owner();
            Object.assign(next.applicationRuntime.execution, { ownerId: 'cold', pid: 88, epoch: 3 });
            f.owner.mockResolvedValue(next);
            const fresh = await review();
            expect(fresh.digest).toMatch(/^[a-f0-9]{64}$/);
            expect(fresh.digest).not.toBe(previous.digest);
            const start = (review: string) => service.startStack(scope.project, scope.stack,
              { source: 'operator', release: second, infrastructure: 'preserve', review });
            await expect(service.startStack(scope.project, scope.stack,
              { source: 'operator', release: second, infrastructure: 'preserve' })).rejects.toThrow(/review/i);
            await expect(start(previous.digest!)).rejects.toThrow(/review/i);
            inv.execution.revision++;
            await expect(start(fresh.digest!)).rejects.toThrow(/review/i);
            inv.execution.revision--;
            inv.containers[0]!.id = '8'.repeat(64);
            expect((await review()).digest).toBeNull();
            inv.containers[0]!.id = '7'.repeat(64);
            inv.definition = '9'.repeat(64);
            expect((await review()).digest).toBeNull();
            inv.definition = 'b'.repeat(64);
            const legacy = structuredClone(held);
            delete legacy.nodes[0]!.retainedInventory;
            store.kvSetSync(stopKey, legacy);
            await expect(start(fresh.digest!)).rejects.toThrow(/review/i);
            store.kvSetSync(stopKey, held);
            expect(launches).toHaveLength(2);
            await start(fresh.digest!);
            expect(stopCount()).toBe(2);
            expect(launches).toHaveLength(3);
            expect(launches[2]!.commit).toBe(launches[1]!.commit);
            expect(launches[2]!.provisioning).toBeUndefined();
            expect(journal.inspect(scope).placement?.selected?.release).toBe(second);
            return;
          }
          const back = await rpc.checkRelease({ ...keep, release: id });
          expect(back, back.because).toMatchObject({ ok: true, deployment: { prepared: ready.digest, rollback: { prepared: plan.prepared },
            preservation: { forward: proof.rollback, rollback: proof.forward, owner: proof.owner, inventory: proof.inventory } } });
          const reverse = { ...keep, release: id, review: back.deployment!.digest };
          const db = store.initSync(), operation = 'release:deployment:sample/test:' + reverse.review;
          inspect.mockClear();
          // Change the durable stop after inspection, just before the target selection CAS.
          db.exec(`CREATE TRIGGER change_stop AFTER UPDATE ON state_kv
            WHEN NEW.key = '${operation}' AND json_extract(NEW.value, '$.phase') = 'selecting'
            BEGIN UPDATE state_kv SET value = json_set(value, '$.supersededAt', '2026-01-02T00:00:00Z') WHERE key = '${stopKey}'; END;`);
          await expect(rpc.deployReviewedRelease(reverse)).rejects.toThrow(/stop receipt changed during placement review/i);
          expect(inspect).toHaveBeenCalledOnce();
          expect(journal.inspect(scope).placement?.selected?.release).toBe(second);
          expect(launches).toHaveLength(2);
          db.exec(`DROP TRIGGER change_stop;
            UPDATE state_kv SET value = json_remove(value, '$.supersededAt') WHERE key = '${stopKey}';`);
          expect((await rpc.getStack(scope)).deploymentOperation).toMatchObject({ phase: 'selecting', review: reverse.review });
          // Resume must inspect again. Lose the acknowledgement after the real selection commits.
          db.exec(`CREATE TRIGGER lose_selection BEFORE UPDATE ON state_kv
            WHEN NEW.key = '${operation}' AND json_extract(NEW.value, '$.phase') = 'selected'
            BEGIN SELECT RAISE(ABORT, 'lost selection acknowledgement'); END;`);
          await expect(rpc.deployReviewedRelease(reverse)).rejects.toThrow(/lost selection acknowledgement/i);
          db.exec('DROP TRIGGER lose_selection');
          expect(inspect).toHaveBeenCalledTimes(2);
          expect(journal.inspect(scope).placement?.selected?.release).toBe(id);
          expect(launches).toHaveLength(2);
          await expect(rpc.deployReviewedRelease(reverse)).resolves.toMatchObject({
            launchConfirmation: { id, manifestSha256: f.input.manifestSha256 },
          });
          expect(inspect).toHaveBeenCalledTimes(2);
          expect(launches).toHaveLength(3);
          expect(stopCount()).toBe(2);
          for (const [method, call] of read.mock.calls) if (method === 'executeNodeStackStop') expect(call?.keepInfrastructure).toBe(true);
          await expect(rpc.deployReviewedRelease(confirm)).rejects.toThrow(/superseded/i);
          return;
        }
        receiverMode = 'preserve';
        await expect(rpc.checkRelease(request)).resolves.toMatchObject({ ok: false, state: 'replacement-unavailable',
          because: expect.stringMatching(/start review/i) });
        expect(stopCount()).toBe(0);
        expect(launches).toHaveLength(1);
        receiverMode = 'reconcile';
        const checked = await rpc.checkRelease(request);
        expect(checked, checked.because).toMatchObject({ ok: true, deployment: { previousDeclarationCommit: priorCommit,
          nodeId, release: second, rollback: { release: id }, stop: { applications: ['sample/deployed/main'], containers: [] } } });
        expect(stopCount()).toBe(0);
        const confirmation = { ...request, review: checked.deployment!.digest };
        expect((await rpc.getStack(scope)).deploymentOperation).toBeUndefined();
        holdCandidate(true);
        await expect(rpc.deployReviewedRelease(confirmation)).rejects.toThrow(/draining/);
        expect(stopCount()).toBe(0);
        expect(launches).toHaveLength(1);
        expect((await rpc.getStack(scope)).deploymentOperation).toBeUndefined();
        holdCandidate(false);
        const previousFile = path.join(originalRelease, 'manifest.json');
        const bytes = fs.readFileSync(previousFile);
        try {
          fs.appendFileSync(previousFile, '\n');
          await expect(rpc.deployReviewedRelease(confirmation)).rejects.toThrow(/manifest/i);
          expect(stopCount()).toBe(0);
        } finally { fs.writeFileSync(previousFile, bytes); }
        inv.execution.revision++;
        await expect(rpc.deployReviewedRelease(confirmation)).rejects.toThrow(/review changed/i);
        inv.execution.revision--;
        loseLaunchReply = true;
        const concurrent = await Promise.allSettled([rpc.deployReviewedRelease(confirmation), rpc.deployReviewedRelease(confirmation)]);
        expect(concurrent.map(result => result.status)).toEqual(['rejected', 'rejected']);
        expect(stopCount()).toBe(1);
        expect(launches).toHaveLength(2);
        // The controller also missed the launch reply. Recover the original generation without another start.
        expect(journal.inspect(scope).placement!.activated).toBe(false);
        const placement = journal.inspect(scope).placement!;
        const progress = { review: confirmation.review, nodeId, release: second, rollbackRelease: id, stopId: placement.sourceStop.id,
          manifestSha256: sha(raw) };
        expect((await rpc.getStack(scope)).deploymentOperation).toEqual({ ...progress, phase: 'starting' });
        expect(launches[1]!.provisioning).toEqual({ placementDigest: placement.receipt.digest, stopOperationId: placement.sourceStop.nodes[0]!.operationId });
        await expect(rpc.checkRelease(request)).resolves.toMatchObject({ ok: true, deploymentPhase: 'starting', deployment: { digest: confirmation.review } });
        await expect(service.startStack(scope.project, scope.stack, { release: second })).rejects.toThrow(/unconfirmed release deployment/i);
        holdCandidate(true);
        await expect(rpc.deployReviewedRelease(confirmation)).resolves.toMatchObject({
          selectedRelease: { id: second }, deploymentOperation: { ...progress, phase: 'confirmed' },
        });
        holdCandidate(false);
        expect(stopCount()).toBe(1);
        expect(launches).toHaveLength(2);
        expect((await rpc.getStack(scope)).deploymentOperation).toEqual({ ...progress, phase: 'confirmed' });
        const registeredAt = f.registration.registeredAt;
        try {
          f.registration.registeredAt = '2026-02-01T00:00:00Z';
          expect((await rpc.getStack(scope)).deploymentOperation).toBeUndefined();
          await expect(rpc.deployReviewedRelease(confirmation)).rejects.toThrow(/superseded/i);
        } finally { f.registration.registeredAt = registeredAt; }
        expect(journal.inspect(scope).placement!.activated).toBe(true);
        const confirmed = (await rpc.getStack(scope)).launchConfirmation!;
        const originalStop = (await rpc.getStack(scope)).stopOperation!;
        try {
          store.kvSetSync(stopKey, { ...originalStop, deploymentReview: 'a'.repeat(64) });
          await expect(rpc.deployReviewedRelease(confirmation)).rejects.toThrow(/superseded/i);
        } finally { store.kvSetSync(stopKey, originalStop); }
        const app = inv.execution.apps[0]!, generation = app.generation;
        app.generation = 'another-launch';
        await expect(rpc.deployReviewedRelease(confirmation)).rejects.toThrow(/launch/i);
        app.generation = generation;
        observedPid++;
        await expect(rpc.deployReviewedRelease(confirmation)).rejects.toThrow(/launch/i);
        observedPid--;
        await expect(rpc.deployReviewedRelease(confirmation)).resolves.toMatchObject({
          status: 'running', launchConfirmation: confirmed, deploymentOperation: { ...progress, phase: 'confirmed' },
        });
        expect(stopCount()).toBe(1);
        expect(launches).toHaveLength(2);
        const back = await rpc.checkRelease({ ...scope, release: id });
        expect(back, back.because).toMatchObject({ ok: true, deployment: { nodeId, release: id, rollback: { release: second } } });
        launched!.id = 'unexpected-release';
        await expect(rpc.checkRelease({ ...scope, release: id })).resolves.toMatchObject({ ok: false, state: 'replacement-unavailable' });
        launched = undefined; // Pinned owner answers, but this application is now absent.
        await expect(rpc.deployReviewedRelease({ ...scope, release: id, review: back.deployment!.digest })).rejects.toThrow(/review changed/i);
        const recover = await rpc.checkRelease({ ...scope, release: id });
        expect(recover, recover.because).toMatchObject({ ok: true, deployment: { recoveryOf: confirmation.review, release: id } });
        const returnedLaunch = { id, nodeId, manifestSha256: f.input.manifestSha256, apps: [expect.objectContaining({ name: 'main' })] };
        await expect(rpc.deployReviewedRelease({ ...scope, release: id, review: recover.deployment!.digest }))
          .resolves.toMatchObject({ status: 'running', selectedRelease: { id }, launchConfirmation: returnedLaunch });
        expect((await rpc.getStack(scope)).launchConfirmation).toMatchObject(returnedLaunch);
        expect(launches.map(item => item.commit)).toEqual([releaseCommit, manifest.project.commit, releaseCommit]);
        expect(stopCount()).toBe(2);
        await expect(rpc.deployReviewedRelease(confirmation)).rejects.toThrow(/superseded/i);
        expect(stopCount()).toBe(2);
        const final = (await rpc.getStack(scope)).stopOperation!;
        expect((await rpc.getStack(scope)).deploymentOperation?.review).toBe(recover.deployment!.digest);
        store.kvSetSync(stopKey, { ...final, deploymentReview: confirmation.review });
        expect((await rpc.getStack(scope)).deploymentOperation).toBeUndefined();
        return;
      }
      const restore = { project: 'sample', stack: 'test', fromNodeId: nodeId, destination: { registered: true as const } };
      await expect(service.reviewRemotePlacement(restore)).rejects.toThrow(/full stop/);
      inv.execution.phase = 'running';
      const stillServing = await service.preflightRemotePlacement({ ...req, fromNodeId: nodeId });
      expect(stillServing.source.revision).toBe(inv.execution.revision);
      expect(stillServing).not.toHaveProperty('digest');
      const stopReview = await service.reviewStackStop('sample', 'test');
      expect(stopReview.digest).toBeTruthy();
      await service.stopStack('sample', 'test', stopReview.digest!);
      expect(read).toHaveBeenCalledWith('executeNodeStackStop', expect.objectContaining({ operationId: 'replacement-stop' }));
      if (registrationMode === 'changed') {
        const priorCommit = git(registeredSource, 'rev-parse', 'HEAD');
        const file = path.join(registeredSource, 'omnitron.stacks.json');
        const declarations = JSON.parse(fs.readFileSync(file, 'utf8'));
        declarations.test.infrastructure = { redis: { ports: { redis: 6397 } } };
        fs.writeFileSync(file, JSON.stringify(declarations));
        git(registeredSource, 'commit', '-qam', 'revise service configuration');
        const refreshed = await service.prepareRemoteReleaseSource('sample', 'test', id, f.input);
        const same = { ...req, fromNodeId: nodeId, destination: { release: id, prepared: refreshed.digest } };
        await expect(service.reviewRemotePlacement(same)).rejects.toThrow(/registered stack has changed/);
        const update = { ...same, previousDeclarationCommit: priorCommit };
        await expect(service.reviewRemotePlacement({ ...update, previousDeclarationCommit: originalCommit })).rejects.toThrow(/does not match/);
        await expect(service.reviewRemotePlacement({ ...update, fromNodeId: oldNode.nodeId })).rejects.toThrow(/same-recipient/);
        const at = f.registration.registeredAt;
        f.registration.registeredAt = '2026-01-02T00:00:00.000Z';
        await expect(service.reviewRemotePlacement(update)).rejects.toThrow(/does not match/);
        f.registration.registeredAt = at;
        const change = await service.reviewRemotePlacement(update);
        expect(change.registrationChange?.previousDeclarationCommit).toBe(priorCommit);
        expect(change.registrationChange?.previous).not.toBe(change.registrationChange?.current);
        inv.execution.revision++;
        await expect(service.selectRemotePlacement({ ...update, review: change.digest })).rejects.toThrow(/generation/);
        inv.execution.revision--;
        expect(await service.selectRemotePlacement({ ...update, review: change.digest })).toEqual(change);
        expect(await service.selectRemotePlacement({ ...update, review: change.digest })).toEqual(change);
        await expect(service.reviewRemotePlacement(same)).rejects.toThrow(/newer full stop/);
        const oldStop = store.kvGetSync<ReturnType<typeof saved>>(stopKey)!;
        store.kvSetSync(stopKey, { ...oldStop, id: 'other-receipt-same-execution' });
        await expect(service.reviewRemotePlacement(same)).rejects.toThrow(/newer full stop/);
        const freshStop = await service.reviewStackStop('sample', 'test');
        await service.stopStack('sample', 'test', freshStop.digest!);
        const renewed = await service.reviewRemotePlacement(same);
        expect(renewed.stopId).not.toBe(change.stopId);
        expect(renewed.generation).toBeGreaterThan(change.generation);
        inv.execution.phase = 'running';
        await expect(service.selectRemotePlacement({ ...same, review: renewed.digest })).rejects.toThrow(/stopped execution/);
        inv.execution.phase = 'stopped';
        await expect(service.selectRemotePlacement({ ...same, review: renewed.digest })).resolves.toEqual(renewed);
        await expect(service.selectRemotePlacement({ ...same, review: renewed.digest })).resolves.toEqual(renewed);
        return;
      }
      const back = await service.reviewRemotePlacement(restore);
      await service.selectRemotePlacement({ ...restore, review: back.digest });
      expect(nativeResolve(base, 'sample').test.nodes[0].nodeId).toBe(oldNode.nodeId);
      expect(launches).toHaveLength(1);
      expect(invokeOnSlave).not.toHaveBeenCalled();
      await expect(service.startStack('sample', 'test', { source: 'operator' })).rejects.toThrow(
        /explicitly verified immutable release/,
      );
    } finally {
      if (gatewayRoundTrip) {
        vi.mocked(observeGateway).mockReset();
        vi.mocked(reloadGateway).mockReset();
        resetEnvCache();
      }
      await store.dispose();
    }
  }

  // Every placement verifies real Git checkouts and launches isolated declaration readers.
  it.each(['original', 'changed', 'deployment', 'migration', 'legacy', 'unacknowledged', 'qualified', 'cold-refusal',
    'retained', 'retained-restart', 'retained-partial', 'retained-installation', 'retained-gateway', 'retained-gateway-roundtrip', 'seamless'])(
    'routes a selected placement with a %s registered declaration', exercisePlacement, 120_000);

  it('refuses a source digest on the mutating public start before resolving the incumbent stack', async () => {
    const resolveProjectStack = vi.fn(), startStack = vi.fn();
    const rpc = new ProjectRpcService({ resolveProjectStack, startStack } as unknown as ProjectService);
    const input = { project: 'sample', stack: 'test', release: id, prepared: declarationsSha };
    await expect(rpc.startStack(input)).rejects.toThrow(/cannot activate/);
    expect(resolveProjectStack).not.toHaveBeenCalled();
    expect(startStack).not.toHaveBeenCalled();
  });

  it('requires administrator authority for controller paths and permits an operator to recheck only an approved digest', () => {
    for (const name of ['prepareRemoteReleaseSource', 'reviewGatewayPreparation', 'retryPublishedApplications', 'listRemoteReleasePreparations', 'readRemoteReleasePreparationLog', 'checkRemoteReleaseSource', 'reviewPreparedHostBindings',
      'preflightRemotePlacement', 'reviewRemotePlacement', 'selectRemotePlacement', 'deployReviewedRelease', 'confirmServingRelease', 'inspectFirstWrite', 'prepareRehearsal', 'rehearseMigrations']) {
      const rule = Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, ProjectRpcService.prototype, name);
      for (const role of ['viewer', 'operator', 'admin'])
        expect(validateAccessRequirements({ roles: [role], permissions: [] }, rule).allowed).toBe(role === 'admin' ||
          (['checkRemoteReleaseSource', 'listRemoteReleasePreparations'].includes(name) && role === 'operator'));
    }
  });

  it('shows a pending journal from a previous controller as interrupted without manufacturing a terminal result', async () => {
    const f = fixture(), scope = { project: 'sample', stack: 'test' };
    const state = { kvUpdateSync: (key: string, update: (prior: unknown) => unknown) => f.records.set(key, update(f.records.get(key))),
      kvGetSync: (key: string) => f.records.get(key), kvKeys: async () => [...f.records.keys()] } as unknown as DaemonStateStore;
    const before = await import('../../src/project/release-preparation.js');
    before.beginPreparation(state, { ...scope, release: id, nodeId, manifestSha256: manifestSha }, 'registration', 'recipient');
    const retained = JSON.stringify([...f.records.values()]);
    vi.resetModules();
    const after = await import('../../src/project/release-preparation.js');
    const [row] = await after.listPreparations(state, scope, () => (registration, _node, recipient) => registration === 'registration' && recipient === 'recipient');
    expect(row).toMatchObject({ state: 'interrupted', reason: expect.stringMatching(/no final outcome/) });
    expect(row).not.toHaveProperty('finishedAt'); expect(row).not.toHaveProperty('preparedDigest');
    expect(JSON.stringify([...f.records.values()])).toBe(retained);
  });
});
