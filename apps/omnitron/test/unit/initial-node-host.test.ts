import { expect, it } from 'vitest';
import { InitialHostError, prepareInitialHost } from '../../src/services/initial-node-host.js';

const home = '/var/lib/omnitron-node', peak = 2 ** 30;
const failed = (exitCode?: number) => Object.assign(Error('private remote diagnostic'), { exitCode });

// Closed in-memory model. No host operations are performed by the fixture.
function fixture(prepared = false) {
  const calls: string[][] = [], writes: string[][] = [];
  let phases = 0;
  const state = {
    root: true, machine: 'x86_64', id: 'debian', systemd: true,
    user: prepared, directory: prepared, group: prepared, manager: prepared, linger: prepared,
    directoryMode: '41c0', stageMode: '41ed', loginHome: home, groups: '987', locked: true,
    files: '', units: '', userFiles: '', userUnits: '', override: false,
    previous: '', occupied: false, anchor: true, missing: [] as string[],
    low: '', refuse: '', afterPhase: () => {}, afterInstall: () => {}, lostAccount: false,
  };
  const io = {
    async phase(step: 'preparing') {
      expect(step).toBe('preparing');
      phases++;
      state.afterPhase();
    },
    async exec(argv: string[], timeout?: number) {
      calls.push(argv);
      expect(argv.slice(0, 7)).toEqual(['/usr/bin/env', '-i', '--chdir=/', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
        'LC_ALL=C', 'HOME=/root', 'SYSTEMD_COLORS=0']);
      expect(argv.every(arg => !/[\0\r\n]/.test(arg))).toBe(true);
      const args = argv.slice(7);
      if (args[0] === 'DEBIAN_FRONTEND=noninteractive') args.shift();
      const user = args[0] === '/usr/sbin/runuser';
      if (user) {
        expect(state.manager && state.user).toBe(true);
        expect(args.slice(1, 6)).toEqual(['-u', 'omnitron', '--', '/usr/bin/env', '-i']);
        expect(args).toContain('XDG_RUNTIME_DIR=/run/user/987');
        expect(args).toContain('HOME=' + home);
        args.splice(0, args.indexOf('/usr/bin/systemctl'));
      }
      const [command, ...params] = args;
      if (state.refuse === command) throw failed();
      const write = () => { expect(phases).toBe(1); writes.push(args); };
      switch (command) {
        case '/usr/bin/id': return params[0] === '-G' ? state.groups + '\n' : state.root ? 'uid=0(root) gid=0(root) groups=0(root)\n' : 'uid=42(test)\n';
        case '/usr/bin/uname': return 'Linux ' + state.machine + '\n';
        case '/usr/bin/dpkg': return state.machine === 'x86_64' ? 'amd64\n' : 'arm64\n';
        case '/usr/bin/cat': return (state.systemd ? 'systemd\n' : 'other\n') + 'ID="' + state.id + '"\n';
        case '/usr/bin/getent': {
          if (params[0] === 'group') {
            if (!state.group) throw failed(2);
            return 'omnitron:x:987:\n';
          }
          if (!state.user) throw failed(2);
          return 'omnitron:x:987:987::' + state.loginHome + ':/usr/sbin/nologin\n';
        }
        case '/usr/bin/passwd': return 'omnitron ' + (state.locked ? 'L' : 'P') + ' 01/02/2027 0 99999 7 -1\n';
        case '/usr/bin/dpkg-query':
          if (state.missing.includes(params.at(-1)!)) throw failed(1);
          return 'Status: install ok installed\n';
        case '/usr/bin/find': {
          if (params.includes('/usr/bin')) {
            const names = ['env', 'sha256sum', 'install', 'stat', 'mv', 'ln', 'mkdir', 'chown', 'chmod', 'cp', 'id',
              'realpath', 'setpriv', 'flock', 'getent', 'passwd', 'tar', 'gzip', 'systemctl', 'loginctl', 'busctl'];
            const files = [...names.map(name => '/usr/bin/' + name), '/usr/sbin/runuser', '/usr/sbin/useradd', '/usr/sbin/nologin'];
            return files.filter(file => !state.missing.includes(file.split('/').at(-1)!)).join('\n') + '\n';
          }
          if (params.includes('omnitron*.service*')) return state.override ? 'occupied' : '';
          if (params.includes('-printf')) return state.occupied ? 'occupied' : '';
          const names = [state.directory ? home : '', state.previous].filter(file =>
            file && params.includes(file.slice(0, file.lastIndexOf('/'))));
          return names.map(file => file + '\n').join('');
        }
        case '/usr/bin/stat': {
          const dirs = params.slice(params.indexOf('--') + 1);
          return dirs.map((dir, index) => {
            if (params.includes('-f')) return '4096:2097152:' + (state.low === dir ? 1 : 2097100) + '\n';
            const owner = dir === home || dir.startsWith(home + '/') ? '987:987:' : '0:0:';
            const mode = dir === home ? state.directoryMode : dir === '/opt/omnitron' ? state.stageMode
              : dir.startsWith('/root') || dir.endsWith('omnitron-system-pair') ? '41c0' : '41ed';
            return owner + mode + ':2:' + (index + 1) + '\n';
          }).join('');
        }
        case '/usr/bin/systemctl': {
          expect(params.includes('--user')).toBe(user);
          if (params.includes('start')) {
            expect(params.at(-1)).toBe('user@987.service');
            write(); state.manager = true; return '';
          }
          expect(params.slice(-2)).toEqual(['basic.target', 'omnitron*']);
          if (!state.anchor) return '';
          return params.includes('list-unit-files') ? 'basic.target static -\n' + (user ? state.userFiles : state.files)
            : 'basic.target loaded active active Basic System\n' + (user ? state.userUnits : state.units);
        }
        case '/usr/bin/test': if (!state.manager) throw failed(1); return '';
        case '/usr/bin/apt-get':
          write();
          expect(timeout).toBeGreaterThanOrEqual(300_000);
          if (params.includes('install')) { state.missing = []; state.afterInstall(); }
          return 'private package manager output';
        case '/usr/sbin/useradd':
          write(); state.user = state.group = true;
          if (state.lostAccount) throw failed();
          return '';
        case '/usr/bin/mkdir': write(); state.directory = true; return '';
        case '/usr/bin/chown': write(); return '';
        case '/usr/bin/loginctl':
          if (params[0] === 'enable-linger') { write(); state.linger = true; return ''; }
          return state.linger ? 'yes\n' : 'no\n';
        default: throw Error('Unexpected OS command');
      }
    },
  };
  return { io, calls, state, writes, phases: () => phases };
}

