import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { instanceLifecycleSocket, OMNITRON_HOME } from '../config/defaults.js';
import { withInstanceOperator, type SavedDaemonConfig } from '../config/saved.js';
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
const initialization = { operation: 'initialize-system-slave', target: path.join(home, 'config.json'),
  intent: path.join(runtime, 'initial-slave.json'), pending: path.join(home, '.initial-slave-pending') } as const;
const supervision = { operation: 'initial-system-plan', target: managedRuntimeFile(home),
  intent: path.join(runtime, 'initial-supervision.json'), pending: path.join(runtime, '.initial-supervision-pending') } as const;
type Stage = typeof initialization | typeof supervision;
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const present = (file: string) => !!fs.lstatSync(file, { throwIfNoEntry: false });

type Account = Pick<os.UserInfo<string>, 'uid' | 'gid' | 'username' | 'homedir'>;

function ownDirectory(directory: string, uid: number, login = false): void {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & (login ? 0o022 : 0o077)) || fs.realpathSync(directory) !== directory)
    throw Error('Initial supervision requires canonical, private instance directories owned by the login account');
}

function account(stage: Stage): Account {
  const { uid, gid, username, homedir } = os.userInfo();
  if (process.platform !== 'linux' || uid <= 0 || gid <= 0 || username === 'root' || !/^[a-z_][a-z0-9_.-]{0,63}$/.test(username) ||
      !/^\/[a-zA-Z0-9._/-]+$/.test(homedir) || home.length > 512 ||
      uid !== process.getuid?.() || uid !== process.geteuid?.() || gid !== process.getgid?.() || gid !== process.getegid?.() ||
      process.env['HOME'] !== homedir || homedir === '/' || home !== path.join(homedir, '.omnitron') ||
      process.env['OMNITRON_HOME'] !== home)
    throw Error('Use the installed CLI as the dedicated Linux account in its own home');
  ownDirectory(homedir, uid, true);
  for (const directory of [home, runtime, path.join(runtime, 'bin'), path.join(runtime, 'releases')])
    ownDirectory(directory, uid);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = fs.lstatSync(path.join(runtime, 'state.db' + suffix), { throwIfNoEntry: false });
    if ((stat || !suffix) && (!stat?.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o077)))
      throw Error('Unsafe initial runtime registry or sidecar');
  }
  const socket = instanceLifecycleSocket();
  if (process.env['OMNITRON_SOCKET'] !== undefined && process.env['OMNITRON_SOCKET'] !== socket)
    throw Error('Use the canonical instance socket');
  const files = ['config.json', 'runtime'];
  const entries = ['bin', 'releases', 'policy', 'initial-slave.json', 'state.db', 'state.db-wal', 'state.db-shm', 'state.db-journal'];
  if (stage === supervision) {
    files.push('logs', 'execution');
    entries.push('supervision-plan', 'supervision.json', 'initial-supervision.json');
    ownDirectory(prepared, uid);
    if (!isDeepStrictEqual(fs.readdirSync(prepared).sort(), ['backend.unit', 'owner.unit', 'supervision.json']))
      throw Error('Initial supervision requires exactly one prepared plan');
    if (present(execution)) {
      ownDirectory(execution, uid);
      if (fs.readdirSync(execution).length) throw Error('An earlier execution directory is not empty');
    }
  }
  if (fs.readdirSync(home).some(name => !files.includes(name)) || fs.readdirSync(runtime).some(name => !entries.includes(name)))
    throw Error('Initial supervision requires an empty installation');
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

