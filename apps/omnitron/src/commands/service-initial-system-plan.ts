import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { instanceLifecycleSocket, OMNITRON_HOME } from '../config/defaults.js';
import { withInstanceOperator } from '../config/saved.js';
import { assertExecutionCapabilities, OWNER_CAPABILITIES } from '../daemon/execution-capabilities.js';
import { assertManagedRuntime, managedRuntimeFile } from '../daemon/managed-runtime.js';
import { RuntimeInstallation, type RuntimeSelection } from '../daemon/runtime-installation.js';
import { readServiceDefinition } from './service-definition.js';
import { readOwnedServiceBytes } from './service-record.js';
import { initialServiceEnvironment } from './service-resident.js';
import { LAUNCHD_LABEL, OWNER_LAUNCHD_LABEL, OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT, unitPathFor } from './service-units.js';

const home = OMNITRON_HOME;
const runtime = path.join(home, 'runtime'), execution = path.join(home, 'execution');
const prepared = path.join(runtime, 'supervision-plan');
const intent = path.join(runtime, 'initial-supervision.json');
const pending = path.join(runtime, '.initial-supervision-pending');
const active = managedRuntimeFile(home);
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const present = (file: string) => !!fs.lstatSync(file, { throwIfNoEntry: false });

type Account = Pick<os.UserInfo<string>, 'uid' | 'gid' | 'username' | 'homedir'>;

function ownDirectory(directory: string, uid: number, login = false): void {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & (login ? 0o022 : 0o077)) || fs.realpathSync(directory) !== directory)
    throw Error('Initial supervision requires canonical, private instance directories owned by the login account');
}

function account(): Account {
  const { uid, gid, username, homedir } = os.userInfo();
  if (process.platform !== 'linux' || uid <= 0 || gid <= 0 || username === 'root' || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(username) ||
      uid !== process.getuid?.() || uid !== process.geteuid?.() || gid !== process.getgid?.() || gid !== process.getegid?.() ||
      process.env['HOME'] !== homedir || homedir === '/' || home !== path.join(homedir, '.omnitron') ||
      process.env['OMNITRON_HOME'] !== home)
    throw Error('Use the installed CLI as the dedicated Linux account in its own home');
  ownDirectory(homedir, uid, true);
  for (const directory of [home, runtime, prepared, path.join(runtime, 'bin'), path.join(runtime, 'releases')])
    ownDirectory(directory, uid);
  const socket = instanceLifecycleSocket();
  if (process.env['OMNITRON_SOCKET'] !== undefined && process.env['OMNITRON_SOCKET'] !== socket)
    throw Error('Use the canonical instance socket');
  if (present(execution)) {
    ownDirectory(execution, uid);
    if (fs.readdirSync(execution).length) throw Error('An earlier execution directory is not empty');
  }
  if (fs.readdirSync(home).some(name => !['config.json', 'logs', 'runtime', 'execution'].includes(name)) ||
      fs.readdirSync(runtime).some(name => !['bin', 'releases', 'policy', 'supervision-plan', 'supervision.json', 'initial-supervision.json',
        'state.db', 'state.db-wal', 'state.db-shm', 'state.db-journal'].includes(name)) ||
      !isDeepStrictEqual(fs.readdirSync(prepared).sort(), ['backend.unit', 'owner.unit', 'supervision.json']))
    throw Error('Initial supervision requires an empty installation and one prepared plan');
  const policy = path.join(runtime, 'policy');
  if (present(policy)) ownDirectory(policy, uid);
  return { uid, gid, username, homedir };
}

// Missing unit files alone do not prove an empty manager. Never inherit a bus
// address, a remote transport or a systemctl executable from the login shell.
function unregistered(actor: Account): void {
  const files: string[] = [];
  for (const scope of ['system', 'user'] as const) for (const unit of [OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT]) {
    const file = unitPathFor('linux', scope, actor.homedir, unit === OWNER_SYSTEMD_UNIT);
    files.push(file, file + '.d', path.join(path.dirname(file), scope === 'user' ? 'default.target.wants' : 'multi-user.target.wants', unit));
    const expected = ['Id=' + unit, 'LoadState=not-found', 'ActiveState=inactive', 'SubState=dead',
      'MainPID=0', 'Job=', 'FragmentPath=', 'DropInPaths='];
    const fields = expected.map(field => field.split('=')[0]).join(',');
    let output: string;
    try {
      output = execFileSync('/usr/bin/systemctl', [...(scope === 'user' ? ['--user'] : []), 'show', '--all', unit, '--property=' + fields],
        { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'], env: {
          PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: actor.homedir, XDG_RUNTIME_DIR: '/run/user/' + actor.uid,
        } });
    } catch (error) {
      const result = error as { status?: number; stdout?: string };
      if (result.status !== 4 || typeof result.stdout !== 'string') throw Error('Cannot verify the ' + scope + ' systemd manager', { cause: error });
      output = result.stdout;
    }
    if (!isDeepStrictEqual(output.trimEnd().split('\n').sort(), expected.sort()))
      throw Error('The ' + scope + ' manager does not confirm an absent ' + unit);
  }
  if (files.some(present)) throw Error('An earlier systemd registration exists');
}

