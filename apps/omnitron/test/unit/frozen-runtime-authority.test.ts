import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { RemoteDeployer, artifactDirOnNode, installationKey } from '../../src/services/remote-deployer.service.js';
import { ProjectService } from '../../src/services/project.service.js';
import { installationDigest } from '../../src/project/managed-handoff.js';
import { assertResidentApplicationRuntime, assertSameApplicationRuntime, type ApplicationRuntime } from '../../src/services/host-upgrade.js';
import { selectNodeApps } from '../../src/project/node-app-config.js';

const runtime: ApplicationRuntime = { root: '/runtime/packages/0', executable: '/runtime/node', commit: 'a'.repeat(40),
  execution: { mode: 'resident', protocol: 1, ownerId: 'private-owner', pid: 42, epoch: 3 } };
const launch = { mode: 'script' as const, file: 'dist/worker.mjs', closureSha256: 'e'.repeat(64) };
const release = { releaseId: 'fixture', app: 'worker', manifestSha256: 'b'.repeat(64), artifactSha256: 'c'.repeat(64),
  artifactBytes: 3, frameworkCommit: 'd'.repeat(40), runtimeOrigin: { projectCommit: 'f'.repeat(40), producerApp: 'producer',
    consumer: { releaseId: 'fixture', manifestSha256: 'b'.repeat(64), app: 'worker' },
    entry: { relativeFile: launch.file, mode: launch.mode } } };
const artifact = { release, launch, app: 'worker', version: '1.0.0', path: '/archive.tgz', size: 3,
  builtAt: '2026-11-04', checksum: release.artifactSha256, tarballSha256: release.artifactSha256 };
const treeSha256 = '3'.repeat(64);
const installedReply = JSON.stringify({ nodeOptions: '', treeSha256 });