it('prepares Debian with only missing OS tools, then verifies both managers without any further mutation', async () => {
  const { io, state, writes, calls } = fixture();
  state.missing = ['gzip', 'tar', 'dbus-user-session'];
  const result = { account: 'omnitron', home, arch: 'x64' };
  await expect(prepareInitialHost(io, peak)).resolves.toEqual(result);
  expect(writes.map(args => args[0])).toEqual(['/usr/bin/apt-get', '/usr/bin/apt-get', '/usr/sbin/useradd',
    '/usr/bin/mkdir', '/usr/bin/chown', '/usr/bin/loginctl', '/usr/bin/systemctl']);
  expect(writes[1]).toEqual(['/usr/bin/apt-get', '--assume-yes', '--no-install-recommends', '--no-remove',
    '--no-upgrade', 'install', 'tar', 'gzip', 'dbus-user-session']);
  expect(writes[2]).toEqual(['/usr/sbin/useradd', '--system', '--user-group', '--no-create-home', '--home-dir', home,
    '--shell', '/usr/sbin/nologin', 'omnitron']);
  expect(writes[3]).toEqual(['/usr/bin/mkdir', '-m', '0700', '--', home]);
  expect(writes[4]).toEqual(['/usr/bin/chown', '--no-dereference', '987:987', '--', home]);
  expect(calls.some(call => call.includes('--user'))).toBe(true);
  writes.length = 0;
  await expect(prepareInitialHost(io, peak)).resolves.toEqual(result);
  expect(writes).toEqual([]);
});

it('accepts a prepared ARM64 Ubuntu account without modifying it', async () => {
  const { state, io, writes } = fixture(true);
  Object.assign(state, { id: 'ubuntu', machine: 'aarch64', previous: '/root/.omnitron' });
  await expect(prepareInitialHost(io, peak)).resolves.toEqual({ account: 'omnitron', home, arch: 'arm64' });
  expect(writes).toEqual([]);
});

it.each([
  { root: false }, { machine: 'i686' }, { id: 'other' }, { systemd: false }, { anchor: false },
  { units: 'omnitron-daemon.service loaded active running Service\n' },
  { files: 'omnitron-owner.service disabled -\n' },
  { userFiles: 'omnitron-daemon.service enabled enabled\n' },
  { userUnits: 'omnitron-owner.service loaded activating start Owner\n' },
  { previous: '/root/.omnitron', occupied: true }, { previous: home + '/.omnitron', occupied: true },
  { previous: '/root/.omnitron-maintenance' }, { low: '/opt/omnitron' },
  { stageMode: '41c0' }, { stageMode: '41ff' },
  { previous: home + '/.omnitron', occupied: false }, { missing: ['busctl'] },
  { previous: '/var/lib/omnitron-system-pair', occupied: true }, { override: true },
  { user: false }, { group: false }, { directory: false }, { directoryMode: '41ed' }, { directoryMode: 'a1ff' },
  { locked: false }, { groups: '987 27' }, { loginHome: '/home/other' },
  { low: '/root' }, { low: '/var/lib' }, { low: home }, { low: '/usr' },
  { refuse: '/usr/bin/getent' }, { refuse: '/usr/bin/test' }, { refuse: '/usr/bin/systemctl' },
])('fails before any mutation when an admission check is uncertain (%j)', async change => {
  const { io, state, phases, writes } = fixture(true);
  Object.assign(state, { missing: ['tar'] }, change);
  await expect(prepareInitialHost(io, peak)).rejects.toBeInstanceOf(InitialHostError);
  expect(phases()).toBe(0);
  expect(writes).toEqual([]);
});

it('refuses an intervening registration or unconfirmed package result', async () => {
  const first = fixture();
  first.state.afterPhase = () => { first.state.files = 'omnitron-owner.service disabled -\n'; };
  await expect(prepareInitialHost(first.io, peak)).rejects.toThrow('unit already exists');
  expect(first.writes).toEqual([]);
  const second = fixture();
  second.state.missing = ['gzip'];
  second.state.afterInstall = () => { second.state.missing = ['gzip']; };
  await expect(prepareInitialHost(second.io, peak)).rejects.toThrow('Required tools');
  expect(second.writes).toHaveLength(2);
});

it('does not retry an ambiguous change or expose remote failure text', async () => {
  const { io, state, writes } = fixture();
  state.lostAccount = true;
  await expect(prepareInitialHost(io, peak)).rejects.toThrow(/^Could not prepare the dedicated locked service account and private home\.$/);
  await expect(prepareInitialHost(io, peak)).rejects.toThrow('service home and dedicated account');
  expect(writes).toHaveLength(1);
});

it('rejects invalid size before contacting the recipient', async () => {
  const { io, calls } = fixture();
  for (const bytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.25])
    await expect(prepareInitialHost(io, bytes)).rejects.toThrow('Invalid installation size');
  expect(calls).toEqual([]);
});