function identity(file: string) {
  const stat = fs.lstatSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.birthtimeNs].map(String);
}

// Do not expose snippets of a private environment in JSON syntax errors.
function parsePrivate(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString()); }
  catch { throw Error('Invalid private initial supervision input'); }
}

function readPlan(actor: Account, selected: RuntimeSelection) {
  const read = (file: string) => readOwnedServiceBytes(file, actor.uid, 1024 * 1024, true);
  const config = read(path.join(home, 'config.json'));
  const policy = parsePrivate(config) as { role?: string; initialized?: boolean; executionHost?: { enabled?: boolean; directory?: string } };
  if (policy?.role !== 'slave' || policy.initialized !== true || policy.executionHost?.enabled !== true ||
      (policy.executionHost.directory !== undefined && policy.executionHost.directory !== execution))
    throw Error('Initial publication requires an initialized slave with dedicated resident execution');

  const release = path.join(runtime, 'releases', selected.current), cwd = path.join(release, 'packages/0');
  const node = path.join(release, 'node'), dist = path.join(cwd, 'dist');
  if (process.execPath !== node || process.argv[1] !== path.join(dist, 'cli/omnitron.js'))
    throw Error('Use the CLI and Node of the selected bootstrap runtime');
  const launcherFile = path.join(runtime, 'bin/omnitron'), launcher = read(launcherFile);
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  if (!(fs.lstatSync(launcherFile).mode & 0o100) ||
      launcher.toString() !== '#!/bin/sh\nexport OMNITRON_HOME=' + quote(home) + '\nexec ' + quote(node) + ' ' +
        quote(path.join(dist, 'cli/installed.js')) + ' "$@"\n') throw Error('The installed CLI launcher has changed');

  const record = read(path.join(prepared, 'supervision.json'));
  const supervision = parsePrivate(record);
  assertManagedRuntime(supervision, home);
  const environment = initialServiceEnvironment(process.env);
  // --prepare is a plain command. The structured consumer's pre-action hook
  // adds this CLI-only flag, which must never be copied to the private plan.
  if (environment['OMNITRON_OUTPUT'] === 'json') delete environment['OMNITRON_OUTPUT'];
  if (!record.equals(Buffer.from(JSON.stringify(supervision))) || !isDeepStrictEqual(supervision, {
    protocol: 1, instanceHome: home, directory: execution, scope: 'system', cwd, environment,
    owner: { label: OWNER_LAUNCHD_LABEL, unit: OWNER_SYSTEMD_UNIT, artifact: selected.current },
    backend: { label: LAUNCHD_LABEL, unit: SYSTEMD_UNIT, artifact: selected.current },
  })) throw Error('Prepared supervision differs from the first selected pair or the preparation environment');

  // The installed Node, optionally a standard Docker location, then the
  // installer's default search path. Never run shell discovery during review.
  const defaults = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const allowedPaths = defaults.map(docker => [...new Set([release, docker, ...defaults])].join(':'));
  let servicePath: string | undefined;
  const units = (['owner', 'backend'] as const).map(role => {
    const bytes = read(path.join(prepared, role + '.unit'));
    const definition = readServiceDefinition(bytes.toString(), 'linux', 'system', supervision[role].label, actor.homedir);
    const unitPath = definition.environment['PATH']!;
    if (definition.role !== role || definition.workdir !== cwd || definition.account !== actor.username ||
        !isDeepStrictEqual(definition.argv, [node, path.join(dist, 'daemon/managed-entry.js'), role]) ||
        !isDeepStrictEqual({ ...definition.environment }, { HOME: actor.homedir, OMNITRON_HOME: home, OMNITRON_CWD: cwd, PATH: unitPath }) ||
        (servicePath !== undefined && unitPath !== servicePath) || !allowedPaths.includes(unitPath))
      throw Error('A prepared unit does not match its role, account or bootstrap');
    servicePath = unitPath;
    return digest(bytes);
  });
  const evidence = { operation: 'initial-system-plan', protocol: 1, actor, instanceHome: home, instance: identity(home),
    registry: identity(path.join(runtime, 'state.db')), selection: selected, config: digest(config), launcher: digest(launcher),
    record: digest(record), ownerUnit: units[0], backendUnit: units[1] };
  return { record, evidence, review: digest(JSON.stringify(evidence)) };
}

