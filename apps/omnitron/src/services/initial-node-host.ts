import { runtimeReserveBytes } from '../shared/runtime-space.js';
import { pairJournalRoot } from '../shared/system-pair-diagnostic.js';
import { initialNodeAccount } from './initial-node-account.js';

/** Only fixed diagnostics from this boundary may appear in the operator UI. */
export class InitialHostError extends Error {}

interface HostIO {
  exec(argv: string[], timeoutMs?: number): Promise<string>;
  phase(step: 'preparing'): Promise<void>;
}

const { account, home } = initialNodeAccount;
const path = 'PATH=/usr/sbin:/usr/bin:/sbin:/bin';
const env = ['/usr/bin/env', '-i', '--chdir=/', path, 'LC_ALL=C', 'HOME=/root', 'SYSTEMD_COLORS=0'];
const tools: Record<string, string[]> = {
  coreutils: ['env', 'sha256sum', 'install', 'stat', 'mv', 'ln', 'mkdir', 'chown', 'chmod', 'cp', 'id', 'realpath'],
  'util-linux': ['runuser', 'setpriv', 'flock', 'nologin'],
  passwd: ['useradd', 'passwd'],
  'libc-bin': ['getent'],
  tar: ['tar'],
  gzip: ['gzip'],
};
const toolPath = (tool: string) => (['useradd', 'runuser', 'nologin'].includes(tool) ? '/usr/sbin/' : '/usr/bin/') + tool;
const fail = (message: string): never => { throw new InitialHostError(message); };
type Exec = (args: string[], timeout?: number) => Promise<string>;

// Distinguish a documented negative lookup from a lost SSH response. In
// particular, a failed getent cannot authorize creation of a new account.
async function lookup(exec: Exec, args: string[], absent: number) {
  try { return await exec(args); } catch (cause) {
    if ((cause as { exitCode?: unknown } | null)?.exitCode === absent) return null;
    throw cause;
  }
}

