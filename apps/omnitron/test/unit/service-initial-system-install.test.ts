import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeArtifactDigest } from '../../src/shared/runtime-artifact.js';

const build = { commit: 'a'.repeat(40), dirty: false, builtAt: '2026-01-01T00:00:00Z' };
const policyLock = vi.fn();
let rootless: boolean;
let root: string, home: string, runtime: string, config: string, active: string, id: string;
const original = { platform: process.platform, node: process.execPath, cli: process.argv[1]!, exitCode: process.exitCode };

// Use the real installer, SQLite leases, installed releases, selector, launcher,
// plan renderer and publishers. No native unit directory or child is touched.
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFileSync: vi.fn(),
  execFile: Object.assign(vi.fn(), { [(await import('node:util')).promisify.custom]: async (command: string, args: string[]) => {
    expect(command).toMatch(/\/node$/);
    expect(args).toEqual([path.join(path.dirname(command), 'packages/0/dist/daemon/daemon-entry.js'), '--check-backend']);
    return { stdout: JSON.stringify({ protocol: 1, build, executionRequirements: { stackControl: 1 } }), stderr: '' };
  } }),
}));
vi.mock('../../src/commands/service-units.js', async original => ({
  ...await original<typeof import('../../src/commands/service-units.js')>(),
  unitPathFor: (_platform: string, scope: string, _home: string, owner = false) =>
    path.join(root, scope, owner ? 'owner.service' : 'backend.service'),
}));
vi.mock('@xec-sh/ops/utils/file-lock', () => ({
  withKernelFileLock: async (file: string, work: () => Promise<unknown>) => {
    expect(file).toBe(path.join(runtime, 'policy/instance.lock'));
    const { RuntimeInstallation } = await import('../../src/daemon/runtime-installation.js');
    const reader = (await RuntimeInstallation.openReadOnly(home))!;
    try { expect(() => reader.settledSelection()).toThrow('unsettled lease'); }
    finally { await reader.close(); }
    policyLock();
    return work();
  },
}));

const show = vi.mocked(execFileSync);
function missing(args: readonly string[]) {
  const unit = args.find(arg => arg.endsWith('.service'));
  expect(args).toContain('show');
  return 'Id=' + unit + '\nLoadState=not-found\nActiveState=inactive\nSubState=dead\nJob=\nMainPID=0\nFragmentPath=\nDropInPaths=\n';
}
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
let initialize: typeof import('../../src/commands/service-initial-system-plan.js').initializeSystemSlave;
let publish: typeof import('../../src/commands/service-initial-system-plan.js').publishInitialSystemPlan;
let serviceInstall: typeof import('../../src/commands/service.js').serviceInstall;

