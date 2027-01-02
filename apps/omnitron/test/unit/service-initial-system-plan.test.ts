import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  root: '', runtime: '', release: '', cli: '', dist: '', hash: 'a'.repeat(64), revision: 1, locked: false,
  pending: false, writer: vi.fn(), inspect: vi.fn(), measured: vi.fn(), policy: vi.fn(),
}));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), execFileSync: vi.fn(),
}));
vi.mock('@xec-sh/ops/utils/file-lock', () => ({
  withKernelFileLock: (_file: string, action: () => unknown) => { expect(state.locked).toBe(true); state.policy(); return action(); },
}));
vi.mock('../../src/commands/service-units.js', async original => ({
  ...await original<typeof import('../../src/commands/service-units.js')>(),
  unitPathFor: (_platform: string, scope: string, _home: string, owner = false) =>
    path.join(state.root, scope, owner ? 'owner.service' : 'backend.service'),
}));
vi.mock('../../src/daemon/runtime-installation.js', () => {
  const selection = () => ({ protocol: 1, current: state.hash, previous: null, bootstrap: state.hash,
    revision: state.revision, selectedAt: '2026-03-18T09:00:00Z' });
  const common = () => ({
    directory: state.runtime, releasePath: () => state.release, activation: () => state.pending ? {} : null, close: async () => {},
    artifact: async (id: string) => {
      expect(id).toBe(state.hash);
      state.measured();
      return { directory: state.dist, execPath: path.join(state.release, 'node'), executionRequirements: { stackControl: 1 } };
    },
  });
  return { RuntimeInstallation: {
    openReadOnly: async () => ({ ...common(), settledSelection: selection,
      inspect: async (work: () => unknown) => { state.inspect(); return work(); } }),
    open: async () => ({ ...common(), selection, exclusive: async (work: () => unknown) => {
      expect(state.locked).toBe(false);
      state.writer();
      state.locked = true;
      try { return await work(); } finally { state.locked = false; }
    } }),
  } };
});

const platform = process.platform, node = process.execPath, cli = process.argv[1]!;
const show = vi.mocked(execFileSync);
function missing(unit: string): string {
  return 'Id=' + unit + '\nMainPID=0\nJob=\nLoadState=not-found\nActiveState=inactive\nSubState=dead\nFragmentPath=\nDropInPaths=\n';
}
function write(file: string, data = '') { fs.writeFileSync(file, data, { mode: 0o600 }); }
let home: string, plan: string, active: string, record: string;
let publish: typeof import('../../src/commands/service-initial-system-plan.js').publishInitialSystemPlan;
const check = () => publish(undefined, true);