async function platform(exec: Exec) {
  if (!/^uid=0\(root\) gid=0\(root\) groups=/.test(await exec(['/usr/bin/id'])))
    fail('Initial installation requires the registered root administrator.');
  const machine = await exec(['/usr/bin/uname', '-sm']);
  const arch = machine === 'Linux x86_64\n' ? 'x64' : machine === 'Linux aarch64\n' ? 'arm64' : undefined;
  if (!arch || await exec(['/usr/bin/dpkg', '--print-architecture']) !== (arch === 'x64' ? 'amd64\n' : 'arm64\n'))
    return fail('Initial installation requires 64-bit Linux on x86-64 or ARM64.');
  const os = await exec(['/usr/bin/cat', '/proc/1/comm', '/etc/os-release']);
  const ids = os.split('\n').filter(line => line.startsWith('ID='));
  if (!os.startsWith('systemd\n') || ids.length !== 1 || !/^ID=(["']?)(debian|ubuntu)\1$/.test(ids[0]!))
    fail('Initial installation requires Debian or Ubuntu booted with systemd.');
  return arch;
}

async function dependencies(exec: Exec) {
  const native = ['systemctl', 'loginctl', 'busctl'];
  const commands = [...Object.values(tools).flat(), ...native];
  const binaries = await exec(['/usr/bin/find', '-H', '/usr/bin', '/usr/sbin', '-mindepth', '1', '-maxdepth', '1',
    '(', ...commands.flatMap(tool => ['-name', tool, '-o']).slice(0, -1), ')', '-executable', '-print']);
  const found = new Set(binaries.split('\n'));
  if (!native.every(name => found.has(toolPath(name)))) fail('Initial installation requires the native systemd tools.');
  const missing = Object.keys(tools).filter(pkg => tools[pkg]!.some(tool => !found.has(toolPath(tool))));
  // loginctl and the system manager belong to the base OS. A minimal server
  // can lack the user bus and PAM integration even when PID 1 is systemd.
  for (const pkg of ['libpam-systemd', 'dbus-user-session']) {
    const result = await lookup(exec, ['/usr/bin/dpkg-query', '--status', pkg], 1);
    if (!result || !/^Status: (install|hold) ok installed$/m.test(result)) missing.push(pkg);
  }
  return missing;
}

async function identity(exec: Exec) {
  const passwd = await lookup(exec, ['/usr/bin/getent', 'passwd', account], 2);
  const group = await lookup(exec, ['/usr/bin/getent', 'group', account], 2);
  if (passwd === null && group === null) return null;
  const row = passwd?.trimEnd().split(':');
  const uid = row?.[2], gid = row?.[3];
  if (!uid || !gid || row?.length !== 7 || row[0] !== account || row[5] !== home ||
      !['/usr/sbin/nologin', '/bin/false'].includes(row[6]!) ||
      ![uid, gid].every(n => /^[1-9]\d{0,8}$/.test(n) && Number(n) !== 65534) ||
      group !== account + ':x:' + gid + ':\n' ||
      await exec(['/usr/bin/getent', 'passwd', uid]) !== passwd ||
      await exec(['/usr/bin/getent', 'group', gid]) !== group ||
      await exec(['/usr/bin/id', '-G', account]) !== gid + '\n' ||
      !/^omnitron L /.test(await exec(['/usr/bin/passwd', '--status', account])))
    return fail('Existing account or group is not the dedicated locked Omnitron identity.');
  return { uid, gid };
}

type Identity = Awaited<ReturnType<typeof identity>>;

async function managers(exec: Exec, user?: NonNullable<Identity>) {
  const prefix = user ? ['/usr/sbin/runuser', '-u', account, '--', '/usr/bin/env', '-i', path,
    'HOME=' + home, 'LC_ALL=C', 'SYSTEMD_COLORS=0', 'XDG_RUNTIME_DIR=/run/user/' + user.uid] : [];
  // systemctl can return 1 on an empty pattern match and on a failure.
  // Require exactly the positive anchor in both successful inventories.
  for (const verb of ['list-unit-files', 'list-units']) {
    const result = await exec([...prefix, '/usr/bin/systemctl', user ? '--user' : '--system',
      '--no-pager', '--no-legend', '--plain', '--full', '--all', verb, 'basic.target', 'omnitron*']);
    const lines = result.trim().split('\n').map(line => line.trim().split(/\s+/));
    if (lines.some(([name]) => /^omnitron(?:[.@-]|$)/i.test(name!)))
      fail('An Omnitron unit already exists. Review the existing installation instead.');
    if (lines.length !== 1 || !lines.some(([name, state]) => name === 'basic.target' && state && (verb !== 'list-units' || state === 'loaded')))
      fail('Cannot confirm a complete systemd inventory.');
  }
}

async function files(exec: Exec, user: Identity) {
  // The caller holds the deployment lease under /opt/omnitron/locks.
  const roots = ['/', '/var', '/var/lib', '/root', '/opt', '/opt/omnitron', '/etc/systemd/system', '/run/systemd/system'];
  const children = await exec(['/usr/bin/find', '/var/lib', '/root', ...(user ? [home] : []),
    '-mindepth', '1', '-maxdepth', '1', '(', '-name', '.omnitron', '-o', '-name', 'omnitron-node',
    '-o', '-name', 'omnitron-system-pair', '-o', '-name', '.omnitron-maintenance',
    '-o', '-name', '.config', '-o', '-name', '.local', ')', '-print']);
  const found = new Set(children.split('\n'));
  if (found.has('/root/.omnitron-maintenance')) fail('An independent maintenance runtime already exists.');
  if (found.has(home) !== !!user) fail('The service home and dedicated account do not agree.');
  const directories = new Map(roots.map(dir => [dir, { owner: '0:0', private: dir === '/root' }]));
  const blank: string[] = [];
  const include = (dir: string, owner = '0:0') => {
    if (found.has(dir)) { directories.set(dir, { owner, private: true }); blank.push(dir); }
  };
  include('/root/.omnitron');
  include(pairJournalRoot);
  const inspect = async () => {
    const result = await exec(['/usr/bin/stat', '-c', '%u:%g:%f:%d:%i', '--', ...directories.keys()]);
    const rows = result.trimEnd().split('\n');
    if (rows.length !== directories.size) fail('Incomplete installation directory inventory.');
    [...directories].forEach(([dir, { owner, private: restricted }], i) => {
      const match = /^(\d+:\d+):([a-f0-9]+):\d+:\d+$/.exec(rows[i]!);
      const mode = parseInt(match?.[2] ?? '', 16);
      if (!match || match[1] !== owner || (mode & 0o170000) !== 0o040000 ||
          (['/', '/var', '/var/lib', '/opt', '/opt/omnitron'].includes(dir) && !(mode & 0o001)) ||
          (restricted ? (mode & 0o7777) !== 0o700 : (mode & 0o022) !== 0))
        fail('The installation requires physical directories with verified owners and private homes.');
    });
    return result;
  };
  if (user) {
    const owner = user.uid + ':' + user.gid;
    directories.set(home, { owner, private: true });
    // installInitialPair creates the instance exclusively as this account.
    if (found.has(home + '/.omnitron')) fail('The dedicated account already has an Omnitron instance directory.');
  }
  const before = await inspect();
  if (blank.length && await exec(['/usr/bin/find', ...blank, '-mindepth', '1', '-maxdepth', '1', '-printf', 'occupied', '-quit']))
    fail('The Omnitron instance or its supervision history is not empty.');
  // An orphaned drop-in or boot link may be invisible to both managers.
  const overrides = ['/root/.config', '/root/.local'].filter(dir => found.has(dir));
  if (await exec(['/usr/bin/find', '/etc/systemd', '/run/systemd/system', '/usr/lib/systemd', ...overrides, ...(user ? [home] : []),
    '-maxdepth', '6', '-name', 'omnitron*.service*', '-printf', 'occupied', '-quit']))
    fail('An earlier systemd registration or override exists.');
  if (blank.length && before !== await inspect()) fail('The installation directories changed during inspection.');
  return { before, volumes: ['/root', '/opt/omnitron', '/var/lib', ...(user ? [home] : []), ...blank] };
}

async function capacity(exec: Exec, directories: string[], bytes: number, apt: boolean) {
  // The caller supplies a conservative peak including transfer, both copies
  // and allocation rounding. Reserve that amount on each possible mount.
  const paths = [...new Set([...directories, ...(apt ? ['/', '/usr', '/var', '/var/cache', '/var/log'] : [])])];
  const rows = (await exec(['/usr/bin/stat', '-f', '-c', '%S:%b:%a', '--', ...paths])).trimEnd().split('\n');
  if (rows.length !== paths.length) fail('Missing installation volume readings.');
  for (const [index, row] of rows.entries()) {
    if (!/^[1-9]\d*:[1-9]\d*:\d+$/.test(row)) fail('Invalid installation volume reading.');
    const [block, count, free] = row.split(':').map(Number) as [number, number, number];
    if (!Number.isSafeInteger(block * count) || !Number.isSafeInteger(free) || free > count)
      fail('Invalid installation volume capacity.');
    const required = runtimeReserveBytes(block * count) + (directories.includes(paths[index]!) ? bytes : 0) +
      (apt ? 256 * 1024 ** 2 : 0);
    if (!Number.isSafeInteger(required) || block * free < required)
      fail('Insufficient free space for initial installation and the required filesystem reserve.');
  }
}

/** Prepare only the OS and a dedicated login identity. No application
 * install, runtime selection or Omnitron service start is performed here. */
export async function prepareInitialHost(io: HostIO, bytes: number):
Promise<{ account: string; home: string; arch: 'x64' | 'arm64' }> {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) fail('Invalid installation size.');
  const exec: Exec = (args, timeout) => io.exec([...env, ...args], timeout);
  let message = 'Could not confirm Linux platform and administrator access.';
  try {
    const arch = await platform(exec);
    message = 'Could not verify the host, systemd, service identity and available space.';
    const existing = await identity(exec);
    await managers(exec);
    const original = await files(exec, existing);
    const packages = await dependencies(exec);
    await capacity(exec, original.volumes, bytes, packages.length > 0);
    const running = existing && await lookup(exec, ['/usr/bin/test', '-S', '/run/user/' + existing.uid + '/systemd/private'], 1) !== null;
    if (existing && running) await managers(exec, existing);
    const linger = ['/usr/bin/loginctl', 'show-user', account, '--property=Linger', '--value'];
    const enabled = running && await exec(linger) === 'yes\n';
    await io.phase('preparing');
    const recheck = async (apt: boolean) => {
      await managers(exec);
      if ((await files(exec, existing)).before !== original.before)
        fail('Host directories changed during preparation.');
      await capacity(exec, original.volumes, bytes, apt);
    };
    await recheck(packages.length > 0);
    // No write to the OS is needed for an already prepared machine.
    if (existing && enabled && !packages.length) {
      if (JSON.stringify(await identity(exec)) !== JSON.stringify(existing)) fail('Dedicated account changed during inspection.');
      await managers(exec, existing);
      return { account, home, arch };
    }
    if (packages.length) {
      message = 'The operating system could not install required packages. Check package availability and host state.';
      const apt = ['DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get'];
      await exec([...apt, '-o', 'APT::Update::Error-Mode=any', 'update'], 300_000);
      await exec([...apt, '--assume-yes', '--no-install-recommends', '--no-remove', '--no-upgrade', 'install', ...packages], 600_000);
      if ((await dependencies(exec)).length) fail('Required tools could not be confirmed after package installation.');
      await recheck(false);
    }
    message = 'Could not prepare the dedicated locked service account and private home.';
    let user = existing;
    if (!user) {
      await exec(['/usr/sbin/useradd', '--system', '--user-group', '--no-create-home', '--home-dir', home,
        '--shell', '/usr/sbin/nologin', account]);
      user = await identity(exec);
      if (!user) return fail(message);
      // Exclusive mkdir refuses an intervening home. Never chmod or adopt it.
      await exec(['/usr/bin/mkdir', '-m', '0700', '--', home]);
      await exec(['/usr/bin/chown', '--no-dereference', user.uid + ':' + user.gid, '--', home]);
    }
    const tree = await files(exec, user);
    if (existing && (tree.before !== original.before || JSON.stringify(await identity(exec)) !== JSON.stringify(user)))
      fail('The dedicated service identity changed before preparing the user manager.');
    message = 'Could not confirm persistent access to the dedicated systemd user manager.';
    if (!enabled) {
      await exec(['/usr/bin/loginctl', 'enable-linger', account]);
      await exec(['/usr/bin/systemctl', '--system', '--no-ask-password', 'start', 'user@' + user.uid + '.service'], 60_000);
    }
    if (await exec(linger) !== 'yes\n') fail(message);
    await managers(exec);
    await managers(exec, user);
    if ((await files(exec, user)).before !== tree.before || JSON.stringify(await identity(exec)) !== JSON.stringify(user))
      fail('The prepared service identity or user manager could not be confirmed.');
    await capacity(exec, tree.volumes, bytes, false);
    return { account, home, arch };
  } catch (cause) {
    if (cause instanceof InitialHostError) throw cause;
    throw new InitialHostError(message);
  }
}