describe.skipIf(!process.getuid?.() || !process.getgid?.())('empty Linux resident account', () => {
  beforeEach(async () => {
    vi.resetModules();
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's-')));
    home = path.join(root, '.omnitron');
    runtime = path.join(home, 'runtime');
    config = path.join(home, 'config.json');
    active = path.join(runtime, 'supervision.json');
    vi.stubEnv('HOME', root);
    vi.stubEnv('OMNITRON_HOME', home);
    vi.stubEnv('OMNITRON_SOCKET', undefined);
    vi.stubEnv('OMNITRON_OUTPUT', 'json');
    for (const key of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'XDG_RUNTIME_DIR']) vi.stubEnv(key, undefined);
    rootless = false;
    const uid = process.getuid!(), dir = '/run/user/' + uid;
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, options?: fs.StatOptions) => {
      if (file === '/run' || file === '/run/user') return { uid: 0n, mode: 0o755n, isDirectory: () => true };
      if (file === dir) return { uid: BigInt(uid), mode: 0o700n, isDirectory: () => true };
      if (file === dir + '/docker.sock')
        return rootless ? { uid: BigInt(uid), mode: 0o660n, isSocket: () => true } : undefined;
      return lstat(file, options);
    }) as typeof fs.lstatSync);
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...os.userInfo(), homedir: root, username: 'resident' });
    policyLock.mockClear();
    show.mockReset().mockImplementation((binary, args) => {
      if (binary === process.execPath) {
        // The isolated SQLite permission helper cannot run under the fixture Node.
        const database = path.join(runtime, 'state.db');
        expect(args?.at(-1)).toBe(database);
        expect(args?.at(-2)).toMatch(/\/shared\/private-files\.[jt]s$/);
        for (const suffix of ['', '-shm', '-wal', '-journal']) {
          const file = database + suffix;
          if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.chmodSync(file, 0o600);
        }
        return '';
      }
      if (binary === '/bin/sh') {
        expect(args).toEqual(['-lc', 'command -v docker']);
        return '/usr/bin/docker\n';
      }
      expect(binary).toBe('/usr/bin/systemctl');
      return missing(args as string[]);
    });
    // Load the host's SQLite binding before exercising the Linux manager checks.
    const { openSqliteDatabase } = await import('@omnitron-dev/titan-database/sqlite');
    openSqliteDatabase(':memory:').close();
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const source = path.join(root, 'source'), dist = path.join(source, 'packages/0/dist');
    fs.mkdirSync(path.join(dist, 'cli'), { recursive: true });
    fs.mkdirSync(path.join(dist, 'daemon'));
    fs.writeFileSync(path.join(dist, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(dist, 'BUILD.json'), JSON.stringify(build));
    for (const name of ['daemon/daemon-entry.js', 'daemon/managed-entry.js', 'cli/omnitron.js', 'cli/installed.js'])
      fs.writeFileSync(path.join(dist, name), 'export {};');
    fs.writeFileSync(path.join(dist, 'daemon/execution-capabilities.js'), 'export const OWNER_CAPABILITIES = {stackControl: 1};');
    fs.writeFileSync(path.join(source, 'node'), 'fixture', { mode: 0o700 });
    id = await runtimeArtifactDigest(source);
    fs.writeFileSync(path.join(source, 'RUNTIME.json'), JSON.stringify({ protocol: 1, sha256: id, platform: process.platform,
      arch: process.arch, nodeVersion: process.version, packages: 1 }));

    const output = await import('../../src/commands/output.js');
    const result = vi.spyOn(output, 'emitJson').mockReturnValue(true);
    vi.spyOn(output, 'emitError').mockImplementation(error => { throw error; });
    const { backendInstallCommand, backendSelectCommand } = await import('../../src/commands/backend.js');
    expect(fs.existsSync(home)).toBe(false);
    await backendInstallCommand(source);
    expect(result).toHaveBeenCalledWith(expect.objectContaining({ id, selected: false }));
    expect(fs.existsSync(config)).toBe(false);
    await backendSelectCommand(id);
    expect(result).toHaveBeenCalledWith(expect.objectContaining({ selection: expect.objectContaining({ revision: 1, current: id, bootstrap: id }) }));
    expect(fs.existsSync(config)).toBe(false);
    const release = path.join(runtime, 'releases', id);
    Object.defineProperty(process, 'execPath', { value: path.join(release, 'node'), configurable: true });
    process.argv[1] = path.join(release, 'packages/0/dist/cli/omnitron.js');
    ({ initializeSystemSlave: initialize, publishInitialSystemPlan: publish } = await import('../../src/commands/service-initial-system-plan.js'));
    ({ serviceInstall } = await import('../../src/commands/service.js'));
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: original.platform });
    Object.defineProperty(process, 'execPath', { value: original.node });
    process.argv[1] = original.cli;
    process.exitCode = original.exitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('starts without a policy, then prepares both units and confirms each lost reply without another writer', async () => {
    await expect(serviceInstall({ scope: 'system', prepare: true })).rejects.toThrow('independent resident');
    const proposed = await initialize(undefined, true);
    expect(proposed).toMatchObject({ phase: 'checked', operation: 'initialize-system-slave', selection: { current: id },
      policy: { role: 'slave', executionHost: { enabled: true } } });
    expect(fs.existsSync(config)).toBe(false);
    expect(fs.existsSync(path.join(runtime, 'policy'))).toBe(false);
    expect(policyLock).not.toHaveBeenCalled();
    const receipt = await initialize(proposed.review);
    expect(receipt).toEqual({ ...proposed, phase: 'initialized' });
    expect(fs.statSync(config).mode & 0o777).toBe(0o600);
    expect(sha(config)).toBe(receipt.config);
    expect(JSON.parse(fs.readFileSync(config, 'utf8'))).toEqual({ role: 'slave', initialized: true,
      initializedAt: receipt.selection.selectedAt, executionHost: { enabled: true } });
    const file = fs.statSync(config, { bigint: true });
    expect(await initialize(proposed.review)).toEqual(receipt);
    expect(fs.statSync(config, { bigint: true }).ctimeNs).toBe(file.ctimeNs);
    expect(policyLock).toHaveBeenCalledOnce();
    expect(fs.existsSync(active)).toBe(false);

    vi.stubEnv('OMNITRON_OUTPUT', undefined);
    await serviceInstall({ scope: 'system', prepare: true });
    vi.stubEnv('OMNITRON_OUTPUT', 'json');
    const plan = await publish(undefined, true);
    expect(plan.review).not.toBe(proposed.review);
    await expect(publish(proposed.review)).rejects.toThrow('changed');
    const confirmed = await publish(plan.review);
    expect(confirmed).toEqual({ ...plan, phase: 'published' });
    expect(confirmed).toMatchObject({ record: sha(active), config: receipt.config,
      ownerUnit: sha(path.join(runtime, 'supervision-plan/owner.unit')), backendUnit: sha(path.join(runtime, 'supervision-plan/backend.unit')) });
    expect(await publish(plan.review)).toEqual(confirmed);
    const { parseInitialPublication, initialUnits, checkInitialConfig, checkInitialIntent } =
      await import('../../src/commands/systemd-pair-initial-record.js');
    const parsed = parseInitialPublication(Buffer.from(JSON.stringify(confirmed)).toString('base64url'));
    expect(parsed).toEqual(confirmed);
    const identity = (name: string) => {
      const { dev, ino, birthtimeNs } = fs.statSync(name, { bigint: true });
      return [dev, ino, birthtimeNs].map(String);
    };
    checkInitialConfig(parsed, fs.readFileSync(config), identity(config), fs.readFileSync(path.join(runtime, 'initial-slave.json')));
    checkInitialIntent(parsed, fs.readFileSync(active), fs.readFileSync(path.join(runtime, 'initial-supervision.json')),
      identity(active), identity(path.join(home, 'execution')));
    expect(initialUnits(parsed)).toEqual({
      owner: fs.readFileSync(path.join(runtime, 'supervision-plan/owner.unit'), 'utf8'),
      backend: fs.readFileSync(path.join(runtime, 'supervision-plan/backend.unit'), 'utf8'),
    });
    expect(policyLock).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(path.join(home, 'execution'))).toEqual([]);
  });

  it('binds only the service account Docker socket to the private first plan and rechecks before publication', async () => {
    rootless = true;
    await initialize((await initialize(undefined, true)).review);
    vi.stubEnv('OMNITRON_OUTPUT', undefined);
    await serviceInstall({ scope: 'system', prepare: true });
    const prepared = path.join(runtime, 'supervision-plan');
    const host = 'unix:///run/user/' + process.getuid!() + '/docker.sock';
    expect(JSON.parse(fs.readFileSync(path.join(prepared, 'supervision.json'), 'utf8')).environment.DOCKER_HOST).toBe(host);
    for (const role of ['owner', 'backend'])
      expect(fs.readFileSync(path.join(prepared, role + '.unit'), 'utf8')).not.toContain('DOCKER_HOST');
    vi.stubEnv('OMNITRON_OUTPUT', 'json');
    const proposed = await publish(undefined, true);
    rootless = false;
    await expect(publish(proposed.review)).rejects.toThrow('Prepared supervision differs');
    expect(fs.existsSync(active)).toBe(false);
    rootless = true;
    const result = await publish(proposed.review);
    const { checkInitialIntent, parseInitialPublication } = await import('../../src/commands/systemd-pair-initial-record.js');
    const plan = parseInitialPublication(Buffer.from(JSON.stringify(result)).toString('base64url'));
    const intent = fs.readFileSync(path.join(runtime, 'initial-supervision.json'));
    const { file, execution } = JSON.parse(intent.toString());
    const bytes = fs.readFileSync(active);
    expect(checkInitialIntent(plan, bytes, intent, file, execution)).toBe(host);
    const changed = Buffer.from(bytes.toString().replace(host, 'unix:///run/docker.sock'));
    expect(() => checkInitialIntent({ ...plan, record: createHash('sha256').update(changed).digest('hex') },
      changed, intent, file, execution)).toThrow('publication');
  });

  it('rejects implicit approval, another account or a missing manager without creating configuration', async () => {
    const { review } = await initialize(undefined, true);
    await expect(initialize()).rejects.toThrow('full');
    await expect(initialize('')).rejects.toThrow('full');
    await expect(initialize(review, true)).rejects.toThrow('full');
    await expect(initialize('b'.repeat(64))).rejects.toThrow('changed');
    const rootUid = vi.spyOn(process, 'geteuid').mockReturnValue(0);
    await expect(initialize(review)).rejects.toThrow('dedicated');
    rootUid.mockRestore();
    vi.stubEnv('HOME', runtime);
    await expect(initialize(review)).rejects.toThrow('dedicated');
    vi.stubEnv('HOME', root);
    show.mockImplementation((_binary, args) => {
      if (args?.includes('--user')) throw Error('no bus');
      return missing(args as string[]);
    });
    await expect(initialize(review)).rejects.toThrow('user systemd manager');
    expect(policyLock).not.toHaveBeenCalled();
    expect(fs.existsSync(config)).toBe(false);
  });

  it('rejects a stale review and a pre-existing config, even if the reviewed bytes are identical', async () => {
    const { review, selection } = await initialize(undefined, true);
    const second = path.join(runtime, 'releases', 'c'.repeat(64));
    fs.mkdirSync(second);
    await expect(initialize(review)).rejects.toThrow();
    fs.rmdirSync(second);
    const policy = { role: 'slave', initialized: true, initializedAt: selection.selectedAt, executionHost: { enabled: true } };
    fs.writeFileSync(config, JSON.stringify(policy, null, 2) + '\n', { mode: 0o600 });
    const before = fs.statSync(config, { bigint: true });
    await expect(initialize(review)).rejects.toThrow('reconciliation');
    expect(fs.statSync(config, { bigint: true }).ctimeNs).toBe(before.ctimeNs);
    expect(policyLock).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(runtime, 'initial-slave.json'))).toBe(false);
  });

  it('revalidates the installed runtime after observing both managers', async () => {
    const { review } = await initialize(undefined, true);
    show.mockImplementation((_binary, args) => {
      if (args?.includes('--user') && args.includes('omnitron-daemon.service'))
        fs.appendFileSync(path.join(runtime, 'releases', id, 'packages/0/dist/daemon/managed-entry.js'), '\n');
      return missing(args as string[]);
    });
    await expect(initialize(review)).rejects.toThrow(/changed|modified/);
    expect(policyLock).not.toHaveBeenCalled();
    expect(fs.existsSync(config)).toBe(false);
  });

  it('never overwrites an intervening policy or retries an unresolved publication', async () => {
    const { review } = await initialize(undefined, true);
    const link = fs.linkSync;
    vi.spyOn(fs, 'linkSync').mockImplementationOnce((pending, target) => {
      expect(target).toBe(config);
      fs.writeFileSync(config, 'existing policy', { mode: 0o600 });
      link(pending, target);
    });
    await expect(initialize(review)).rejects.toThrow('EEXIST');
    await expect(initialize(review)).rejects.toThrow();
    expect(fs.readFileSync(config, 'utf8')).toBe('existing policy');
    expect(policyLock).toHaveBeenCalledOnce();
  });

  it('blocks recreation or adoption of an identical replacement after initialization', async () => {
    const { review } = await initialize(undefined, true);
    await initialize(review);
    await expect(initialize(undefined, true)).rejects.toThrow('already published');
    const displaced = path.join(root, 'original');
    fs.renameSync(config, displaced);
    await expect(initialize(review)).rejects.toThrow('reconciliation');
    expect(fs.existsSync(config)).toBe(false);
    fs.copyFileSync(displaced, config);
    await expect(initialize(review)).rejects.toThrow('reconciliation');
    vi.stubEnv('OMNITRON_OUTPUT', undefined);
    await serviceInstall({ scope: 'system', prepare: true });
    await expect(publish(undefined, true)).rejects.toThrow('reconciliation');
    expect(policyLock).toHaveBeenCalledOnce();
    expect(fs.existsSync(active)).toBe(false);
  });
});