describe.skipIf(!process.getuid?.() || !process.getgid?.())('initial Linux system record', () => {
  beforeEach(async () => {
    vi.resetModules();
    state.pending = false;
    state.revision = 1;
    state.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'i-')));
    home = path.join(state.root, '.omnitron');
    state.runtime = path.join(home, 'runtime');
    state.release = path.join(state.runtime, 'releases', state.hash);
    state.dist = path.join(state.release, 'packages/0/dist');
    state.cli = path.join(state.dist, 'cli/omnitron.js');
    plan = path.join(state.runtime, 'supervision-plan');
    record = path.join(plan, 'supervision.json');
    active = path.join(state.runtime, 'supervision.json');
    for (const dir of [path.join(state.dist, 'daemon'), path.join(state.runtime, 'bin'), path.join(state.root, 'system'), path.join(state.root, 'user')])
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    write(path.join(state.runtime, 'state.db'));
    write(path.join(state.dist, 'package.json'), '{"type":"module"}');
    write(path.join(state.dist, 'daemon/managed-entry.js'));
    write(path.join(state.dist, 'daemon/execution-capabilities.js'), 'export const OWNER_CAPABILITIES = {stackControl: 1};');
    write(path.join(home, 'config.json'), JSON.stringify({ initialized: true, role: 'slave', executionHost: { enabled: true } }));
    const bin = path.join(state.runtime, 'bin/omnitron');
    write(bin, "#!/bin/sh\nexport OMNITRON_HOME='" + home + "'\nexec '" + state.release + "/node' '" + state.dist + "/cli/installed.js' \"$@\"\n");
    fs.chmodSync(bin, 0o700);

    vi.stubEnv('HOME', state.root);
    vi.stubEnv('OMNITRON_HOME', home);
    vi.stubEnv('OMNITRON_SOCKET', undefined);
    vi.stubEnv('OMNITRON_OUTPUT', undefined);
    vi.stubEnv('OMNITRON_DATABASE_URL', 'private-fixture');
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'do-not-forward');
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...os.userInfo(), homedir: state.root, username: 'resident' });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    Object.defineProperty(process, 'execPath', { value: path.join(state.release, 'node'), configurable: true });
    process.argv[1] = state.cli;
    show.mockReset().mockImplementation((_bin, args) => missing(String(args?.find(item => item.endsWith('.service')))));
    const { prepareResidentService } = await import('../../src/commands/service-resident.js');
    await prepareResidentService({ scope: 'system', identity: { user: 'resident', home: state.root }, execPath: process.execPath,
      entryPath: state.cli, workdir: state.root, path: state.release + ':/usr/bin:/opt/homebrew/bin:/usr/local/bin:/bin:/usr/sbin:/sbin',
      stderrLog: path.join(home, 'logs/stderr'), recoveryWaitMs: 0 });
    ({ publishInitialSystemPlan: publish } = await import('../../src/commands/service-initial-system-plan.js'));
    vi.clearAllMocks();
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    Object.defineProperty(process, 'execPath', { value: node });
    process.argv[1] = cli;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(state.root, { recursive: true, force: true });
  });

  it('reviews a prepared pair, publishes exactly once and observes the original record after a lost reply', async () => {
    // prepareCommandOutput sets this for --json, whereas --prepare runs in plain mode.
    const plain = await check();
    show.mockClear();
    vi.stubEnv('OMNITRON_OUTPUT', 'json');
    const reviewed = await check();
    expect(reviewed).toEqual(plain);
    expect(reviewed.phase).toBe('checked');
    expect(reviewed.review).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(reviewed)).not.toContain('private-fixture');
    expect(fs.existsSync(active)).toBe(false);
    expect(fs.existsSync(path.join(home, 'execution'))).toBe(false);
    expect(state.writer).not.toHaveBeenCalled();
    expect(show.mock.calls).toHaveLength(4);
    expect(show.mock.calls.map(([, args]) => [args?.includes('--user'), args?.find(a => a.endsWith('.service'))]))
      .toEqual([[false, 'omnitron-owner.service'], [false, 'omnitron-daemon.service'], [true, 'omnitron-owner.service'], [true, 'omnitron-daemon.service']]);
    const result = await publish(reviewed.review);
    expect(result).toEqual({ ...reviewed, phase: 'published' });
    expect(fs.readFileSync(active)).toEqual(fs.readFileSync(record));
    expect(fs.readFileSync(active, 'utf8')).not.toContain('OMNITRON_OUTPUT');
    expect(fs.statSync(active).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(home, 'execution')).mode & 0o777).toBe(0o700);
    const original = fs.statSync(active, { bigint: true });
    expect(await publish(reviewed.review)).toEqual(result);
    await expect(check()).rejects.toThrow('already published');
    expect(fs.statSync(active, { bigint: true }).ctimeNs).toBe(original.ctimeNs);
    expect(state.writer).toHaveBeenCalledOnce();
    expect(state.policy).toHaveBeenCalledOnce();
    for (const [binary, args, options] of show.mock.calls) {
      expect(binary).toBe('/usr/bin/systemctl');
      expect(args?.filter(arg => !arg.startsWith('--'))).toEqual(['show', expect.stringMatching(/^omnitron-(daemon|owner)\.service$/)]);
      expect(options?.env).not.toHaveProperty('DBUS_SESSION_BUS_ADDRESS');
    }
  });

  it('does not accept an implicit application, a check with a token, a partial or a different token', async () => {
    await expect(publish()).rejects.toThrow('full');
    await expect(publish('b'.repeat(64), true)).rejects.toThrow('full');
    await expect(publish('b'.repeat(63))).rejects.toThrow('full');
    await expect(publish('b'.repeat(64))).rejects.toThrow('changed');
    expect(state.writer).not.toHaveBeenCalled();
    expect(fs.existsSync(active)).toBe(false);
  });

  it.each([
    ['existing identical record', () => fs.copyFileSync(record, active)],
    ['earlier publication', () => write(path.join(state.runtime, 'initial-supervision.json'))],
    ['pending record', () => write(path.join(state.runtime, '.initial-supervision-pending'))],
    ['retained predecessor', () => write(path.join(plan, 'retained-old.json'))],
    ['foreign user registration', () => write(path.join(state.root, 'user/owner.service'))],
    ['broken system registration', () => fs.symlinkSync('missing', path.join(state.root, 'system/backend.service'))],
    ['system override', () => fs.mkdirSync(path.join(state.root, 'system/owner.service.d'))],
    ['old PID', () => write(path.join(home, 'daemon.pid'))],
    ['old owner', () => { fs.mkdirSync(path.join(home, 'execution'), { mode: 0o700 }); write(path.join(home, 'execution/owner.pid')); }],
    ['untrusted launcher', () => fs.appendFileSync(path.join(state.runtime, 'bin/omnitron'), '\n')],
    ['another bootstrap', () => { state.revision++; }],
    ['activation pending', () => { state.pending = true; }],
    ['another home', () => vi.stubEnv('HOME', state.runtime)],
    ['another effective account', () => vi.spyOn(process, 'geteuid').mockReturnValue(0)],
    ['another effective group', () => vi.spyOn(process, 'getegid').mockReturnValue(0)],
    ['another execution directory', () => write(path.join(home, 'config.json'), JSON.stringify({ initialized: true,
      role: 'slave', executionHost: { enabled: true, directory: state.root } }))],
    ['earlier policy', () => write(path.join(home, 'config.json'), JSON.stringify({ initialized: true, role: 'master', executionHost: { enabled: true } }))],
    ['another socket', () => vi.stubEnv('OMNITRON_SOCKET', '/other')],
    ['another CLI', () => { process.argv[1] = '/usr/local/bin/cli'; }],
    ['shared record', () => fs.linkSync(record, path.join(state.root, 'other'))],
    ['changed saved policy', () => fs.appendFileSync(path.join(home, 'config.json'), '\n')],
    ['changed record environment', () => write(record, fs.readFileSync(record, 'utf8').replace('private-fixture', 'replacement'))],
    ['changed caller environment', () => vi.stubEnv('OMNITRON_DATABASE_URL', 'replacement')],
    ['missing owner unit', () => fs.unlinkSync(path.join(plan, 'owner.unit'))],
    ['additional unit search path', () => {
      const file = path.join(plan, 'owner.unit');
      write(file, fs.readFileSync(file, 'utf8').replace('/usr/bin:', '/other:/usr/bin:'));
    }],
    ['changed unit account', () => {
      const file = path.join(plan, 'owner.unit');
      write(file, fs.readFileSync(file, 'utf8').replace('User=resident', 'User=root'));
    }],
    ['unexpected directive', () => fs.appendFileSync(path.join(plan, 'backend.unit'), 'ExecStartPost=/bin/false\n')],
    ['other bootstrap unit', () => fs.copyFileSync(path.join(plan, 'owner.unit'), path.join(plan, 'backend.unit'))],
  ] as const)('refuses %s after review', async (_label, change) => {
    const { review } = await check();
    change();
    const before = fs.existsSync(active) ? fs.readFileSync(active) : null;
    await expect(publish(review)).rejects.toThrow();
    expect(fs.existsSync(active) ? fs.readFileSync(active) : null).toEqual(before);
    expect(state.writer).not.toHaveBeenCalled();
  });

  it.each(['Job=23', 'MainPID=45', 'ActiveState=active', 'LoadState=loaded', 'DropInPaths=/etc/example', 'Id=other.service', 'unavailable'])(
    'refuses an unproven user manager with %s', async value => {
      const { review } = await check();
      show.mockImplementation((_bin, args) => {
        const output = missing(String(args?.find(item => item.endsWith('.service'))));
        if (!args?.includes('--user')) return output;
        if (value === 'unavailable') throw Error('no bus');
        return output.replace(new RegExp('^' + value.split('=')[0] + '=.*$', 'm'), value);
      });
      await expect(publish(review)).rejects.toThrow();
      expect(fs.existsSync(active)).toBe(false);
      expect(state.writer).not.toHaveBeenCalled();
    });

  it('rechecks under the writer lease and retains an intervening record', async () => {
    const { review } = await check();
    show.mockImplementation((_bin, args) => {
      if (state.locked) write(active, 'incumbent');
      return missing(String(args?.find(item => item.endsWith('.service'))));
    });
    await expect(publish(review)).rejects.toThrow();
    expect(fs.readFileSync(active, 'utf8')).toBe('incumbent');
    expect(state.writer).toHaveBeenCalledOnce();
  });

  it('does not recreate an absent confirmed record or accept an identical replacement', async () => {
    const { review } = await check();
    await publish(review);
    fs.renameSync(active, path.join(state.root, 'displaced'));
    await expect(publish(review)).rejects.toThrow('reconciliation');
    expect(fs.existsSync(active)).toBe(false);
    fs.copyFileSync(record, active);
    await expect(publish(review)).rejects.toThrow('reconciliation');
    expect(state.writer).toHaveBeenCalledOnce();
  });
});