function readPlan(stage: Stage, actor: Account, selected: RuntimeSelection) {
  const read = (file: string) => readOwnedServiceBytes(file, actor.uid, 1024 * 1024, true);
  if (!isDeepStrictEqual(fs.readdirSync(path.join(runtime, 'releases')), [selected.current]))
    throw Error('An empty installation requires exactly one bootstrap runtime');
  const release = path.join(runtime, 'releases', selected.current), cwd = path.join(release, 'packages/0');
  const node = path.join(release, 'node'), dist = path.join(cwd, 'dist');
  if (process.execPath !== node || process.argv[1] !== path.join(dist, 'cli/omnitron.js'))
    throw Error('Use the CLI and Node of the selected bootstrap runtime');
  const launcherFile = path.join(runtime, 'bin/omnitron'), launcher = read(launcherFile);
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  if (!(fs.lstatSync(launcherFile).mode & 0o100) ||
      launcher.toString() !== '#!/bin/sh\nexport OMNITRON_HOME=' + quote(home) + '\nexec ' + quote(node) + ' ' +
        quote(path.join(dist, 'cli/installed.js')) + ' "$@"\n') throw Error('The installed CLI launcher has changed');

  const instance = { protocol: 1, actor, instanceHome: home, instance: identity(home),
    registry: identity(path.join(runtime, 'state.db')), selection: selected };
  if (stage === initialization || present(initialization.intent)) {
    // Use the original bootstrap timestamp so review and recovery both bind
    // to exactly the same config bytes, without writing a draft on --check.
    const policy: SavedDaemonConfig = { role: 'slave', initialized: true, initializedAt: selected.selectedAt, executionHost: { enabled: true } };
    const record = Buffer.from(JSON.stringify(policy, null, 2) + '\n');
    const evidence = { operation: initialization.operation, ...instance, config: digest(record), launcher: digest(launcher), policy };
    const plan = { stage: initialization, record, evidence, review: digest(JSON.stringify(evidence)) };
    if (stage === initialization) return plan;
    if (!published(plan, actor.uid)) throw Error('The initial slave configuration is not confirmed');
  }
  const config = read(initialization.target);
  const policy = parsePrivate(config) as SavedDaemonConfig;
  if (policy?.role !== 'slave' || policy.initialized !== true || policy.executionHost?.enabled !== true ||
      (policy.executionHost.directory !== undefined && policy.executionHost.directory !== execution))
    throw Error('Initial publication requires an initialized slave with dedicated resident execution');
  const record = read(path.join(prepared, 'supervision.json'));
  const definitionRecord = parsePrivate(record);
  assertManagedRuntime(definitionRecord, home);
  const environment = initialServiceEnvironment(process.env, true);
  // --prepare is a plain command. The structured consumer's pre-action hook
  // adds this CLI-only flag, which must never be copied to the private plan.
  if (environment['OMNITRON_OUTPUT'] === 'json') delete environment['OMNITRON_OUTPUT'];
  if (!record.equals(Buffer.from(JSON.stringify(definitionRecord))) || !isDeepStrictEqual(definitionRecord, {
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
    const definition = readServiceDefinition(bytes.toString(), 'linux', 'system', definitionRecord[role].label, actor.homedir);
    const unitPath = definition.environment['PATH']!;
    if (definition.role !== role || definition.workdir !== cwd || definition.account !== actor.username ||
        !isDeepStrictEqual(definition.argv, [node, path.join(dist, 'daemon/managed-entry.js'), role]) ||
        !isDeepStrictEqual({ ...definition.environment }, { HOME: actor.homedir, OMNITRON_HOME: home, OMNITRON_CWD: cwd, PATH: unitPath }) ||
        (servicePath !== undefined && unitPath !== servicePath) || !allowedPaths.includes(unitPath))
      throw Error('A prepared unit does not match its role, account or bootstrap');
    servicePath = unitPath;
    return digest(bytes);
  });
  const evidence = { operation: stage.operation, ...instance, config: digest(config), launcher: digest(launcher),
    record: digest(record), ownerUnit: units[0], backendUnit: units[1] };
  return { stage, record, evidence, review: digest(JSON.stringify(evidence)) };
}

type Plan = { stage: Stage; record: Buffer; review: string };

function published(plan: Plan, uid: number): boolean {
  const { intent, target: active } = plan.stage;
  if (!present(intent) && !present(active)) return false;
  if (!present(intent) || !present(active) || (plan.stage === supervision && !present(execution)) ||
      !readOwnedServiceBytes(active, uid, 1024 * 1024, true).equals(plan.record) ||
      !readOwnedServiceBytes(intent, uid, 4096, true).equals(intentBytes(plan, active)))
    throw Error('An earlier or incomplete publication requires reconciliation');
  return true;
}

function intentBytes(plan: Plan, file: string): Buffer {
  return Buffer.from(JSON.stringify({ protocol: 1, review: plan.review, file: identity(file),
    ...(plan.stage === supervision && { execution: identity(execution) }) }));
}

function syncDirectory(directory: string) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// A lost reply is observed by matching the original inode, record and intent.
// A partial attempt is never replayed or treated as an empty installation.
function publish(plan: Plan, actor: Account): void {
  const { intent, target: active, pending } = plan.stage;
  if (plan.stage === supervision) {
    if (!present(execution)) {
      fs.mkdirSync(execution, { mode: 0o700 });
      syncDirectory(home);
    }
    ownDirectory(execution, actor.uid);
  }
  const create = (file: string, bytes: Buffer) => fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx', flush: true });
  create(pending, plan.record);
  if (plan.stage === initialization) syncDirectory(home);
  create(intent, intentBytes(plan, pending));
  syncDirectory(runtime);
  if (!readOwnedServiceBytes(pending, actor.uid, 1024 * 1024, true).equals(plan.record) ||
      !readOwnedServiceBytes(intent, actor.uid, 4096, true).equals(intentBytes(plan, pending)))
    throw Error('Initial publication files changed');
  // rename would overwrite an incumbent appearing after the last inspection.
  fs.linkSync(pending, active);
  fs.unlinkSync(pending);
  syncDirectory(path.dirname(active));
  if (!published(plan, actor.uid)) throw Error('Could not confirm the initial record');
}

async function verify(stage: Stage, installation: RuntimeInstallation, actor: Account, writable: boolean, review?: string) {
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
  const plan = readPlan(stage, actor, selected);
  if (review !== undefined && review !== plan.review) throw Error('Initial supervision review changed');
  const prior = published(plan, actor.uid);
  if (prior && review === undefined) throw Error('The initial record was already published. Verify with its original review');
  unregistered(actor);
  // Manager queries can block. Revalidate the cached sealed tree in this
  // inspection or lease before confirming the original private inputs.
  await installation.artifact(selected.current);
  if (!isDeepStrictEqual(account(stage), actor) || installation.activation() || !isDeepStrictEqual(selection(), selected) ||
      readPlan(stage, actor, selected).review !== plan.review || published(plan, actor.uid) !== prior)
    throw Error('Initial service inputs changed during inspection');
  if (writable && !prior) publish(plan, actor);
  const complete = stage === initialization ? 'initialized' : 'published';
  return { phase: writable || prior ? complete : 'checked', review: plan.review, ...plan.evidence };
}

async function initialCommand(stage: Stage, review?: string, check = false) {
  if (check ? review !== undefined : typeof review !== 'string' || !/^[a-f0-9]{64}$/.test(review))
    throw Error('Use --check alone or supply the full initial supervision review');
  const actor = account(stage);
  const reader = await RuntimeInstallation.openReadOnly();
  if (!reader) throw Error('Missing initial runtime registry');
  try {
    const result = await reader.inspect(() => verify(stage, reader, actor, false, review));
    if (check || result.phase !== 'checked') return result;
  } finally { await reader.close(); }

  const writer = await RuntimeInstallation.open(undefined, { existing: true });
  if (!writer) throw Error('Missing initial runtime registry');
  try {
    return await writer.exclusive(() => withInstanceOperator(() => verify(stage, writer, actor, true, review)));
  } finally { await writer.close(); }
}

export function initializeSystemSlave(review?: string, check = false) {
  return initialCommand(initialization, review, check);
}

export function publishInitialSystemPlan(review?: string, check = false) {
  return initialCommand(supervision, review, check);
}
