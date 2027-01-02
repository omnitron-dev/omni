import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { pairJournalRoot } from '../shared/system-pair-diagnostic.js';
import { serviceReadFlags } from './service-record.js';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from './service-units.js';
import { initialPairMarkers as markers, inspectSystemPair, lockSystemPair, readInitialPairMarker,
  systemPairHost, trustedTool, type PairSystem } from './systemd-pair.js';
import { initialHash, initialRecordAnchor, initialUnits, parseInitialPublication, type InitialPublication } from './systemd-pair-initial-record.js';

const system = '/etc/systemd/system';
const units = { owner: OWNER_SYSTEMD_UNIT, backend: SYSTEMD_UNIT };
type Role = keyof typeof units;
const roles = ['owner', 'backend'] as const;
type Marker = keyof typeof markers;
const present = (file: string) => !!fs.lstatSync(file, { throwIfNoEntry: false });
const opts = { cwd: '/', env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C', LANG: 'C' },
  encoding: 'utf8' as const, timeout: 10_000, maxBuffer: 32 * 1024, stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'] };

export interface InitialPairSystem extends PairSystem {
  lock(account: string): () => void;
  publication(plan: InitialPublication): string;
  unitIdentity(role: Role): string | null;
  absent(role: Role): void;
  create(role: Role, body: string): string;
  marker(stage: Marker): string | null;
  mark(stage: Marker, value: string): void;
}

function rootDirectory(dir: string, mask = 0o022) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== 0 || stat.mode & mask || fs.realpathSync(dir) !== dir)
    throw Error('Initial registration requires an administrator-owned directory');
}

function operator() {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 ||
      process.getgid?.() !== 0 || process.getegid?.() !== 0 || process.execArgv.length ||
      process.env['NODE_PATH'] || process.env['NODE_OPTIONS'] || process.env['OMNITRON_HOME'] ||
      (process.env['HOME'] && process.env['HOME'] !== '/root'))
    throw Error('Use the independent Linux administrator operator with a clean environment');
  trustedTool(process.execPath);
  trustedTool(fileURLToPath(import.meta.url));
  const cli = trustedTool(fileURLToPath(new URL('../cli/omnitron.js', import.meta.url)));
  if (process.argv[1] !== cli) throw Error('Use the independent operator CLI directly');
  for (let dir = process.cwd(); dir !== '/'; dir = path.dirname(dir)) rootDirectory(dir);
}

function journal(create: boolean) {
  rootDirectory('/var');
  rootDirectory('/var/lib');
  if (!present(pairJournalRoot)) {
    if (!create) return false;
    fs.mkdirSync(pairJournalRoot, { mode: 0o700 });
    sync('/var/lib');
  }
  rootDirectory(pairJournalRoot, 0o077);
  const allowed = new Set<string>(Object.values(markers));
  if (fs.readdirSync(pairJournalRoot).some(name => !allowed.has(name)))
    throw Error('Earlier system pair history prevents first registration');
  return true;
}