type Plan = ReturnType<typeof readPlan>;

function published(plan: Plan, uid: number): boolean {
  if (!present(intent) && !present(active)) return false;
  if (!present(intent) || !present(active) || !present(execution) ||
      !readOwnedServiceBytes(active, uid, 1024 * 1024, true).equals(plan.record) ||
      !readOwnedServiceBytes(intent, uid, 4096, true).equals(intentBytes(plan, active)))
    throw Error('An earlier or incomplete publication requires reconciliation');
  return true;
}

function intentBytes(plan: Plan, file: string): Buffer {
  return Buffer.from(JSON.stringify({ protocol: 1, review: plan.review, file: identity(file), execution: identity(execution) }));
}

function syncDirectory(directory: string) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// A lost reply is observed by matching the original inode, record and intent.
// A partial attempt is never replayed or treated as an empty installation.
function publish(plan: Plan, actor: Account): void {
  if (!present(execution)) {
    fs.mkdirSync(execution, { mode: 0o700 });
    syncDirectory(home);
  }
  ownDirectory(execution, actor.uid);
  const create = (file: string, bytes: Buffer) => fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx', flush: true });
  create(pending, plan.record);
  create(intent, intentBytes(plan, pending));
  syncDirectory(runtime);
  if (!readOwnedServiceBytes(pending, actor.uid, 1024 * 1024, true).equals(plan.record) ||
      !readOwnedServiceBytes(intent, actor.uid, 4096, true).equals(intentBytes(plan, pending)))
    throw Error('Initial publication files changed');
  // rename would overwrite an incumbent appearing after the last inspection.
  fs.linkSync(pending, active);
  fs.unlinkSync(pending);
  syncDirectory(runtime);
  if (!published(plan, actor.uid)) throw Error('Could not confirm the initial record');
}

async function verify(installation: RuntimeInstallation, actor: Account, writable: boolean, review?: string) {
  const selection = () => writable ? installation.selection() : installation.settledSelection();
  const selected = selection();
  if (!selected || installation.activation() || selected.revision !== 1 || selected.previous !== null || selected.current !== selected.bootstrap)
    throw Error('Initial publication requires a settled first selection and its original bootstrap');
  const artifact = await installation.artifact(selected.current);
  assertExecutionCapabilities(OWNER_CAPABILITIES, artifact.executionRequirements ?? {});
  if (artifact.directory !== path.join(installation.releasePath(selected.current), 'packages/0/dist') ||
      artifact.execPath !== path.join(installation.releasePath(selected.current), 'node') ||
      !fs.lstatSync(path.join(artifact.directory, 'daemon/managed-entry.js')).isFile())
    throw Error('Invalid installed resident entry');
  const plan = readPlan(actor, selected);
  if (review !== undefined && review !== plan.review) throw Error('Initial supervision review changed');
  const prior = published(plan, actor.uid);
  if (prior && review === undefined) throw Error('The initial record was already published. Verify with its original review');
  unregistered(actor);
  if (!isDeepStrictEqual(account(), actor) || installation.activation() || !isDeepStrictEqual(selection(), selected) ||
      readPlan(actor, selected).review !== plan.review || published(plan, actor.uid) !== prior)
    throw Error('Initial service inputs changed during inspection');
  if (writable && !prior) publish(plan, actor);
  return { phase: writable || prior ? 'published' : 'checked', review: plan.review, ...plan.evidence };
}

export async function publishInitialSystemPlan(review?: string, check = false) {
  if (check ? review !== undefined : typeof review !== 'string' || !/^[a-f0-9]{64}$/.test(review))
    throw Error('Use --check alone or supply the full initial supervision review');
  const actor = account();
  const reader = await RuntimeInstallation.openReadOnly();
  if (!reader) throw Error('Missing initial runtime registry');
  try {
    const result = await reader.inspect(() => verify(reader, actor, false, review));
    if (check || result.phase === 'published') return result;
  } finally { await reader.close(); }

  const writer = await RuntimeInstallation.open(undefined, { existing: true });
  if (!writer) throw Error('Missing initial runtime registry');
  try {
    return await writer.exclusive(() => withInstanceOperator(() => verify(writer, actor, true, review)));
  } finally { await writer.close(); }
}