describe('verified application execution authority', () => {
  const account = { uid: 1001, gid: 1002, instanceHome: '/home/service/.omnitron' };
  const bundle = { root: '/runtime/controller', managed: { applicationAccount: account }, applicationRuntime: {
    ...runtime, target: { platform: 'linux', arch: 'x64', node: 'v22.23.4', abi: '127', libc: '2.39', executableSha256: '1'.repeat(64) },
  } };
  const login = { host: 'example.invalid', username: 'root' };
  const recipient = { ...login, expectedHostFingerprint: 'SHA256:' + 'A'.repeat(43), registrationId: 'fixture-host' };
  const scope = { project: 'fixture', stack: 'test', releaseId: release.releaseId, manifestSha256: release.manifestSha256, operationId: 'prepare' };
  const installation = artifact.version + '-' + createHash('sha256').update(JSON.stringify({
    origin: release, ownerPackage: runtime.root, nodeOptions: '',
  })).digest('hex');
  function splitAccountFixture(confirmed: boolean) {
    const service = new RemoteDeployer({ info() {}, warn() {}, error() {} } as never, {} as never) as any;
    const directory = artifactDirOnNode('fixture', artifact.app, installation);
    const file = { app: artifact.app, file: directory + '/worker-1.0.0.tar.gz', bytes: artifact.size, sha256: artifact.tarballSha256 };
    const receipt = JSON.stringify({ state: 'staged', files: confirmed ? [file] : [] });
    Object.assign(service, {
      underLease: vi.fn(async (_target: object, _purpose: string, run: () => Promise<void>) => run()),
      verifySSH: vi.fn(), emitProgress: vi.fn(), inspectInstalledBundle: vi.fn(async () => bundle),
      sshExecData: vi.fn(async () => receipt), scpTransfer: vi.fn(),
      sshExec: vi.fn(async (_target: object, command: string) => {
        if (command.startsWith('test -e ')) return 'absent';
        if (command.includes('await writeInstalledReleaseReceipt(')) return installedReply;
        if (command.includes('.omnitron-release.json')) return 'stale';
        return '';
      }),
      migrateNodeApps: vi.fn(async () => new Map()), registerNodeApps: vi.fn(async () => ({ changed: true })),
      openGatewayPath: vi.fn(), appsOnline: vi.fn(async () => new Set()), signalRemoteDaemon: vi.fn(async () => ({ ok: true })),
      verifyHealth: vi.fn(async () => ({ online: true })), recordRunningArtifact: vi.fn(),
    });
    return service;
  }
  function dualBootstrap(file: string) {
    const entry = { mode: 'bootstrap' as const, relativeFile: file };
    return { ...artifact, launch: { ...launch, mode: entry.mode, file }, release: {
      ...release, runtimeOrigin: { ...release.runtimeOrigin, producerApp: artifact.app, entry },
    } };
  }
  it('prepares two independently sealed entries without a second transfer or launch', async () => {
    const service = splitAccountFixture(true);
    const app = dualBootstrap('dist/bootstrap.js');
    const listener = dualBootstrap('dist/request-only.js');
    const install = vi.fn(async (_target, current, _project, options) => {
      expect(options.startAfterInstall).toBe(false);
      return { status: 'success', directory: current === listener ? 'passive' : 'normal', migrationNode: runtime.executable, treeSha256 };
    });
    Object.assign(service, { deployToNode: install });
    const input = [{ artifact: app, requestOnly: listener, nodeOptions: '' }];
    expect(await service.preparePublishedApplications(recipient, bundle, scope, input, vi.fn()))
      .toEqual([{ app: 'worker', directory: 'normal', requestDirectory: 'passive', treeSha256, requestTreeSha256: treeSha256 }]);
    expect(service.underLease).toHaveBeenCalledOnce();
    expect(install.mock.calls.map(call => call[1])).toEqual([app, listener]);
    expect(service.signalRemoteDaemon).not.toHaveBeenCalled();
    expect(service.scpTransfer).not.toHaveBeenCalled();
    install.mockResolvedValue({ status: 'success', directory: 'alias', migrationNode: runtime.executable, treeSha256 });
    await expect(service.preparePublishedApplications(recipient, bundle, scope, input, vi.fn())).rejects.toThrow(/separate/);
  });
  function publishedPair() {
    const app = dualBootstrap('dist/bootstrap.js'), listener = dualBootstrap('dist/request-only.js');
    const nodeOptions = '--max-old-space-size=512';
    const directory = (origin: typeof app.release) => app.version + '-' + createHash('sha256').update(
      JSON.stringify({ origin, ownerPackage: runtime.root, nodeOptions })).digest('hex');
    const input = [{ artifact: app, requestOnly: listener, nodeOptions }];
    const request = { protocol: 1, project: scope.project, releaseId: scope.releaseId, manifestSha256: scope.manifestSha256,
      ownerSha256: preservedOwner, accountSha256: accountDigest, members: [{ app: app.app, nodeOptions }] };
    const command = 'omnitron --json fleet verify-published ' + Buffer.from(JSON.stringify(request)).toString('base64url');
    const member = { app: app.app, directory: directory(app.release), requestDirectory: directory(listener.release),
      treeSha256, requestTreeSha256: '4'.repeat(64) };
    const data = { protocol: 1, requestSha256: createHash('sha256').update(JSON.stringify(request)).digest('hex'), members: [member] };
    return { input, command, member, data };
  }
  it('remeasures both canonical installations under the registered account without entering delivery', async () => {
    const service = splitAccountFixture(true);
    const { input, command, member, data } = publishedPair();
    const install = vi.spyOn(service, 'deployToNode');
    service.sshExec.mockResolvedValueOnce(JSON.stringify({ ok: true, data }));
    const check = vi.fn();
    await expect(service.verifyPublishedApplications(recipient, bundle, scope, input, check)).resolves.toEqual([member]);
    expect(service.underLease).toHaveBeenCalledOnce();
    expect(service.inspectInstalledBundle).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenCalled();
    expect(service.sshExec).toHaveBeenCalledOnce();
    const target = service.sshExec.mock.calls[0][0];
    expect(service.sshExec).toHaveBeenCalledWith(expect.objectContaining(recipient), command, expect.any(Number));
    const guarded = service.guardedCommand(target, command, 1000).command;
    expect(guarded).toContain('enterManagedInstance');
    expect(guarded).toContain(JSON.stringify(account));
    for (const effect of [install, service.sshExecData, service.emitProgress, service.migrateNodeApps,
      service.scpTransfer, service.registerNodeApps, service.signalRemoteDaemon]) expect(effect).not.toHaveBeenCalled();
  });
  it('never repairs an incomplete pair or accepts drift in the account, execution owner or registration', async () => {
    const service = splitAccountFixture(true);
    const { input, member, data } = publishedPair();
    const app = input[0]!.artifact;
    const install = vi.spyOn(service, 'deployToNode');
    const verify = (check = () => {}) => service.verifyPublishedApplications(recipient, bundle, scope, input, check);
    await expect(service.verifyPublishedApplications(recipient, bundle, scope, [{ artifact: app, nodeOptions: '' }], vi.fn()))
      .rejects.toThrow(/request-only/);
    await expect(service.verifyPublishedApplications({ ...recipient, registrationId: undefined }, bundle, scope, input, vi.fn()))
      .rejects.toThrow(/registered administrative endpoint/);
    expect(service.underLease).not.toHaveBeenCalled();
    service.sshExec.mockRejectedValueOnce(Error('unknown command'));
    await expect(verify()).rejects.toThrow(/unknown command/);
    for (const wrong of [{ ...data, protocol: 2 }, { ...data, requestSha256: accountDigest }, { ...data, members: [] },
      ...[{ requestDirectory: member.directory }, { treeSha256: 'stale' }, { requestTreeSha256: undefined },
        { app: 'other' }, { directory: member.directory + '-foreign' }].map(fields => ({ ...data, members: [{ ...member, ...fields }] }))]) {
      service.sshExec.mockResolvedValueOnce(JSON.stringify({ ok: true, data: wrong }));
      await expect(verify()).rejects.toThrow(/proof/);
    }
    service.sshExec.mockResolvedValue(JSON.stringify({ ok: true, data }));
    for (const changed of [
      { ...bundle, managed: { applicationAccount: { ...account, uid: 1003 } } },
      { ...bundle, applicationRuntime: { ...bundle.applicationRuntime, execution: { ...runtime.execution, epoch: 4 } } },
      { ...bundle, applicationRuntime: { ...bundle.applicationRuntime, target: { ...bundle.applicationRuntime.target, abi: '128' } } },
    ]) {
      service.inspectInstalledBundle.mockResolvedValueOnce(bundle).mockResolvedValueOnce(changed);
      await expect(verify()).rejects.toThrow(/account changed|owner|target/);
    }
    service.sshExec.mockClear();
    await expect(verify(() => { if (service.sshExec.mock.calls.length) throw Error('superseded'); })).rejects.toThrow(/superseded/);
    expect(service.sshExec).toHaveBeenCalledOnce();
    expect(install).not.toHaveBeenCalled();
    expect(service.sshExecData).not.toHaveBeenCalled();
    expect(service.emitProgress).not.toHaveBeenCalled();
  });
  it('stages and seals each bootstrap with its own origin and sends the launch pair only for the listener', async () => {
    const service = splitAccountFixture(true);
    const app = dualBootstrap('dist/bootstrap.js');
    const listener = dualBootstrap('dist/request-only.js');
    const staged: unknown[] = [];
    service.sshExecData.mockImplementation(async (_target: object, command: string) => {
      const { request } = JSON.parse(/ '(\{[^']+\})'$/.exec(command)![1]!);
      staged.push(request);
      const file = request.members[0].directory + '/worker-1.0.0.tar.gz';
      return JSON.stringify({ state: 'staged', files: [{ app: app.app, file, bytes: app.size, sha256: app.tarballSha256 }] });
    });
    const [sealed] = await service.preparePublishedApplications(recipient, bundle, scope,
      [{ artifact: app, requestOnly: listener, nodeOptions: '' }], vi.fn());
    expect(sealed.requestDirectory).not.toBe(sealed.directory);
    const directory = artifactDirOnNode(scope.project, app.app, sealed.directory);
    const requestDirectory = artifactDirOnNode(scope.project, app.app, sealed.requestDirectory);
    expect(staged).toStrictEqual([
      { project: scope.project, members: [{ version: app.version, origin: app.release, directory }] },
      { project: scope.project, members: [{ version: listener.version, origin: listener.release, directory: requestDirectory,
        requestOnly: { launch: app.launch, requestOnlyLaunch: listener.launch } }] },
    ]);
    const commands: string[] = service.sshExec.mock.calls.map(([, command]: [unknown, string]) => command);
    const installs = commands.filter(command => command.includes('await writeInstalledReleaseReceipt('));
    expect(installs).toHaveLength(2);
    for (const [index, current] of [app, listener].entries()) {
      expect(installs[index]).toContain('const root=' + JSON.stringify(index === 0 ? directory : requestDirectory));
      expect(installs[index]).toContain('origin=' + JSON.stringify(current.release));
      expect(installs[index]).toContain('verifyFrozenApplication(root,' + JSON.stringify(current.launch));
    }
    for (const effect of [service.scpTransfer, service.migrateNodeApps, service.registerNodeApps, service.signalRemoteDaemon,
      service.verifyHealth, service.recordRunningArtifact, service.openGatewayPath]) expect(effect).not.toHaveBeenCalled();
  });
  it('denies a listener on imported bytes even when both entries have the same producer', async () => {
    const service = splitAccountFixture(true);
    const imported = (file: string) => {
      const input = dualBootstrap(file);
      return { ...input, release: { ...input.release, releaseId: 'import', manifestSha256: '1'.repeat(64) } };
    };
    const input = [{ artifact: imported('dist/bootstrap.js'), requestOnly: imported('dist/listener.js'), nodeOptions: '' }];
    await expect(service.preparePublishedApplications(recipient, bundle, scope, input, vi.fn())).rejects.toThrow(/same sealed artifact/);
    expect(service.underLease).not.toHaveBeenCalled();
  });
  it('refuses an alternate origin, payload, closure or ordinary bootstrap before acquiring the lease', async () => {
    const service = splitAccountFixture(true);
    const app = dualBootstrap('dist/bootstrap.js');
    const next = dualBootstrap('dist/request-only.js');
    for (const requestOnly of [app, { ...next, size: 40 }, { ...next, release: { ...next.release, manifestSha256: 'a'.repeat(64) } },
      { ...next, launch: { ...next.launch, closureSha256: 'a'.repeat(64) } }]) {
      await expect(service.preparePublishedApplications(recipient, bundle, scope,
        [{ artifact: app, requestOnly, nodeOptions: '' }], vi.fn())).rejects.toThrow(/same sealed artifact/);
    }
    expect(service.underLease).not.toHaveBeenCalled();
  });
  it('seals a Files publication under lease without activating it and reopens the seal on deployment', async () => {
    const service = splitAccountFixture(true);
    const current = vi.fn();
    await service.preparePublishedApplications(recipient, bundle, scope, [{ artifact, nodeOptions: '' }], current);
    expect(service.underLease).toHaveBeenCalledWith(recipient, 'prepare fixture/test', expect.any(Function));
    expect(current).toHaveBeenCalledTimes(3);
    expect(service.sshExecData).toHaveBeenCalledOnce();
    for (const effect of [service.scpTransfer, service.migrateNodeApps, service.registerNodeApps, service.signalRemoteDaemon,
      service.verifyHealth, service.recordRunningArtifact, service.openGatewayPath]) expect(effect).not.toHaveBeenCalled();
    const verify = vi.fn();
    service.sshExec.mockImplementation(async (_target: object, command: string) => {
      if (!command.includes('.omnitron-release.json')) return '__none__';
      verify(command);
      return treeSha256;
    });
    const [result] = await service.deployToStack([recipient], [artifact], scope.project, {
      stack: scope.stack, apps: [{ name: artifact.app, script: launch.file }],
    });
    expect(verify).toHaveBeenCalledWith(expect.stringContaining(installation));
    expect(result).toMatchObject({ status: 'success', directory: installation, unchanged: false });
    expect(service.sshExecData).toHaveBeenCalledOnce();
    expect(service.registerNodeApps).toHaveBeenCalledOnce();
    expect(service.verifyHealth).toHaveBeenCalledOnce();
    expect(service.recordRunningArtifact).toHaveBeenCalledOnce();
  });
  const accountDigest = createHash('sha256').update(JSON.stringify(account)).digest('hex');
  const preservedOwner = createHash('sha256').update(JSON.stringify(bundle.applicationRuntime)).digest('hex');
  describe('repeated Files preparation of an approved installation', () => {
    const suffix = '-2caf54c3-b3f4-480d-95ac-230f2a40ef52';
    const digest = 'f'.repeat(64);
    const identity = { release: release.releaseId, manifestSha256: release.manifestSha256, prepared: digest };
    const primary = dualBootstrap('dist/bootstrap.js'), listener = dualBootstrap('dist/listen.js');
    const inputs = [{ artifact: primary, requestOnly: listener, nodeOptions: '' }];
    const canonical = (item: typeof primary) => item.version + '-' + installationKey(item.release, runtime, '');
    const directory = canonical(primary) + suffix;
    const request = canonical(listener);
    const requestTreeSha256 = '4'.repeat(64);
    const checkOnly = (service: ReturnType<typeof splitAccountFixture>) => {
      expect(service.sshExecData).not.toHaveBeenCalled();
      expect(service.scpTransfer).not.toHaveBeenCalled();
      expect(service.signalRemoteDaemon).not.toHaveBeenCalled();
      expect(service.registerNodeApps).not.toHaveBeenCalled();
      for (const [, command] of service.sshExec.mock.calls) {
        expect(command).toContain('.omnitron-release.json');
        expect(command).not.toMatch(/mkdir|writeInstalledReleaseReceipt|tar -x|test -e/);
      }
    };
    function retained(legacy = false) {
      const requestDirectory = legacy ? request : request + suffix;
      const pair = installationDigest(identity, [{ app: artifact.app, directory, requestDirectory }]);
      const member = { app: artifact.app, directory, treeSha256, ...(!legacy && { requestDirectory, requestTreeSha256 }) };
      return { digest, pair, applications: { accountDigest, members: [member] } };
    }
    it.each([false, true])('uses the exact committed pair without another delivery, legacy=%s', async legacy => {
      const service = splitAccountFixture(true);
      const previous = retained(legacy);
      const requestDirectory = legacy ? request : request + suffix;
      service.sshExec.mockImplementation(async (_: unknown, command: string) =>
        command.includes(directory) ? treeSha256 : command.includes(requestDirectory) ? requestTreeSha256 : 'stale');
      const staged = await service.preparePublishedApplications(recipient, bundle, scope, inputs, vi.fn(), previous);
      expect(staged).toEqual([{ app: artifact.app, directory, treeSha256, requestDirectory, requestTreeSha256 }]);
      expect(service.underLease).toHaveBeenCalledOnce();
      expect(service.sshExec).toHaveBeenCalledTimes(2);
      checkOnly(service);
    });
    it.each(['stale primary', 'stale listener', 'other pair', 'missing listener pin', 'wrong principal', 'old package',
      'new launch options', 'different tree', 'foreign path', 'new authority', 'account swap', 'lost pair'])('blocks writes on %s', async reason => {
      const service = splitAccountFixture(true);
      const previous = retained(reason === 'stale listener');
      const member = previous.applications.members[0]!;
      if (reason === 'other pair') previous.pair = 'a'.repeat(64);
      if (reason === 'missing listener pin') delete member.requestTreeSha256;
      if (reason === 'wrong principal') previous.applications.accountDigest = '0'.repeat(64);
      if (reason === 'old package') member.directory = artifact.version + '-' + '2'.repeat(64);
      if (reason === 'foreign path') member.directory = directory + '/other';
      if (reason === 'new authority') previous.digest = '0'.repeat(64);
      if (reason === 'account swap') service.inspectInstalledBundle.mockResolvedValueOnce(bundle)
        .mockResolvedValueOnce({ ...bundle, managed: { applicationAccount: { ...account, uid: 1005 } } });
      const input = reason === 'new launch options' ? [{ ...inputs[0]!, nodeOptions: '--max-old-space-size=128' }] : inputs;
      service.sshExec.mockImplementation(async (_: unknown, command: string) => {
        if (command.includes(directory)) return reason === 'stale primary' ? 'stale' : treeSha256;
        if (reason === 'account swap') return requestTreeSha256;
        return reason === 'different tree' ? treeSha256 : 'stale';
      });
      await expect(service.preparePublishedApplications(recipient, bundle, scope, input, vi.fn(),
        reason === 'lost pair' ? { ...previous, pair: null } : previous)).rejects.toThrow();
      if (reason === 'account swap') expect(service.sshExec).toHaveBeenCalledTimes(2);
      checkOnly(service);
    });
    it('retrieves a private primary from the same controller journal and refuses a concurrent change', async () => {
      const deployer = splitAccountFixture(true);
      const member = { app: artifact.app, directory: installation + suffix, treeSha256 };
      const record = { registration: 'registration', recipient: 'node', release: identity.release };
      const journal = new Map<string, unknown>([
        ['release:prepared-applications:' + digest, { accountDigest, members: [member] }],
        ['release:remote-source:' + scope.project + '/' + scope.stack + ':' + digest, record],
      ]);
      const checkRegistration = vi.fn();
      const service = Object.assign(Object.create(ProjectService.prototype), {
        deployer,
        daemonStateStore: { kvGetSync: (key: string) => structuredClone(journal.get(key) ?? null) },
        publicationContext: async () => ({ admin: recipient, bundle, scope, accountDigest, runtime: preservedOwner,
          applications: [{ artifact, nodeOptions: '' }], checkRegistration }),
      });
      const source = { record, receipt: { ...scope, release: identity.release, digest }, opened: { verifyTree: vi.fn() } };
      deployer.sshExec.mockImplementation(async (_: unknown, command: string) =>
        command.includes(member.directory) ? treeSha256 : 'stale');
      const result = await service.installPublishedApplications(source, scope.operationId);
      expect(result.prepared.members).toEqual([member]);
      expect(deployer.sshExec).toHaveBeenCalledOnce();
      result.assertPrior();
      journal.set('release:installations:' + digest, 'a'.repeat(64));
      expect(() => result.assertPrior()).toThrow('retained publication changed');
      checkOnly(deployer);
    });
  });
  it('reactivates the exact private installation after a collision without another install or start', async () => {
    const service = splitAccountFixture(true);
    service.sshExec.mockImplementation(async (_target: object, command: string) => {
      if (command.startsWith('test -e ')) return 'occupied';
      return command.includes('await writeInstalledReleaseReceipt(') ? installedReply : 'stale';
    });
    service.sshExecData.mockImplementation(async (_target: object, command: string) => {
      const { request } = JSON.parse(/ '(\{[^']+\})'$/.exec(command)![1]!);
      const file = request.members[0].directory + '/worker-1.0.0.tar.gz';
      return JSON.stringify({ state: 'staged', files: [{ app: artifact.app, file, bytes: artifact.size, sha256: artifact.tarballSha256 }] });
    });
    const members = await service.preparePublishedApplications(recipient, bundle, scope, [{ artifact, nodeOptions: '' }], vi.fn());
    const directory = members[0].directory;
    expect(directory.startsWith(installation + '-')).toBe(true);
    service.sshExec.mockClear().mockImplementation(async (_target: object, command: string) =>
      command.includes('.omnitron-release.json') ? command.includes(directory) ? treeSha256 : 'stale' : '__none__');
    service.registerNodeApps.mockResolvedValue({ changed: true, startedFrom: new Map() });
    const generation = '10e520c1-25f0-43a9-9833-5bdbf7be9100';
    service.deploymentInventory = vi.fn(async () => new Map([[artifact.app, {
      name: 'fixture/deployed/worker', status: 'online', generation, release: {
        state: 'confirmed', basis: 'verified-launch', launchId: generation, observedAt: new Date().toISOString(),
        releaseId: release.releaseId, manifestSha256: release.manifestSha256, artifactSha256: artifact.tarballSha256,
        consumer: release.runtimeOrigin.consumer,
      },
    }]]));
    const [result] = await service.deployToStack([recipient], [artifact], scope.project, {
      stack: scope.stack, apps: [{ name: artifact.app, script: launch.file }], preservedOwner,
      prepared: { accountDigest, members },
    });
    expect(result).toMatchObject({ status: 'success', directory });
    expect(service.sshExecData).toHaveBeenCalledOnce();
    expect(service.registerNodeApps).toHaveBeenCalledOnce();
    expect(service.registerNodeApps.mock.calls[0][3][0].directory).toBe(directory);
    expect(service.recordRunningArtifact).toHaveBeenCalledOnce();
    for (const effect of [service.migrateNodeApps, service.scpTransfer, service.signalRemoteDaemon,
      service.openGatewayPath, service.verifyHealth]) expect(effect).not.toHaveBeenCalled();
  });
  it('checks a prepared batch under one owner, verifies each tree and refuses drift without writing', async () => {
    const service = splitAccountFixture(true);
    const artifacts = Array.from({ length: 6 }, (_, index) => {
      const app = 'worker-' + index;
      return { ...artifact, app, release: { ...release, app, runtimeOrigin: {
        ...release.runtimeOrigin, consumer: { ...release.runtimeOrigin.consumer, app },
      } } };
    });
    const members = artifacts.map(item => ({ app: item.app, treeSha256, directory: item.version + '-' +
      createHash('sha256').update(JSON.stringify({ origin: item.release, ownerPackage: runtime.root, nodeOptions: '' })).digest('hex') }));
    const options = { stack: scope.stack, apps: members.map(({ app }) => ({ name: app, script: launch.file })),
      preservedOwner, prepared: { accountDigest, members } };
    const seals = vi.fn();
    service.sshExec.mockImplementation(async (_target: object, command: string) => {
      if (!command.includes('.omnitron-release.json')) return '__none__';
      seals(command);
      return command.includes(members[2]!.directory) ? '4'.repeat(64) : treeSha256;
    });
    const results = await service.deployToStack([recipient], artifacts, scope.project, options);
    expect(seals).toHaveBeenCalledTimes(6);
    expect(service.inspectInstalledBundle).toHaveBeenCalledOnce();
    expect(service.sshExec).toHaveBeenCalledTimes(6);
    expect(results).toHaveLength(6);
    for (const result of results) expect(result).toMatchObject({ status: 'failed', installationIncomplete: true });
    expect(service.sshExecData).not.toHaveBeenCalled();
    expect(service.registerNodeApps).not.toHaveBeenCalled();
    expect(service.recordRunningArtifact).not.toHaveBeenCalled();
    await expect(service.deployToStack([recipient], artifacts, scope.project,
      { ...options, prepared: { accountDigest, members: members.slice(1) } })).rejects.toThrow(/prepared/i);
    await expect(service.deployToStack([recipient], artifacts, scope.project,
      { ...options, prepared: { accountDigest: '0'.repeat(64), members } })).rejects.toThrow(/account/i);
    expect(seals).toHaveBeenCalledTimes(6);
  });
  it('reuses one passive owner observation and verifies each installation without reading running markers', async () => {
    const service = splitAccountFixture(true);
    const pair = [{ artifact: dualBootstrap('dist/bootstrap.js'), requestOnly: dualBootstrap('dist/request-only.js'), nodeOptions: '' }];
    service.sshExec.mockImplementation(async (_target: object, command: string) => {
      expect(command).toContain('.omnitron-release.json');
      expect(command).not.toMatch(/^if \[ -f .*\.artifact-sha256/);
      return treeSha256;
    });
    const [installed] = await service.preparePublishedApplications(recipient, bundle, scope, pair, vi.fn());
    expect(installed).toMatchObject({ treeSha256, requestTreeSha256: treeSha256 });
    expect(service.inspectInstalledBundle).toHaveBeenCalledTimes(2);
    expect(service.verifySSH).not.toHaveBeenCalled();
    expect(service.sshExec).toHaveBeenCalledTimes(2);
    expect(service.sshExecData).not.toHaveBeenCalled();
    service.inspectInstalledBundle.mockResolvedValueOnce(bundle).mockResolvedValueOnce({ ...bundle, applicationRuntime: {
      ...bundle.applicationRuntime, execution: { ...runtime.execution, epoch: 4 },
    } });
    await expect(service.preparePublishedApplications(recipient, bundle, scope, pair, vi.fn())).rejects.toThrow(/owner/);
  });
  it('isolates identical archives with distinct manifests and launch settings', async () => {
    const service = splitAccountFixture(true);
    service.sshExec.mockImplementation(async (_target: object, command: string) =>
      command.includes('.omnitron-release.json') ? treeSha256 : '__none__');
    const paths: string[] = [];
    const install = vi.spyOn<RemoteDeployer, 'deployToNode'>(service, 'deployToNode');
    for (const [digest, nodeOptions] of [[release.manifestSha256, ''], ['9'.repeat(64), ''], [release.manifestSha256, '--max-old-space-size=512']] as const) {
      const origin = { ...release, manifestSha256: digest, runtimeOrigin: {
        ...release.runtimeOrigin, consumer: { ...release.runtimeOrigin.consumer, manifestSha256: digest },
      } };
      await service.preparePublishedApplications(recipient, bundle, { ...scope, manifestSha256: digest },
        [{ artifact: { ...artifact, release: origin }, nodeOptions }], () => {});
      const result = await install.mock.results.at(-1)?.value;
      if (!result?.directory) throw Error('Missing staged installation');
      paths.push(result.directory);
    }
    expect(new Set(paths).size).toBe(3);
    expect(service.recordRunningArtifact).not.toHaveBeenCalled();
  });
  it('rejects wrong release, account, owner or registration before an installation can write', async () => {
    const service = splitAccountFixture(true);
    const input = [{ artifact, nodeOptions: '' }];
    await expect(service.preparePublishedApplications(recipient, bundle, { ...scope, releaseId: 'other' }, input, vi.fn())).rejects.toThrow(/placement/);
    await expect(service.preparePublishedApplications(recipient, { ...bundle, managed: undefined }, scope, input, vi.fn())).rejects.toThrow(/account/);
    await expect(service.preparePublishedApplications(recipient, bundle, scope, input, () => { throw Error('superseded'); })).rejects.toThrow(/superseded/);
    service.inspectInstalledBundle.mockResolvedValue({ ...bundle, applicationRuntime: {
      ...bundle.applicationRuntime, execution: { ...runtime.execution, epoch: 4 },
    } });
    await expect(service.preparePublishedApplications(recipient, bundle, scope, input, vi.fn())).rejects.toThrow(/changed/);
    expect(service.sshExec).not.toHaveBeenCalled();
    expect(service.sshExecData).not.toHaveBeenCalled();
  });
  it('admits no new owner, firewall work or fallback restart during a preserved replacement', async () => {
    const service = splitAccountFixture(true);
    const preservedOwner = createHash('sha256').update(JSON.stringify(bundle.applicationRuntime)).digest('hex');
    const opts = { stack: 'test', apps: [{ name: artifact.app, script: launch.file }], preservedOwner };
    await expect(service.deployToStack([recipient], [artifact], 'fixture', { ...opts, gatewayNeedsHostTcp: true })).rejects.toThrow(/infrastructure changes/);
    await expect(service.deployToStack([recipient], [artifact], 'fixture', { ...opts, preservedOwner: '0'.repeat(64) })).rejects.toThrow(/owner changed/);
    expect(service.sshExec).not.toHaveBeenCalled();
    const old = { name: 'fixture/deployed/worker', status: 'online', generation: 'original' };
    const inventory = new Map([['worker', old]]);
    service.deploymentInventory = vi.fn(async () => inventory);
    service.registerNodeApps.mockResolvedValue({ changed: true, startedFrom: inventory });
    const [result] = await service.deployToStack([recipient], [artifact], 'fixture', opts);
    expect(result.status).toBe('unconfirmed');
    expect(service.openGatewayPath).not.toHaveBeenCalled();
    expect(service.signalRemoteDaemon).not.toHaveBeenCalled();
  });
  it('leaves the host firewall alone for a socket gateway', async () => {
    const service = splitAccountFixture(true);
    const [result] = await service.deployToStack([login], [artifact], 'fixture', {
      stack: 'test', gatewayNeedsHostTcp: false, apps: [{ name: artifact.app, script: launch.file }],
    });
    expect(result.status).toBe('success');
    expect(service.openGatewayPath).not.toHaveBeenCalled();
  });
  it.each([true, false])('installs through the service store and admits later effects only after its receipt: %s', async confirmed => {
    const service = splitAccountFixture(confirmed);
    const [result] = await service.deployToStack([login], [artifact], 'fixture', {
      stack: 'test', gatewayNeedsHostTcp: true, apps: [{ name: artifact.app, script: launch.file }],
    });
    expect(service.scpTransfer).not.toHaveBeenCalled();
    expect(service.sshExecData).toHaveBeenCalledOnce();
    if (!confirmed) {
      expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('did not confirm') });
      expect(service.registerNodeApps).not.toHaveBeenCalled();
      expect(service.migrateNodeApps).not.toHaveBeenCalled();
      expect(service.openGatewayPath).not.toHaveBeenCalled();
      return;
    }
    expect(result).toMatchObject({ status: 'success' });
    const recipient = service.sshExecData.mock.calls[0][0];
    const command = service.guardedCommand(recipient, 'id -u', 1000).command;
    expect(command).toContain('enterManagedInstance');
    expect(command).toContain(JSON.stringify(account));
    for (const effect of [service.migrateNodeApps, service.registerNodeApps, service.signalRemoteDaemon, service.verifyHealth, service.recordRunningArtifact])
      expect(effect.mock.calls[0][0]).toBe(recipient);
    const gateway = service.openGatewayPath.mock.calls[0][0];
    expect(service.guardedCommand(gateway, 'id -u', 1000).command).toBe('id -u');
  });
  it('refuses a different preflight archive before any deployment effect', async () => {
    const service = splitAccountFixture(true);
    service.sshExecData.mockResolvedValue(JSON.stringify({ state: 'present', files: [
      { app: artifact.app, bytes: artifact.size, sha256: '0'.repeat(64) },
    ] }));
    await expect(service.checkRecipientApplicationArchives(login, bundle, [artifact])).rejects.toThrow('differs');
    expect(service.sshExec).not.toHaveBeenCalled();
  });
  it('reuses a sealed installation after an interrupted start and still verifies the new launch', async () => {
    const service = splitAccountFixture(true);
    service.sshExec.mockImplementation(async (_target: object, command: string) =>
      command.includes('.omnitron-release.json') ? treeSha256 : '__none__');
    service.registerNodeApps.mockResolvedValue({ changed: false });
    service.appsOnline.mockResolvedValue(new Set([artifact.app]));
    const [result] = await service.deployToStack([login], [artifact], 'fixture', {
      stack: 'test', apps: [{ name: artifact.app, script: launch.file }],
    });
    expect(result).toMatchObject({ status: 'success', unchanged: false, checksum: artifact.checksum,
      directory: installation });
    expect(service.sshExecData).not.toHaveBeenCalled();
    expect(service.scpTransfer).not.toHaveBeenCalled();
    expect(service.signalRemoteDaemon).toHaveBeenCalledOnce();
    expect(service.verifyHealth).toHaveBeenCalledOnce();
    expect(service.recordRunningArtifact.mock.calls[0].at(-1)).toBe(artifact.checksum);
  });
  it.each([undefined, { ...runtime, execution: undefined },
    { ...runtime, execution: { ...runtime.execution, protocol: 2 } },
    { ...runtime, execution: { ...runtime.execution, mode: 'coupled' } },
    { ...runtime, execution: { ...runtime.execution, ownerId: '' } },
    { ...runtime, execution: { ...runtime.execution, pid: 0 } },
    { ...runtime, execution: { ...runtime.execution, epoch: 0 } },
    { ...runtime, execution: { ...runtime.execution, lifetime: '' } },
    { ...runtime, execution: { ...runtime.execution, lifetime: 'x'.repeat(513) } },
    { ...runtime, execution: { ...runtime.execution, lifetime: 'unsafe\nidentity' } },
  ])('refuses an unproven resident protocol before delivery: %j', async value => {
    const service = new RemoteDeployer({ info() {}, warn() {}, error() {} } as never, {} as never) as any;
    Object.assign(service, { verifySSH: async () => {}, emitProgress: vi.fn(),
      inspectInstalledBundle: async () => ({ applicationRuntime: value }), sshExec: vi.fn(), scpTransfer: vi.fn() });
    const result = await service.deployToNode({ host: 'example.invalid' }, artifact, 'fixture', { startAfterInstall: false });
    expect(result).toMatchObject({ status: 'failed' });
    expect(result.error).toContain('independent execution owner');
    expect(service.sshExec).not.toHaveBeenCalled(); expect(service.scpTransfer).not.toHaveBeenCalled();
  });
  it.each([
    undefined, { ...launch, file: '../outside.js' }, { ...launch, file: 'dist/source.ts' },
    { ...launch, mode: 'unknown' }, { ...launch, closureSha256: 'unverified' },
    { ...launch, file: 'dist/another.mjs' },
  ])('refuses inconsistent launch metadata before any target probe or write: %j', invalid => {
    const service = new RemoteDeployer({ info() {}, warn() {}, error() {} } as never, {} as never) as any;
    Object.assign(service, { verifySSH: async () => {}, emitProgress: vi.fn(),
      inspectInstalledBundle: vi.fn(), sshExec: vi.fn(), scpTransfer: vi.fn() });
    return service.deployToNode({ host: 'example.invalid' }, { ...artifact, launch: invalid }, 'fixture', { startAfterInstall: false }).then((result: { status: string }) => {
      expect(result.status).toBe('failed'); expect(service.inspectInstalledBundle).not.toHaveBeenCalled();
      expect(service.sshExec).not.toHaveBeenCalled(); expect(service.scpTransfer).not.toHaveBeenCalled();
    });
  });
  it.each([
    { ...release, app: 'another' }, { ...release, artifactSha256: '0'.repeat(64) },
    { ...release, artifactBytes: 4 },
  ])('rejects origin/artifact disagreement before connecting: %j', wrongOrigin => {
    const service = new RemoteDeployer({ info() {}, warn() {}, error() {} } as never, {} as never) as any;
    Object.assign(service, { verifySSH: vi.fn(), emitProgress: vi.fn(), inspectInstalledBundle: vi.fn(), sshExec: vi.fn(), scpTransfer: vi.fn() });
    return service.deployToNode({ host: 'example.invalid' }, { ...artifact, release: wrongOrigin }, 'fixture').then((result: { status: string; error: string }) => {
      expect(result.status).toBe('failed'); expect(result.error).toContain('Release origin');
      expect(service.verifySSH).not.toHaveBeenCalled(); expect(service.inspectInstalledBundle).not.toHaveBeenCalled();
      expect(service.sshExec).not.toHaveBeenCalled(); expect(service.scpTransfer).not.toHaveBeenCalled();
    });
  });
  it('refuses a changed owner grant after delivery before publishing registration or starting anything', async () => {
    const service = new RemoteDeployer({ info() {}, warn() {}, error() {} } as never, {} as never) as any;
    let epoch = runtime.execution!.epoch;
    Object.assign(service, { emitProgress: vi.fn(),
      inspectInstalledBundle: async () => ({ applicationRuntime: { ...runtime, execution: { ...runtime.execution, epoch } } }),
      deployToNode: async () => { epoch++; return { app: artifact.app, version: artifact.version, node: 'example.invalid:9700', status: 'success' }; },
      sshExec: vi.fn(), signalRemoteDaemon: vi.fn(), openGatewayPath: vi.fn(),
    });
    const results = await service.deployToStack([{ host: 'example.invalid' }], [artifact], 'fixture', {
      stack: 'test', apps: [{ name: artifact.app, script: launch.file }],
    });
    expect(results[0]).toMatchObject({ status: 'failed' });
    expect(results[0].error).toContain('Execution owner or controller grant changed');
    expect(service.sshExec).not.toHaveBeenCalled(); expect(service.signalRemoteDaemon).not.toHaveBeenCalled();
    expect(service.openGatewayPath).not.toHaveBeenCalled();
  });
  it('accepts the established resident protocol without inferring it from SDK commits', () => {
    expect(() => assertResidentApplicationRuntime(runtime)).not.toThrow();
    expect(runtime.commit).not.toBe(release.frameworkCommit);
    expect(() => assertSameApplicationRuntime(runtime, structuredClone(runtime))).not.toThrow();
  });
  it('requires the same native lifetime after admission, including refusal of missing evidence', () => {
    const observed = { ...runtime, execution: { ...runtime.execution!, lifetime: 'native-boot:birth-1' } };
    expect(() => assertSameApplicationRuntime(observed, structuredClone(observed))).not.toThrow();
    expect(() => assertSameApplicationRuntime(observed, runtime)).toThrow('changed during application delivery');
    expect(() => assertSameApplicationRuntime(observed, { ...observed,
      execution: { ...observed.execution, lifetime: 'native-boot:birth-2' } })).toThrow('changed during application delivery');
  });
  it.each([
    { ...runtime, root: '/another/packages/0' }, { ...runtime, executable: '/another/node' },
    { ...runtime, commit: 'b'.repeat(40) },
    { ...runtime, execution: { ...runtime.execution!, ownerId: 'another' } },
    { ...runtime, execution: { ...runtime.execution!, pid: 43 } },
    { ...runtime, execution: { ...runtime.execution!, epoch: 4 } },
  ])('refuses execution identity drift before activation: %j', changed => {
    expect(() => assertSameApplicationRuntime(runtime, changed)).toThrow('changed during application delivery');
  });
  it('keeps the admitted script entry and removes build-only producer instructions', () => {
    const [entry] = selectNodeApps({ project: 'project', sourceStack: 'test', artifactRoot: '/artifacts',
      apps: [{ name: 'worker', releaseFrom: { release: 'producer', manifestSha256: 'b'.repeat(64), app: 'producer' } }],
      artifacts: [{ app: 'worker', version: '1', directory: 'selected', launch }] });
    expect(entry).toMatchObject({ cwd: '/artifacts/project/worker/selected', script: '/artifacts/project/worker/selected/dist/worker.mjs' });
    expect(entry).not.toHaveProperty('bootstrap'); expect(entry).not.toHaveProperty('releaseFrom');
  });
  it('keeps a nonstandard admitted bootstrap entry without substituting dist/bootstrap.js', () => {
    const [entry] = selectNodeApps({ project: 'project', artifactRoot: '/artifacts', apps: [{ name: 'worker', bootstrap: 'src/main.ts' }],
      artifacts: [{ app: 'worker', version: '1', launch: { ...launch, mode: 'bootstrap', file: 'dist/bootstrap.mjs' } }] });
    expect(entry?.['bootstrap']).toBe('/artifacts/project/worker/1/dist/bootstrap.mjs'); expect(entry).not.toHaveProperty('script');
  });
});