function sync(directory: string) {
  const fd = fs.openSync(directory, serviceReadFlags | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Create only. A concurrent incumbent, including a symlink, wins the name. */
export function createInitialUnit(directory: string, role: Role, body: string) {
  const file = path.join(directory, units[role]);
  const temporary = path.join(directory, '.omnitron-initial-' + randomUUID());
  const fd = fs.openSync(temporary, 'wx', 0o600);
  const discardStage = () => {
    const own = fs.fstatSync(fd, { bigint: true }), named = fs.lstatSync(temporary, { bigint: true });
    if (own.dev !== named.dev || own.ino !== named.ino) throw Error('Initial system unit staging file changed');
    fs.unlinkSync(temporary);
    sync(directory);
  };
  try {
    try {
      fs.writeFileSync(fd, body);
      fs.fchmodSync(fd, 0o644);
      fs.fsyncSync(fd);
      fs.linkSync(temporary, file);
    } finally { discardStage(); }
    const stat = fs.fstatSync(fd, { bigint: true });
    return [stat.dev, stat.ino, stat.ctimeNs].join(':');
  } finally { fs.closeSync(fd); }
}

const host: InitialPairSystem = {
  ...systemPairHost, lock: lockSystemPair,
  publication(plan) {
    const { username, uid, gid, homedir } = plan.actor;
    for (const key of [username, String(uid)]) {
      const row = execFileSync('/usr/bin/getent', ['passwd', key], opts).trimEnd().split(':');
      if (row.length !== 7 || row[0] !== username || row[2] !== String(uid) || row[3] !== String(gid) || row[5] !== homedir)
        throw Error('The service account or login home has changed');
    }
    return initialRecordAnchor(plan);
  },
  unitIdentity(role) {
    const name = units[role], file = path.join(system, name);
    for (const base of [system, '/run/systemd/system', '/usr/local/lib/systemd/system', '/usr/lib/systemd/system']) {
      const dir = path.join(base, 'multi-user.target.wants');
      if (present(base)) rootDirectory(base);
      if (present(dir)) rootDirectory(dir);
      if (present(path.join(dir, name)) || present(path.join(base, name + '.d')) ||
          (base !== system && present(path.join(base, name)))) throw Error('Existing systemd unit, drop-in or boot link');
    }
    if (!present(file)) return null;
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.uid !== 0n || stat.gid !== 0n || stat.nlink !== 1n || (stat.mode & 0o7777n) !== 0o644n)
      throw Error('Unexpected initial unit identity or permissions');
    return [stat.dev, stat.ino, stat.ctimeNs].join(':');
  },
  absent(role) {
    const name = units[role];
    const expected = ['Id=' + name, 'LoadState=not-found', 'ActiveState=inactive', 'SubState=dead',
      'MainPID=0', 'Job=', 'FragmentPath=', 'DropInPaths='];
    let text;
    try {
      text = execFileSync('/usr/bin/systemctl', ['--system', '--no-ask-password', 'show', '--all', name,
        '--property=' + expected.map(field => field.split('=')[0]).join(',')], opts);
    } catch (error) {
      const result = error as { status?: number; stdout?: string };
      if (result.status !== 4 || typeof result.stdout !== 'string') throw Error('Cannot confirm an empty systemd manager', { cause: error });
      text = result.stdout;
    }
    if (!isDeepStrictEqual(text.trimEnd().split('\n').sort(), expected.sort()))
      throw Error('A service, pending job or native policy already exists');
  },
  create: (role, body) => createInitialUnit(system, role, body),
  marker: stage => journal(false) ? readInitialPairMarker(stage) : null,
  mark(stage, body) {
    journal(true);
    fs.writeFileSync(path.join(pairJournalRoot, markers[stage]), body, { flag: 'wx', mode: 0o600, flush: true });
    sync(pairJournalRoot);
  },
};

/** No replacement, activation or retry of a partial first installation. */
export function initialSystemPairCommand(action: string, publication: string, review?: string, os: InitialPairSystem = host) {
  if (!['review', 'install', 'observe'].includes(action) ||
      (action === 'review' ? review !== undefined : typeof review !== 'string' || !/^[a-f0-9]{64}$/.test(review)))
    throw Error('Review first, then install or observe with the exact administrative review');
  if (os === host) operator();
  const plan = parseInitialPublication(publication);
  const { actor, instanceHome: home, record } = plan;
  const generated = initialUnits(plan);
  const runtime = plan.selection.current, pair = { owner: runtime, backend: runtime };
  const site = { account: actor.username, home, state: home, record, from: pair, to: pair };
  const binding = () => {
    const identity = os.identity(actor.username);
    if (identity.uid !== actor.uid || identity.gid !== actor.gid)
      throw Error('Dedicated account or instance no longer matches the publication');
    const anchor = os.publication(plan);
    if (os.record(site, actor.uid) !== plan.instance.slice(0, 2).join(':')) throw Error('Initial instance changed');
    return initialHash(JSON.stringify(['initial-system-pair@1', identity, plan.review, anchor]));
  };
  const release = action === 'install' ? os.lock(actor.username) : undefined;
  try {
    const token = binding();
    if (review !== undefined && token !== review) throw Error('The initial system pair review changed');
    const intent = JSON.stringify({ protocol: 1, review: token, publication: plan.review });
    const stable = () => {
      if (binding() !== token) throw Error('Initial supervision changed during registration');
    };
    const result = (phase: 'reviewed' | 'partial' | 'installed', found: Role[]) => {
      stable();
      return { phase, review: token, publication: plan.review, account: actor.username, uid: actor.uid, gid: actor.gid,
        home, runtime, record, ownerUnit: plan.ownerUnit, backendUnit: plan.backendUnit, present: found };
    };
    const claimed = os.marker('intent'), completed = os.marker('installed');
    if (claimed !== null && claimed !== intent || (claimed === null && completed !== null))
      throw Error('Another initial system pair registration exists');
    const files = (): Partial<Record<Role, string>> => {
      const ids: Partial<Record<Role, string>> = {};
      for (const role of roles) {
        const id = os.unitIdentity(role);
        if (id === null) { os.absent(role); continue; }
        if (os.unit(role) !== generated[role] || os.unitIdentity(role) !== id)
          throw Error('The native unit differs from the reviewed rendering');
        ids[role] = id;
      }
      return ids;
    };
    const current = files();
    if (claimed === null) {
      if (Object.keys(current).length || action === 'observe') throw Error('No matching first registration');
      if (action === 'review') return result('reviewed', []);
    } else if (action === 'review') throw Error('A first registration has already been claimed');
    else if (!completed) {
      if (action === 'observe') return result('partial', roles.filter(role => !!current[role]));
      throw Error('Incomplete first registration. Observe the original review without repeating installation');
    }
    const observed = () => {
      if (os.marker('intent') !== intent || !isDeepStrictEqual(files(), current)) throw Error('Initial registration changed');
      stable();
    };
    if (!claimed) {
      stable();
      os.mark('intent', intent);
      for (const role of roles) {
        observed();
        current[role] = os.create(role, generated[role]);
      }
      observed();
      os.reload();
    }
    const confirmed = () => {
      observed();
      const { jobs } = inspectSystemPair(site, os, { pair, record }, false, false);
      if (jobs.some(job => !job.stopped || job.body !== generated[job.role]))
        throw Error('The initial system pair is not loaded and stopped');
      observed();
    };
    confirmed();
    const receipt = JSON.stringify({ protocol: 1, review: token, units: current });
    if (!claimed) os.mark('installed', receipt);
    if (os.marker('installed') !== receipt) throw Error('The installed pair differs from the original registration');
    observed();
    return result('installed', [...roles]);
  } finally { release?.(); }
}
