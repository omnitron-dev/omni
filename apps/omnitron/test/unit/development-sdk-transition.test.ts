import fs from 'node:fs/promises';
import childProcess, * as processes from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareSdkTransition, checkPreparedSdkTransition, readPreparedSdkTransition, openPreparedSdkTransition, beginSdkTransition, finishSdkTransition,
  recoverSdkTransition, sdkTransitionStatus, acknowledgeSdkLaunch, fenceSdkLaunch, saveSdkBuildCheckpoint, sdkAdoptionTransition,
  supersedeSdkTransition, verifySdkInstallation, verifyRuntimeRegistryInstallation, verifyPreparedRegistrySnapshot } from '../../bin/sdk-transition.js';
import { sdkCommand, inspectSdk, explainSdkStatus, verifyPreparedRegistryInputs } from '../../bin/sdk.js';
import { prepareSdkState, exclusively } from '../../bin/sdk-operation.js';

const rpc = vi.hoisted(() => ({ projects: vi.fn(), stacks: vi.fn(), status: vi.fn(), disconnect: vi.fn(), mutable: vi.fn() }));
// Keep native methods intact, but expose a configurable binding for a single pnpm spy.
vi.mock('node:child_process', async native => ({ ...await native<typeof import('node:child_process')>() }));
vi.mock('@omnitron-dev/omnitron/operations', async () => ({
  assertExecutionCapabilities: (await import('../../src/daemon/execution-capabilities.js')).assertExecutionCapabilities,
  LONG_REQUEST_TIMEOUT: 1000,
  createDaemonClient: () => ({ service: async () => ({ listProjects: rpc.projects, listStacks: rpc.stacks, assertSdkMutable: rpc.mutable }),
    status: rpc.status, disconnect: rpc.disconnect }),
}));

// Only synthetic bytes/directories on TMPDIR. No daemon, package manager,
// build, live package outputs or public registry is used by this file.
let temporary: string, root: string, source: string, cache: string, state: string, output: string, modules: string;
const json = async (file: string) => JSON.parse(await fs.readFile(file, 'utf8'));
const present = (file: string) => fs.lstat(file).then(() => true, error => {
  if (error.code === 'ENOENT') return false; throw error;
});
beforeEach(async () => {
  vi.clearAllMocks();
  // Generic fixtures use device/inode identities. macVolume() supplies the
  // complete APFS boundary for volume cases without probing the host disk.
  vi.spyOn(os, 'platform').mockReturnValue('linux');
  temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-transition-')));
  root = path.join(temporary, 'consumer'); source = path.join(temporary, 'source'); cache = path.join(temporary, 'retained');
  state = path.join(root, '.omnitron/dev-sdk'); output = path.join(source, 'dist'); modules = path.join(state, 'node_modules');
  for (const directory of [state, output, modules, cache]) await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(source, 'package.json'), '{"version":"0.4.9"}');
  await fs.writeFile(path.join(output, 'index.js'), 'old executable bytes');
  await fs.writeFile(path.join(output, 'tool'), '#!/bin/sh\nexit 0\n');
  await fs.chmod(path.join(output, 'tool'), 0o755);
  await fs.mkdir(path.join(modules, '.bin'));
  await fs.writeFile(path.join(modules, 'native.node'), 'old native bytes');
  await fs.symlink('../../../../source/dist/tool', path.join(modules, '.bin/tool'));
  const profile = { schema: 1, root, source, links: {} };
  for (const name of ['active.json', 'install.json']) await fs.writeFile(path.join(state, name), JSON.stringify(profile));
  await fs.writeFile(path.join(state, 'built.json'), JSON.stringify({ schema: 2, source, hashes: {}, applications: {} }));
  vi.stubEnv('OMNITRON_DEV_CACHE', cache); vi.stubEnv('OMNITRON_HOME', path.join(temporary, 'no-owner')); vi.stubEnv('OMNITRON_SOCKET', undefined);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(temporary, { recursive: true, force: true }); });
const inventory = () => ({ root, source,
  paths: [output, modules, path.join(root, 'pnpm-lock.yaml'), ...['built.json', 'install.json', 'active.json'].map(name => path.join(state, name))],
  guards: [path.join(source, 'package.json')] });
const prepare = () => prepareSdkTransition(inventory());

// Only the OS boundary is simulated. Read, seal and validate the actual SDK
// proof and ownership receipts in the fixture directory.
function macVolume() {
  const disk = {
    dev: 91n, uuid: '1c77b342-735f-41c1-b1fb-797b20f4c682' as string | undefined,
    sourceDevice: undefined as bigint | undefined,
    parentDevice: undefined as bigint | undefined,
    name: 'disk91s1', probes: 0, mismatch: false, invalid: false, disconnect: false,
  };
  vi.spyOn(os, 'platform').mockReturnValue('darwin');
  const sourceDisk = 'disk99s2';
  let device = disk.name;
  const lstat = fs.lstat;
  vi.spyOn(fs, 'lstat').mockImplementation((async (file: string, options?: { bigint?: boolean }) => {
    if (file === '/dev/' + disk.name || file === '/dev/' + sourceDisk)
      return { isBlockDevice: () => true, rdev: file === '/dev/' + sourceDisk ? disk.sourceDevice : disk.dev, ino: 7n, ctimeNs: 1n };
    const value = await lstat(file, options);
    if (options?.bigint && value.isDirectory() && String(file).startsWith(temporary + '/'))
      return Object.assign(value, { dev: (file === source ? disk.sourceDevice : file === state ? disk.parentDevice : undefined) ?? disk.dev });
    return value;
  }) as typeof lstat);
  vi.spyOn(childProcess, 'execFile').mockImplementation(((file: string, args: string[], _options: unknown,
    callback: (error: Error | null, data: string, stderr: string) => void) => {
    let result;
    if (file === '/usr/bin/stat') {
      expect(args.slice(0, 2)).toEqual(['-f', '%Sd']);
      device = disk.sourceDevice && (args[2] === source || (args[2] === state && disk.parentDevice === disk.sourceDevice))
        ? sourceDisk : disk.name;
      result = device + '\n';
    } else if (file === '/usr/sbin/diskutil') {
      expect(args).toEqual(['info', '-plist', '/dev/' + device]);
      disk.probes++;
      result = 'fixture-plist';
    } else {
      expect(file).toBe('/usr/bin/plutil');
      expect(args).toEqual(['-convert', 'json', '-o', '-', '-']);
      result = JSON.stringify({ DeviceIdentifier: device, DeviceNode: disk.mismatch ? '/dev/other' : '/dev/' + device,
        FilesystemType: 'apfs', VolumeUUID: device === sourceDisk && disk.uuid ? '2' + disk.uuid.slice(1) : disk.uuid, MountPoint: temporary });
      if (disk.disconnect) disk.dev++;
    }
    return { stdin: { on() {}, end(input: string) {
      expect(input).toBe(file === '/usr/bin/plutil' ? 'fixture-plist' : '');
      callback(disk.invalid ? Error('unavailable') : null, result, '');
    } } };
  }) as unknown as typeof childProcess.execFile);
  return disk;
}

it('recognizes a remounted APFS volume once per pass and still verifies installed bytes and guards', async () => {
  const disk = macVolume();
  const transition = await prepare();
  expect(transition.proof.roots[0]?.identity).toEqual({ volumeUUID: disk.uuid!.toUpperCase(), inode: expect.any(String) });
  expect(disk.probes).toBe(2); // Inventory and independent verification, including all destination parents.
  await beginSdkTransition(transition);
  await finishSdkTransition(transition, true);
  disk.dev = 92n;
  disk.name = 'disk92s3';
  disk.probes = 0;
  const verify = () => verifySdkInstallation(root, transition.journal.id);
  await verify();
  expect(disk.probes).toBe(1);
  await saveSdkBuildCheckpoint(root, { schema: 3 });
  await verify();
  await fs.writeFile(path.join(output, 'index.js'), 'unowned bytes');
  await expect(verify()).rejects.toThrow('installed SDK tree');
  await fs.writeFile(path.join(output, 'index.js'), 'old executable bytes');
  await fs.writeFile(path.join(source, 'package.json'), '{}');
  await expect(verify()).rejects.toThrow('inputs changed');
});

it.each(['UUID', 'missing UUID', 'invalid UUID', 'unavailable', 'device', 'disconnect', 'inode'])(
  'refuses APFS %s drift even with the original device number', async drift => {
    const disk = macVolume();
    const transition = await prepare();
    if (drift === 'UUID') disk.uuid = '88758fed-49ac-4227-a5d0-adbef17e56fd';
    if (drift === 'missing UUID') disk.uuid = undefined;
    if (drift === 'invalid UUID') disk.uuid = '00000000-0000-0000-0000-000000000000';
    if (drift === 'unavailable') disk.invalid = true;
    if (drift === 'device') disk.mismatch = true;
    if (drift === 'disconnect') disk.disconnect = true;
    if (drift === 'inode') { await fs.rename(source, source + '-old'); await fs.mkdir(source); }
    await expect(beginSdkTransition(transition)).rejects.toThrow(/replaced|volume/i);
    expect((await sdkTransitionStatus(root))?.phase).toBe('prepared');
  });

it('keeps SDK receipts without a volume UUID strictly bound to the original device and inode', async () => {
  const disk = macVolume();
  disk.uuid = undefined;
  const transition = await prepare();
  expect(transition.proof.roots[0]?.identity).toEqual({ device: '91', inode: expect.any(String) });
  expect((await sdkTransitionStatus(root, true))?.phase).toBe('prepared');
  disk.dev = 92n;
  disk.uuid = '1c77b342-735f-41c1-b1fb-797b20f4c682';
  await expect(sdkTransitionStatus(root, true)).rejects.toThrow('device changed without a recorded volume UUID');
  await expect(recoverSdkTransition(root)).rejects.toThrow('device changed without a recorded volume UUID');
});

it('retains the recovery staging identity across an APFS remount after displacement', async () => {
  const disk = macVolume();
  const transition = await prepare();
  await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, false);
  const rename = fs.rename;
  const injected = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (String(from) === output) throw Error('interrupted restore');
  });
  await expect(recoverSdkTransition(root)).rejects.toThrow('interrupted restore');
  injected.mockRestore();
  disk.dev = 92n;
  disk.name = 'disk92s3';
  await recoverSdkTransition(root);
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('old executable bytes');
  expect((await sdkTransitionStatus(root, true))?.phase).toBe('restored');
});

it.each(['same', 'changed', 'damaged'] as const)('retains independent SDK module bytes with a %s prior tree', async kind => {
  const prior = await prepare();
  await beginSdkTransition(prior);
  await finishSdkTransition(prior, true);
  const saved = path.join(prior.journal.snapshot, '1');
  if (kind === 'changed') await fs.writeFile(path.join(modules, 'native.node'), 'updated ABI');
  if (kind === 'damaged') await fs.writeFile(path.join(saved, 'native.node'), 'damaged');
  const cp = vi.spyOn(fs, 'cp');
  const next = await prepare();
  const target = path.join(next.journal.snapshot, '1');
  const sources = cp.mock.calls.map(([from]) => from);
  expect(sources.includes(saved)).toBe(kind !== 'changed');
  expect(sources.includes(modules)).toBe(kind !== 'same');
  expect((await fs.stat(path.join(target, 'native.node'))).ino).not.toBe((await fs.stat(path.join(saved, 'native.node'))).ino);
  await fs.writeFile(path.join(saved, 'native.node'), 'changed after preparation');
  expect(await fs.readFile(path.join(target, 'native.node'), 'utf8')).toBe(kind === 'changed' ? 'updated ABI' : 'old native bytes');
  expect(await fs.readlink(path.join(target, '.bin/tool'))).toBe('../../../../source/dist/tool');
});
const inputs = () => ({ ...inventory(), detached: true, intent: 'fixture selection and revisions' });
async function stage() {
  const { journal } = await prepareSdkTransition(inputs());
  return { token: journal.id + '.' + journal.proof, snapshot: journal.snapshot };
}
async function mutate() {
  await fs.writeFile(path.join(output, 'index.js'), 'partially rebuilt');
  await fs.chmod(path.join(output, 'tool'), 0o600);
  await fs.writeFile(path.join(output, 'new-file'), 'new');
  await fs.writeFile(path.join(modules, 'native.node'), 'different ABI');
  await fs.unlink(path.join(modules, '.bin/tool')); await fs.symlink('/wrong-binding', path.join(modules, '.bin/tool'));
  await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), 'new lock');
  await fs.writeFile(path.join(state, 'built.json'), '{"schema":3}');
  await fs.writeFile(path.join(state, 'install.json'), '{"installing":true}');
}

it('uses a detached image once and restores its exact bytes through public recover', async () => {
  const { token, snapshot } = await stage();
  expect(await sdkTransitionStatus(root)).toBeNull();
  const selection = await readPreparedSdkTransition(inputs(), token);
  await beginSdkTransition(selection); await mutate(); await finishSdkTransition(selection, true);
  await sdkCommand(['recover', '--project-dir', root]);
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('old executable bytes');
  expect(await fs.readlink(path.join(modules, '.bin/tool'))).toBe('../../../../source/dist/tool');
  expect(await present(path.join(root, 'pnpm-lock.yaml'))).toBe(false);
  expect(await present(path.join(snapshot, 'claimed'))).toBe(true);
  await expect(readPreparedSdkTransition(inputs(), token)).rejects.toThrow('already been used');
});

async function servingRegistry(paths = [modules], recorded?: { revision: string; inputs: string }) {
  const lock = path.join(root, 'pnpm-lock.yaml'), payload = path.join(modules, 'native.node');
  const receipt = path.join(state, 'transition.json'), scope = { project: 'sample', stack: 'local' };
  const name = 'sample/local/api', target = { ...scope, infrastructure: 'preserve', workingTree: true };
  const start = { target, scope, stop: 'prior-stop', digest: '1'.repeat(64), applications: [[name, ['api', 'g0']]] };
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const plan = { operation: 'registry', start, before: { directory: source, revision: '3'.repeat(recorded?.revision.length ?? 40) },
    after: { ...recorded, directory: root, imports: 1, lock: digest('current'), release: { directory: cache } } };
  const priorReview = recorded ? digest(JSON.stringify(plan)) : '2'.repeat(64), generations = [[name, 'g1']];
  await fs.writeFile(lock, 'current');
  const prior = await prepareSdkTransition({ root, source, paths, guards: [lock, path.join(source, 'package.json')], detached: true, intent: priorReview });
  await beginSdkTransition(prior);
  await fs.writeFile(payload, 'serving');
  await finishSdkTransition(prior, true);
  const id = prior.journal.id;
  await fenceSdkLaunch(root, id, start, priorReview);
  await acknowledgeSdkLaunch(root, id, priorReview, generations);
  if (recorded) await fs.writeFile(path.join(state, 'start-attempts.json'), JSON.stringify({ 'sample/local': {
    protocol: 1, mode: 'registry', state: 'confirmed', transition: id, review: priorReview, plan,
    distribution: plan.after, previousRevision: plan.before.revision, profile: { root, source }, target,
    launch: { ...start, stack: scope.stack }, digest: start.digest, stop: start.stop, generations,
  } }), { mode: 0o600 });
  const serving = { id, launch: (await sdkTransitionStatus(root))!.launch };
  const previous = await fs.readFile(receipt);
  const retained = path.join(temporary, 'previous-checkout'), guard = path.join(retained, 'pnpm-lock.yaml');
  await fs.mkdir(retained);
  await fs.copyFile(lock, guard);
  // SDK launch history remains g1. The registry preparation binds the later
  // watch generation independently of that original acknowledgement.
  const applications = [[name, ['api', 'g2']]];
  const intent = createHash('sha256').update(JSON.stringify({ scope, applications })).digest('hex');
  const snapshot = { root, source: retained, paths: [modules], guards: [guard], detached: true, intent, serving };
  const stopped = { id, stack: scope.stack, scope, stop: 'new-stop', generations, attemptsSha256: '3'.repeat(64) };
  const binding = { review: '4'.repeat(64), guards: [guard, lock] };
  const evidence = { ...snapshot, stopped, binding };
  const stage = async () => {
    const { journal } = await prepareSdkTransition(snapshot);
    const token = journal.id + '.' + journal.proof;
    const file = (name: string) => path.join(journal.snapshot, name);
    const proof = await fs.readFile(file('proof.json'));
    expect(await fs.readFile(receipt)).toEqual(previous);
    await fs.writeFile(lock, 'next');
    return { token, file, proof, journal };
  };
  const admit = async () => { expect(await fs.readFile(receipt)).toEqual(previous); };
  return { name, snapshot, evidence, stopped, binding, payload, lock, receipt, previous, stage, admit,
    next: { ...start, applications, stop: stopped.stop } };
}

it('reads both distribution pins concurrently and drains the survivor before rejecting the review', async () => {
  for (const name of ['active', 'install']) await fs.unlink(path.join(state, name + '.json'));
  const started: string[] = [], closed: string[] = [];
  let overlap = false;
  vi.spyOn(processes, 'spawn').mockImplementation(((program: string, args: string[], { cwd }: { cwd: string }) => {
    expect(program).toBe('pnpm');
    expect(args).toContain('--config.offline=true');
    expect(args).toContain('--version');
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    started.push(cwd);
    setImmediate(() => {
      overlap ||= started.length === 2 && closed.length === 0;
      const close = () => { closed.push(cwd); child.emit('close', cwd === source ? 7 : 8); };
      // The candidate fails first. Preserve the previous error, as in serial order.
      if (cwd === source) setImmediate(close); else close();
    });
    return child;
  }) as unknown as typeof childProcess.spawn);
  await expect(sdkCommand(['registry', '--project-dir', root, '--previous', source, '--registry-artifacts',
    path.join(temporary, 'release'), '--check'])).rejects.toThrow('exited with 7');
  expect(overlap).toBe(true);
  expect(started).toEqual([source, root]);
  expect(closed).toEqual([root, source]);
  expect(await sdkTransitionStatus(root)).toBeNull();
});

it.each(['sha1', 'sha256'])('explains %s checkout, import, profile and remount differences without admitting the stack', async format => {
  const manifest = { name: 'sample', packageManager: 'pnpm@12.1.0', dependencies: { '@omnitron-dev/example': '0.4.9' } };
  const installed = path.join(root, 'node_modules/@omnitron-dev/example');
  await fs.mkdir(installed, { recursive: true });
  await fs.writeFile(path.join(installed, 'package.json'), JSON.stringify({ name: '@omnitron-dev/example', version: '0.4.9' }));
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
  for (const name of ['active', 'install']) await fs.unlink(path.join(state, name + '.json'));
  const git = (...args: string[]) => childProcess.execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '--object-format=' + format);
  await fs.writeFile(path.join(root, '.gitignore'), 'node_modules/\n.omnitron/\n');
  await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), 'current');
  const commit = () => git('-c', 'user.email=test@example.org', '-c', 'user.name=Fixture',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'test');
  git('add', 'package.json', '.gitignore', 'pnpm-lock.yaml');
  commit();
  const revision = git('rev-parse', 'HEAD');
  const recordedTree = git('rev-parse', 'HEAD^{tree}');
  await fs.writeFile(path.join(root, 'app.ts'), '// application-only edit');
  git('add', 'app.ts');
  commit();
  const inputs = createHash('sha256').update(JSON.stringify({ manifests: [['', manifest]],
    settings: [['pnpm-workspace.yaml', null], ['.npmrc', null]],
    installation: { nodeLinker: 'isolated', virtualStoreDir: path.join(root, 'node_modules/.pnpm') },
  })).digest('hex');
  const disk = macVolume();
  disk.uuid = undefined;
  const { receipt, previous, lock } = await servingRegistry([modules], { revision, inputs });
  disk.sourceDevice = 99n;
  const pnpm = vi.spyOn(processes, 'spawn').mockImplementation(((file: string, args: string[], options: { stdio: string[] }) => {
    expect(file).toBe('pnpm');
    expect(options.stdio[2]).toBe('ignore');
    expect(args).toContain('--config.offline=true');
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    const reply = args.includes('--version') ? '12.1.0' : args.includes('list') ? JSON.stringify([{ path: root }]) : 'null';
    queueMicrotask(() => { child.stdout.end(reply); child.emit('close', 0); });
    return child;
  }) as unknown as typeof childProcess.spawn);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await sdkCommand(['status', '--project-dir', root, '--stack', 'local', '--explain', '--json']);
  const text = log.mock.calls[0]![0];
  expect(text).not.toContain(temporary);
  expect(JSON.parse(text)).toEqual({
    kind: 'sdk-diagnostic', admission: 'not-checked',
    checkout: { revision: git('rev-parse', 'HEAD'), recordedRevision: revision, tree: git('rev-parse', 'HEAD^{tree}'), recordedTree, clean: true },
    workspace: { lock: 'match', inputs: 'match' }, sdk: { version: '0.4.9', imports: 1, resolved: 1, recordedImports: 1 },
    previous: { identity: 'device-changed-without-uuid' },
  });
  expect(pnpm).toHaveBeenCalledTimes(4);
  const install = path.join(state, 'install.json');
  await fs.writeFile(install, JSON.stringify({ installing: true }));
  await expect(explainSdkStatus(root, 'local')).rejects.toThrow('SDK switch was interrupted');
  await expect(inspectSdk(root, 'local')).rejects.toThrow('SDK switch was interrupted');
  expect(pnpm).toHaveBeenCalledTimes(4);
  await fs.unlink(install);
  // Resolution describes what is on disk, even when the original lock did not change.
  await fs.writeFile(path.join(installed, 'package.json'), JSON.stringify({ name: '@omnitron-dev/example', version: '0.4.10' }));
  const substituted = await explainSdkStatus(root, 'local');
  expect(substituted).toMatchObject({
    admission: 'not-checked', workspace: { lock: 'match', inputs: 'match' },
    sdk: { imports: 1, resolved: 1, version: '0.4.10' },
  });
  await fs.writeFile(lock, 'changed');
  await fs.writeFile(path.join(root, '.npmrc'), 'private-marker');
  await fs.unlink(path.join(installed, 'package.json'));
  const changed = await explainSdkStatus(root, 'local');
  expect(changed.checkout.clean).toBe(false);
  expect(changed.workspace).toEqual({ lock: 'changed', inputs: 'changed' });
  expect(changed.sdk).toMatchObject({ version: null, resolved: 0 });
  expect(JSON.stringify(changed)).not.toContain('private-marker');
  pnpm.mockImplementation(() => { throw Error('private-marker ' + root); });
  const offline = await explainSdkStatus(root, 'local');
  expect(offline.workspace).toEqual({ lock: 'changed', inputs: 'unavailable' });
  expect(offline.sdk.imports).toBeNull();
  expect(JSON.stringify(offline)).not.toContain('private-marker');
  expect(await fs.readFile(receipt)).toEqual(previous);
  await expect(sdkTransitionStatus(root, true)).rejects.toThrow('without a recorded volume UUID');
  await expect(explainSdkStatus(root, 'other')).rejects.toThrow('confirmed registry launch');
  await expect(sdkCommand(['recover', '--explain'])).rejects.toThrow();
  await expect(sdkCommand(['status', '--explain'])).rejects.toThrow('--stack');
  for (const call of Object.values(rpc)) expect(call).not.toHaveBeenCalled();
});

it('measures the serving SDK independently of a legacy evidence volume without changing ownership', async () => {
  const disk = macVolume(), uuid = disk.uuid;
  disk.uuid = undefined;
  const { snapshot, previous, receipt, lock, payload } = await servingRegistry();
  const inspect = () => verifyRuntimeRegistryInstallation(root, snapshot.serving.id);
  disk.sourceDevice = 99n;
  await expect(inspect()).rejects.toThrow('Cannot pin');
  disk.uuid = uuid;
  await inspect();
  expect(await fs.readFile(receipt)).toEqual(previous);
  await expect(verifySdkInstallation(root, snapshot.serving.id)).rejects.toThrow('without a recorded volume UUID');
  await expect(sdkTransitionStatus(root, true)).rejects.toThrow('without a recorded volume UUID');
  disk.dev++;
  await expect(inspect()).rejects.toThrow('without a recorded volume UUID');
  disk.dev--;
  disk.parentDevice = 98n;
  await expect(inspect()).rejects.toThrow('destination parent');
  disk.parentDevice = undefined;
  await fs.writeFile(payload, 'unowned');
  await expect(inspect()).rejects.toThrow('installed SDK tree');
  await fs.writeFile(payload, 'serving');
  await fs.writeFile(lock, 'foreign');
  await expect(inspect()).rejects.toThrow('inputs changed');
  await fs.writeFile(lock, 'current');
  await fs.writeFile(path.join(source, 'package.json'), '{}');
  await expect(inspect()).rejects.toThrow('inputs changed');
  await fs.rename(source, source + '-old');
  await fs.mkdir(source);
  await expect(inspect()).rejects.toThrow('workspace directory was replaced');
  expect(await fs.readFile(receipt)).toEqual(previous);
});

it('refuses runtime projection if any SDK output belongs to the previous checkout', async () => {
  const disk = macVolume(), uuid = disk.uuid;
  disk.uuid = undefined;
  const { snapshot } = await servingRegistry([modules, output]);
  disk.sourceDevice = 99n;
  disk.uuid = uuid;
  await expect(verifyRuntimeRegistryInstallation(root, snapshot.serving.id)).rejects.toThrow('without a recorded volume UUID');
});

it('preflights an independent legacy recovery image twice before editing any inputs, then claims it once', async () => {
  const disk = macVolume(), uuid = disk.uuid;
  disk.uuid = undefined;
  const { snapshot, evidence, stopped, payload, lock, receipt, previous, admit } = await servingRegistry();
  disk.sourceDevice = 99n;
  disk.uuid = uuid;
  const retained = { ...snapshot, retired: source };
  const prepared = await prepareSdkTransition(retained);
  const token = prepared.journal.id + '.' + prepared.journal.proof;
  const proofPath = path.join(prepared.journal.snapshot, 'proof.json');
  const proof = await fs.readFile(proofPath);
  const input = { ...evidence, retired: source };
  expect(prepared.proof.roots[1]?.identity).toMatchObject({ volumeUUID: uuid!.toUpperCase() });
  for (let i = 0; i < 2; i++) {
    const reads = holdSdkReads(path.join(prepared.journal.snapshot, '0/native.node'), payload);
    const check = verifyPreparedRegistrySnapshot(input, token);
    try { await reads.bothOpened(); }
    finally { reads.release(); await check; }
    expect(await fs.readFile(receipt)).toEqual(previous);
    expect(await fs.readFile(lock, 'utf8')).toBe('current');
    expect(await fs.readFile(proofPath)).toEqual(proof);
    expect(await present(path.join(prepared.journal.snapshot, 'claimed'))).toBe(false);
    await expect(verifySdkInstallation(root, snapshot.serving.id)).rejects.toThrow('without a recorded volume UUID');
  }
  await fs.writeFile(lock, 'next');
  await expect(verifyPreparedRegistrySnapshot(input, token)).rejects.toThrow('inputs changed');
  const selected = await readPreparedSdkTransition(input, token);
  await beginSdkTransition(selected, { stopped, admit });
  await fs.writeFile(payload, 'incomplete');
  await finishSdkTransition(selected, false);
  await expect(verifyPreparedRegistrySnapshot(input, token)).rejects.toThrow('already been used');
  await recoverSdkTransition(root);
  expect(await fs.readFile(payload, 'utf8')).toBe('serving');
  expect(await fs.readFile(lock, 'utf8')).toBe('next');
  expect((await sdkTransitionStatus(root, true))?.phase).toBe('restored');
});

it('denies legacy preflight on changed launch, evidence, outputs or either rollback checkout', async () => {
  const disk = macVolume(), uuid = disk.uuid;
  disk.uuid = undefined;
  const { snapshot, evidence, stopped, payload, lock, receipt, previous } = await servingRegistry();
  disk.sourceDevice = 99n;
  const retained = { ...snapshot, retired: source };
  await expect(prepareSdkTransition(retained)).rejects.toThrow('APFS recovery checkout');
  disk.uuid = uuid;
  await expect(prepareSdkTransition({ ...retained, source })).rejects.toThrow('independent checkout');
  const { journal } = await prepareSdkTransition(retained);
  const token = journal.id + '.' + journal.proof;
  const input = { ...evidence, retired: source };
  const verify = () => verifyPreparedRegistrySnapshot(input, token);
  await expect(verifyPreparedRegistrySnapshot({ ...input, stopped: { ...stopped, stop: 'prior-stop' } }, token))
    .rejects.toThrow('confirmed SDK stop');
  await expect(verifyPreparedRegistrySnapshot({ ...input, serving: { ...input.serving, id: 'another' } }, token))
    .rejects.toThrow('predecessor changed');
  await expect(verifyPreparedRegistrySnapshot({ ...input, intent: 'e'.repeat(64) }, token)).rejects.toThrow('no longer matches');
  await expect(verifyPreparedRegistrySnapshot({ ...input, retired: snapshot.source }, token)).rejects.toThrow('legacy proof');
  disk.parentDevice = disk.sourceDevice;
  await expect(verify()).rejects.toThrow('destination parent');
  disk.parentDevice = undefined;
  disk.dev++;
  await expect(verify()).rejects.toThrow('without a recorded volume UUID');
  disk.dev--;
  disk.uuid = 'e' + uuid!.slice(1);
  await expect(verify()).rejects.toThrow('workspace directory was replaced');
  disk.uuid = uuid;
  for (const [file, message] of [
    [payload, 'installed SDK tree'],
    [path.join(source, 'package.json'), 'inputs changed'],
    [path.join(snapshot.source, 'pnpm-lock.yaml'), 'inputs changed'],
    [path.join(journal.snapshot, '0/native.node'), 'before-image changed'],
  ] as const) {
    const original = await fs.readFile(file);
    await fs.writeFile(file, 'foreign');
    await expect(verify()).rejects.toThrow(message);
    await fs.writeFile(file, original);
  }
  await verify();
  expect(await fs.readFile(receipt)).toEqual(previous);
  expect(await fs.readFile(lock, 'utf8')).toBe('current');
  expect(await present(path.join(journal.snapshot, 'claimed'))).toBe(false);
  await expect(verifyPreparedRegistryInputs(root, { stack: 'local', previous: snapshot.source, candidate: root,
    previousArtifacts: cache, registryArtifacts: cache, token })).rejects.toThrow('development selection');
  for (const call of Object.values(rpc)) expect(call).not.toHaveBeenCalled();
});

it('replaces a stopped consumer independently of a remounted legacy proof checkout and recovers its bytes', async () => {
  const disk = macVolume();
  const uuid = disk.uuid;
  disk.uuid = undefined;
  const { snapshot, stopped, binding, payload, lock, receipt, previous, admit } = await servingRegistry();
  disk.sourceDevice = 99n;
  disk.uuid = uuid;
  expect(await sdkTransitionStatus(root)).not.toHaveProperty('receiptSha256');
  expect((await sdkTransitionStatus(root, false, true))?.receiptSha256)
    .toBe(createHash('sha256').update(previous).digest('hex'));
  await expect(verifySdkInstallation(root, snapshot.serving.id)).rejects.toThrow('without a recorded volume UUID');
  await fs.writeFile(lock, 'next');
  const inputs = { ...snapshot, stopped, intent: binding.review, guards: binding.guards };
  await expect(prepareSdkTransition({ ...inputs, source })).rejects.toThrow('independent checkout');
  await fs.writeFile(payload, 'unowned');
  await expect(prepareSdkTransition(inputs)).rejects.toThrow('differs from the confirmed outputs');
  await fs.writeFile(payload, 'serving');
  const selection = await prepareSdkTransition(inputs);
  expect(await fs.readFile(receipt)).toEqual(previous);
  expect(selection.proof.roots.map((item: { path: string }) => item.path)).toEqual([root, snapshot.source]);
  expect(selection.proof.roots[1]?.identity).toMatchObject({ volumeUUID: uuid!.toUpperCase() });
  await expect(beginSdkTransition(selection, { stopped: { ...stopped, stop: 'prior-stop' }, admit }))
    .rejects.toThrow('confirmed SDK stop');
  expect(await fs.readFile(receipt)).toEqual(previous);
  await beginSdkTransition(selection, { stopped, admit });
  await fs.writeFile(payload, 'failed install');
  await finishSdkTransition(selection, false);
  disk.dev = 92n;
  disk.name = 'disk92s2';
  await recoverSdkTransition(root);
  expect(await fs.readFile(payload, 'utf8')).toBe('serving');
  expect(await fs.readFile(lock, 'utf8')).toBe('next');
  expect((await sdkTransitionStatus(root, true))?.phase).toBe('restored');
});

it('rejects a changed consumer device even for an independent stopped registry replacement', async () => {
  const disk = macVolume();
  disk.uuid = undefined;
  const { snapshot, stopped, binding, receipt, previous } = await servingRegistry();
  disk.dev++;
  await expect(prepareSdkTransition({ ...snapshot, stopped, intent: binding.review, guards: binding.guards }))
    .rejects.toThrow('without a recorded volume UUID');
  expect(await fs.readFile(receipt)).toEqual(previous);
});

it('discards an unissued registry snapshot when final admission detects a changed consumer', async () => {
  const { snapshot, previous, receipt, payload } = await servingRegistry();
  const directory = path.join(cache, 'sdk-transitions');
  const existing = await fs.readdir(directory);
  await expect(prepareSdkTransition({ ...snapshot, validate: async () => {
    await fs.writeFile(payload, 'updated');
    await verifySdkInstallation(root, snapshot.serving.id);
  } })).rejects.toThrow('installed SDK tree');
  expect(await fs.readdir(directory)).toEqual(existing);
  expect(await fs.readFile(receipt)).toEqual(previous);
  expect(await fs.readFile(payload, 'utf8')).toBe('updated');
});

it('binds the prepared registry image once to the new review after a watch restart', async () => {
  const { name, evidence, stopped, binding, stage, admit, next } = await servingRegistry();
  const { token, file, proof, journal } = await stage();
  await checkPreparedSdkTransition(evidence, token);
  const selection = await readPreparedSdkTransition(evidence, token);
  await admit();
  expect(await present(file('claimed'))).toBe(false);
  expect(await present(file('bound.json'))).toBe(false);
  await beginSdkTransition(selection, { stopped, admit });
  expect(await fs.readFile(file('proof.json'))).toEqual(proof);
  expect(await json(file('bound.json'))).toMatchObject({ preparation: { intent: binding.review, snapshot: journal.proof } });
  await finishSdkTransition(selection, true);
  await expect(fenceSdkLaunch(root, journal.id, next, evidence.intent)).rejects.toThrow(/Cannot fence/);
  await fenceSdkLaunch(root, journal.id, next, binding.review);
  await expect(acknowledgeSdkLaunch(root, journal.id, binding.review, [[name, 'g2']]))
    .rejects.toThrow(/Cannot acknowledge/);
  await acknowledgeSdkLaunch(root, journal.id, binding.review, [[name, 'g3']]);
  expect(await sdkTransitionStatus(root, true)).toMatchObject({ review: binding.review, launch: { stop: stopped.stop } });
  await expect(readPreparedSdkTransition(evidence, token)).rejects.toThrow(/already been used/);
});

it('refuses changed serving bytes and stale registry stops without claiming the snapshot', async () => {
  const { name, snapshot, evidence, stopped, stage, payload, lock, receipt, previous, admit } = await servingRegistry();
  await fs.writeFile(payload, 'foreign');
  await expect(prepareSdkTransition(snapshot)).rejects.toThrow(/differs from the confirmed outputs/);
  await fs.writeFile(payload, 'serving');
  const { token, file } = await stage();
  for (const change of [{ stop: 'prior-stop' }, { scope: { ...stopped.scope, project: 'other' } },
    { generations: [[name, 'g2']] }])
    await expect(checkPreparedSdkTransition({ ...evidence, stopped: { ...stopped, ...change } }, token))
      .rejects.toThrow(/confirmed SDK stop/);
  await expect(checkPreparedSdkTransition({ ...evidence, intent: '5'.repeat(64) }, token)).rejects.toThrow(/no longer matches/);
  const selection = await readPreparedSdkTransition(evidence, token);
  await expect(beginSdkTransition(selection, { stopped })).rejects.toThrow(/live stop check/);
  await fs.appendFile(lock, 'foreign edit');
  await expect(beginSdkTransition(selection, { stopped, admit })).rejects.toThrow(/inputs changed/);
  expect(await fs.readFile(receipt)).toEqual(previous);
  expect(await present(file('claimed'))).toBe(false);
  expect(await present(file('bound.json'))).toBe(false);
  await fs.writeFile(lock, 'next');
  await beginSdkTransition(selection, { stopped, admit });
  await finishSdkTransition(selection, true);
});

it('preserves a changed registry predecessor during the last owner stop check', async () => {
  const { evidence, stopped, receipt, previous, stage } = await servingRegistry();
  const { token, file } = await stage();
  const selection = await readPreparedSdkTransition(evidence, token);
  const changed = Buffer.concat([previous, Buffer.from('\n')]);
  await expect(beginSdkTransition(selection, { stopped, admit: () => fs.writeFile(receipt, changed) }))
    .rejects.toThrow(/predecessor changed during admission/);
  expect(await fs.readFile(receipt)).toEqual(changed);
  expect(await present(file('claimed'))).toBe(false);
  expect(await present(file('bound.json'))).toBe(false);
});

it('keeps the registry image reusable after cancelling a bound selection before the writer', async () => {
  const { evidence, stopped, receipt, previous, stage, admit } = await servingRegistry();
  const { token, file, proof, journal } = await stage();
  const selection = await readPreparedSdkTransition(evidence, token);
  const controller = new AbortController();
  await expect(beginSdkTransition(selection, { stopped, admit, signal: controller.signal, fence: async () => {
    expect(await present(file('bound.json'))).toBe(true);
    controller.abort();
  } })).rejects.toThrow(/abort/i);
  expect(await fs.readFile(receipt)).toEqual(previous);
  expect(await fs.readFile(file('proof.json'))).toEqual(proof);
  expect(await present(file('claimed'))).toBe(false);
  expect(await present(file('bound.json'))).toBe(false);
  expect(selection.journal).toEqual(journal);
  const binding = { ...evidence.binding, review: '6'.repeat(64) };
  const retry = await readPreparedSdkTransition({ ...evidence, binding }, token);
  await beginSdkTransition(retry, { stopped, admit });
  await finishSdkTransition(retry, true);
  expect(await json(file('bound.json'))).toMatchObject({ preparation: { intent: binding.review } });
});

it.each(['saved', 'installed'])('rejects %s registry drift during admission before claiming', async kind => {
  const { evidence, stopped, stage, payload, receipt, previous } = await servingRegistry();
  const { token, file } = await stage();
  const selection = await readPreparedSdkTransition(evidence, token);
  const changed = kind === 'saved' ? file('0/native.node') : payload;
  await expect(beginSdkTransition(selection, { stopped, admit: () => fs.writeFile(changed, 'changed') }))
    .rejects.toThrow(/before-image changed|files changed/);
  expect(await fs.readFile(receipt)).toEqual(previous);
  expect(await present(file('claimed'))).toBe(false);
  expect(await present(file('bound.json'))).toBe(false);
});

// Hold the retained descriptor until the live one opens. Then keep the
// live descriptor open until the test has checked the admission boundary.
function holdSdkReads(retained: string, payload: string) {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let liveOpened!: () => void;
  const live = new Promise<void>(resolve => { liveOpened = resolve; });
  const open = fs.open;
  const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
    const name = args[0] === retained ? 'snapshot' : args[0] === payload ? 'live' : undefined;
    if (!name) return open(...args);
    const fd = await open(...args);
    const close = fd.close.bind(fd);
    fd.close = async () => { await close(); events.push('closed ' + name); };
    events.push(name);
    if (name === 'live') { liveOpened(); await gate; }
    else await live;
    return fd;
  });
  return {
    events,
    bothOpened: () => vi.waitFor(() => {
      expect(events).toContain('live');
      expect(events).toContain('closed snapshot');
    }),
    release: () => { liveOpened(); release(); spy.mockRestore(); },
  };
}

it.each(['success', 'corrupt', 'cancel'])('overlaps both stopped registry reads and drains before confirmation: %s', async outcome => {
  const { evidence, stopped, stage, payload, receipt, previous } = await servingRegistry();
  const { token, file } = await stage();
  const selection = await readPreparedSdkTransition(evidence, token);
  const retained = file('0/native.node');
  const controller = new AbortController();
  const { events, bothOpened, release } = holdSdkReads(retained, payload);
  const attempt = beginSdkTransition(selection, { stopped, signal: controller.signal, admit: async () => {
    events.push('admit');
    if (outcome === 'corrupt') await fs.writeFile(retained, 'SERVING');
  }, confirm: async () => { events.push('confirm'); } }).finally(() => { events.push('finished'); });
  const checked = outcome === 'success' ? expect(attempt).resolves.toBeUndefined()
    : expect(attempt).rejects.toThrow(outcome === 'corrupt' ? /before-image changed/ : /cancel/);
  try {
    await bothOpened();
    expect(events[0]).toBe('admit');
    expect(events.slice(1, 3).sort()).toEqual(['live', 'snapshot']);
    expect(events).not.toContain('confirm');
    expect(events).not.toContain('finished');
    expect(await present(file('claimed'))).toBe(false);
    if (outcome === 'cancel') controller.abort(Error('cancel admission'));
  } finally {
    release();
    await checked;
  }
  expect(events.filter(event => event.startsWith('closed'))).toEqual(['closed snapshot', 'closed live']);
  expect(events.at(-1)).toBe('finished');
  if (outcome === 'success') expect(events.at(-2)).toBe('confirm');
  else {
    expect(events).not.toContain('confirm');
    expect(await fs.readFile(receipt)).toEqual(previous);
    expect(await present(file('claimed'))).toBe(false);
  }
});

it('protects the bound registry proof and restores only the previous installed bytes', async () => {
  const { evidence, stopped, stage, admit, payload, lock } = await servingRegistry();
  const { token, file, proof } = await stage();
  const selection = await readPreparedSdkTransition(evidence, token);
  await beginSdkTransition(selection, { stopped, admit });
  await fs.writeFile(payload, 'failed install');
  await finishSdkTransition(selection, false);
  const bound = await fs.readFile(file('bound.json'));
  await fs.writeFile(file('bound.json'), proof);
  await expect(recoverSdkTransition(root)).rejects.toThrow(/proof changed/);
  expect(await fs.readFile(payload, 'utf8')).toBe('failed install');
  await fs.writeFile(file('bound.json'), bound);
  await recoverSdkTransition(root);
  expect(await fs.readFile(payload, 'utf8')).toBe('serving');
  expect(await fs.readFile(lock, 'utf8')).toBe('next');
  expect((await sdkTransitionStatus(root, true))?.phase).toBe('restored');
});

it.each(['.gitignore', 'operation.sqlite', 'operation.sqlite-journal'])('preserves a foreign target of linked coordination metadata: %s', async file => {
  const foreign = path.join(output, 'index.js');
  await fs.symlink(foreign, path.join(state, file));
  const admitted = vi.fn();
  await expect((async () => exclusively(await prepareSdkState(root), admitted))()).rejects.toThrow('workspace-owned file');
  expect(admitted).not.toHaveBeenCalled();
  expect(await fs.readFile(foreign, 'utf8')).toBe('old executable bytes');
});

it.each(['guard', 'live bytes', 'retained bytes', 'lost retained file', 'new output', 'removed guard', 'source identity',
  'consumer identity', 'profile', 'predecessor', 'token'])('refuses detached preparation drift before taking ownership: %s', async drift => {
  const prior = await prepare(); await beginSdkTransition(prior); await finishSdkTransition(prior, true);
  const staged = await stage(), input = inputs();
  let token = staged.token;
  if (drift === 'guard') await fs.appendFile(input.guards[0]!, 'changed');
  if (drift === 'live bytes') await fs.appendFile(path.join(output, 'index.js'), 'changed');
  if (drift === 'retained bytes') await fs.appendFile(path.join(staged.snapshot, '0/index.js'), 'changed');
  if (drift === 'lost retained file') await fs.unlink(path.join(staged.snapshot, '0/index.js'));
  if (drift === 'new output') input.paths.push(path.join(root, 'generated'));
  if (drift === 'removed guard') input.guards.pop();
  if (drift === 'profile') input.intent += 'changed';
  if (drift === 'token') token = token.slice(0, 37) + '0'.repeat(64);
  if (drift === 'predecessor') await recoverSdkTransition(root);
  if (drift === 'source identity' || drift === 'consumer identity') {
    const directory = drift === 'source identity' ? source : root;
    await fs.rename(directory, directory + '-old');
    await fs.cp(directory + '-old', directory, { recursive: true, verbatimSymlinks: true });
  }
  const current = await fs.readFile(path.join(state, 'transition.json'));
  await expect((async () => beginSdkTransition(await readPreparedSdkTransition(input, token)))()).rejects.toThrow();
  expect(await fs.readFile(path.join(state, 'transition.json'))).toEqual(current);
  expect(await present(path.join(staged.snapshot, 'claimed'))).toBe(false);
});

it.each(['admission', 'fence', 'mutating publication'])('cancellation at %s preserves the predecessor and the unspent image', async point => {
  const prior = await prepare(); await beginSdkTransition(prior); await finishSdkTransition(prior, true);
  const previous = await fs.readFile(path.join(state, 'transition.json')), { token, snapshot } = await stage();
  const selection = await readPreparedSdkTransition(inputs(), token), controller = new AbortController();
  const marker = path.join(state, 'fixture-fence');
  const rename = fs.rename;
  vi.spyOn(fs, 'rename').mockImplementation(async (a, b) => {
    await rename(a, b);
    if (point === 'mutating publication' && b === path.join(state, 'transition.json') && (await json(String(b))).phase === 'mutating')
      controller.abort();
  });
  const admit = async () => { if (point === 'admission') controller.abort(); };
  const fence = async () => { await fs.writeFile(marker, 'held'); if (point === 'fence') controller.abort(); };
  await expect(beginSdkTransition(selection, { signal: controller.signal, admit, fence,
    unfence: () => fs.unlink(marker) })).rejects.toThrow(/abort/i);
  expect(await fs.readFile(path.join(state, 'transition.json'))).toEqual(previous);
  expect(await present(marker)).toBe(false);
  expect(await present(path.join(snapshot, 'claimed'))).toBe(false);
  await beginSdkTransition(await readPreparedSdkTransition(inputs(), token));
  await finishSdkTransition(selection, true);
});

it.each(['inline', 'detached'])('refuses a retained edit between %s preparation and an unbound claim', async mode => {
  const selection = mode === 'inline' ? await prepareSdkTransition(inputs())
    : await openPreparedSdkTransition(inputs(), (await stage()).token);
  const { snapshot, id, proof } = selection.journal;
  const retained = path.join(snapshot, '1/native.node');
  await fs.writeFile(retained, 'OLD NATIVE BYTES');
  const token = id + '.' + proof;
  await expect(readPreparedSdkTransition(inputs(), token)).rejects.toThrow('before-image changed');
  const reads = holdSdkReads(retained, path.join(modules, 'native.node'));
  const admit = vi.fn(), confirm = vi.fn(), fence = vi.fn();
  const refused = expect(beginSdkTransition(selection, { admit, confirm, fence })).rejects.toThrow('before-image changed');
  try { await reads.bothOpened(); }
  finally { reads.release(); await refused; }
  for (const effect of [admit, confirm, fence]) expect(effect).not.toHaveBeenCalled();
  expect(await present(path.join(snapshot, 'claimed'))).toBe(false);
  expect(await sdkTransitionStatus(root)).toBeNull();
});

it('compares stopped-stage copies and full payload reads on the same one-MiB fixture', async () => {
  const payload = path.join(output, 'payload');
  await fs.writeFile(payload, Buffer.alloc(1024 * 1024, 0x47));
  const open = vi.spyOn(fs, 'open'), cp = vi.spyOn(fs, 'cp');
  const counts = () => ({ copies: cp.mock.calls.length, liveReads: open.mock.calls.filter(([file]) => file === payload).length,
    retainedReads: open.mock.calls.filter(([file]) => String(file).startsWith(cache + path.sep) && path.basename(String(file)) === 'payload').length });
  const coldStart = performance.now();
  const cold = await prepareSdkTransition(inputs()); await beginSdkTransition(cold);
  const coldMs = Math.round(performance.now() - coldStart), coldCounts = counts();
  await finishSdkTransition(cold, true);
  const { token } = await stage();
  open.mockClear(); cp.mockClear();
  const warmStart = performance.now();
  await beginSdkTransition(await openPreparedSdkTransition(inputs(), token));
  const warmMs = Math.round(performance.now() - warmStart), warmCounts = counts();
  expect(coldCounts.copies).toBeGreaterThan(0);
  // A newly created image is checked on creation and again before the
  // caller can claim it. A prepared token only costs the latter scan.
  expect(coldCounts).toMatchObject({ liveReads: 3, retainedReads: 2 });
  expect(warmCounts).toEqual({ copies: 0, liveReads: 1, retainedReads: 1 });
  console.log(JSON.stringify({ fixtureBytes: 1024 * 1024, cold: { ...coldCounts, ms: coldMs }, prepared: { ...warmCounts, ms: warmMs } }));
});

it.each([false, true])('public recover restores exact outputs, native dependencies, links, modes and absent files: committed=%s', async committed => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, committed);
  await sdkCommand(['recover', '--project-dir', root]);
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('old executable bytes');
  expect((await fs.stat(path.join(output, 'tool'))).mode & 0o777).toBe(0o755);
  expect(await present(path.join(output, 'new-file'))).toBe(false);
  expect(await fs.readFile(path.join(modules, 'native.node'), 'utf8')).toBe('old native bytes');
  expect(await fs.readlink(path.join(modules, '.bin/tool'))).toBe('../../../../source/dist/tool');
  expect(await present(path.join(root, 'pnpm-lock.yaml'))).toBe(false);
  expect(await json(path.join(state, 'built.json'))).toMatchObject({ schema: 2 });
  expect(await json(path.join(state, 'active.json'))).toEqual(await json(path.join(state, 'install.json')));
  expect(await sdkTransitionStatus(root)).toMatchObject({ phase: 'restored' });
  await sdkCommand(['recover', '--project-dir', root]);
});

it('refuses an unacknowledged interrupted writer and never declares readiness', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate();
  await expect(sdkCommand(['recover', '--project-dir', root])).rejects.toThrow('cannot overwrite unproven changes');
  await expect(inspectSdk(root)).rejects.toThrow('readiness is unconfirmed');
  await expect(prepare()).rejects.toThrow('unfinished');
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('partially rebuilt');
});

async function adoption() {
  const observed = await sdkAdoptionTransition(root);
  const evidence = { protocol: 1, root, source, stack: 'dev', transition: observed.transition,
    startAttemptsSha256: observed.startAttemptsSha256 };
  return { evidence, review: createHash('sha256').update(JSON.stringify(evidence)).digest('hex') };
}

it('supersedes current files without restoring a changed old guard or rewriting the original uncertain history', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, false);
  const original = await fs.readFile(path.join(state, 'transition.json'), 'utf8');
  const proof = await fs.readFile(path.join(transition.journal.snapshot, 'proof.json'), 'utf8');
  const attempts = '{ "project/dev": "legacy-stop-id" }\n';
  await fs.writeFile(path.join(state, 'start-attempts.json'), attempts, { mode: 0o600 });
  await fs.writeFile(path.join(source, 'package.json'), '{"version":"later-current-dependencies"}');
  await expect(recoverSdkTransition(root)).rejects.toThrow('inputs changed outside');
  const plan = await adoption(), revalidate = vi.fn(async () => {});
  const accepted = await supersedeSdkTransition(root, plan.evidence, plan.review, revalidate);
  expect(revalidate).toHaveBeenCalledOnce();
  expect(await json(accepted.history)).toEqual({ schema: 1, journal: original, attempts });
  expect(await fs.readFile(path.join(transition.journal.snapshot, 'proof.json'), 'utf8')).toBe(proof);
  expect(await fs.readFile(path.join(state, 'start-attempts.json'), 'utf8')).toBe(attempts);
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('partially rebuilt');
  expect(await fs.readFile(path.join(source, 'package.json'), 'utf8')).toBe('{"version":"later-current-dependencies"}');
  expect(await sdkTransitionStatus(root)).toMatchObject({ phase: 'superseded', adoption: { review: plan.review, launch: 'unconfirmed' } });
  await expect(recoverSdkTransition(root)).rejects.toThrow('superseded without restoration');
  expect(await supersedeSdkTransition(root, plan.evidence, plan.review, revalidate)).toEqual(accepted);
  const next = await prepare();
  expect(next.journal.id).not.toBe(transition.journal.id);
  expect(await fs.readFile(path.join(next.journal.snapshot, '0/index.js'), 'utf8')).toBe('partially rebuilt');
  expect(await json(accepted.history)).toEqual({ schema: 1, journal: original, attempts });
});

it('refuses adoption while an interrupted writer or restoration is unresolved', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate();
  await expect(sdkAdoptionTransition(root)).rejects.toThrow('interrupted writer or restoration');
  expect(await sdkTransitionStatus(root)).toMatchObject({ phase: 'mutating' });
});

it('preserves current files and the old receipt if admission changes after its history was retained', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, false);
  const original = await fs.readFile(path.join(state, 'transition.json'), 'utf8'), plan = await adoption();
  await expect(supersedeSdkTransition(root, plan.evidence, plan.review, async () => { throw Error('current graph changed'); }))
    .rejects.toThrow('current graph changed');
  expect(await fs.readFile(path.join(state, 'transition.json'), 'utf8')).toBe(original);
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('partially rebuilt');
  await fs.writeFile(path.join(state, 'start-attempts.json'), '{"project/dev":"another-stop"}\n', { mode: 0o600 });
  const changed = await adoption();
  expect(changed.review).not.toBe(plan.review);
  await supersedeSdkTransition(root, changed.evidence, changed.review, async () => {});
  expect(await fs.readdir(path.join(state, 'history'))).toHaveLength(2);
});

it('recovers an acknowledgement lost after the atomic admission write without restoring or replaying a start', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, false);
  const plan = await adoption(), rename = fs.rename;
  const injected = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (String(to) === path.join(state, 'transition.json')) throw Error('lost admission acknowledgement');
  });
  await expect(supersedeSdkTransition(root, plan.evidence, plan.review, async () => {})).rejects.toThrow('lost admission');
  injected.mockRestore();
  expect(await sdkTransitionStatus(root)).toMatchObject({ phase: 'superseded' });
  await supersedeSdkTransition(root, plan.evidence, plan.review, async () => {});
  expect(await fs.readdir(path.join(state, 'history'))).toHaveLength(1);
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('partially rebuilt');
});

it.each(['bytes', 'permissions'])('rejects changed archived history %s without weakening recovery guards', async change => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, false);
  const plan = await adoption();
  const accepted = await supersedeSdkTransition(root, plan.evidence, plan.review, async () => {});
  if (change === 'bytes') await fs.appendFile(accepted.history, ' ');
  else await fs.chmod(path.dirname(accepted.history), 0o777);
  await expect(sdkTransitionStatus(root)).rejects.toThrow(/history changed|protected path/);
  await expect(prepare()).rejects.toThrow(/history changed|protected path/);
});

it('retains workspace identity and refuses adoption of a replaced source', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await finishSdkTransition(transition, false);
  await fs.rename(source, source + '-prior'); await fs.mkdir(source);
  await expect(sdkAdoptionTransition(root)).rejects.toThrow('workspace directory was replaced');
});

it('does not leave a partial history record after a failed archive publication', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await finishSdkTransition(transition, false);
  const original = await fs.readFile(path.join(state, 'transition.json'), 'utf8'), plan = await adoption();
  const injected = vi.spyOn(fs, 'link').mockRejectedValueOnce(Error('archive publication failed'));
  await expect(supersedeSdkTransition(root, plan.evidence, plan.review, async () => {})).rejects.toThrow('archive publication');
  injected.mockRestore();
  expect(await fs.readdir(path.join(state, 'history'))).toEqual([]);
  expect(await fs.readFile(path.join(state, 'transition.json'), 'utf8')).toBe(original);
  await supersedeSdkTransition(root, plan.evidence, plan.review, async () => {});
});

it('retains recovery of SDK-owned application receipts without adopting foreign output bytes', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, true);
  const before = await json(path.join(state, 'transition.json'));
  await fs.writeFile(path.join(output, 'index.js'), 'foreign output');
  await saveSdkBuildCheckpoint(root, { schema: 3, applications: { observed: true } });
  const after = await json(path.join(state, 'transition.json'));
  const changed = after.owned.flatMap((entry: unknown, index: number) =>
    JSON.stringify(entry) === JSON.stringify(before.owned[index]) ? [] : [transition.proof.entries[index]!.path]);
  expect(changed).toEqual([path.join(state, 'built.json')]);
  await expect(recoverSdkTransition(root)).rejects.toThrow('preserved files changed outside');
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('foreign output');
});

it('preserves a foreign checkpoint instead of blessing it as owned metadata', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, true);
  const before = await fs.readFile(path.join(state, 'transition.json'), 'utf8');
  await fs.writeFile(path.join(state, 'built.json'), '{"foreign":true}');
  await expect(saveSdkBuildCheckpoint(root, { schema: 3 })).rejects.toThrow('changed outside its committed selection');
  expect(await fs.readFile(path.join(state, 'transition.json'), 'utf8')).toBe(before);
  expect(await fs.readFile(path.join(state, 'built.json'), 'utf8')).toBe('{"foreign":true}');
});

it('does not report successful recovery again after restored bytes change', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, false);
  await recoverSdkTransition(root);
  await fs.writeFile(path.join(output, 'index.js'), 'later foreign edit');
  await expect(sdkCommand(['recover', '--project-dir', root])).rejects.toThrow('Previously restored SDK files changed');
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('later foreign edit');
});

it.each(['output', 'manifest', 'snapshot', 'proof', 'workspace'])('preserves foreign edits when %s changes after the owned result', async changed => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, true);
  if (changed === 'output') await fs.writeFile(path.join(output, 'index.js'), 'foreign edit');
  if (changed === 'manifest') await fs.writeFile(path.join(source, 'package.json'), '{"version":"another"}');
  if (changed === 'snapshot') await fs.writeFile(path.join(transition.journal.snapshot, '0/index.js'), 'tampered');
  if (changed === 'proof') await fs.appendFile(path.join(transition.journal.snapshot, 'proof.json'), ' ');
  if (changed === 'workspace') { await fs.rename(source, source + '-old'); await fs.mkdir(source); }
  await expect(recoverSdkTransition(root)).rejects.toThrow(/changed|replaced/);
  expect(await fs.readFile(path.join(modules, 'native.node'), 'utf8')).toBe('different ABI');
  expect((await json(path.join(state, 'transition.json'))).phase).toBe('committed');
});

it('resumes restoration after a lost rename acknowledgement without adopting other directories', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, false);
  const rename = fs.rename;
  const injected = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (String(from) === output) throw Error('simulated crash after displacement');
  });
  await expect(recoverSdkTransition(root)).rejects.toThrow('simulated crash');
  injected.mockRestore();
  expect(await sdkTransitionStatus(root)).toMatchObject({ phase: 'restoring' });
  await recoverSdkTransition(root);
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('old executable bytes');
  expect(await sdkTransitionStatus(root)).toMatchObject({ phase: 'restored' });
});

it('preserves an edit arriving during displacement instead of deleting it as recovered output', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, false);
  const rename = fs.rename;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (String(from) === output) await fs.writeFile(path.join(String(to), 'index.js'), 'concurrent displacement edit');
  });
  await expect(recoverSdkTransition(root)).rejects.toThrow('changed during displacement');
  const receipt = await json(path.join(state, 'transition.json'));
  expect(await fs.readFile(path.join(receipt.restoration[0].directory, 'displaced/index.js'), 'utf8')).toBe('concurrent displacement edit');
  expect(await fs.readFile(path.join(modules, 'native.node'), 'utf8')).toBe('different ABI');
});

it('does not publish a partial before-image or permit a build after failed copying', async () => {
  vi.spyOn(fs, 'cp').mockRejectedValueOnce(Error('disk unavailable'));
  await expect(prepare()).rejects.toThrow('disk unavailable');
  expect(await sdkTransitionStatus(root)).toBeNull();
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('old executable bytes');
});

const largeTree = async (directory = modules) => {
  const nested = path.join(directory, '.pnpm/example');
  await fs.mkdir(nested, { recursive: true });
  for (let index = 0; index < 32; index++)
    await fs.writeFile(path.join(nested, String(index)), Buffer.alloc(64, index));
  await fs.chmod(path.join(nested, '0'), 0o555);
  await fs.chmod(nested, 0o750);
  await fs.symlink('../missing', path.join(nested, 'link'));
  await fs.symlink('.', path.join(nested, 'loop'));
  return nested;
};

it('reports bounded, path-free copy work and restores a large tree from the original proof format', async () => {
  const nested = await largeTree();
  const timestamp = new Date('2023-01-01T12:34:56.789Z');
  await fs.utimes(path.join(nested, '0'), timestamp, timestamp);
  await fs.utimes(nested, timestamp, timestamp);
  const events: { phase: string; at: number; copiedBytes?: number; copiedFiles?: number; copiedLinks?: number }[] = [];
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const copyFile = fs.copyFile;
  const copying = vi.spyOn(fs, 'copyFile').mockImplementation(async (...args) => {
    await copyFile(...args);
    now += 300;
  });
  const selection = await prepareSdkTransition({ root, source, paths: [modules], guards: [],
    progress: event => events.push({ ...event, at: now }) });
  copying.mockRestore();
  clock.mockRestore();
  const updates = events.filter(event => event.phase === 'retain' && event.copiedFiles !== undefined);
  expect(updates.length).toBeGreaterThan(0);
  for (const [index, event] of updates.entries()) {
    expect(event.at - (updates[index - 1]?.at ?? 0)).toBeGreaterThanOrEqual(2000);
    expect(event.copiedFiles).toBeGreaterThanOrEqual(updates[index - 1]?.copiedFiles ?? 0);
    expect(event.copiedBytes).toBeGreaterThanOrEqual(updates[index - 1]?.copiedBytes ?? 0);
  }
  expect(events.find(event => event.phase === 'verify')).toMatchObject({
    copiedFiles: 33, copiedLinks: 3, copiedBytes: 32 * 64 + Buffer.byteLength('old native bytes'),
  });
  expect(JSON.stringify(events)).not.toMatch(/node_modules|example|\.pnpm|native\.node|[/\\]/);
  expect(JSON.stringify(await json(path.join(selection.journal.snapshot, 'proof.json')))).not.toContain('copiedFiles');
  const target = path.join(selection.journal.snapshot, '0/.pnpm/example');
  expect((await fs.stat(target)).mode & 0o777).toBe(0o750);
  expect(Math.round((await fs.stat(target)).mtimeMs)).toBe(timestamp.getTime());
  expect(Math.round((await fs.stat(path.join(target, '0'))).mtimeMs)).toBe(timestamp.getTime());
  expect(await fs.readlink(path.join(target, 'loop'))).toBe('.');
  await beginSdkTransition(selection);
  await fs.unlink(path.join(nested, '0'));
  await fs.writeFile(path.join(nested, '1'), 'changed');
  await finishSdkTransition(selection, false);
  await recoverSdkTransition(root);
  expect(await fs.readFile(path.join(nested, '1'))).toEqual(Buffer.alloc(64, 1));
  expect((await fs.stat(path.join(nested, '0'))).mode & 0o777).toBe(0o555);
  expect(await fs.readlink(path.join(nested, 'link'))).toBe('../missing');
  expect((await sdkTransitionStatus(root))?.phase).toBe('restored');
});

it('bounds simultaneous copies across trees and drains all writes before abort cleanup', async () => {
  const paths = Array.from({ length: 5 }, (_, i) => path.join(source, 'tree-' + i));
  for (const tree of paths) await largeTree(tree);
  const controller = new AbortController(), reason = Error('cancel retention');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let active = 0, peak = 0, started = 0, finished = 0, settled = false;
  const copyFile = fs.copyFile;
  vi.spyOn(fs, 'copyFile').mockImplementation(async (...args) => {
    started++;
    peak = Math.max(peak, ++active);
    try { await held; await copyFile(...args); finished++; } finally { active--; }
  });
  const attempt = prepareSdkTransition({ root, source, paths, guards: [], signal: controller.signal })
    .finally(() => { settled = true; });
  const rejected = expect(attempt).rejects.toBe(reason);
  try {
    await vi.waitFor(() => expect(active).toBeGreaterThan(4));
    controller.abort(reason);
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
  } finally {
    release();
    await rejected;
  }
  expect(peak).toBeLessThanOrEqual(16);
  expect(active).toBe(0);
  expect(finished).toBe(started);
  expect(await fs.readdir(path.join(cache, 'sdk-transitions'))).toEqual([]);
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  expect(await sdkTransitionStatus(root)).toBeNull();
});

it.each(['copy error', 'corruption', 'changed source'] as const)('refuses large retain on %s', async fault => {
  const nested = await largeTree();
  const copyFile = fs.copyFile;
  vi.spyOn(fs, 'copyFile').mockImplementation(async (from, to, flags) => {
    await copyFile(from, to, flags);
    if (String(from) !== path.join(nested, '1')) return;
    if (fault === 'copy error') throw Error('copy interrupted');
    await fs.writeFile(fault === 'corruption' ? to : from, 'other');
  });
  await expect(prepare()).rejects.toThrow(
    fault === 'copy error' ? /copy interrupted/ : fault === 'corruption' ? /verification failed/ : /changed while retaining/);
  expect(await fs.readdir(path.join(cache, 'sdk-transitions'))).toEqual([]);
  expect(await sdkTransitionStatus(root)).toBeNull();
  if (fault === 'changed source') expect(await fs.readFile(path.join(nested, '1'), 'utf8')).toBe('other');
});

it('refuses a substituted destination without following the link or changing its target', async () => {
  const nested = await largeTree();
  const protectedFile = path.join(temporary, 'untouched');
  await fs.writeFile(protectedFile, 'preserve', { mode: 0o600 });
  const copyFile = fs.copyFile;
  vi.spyOn(fs, 'copyFile').mockImplementation(async (from, to, flags) => {
    if (String(from) === path.join(nested, '1')) await fs.symlink(protectedFile, String(to));
    await copyFile(from, to, flags);
  });
  await expect(prepare()).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await fs.readFile(protectedFile, 'utf8')).toBe('preserve');
  expect((await fs.stat(protectedFile)).mode & 0o777).toBe(0o600);
  expect(await fs.readdir(path.join(cache, 'sdk-transitions'))).toEqual([]);
  expect(await sdkTransitionStatus(root)).toBeNull();
});

it('counts discarded copy work independently when a large retained tree is damaged', async () => {
  await largeTree();
  const options = { root, source, paths: [modules], guards: [] };
  const first = await prepareSdkTransition(options);
  await beginSdkTransition(first);
  await finishSdkTransition(first, true);
  const damaged = path.join(first.journal.snapshot, '0/.pnpm/example/1');
  await fs.writeFile(damaged, Buffer.alloc(64, 99));
  const progress = vi.fn();
  const second = await prepareSdkTransition({ ...options, progress });
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'verify',
    copiedFiles: 66, copiedLinks: 6, copiedBytes: 2 * first.proof.entries[0]!.before.bytes }));
  expect(await fs.readFile(path.join(second.journal.snapshot, '0/.pnpm/example/1'))).toEqual(Buffer.alloc(64, 1));
  expect(await fs.readFile(damaged)).toEqual(Buffer.alloc(64, 99));
});

it('retains the existing depth-first digest for small, empty and streamed files', async () => {
  const large = Buffer.alloc(300 * 1024, 0x5a);
  await fs.chmod(output, 0o700);
  await fs.mkdir(path.join(output, 'a'), { mode: 0o700 });
  await fs.writeFile(path.join(output, 'a/x'), '', { mode: 0o600 });
  await fs.writeFile(path.join(output, 'a-x'), large, { mode: 0o600 });
  await fs.chmod(path.join(output, 'index.js'), 0o600);
  const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  const rows = [
    ['', 'directory', 0o700], ['a', 'directory', 0o700],
    [path.join('a', 'x'), 'file', 0o600, 0, digest('')],
    ['a-x', 'file', 0o600, large.length, digest(large)],
    ['index.js', 'file', 0o600, 20, digest('old executable bytes')],
    ['tool', 'file', 0o755, 17, digest('#!/bin/sh\nexit 0\n')],
  ];
  const transition = await prepare();
  expect(transition.proof.entries[0]?.before.digest).toBe(digest(JSON.stringify(rows)));
});

it('keeps the SDK tree digest byte-compatible across chunk boundaries, modes and verbatim links', async () => {
  const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  const large = Buffer.alloc(1024 * 1024 + 17, 0x5a);
  large.fill(0x89, 1024 * 1024);
  const exact = large.subarray(0, 1024 * 1024);
  const native = 'old native bytes';
  await fs.chmod(modules, 0o700);
  await fs.chmod(path.join(modules, '.bin'), 0o700);
  await fs.mkdir(path.join(modules, '.pnpm'), { mode: 0o700 });
  await fs.chmod(path.join(modules, 'native.node'), 0o600);
  await fs.writeFile(path.join(modules, '.bin/empty'), '', { mode: 0o600 });
  await fs.writeFile(path.join(modules, '.bin-extra'), exact, { mode: 0o600 });
  await fs.writeFile(path.join(modules, 'large.node'), large, { mode: 0o600 });
  await fs.chmod(path.join(modules, 'large.node'), 0o755);
  await fs.symlink('./native.node', path.join(modules, 'alias'));
  const rows = [
    ['', 'directory', 0o700], ['.bin', 'directory', 0o700],
    [path.join('.bin', 'empty'), 'file', 0o600, 0, digest('')],
    [path.join('.bin', 'tool'), 'link', '../../../../source/dist/tool'],
    ['.bin-extra', 'file', 0o600, exact.length, digest(exact)],
    ['.pnpm', 'directory', 0o700],
    ['alias', 'link', './native.node'],
    ['large.node', 'file', 0o755, large.length, digest(large)],
    ['native.node', 'file', 0o600, native.length, digest(native)],
  ];
  const expected = { digest: digest(JSON.stringify(rows)), bytes: large.length + exact.length + native.length, absent: false };
  const transition = await prepare();
  expect(transition.proof.entries[1]?.before).toEqual(expected);
  await beginSdkTransition(transition);
  await finishSdkTransition(transition, true);
  const verify = () => verifySdkInstallation(root, transition.journal.id);
  await verify();
  large[large.length - 1] = 0x8a;
  await fs.writeFile(path.join(modules, 'large.node'), large);
  await expect(verify()).rejects.toThrow('installed SDK tree');
});

it.each(['retarget', 'replace'])('rejects SDK module link drift even for equivalent contents (%s)', async change => {
  const alias = path.join(modules, 'alias');
  await fs.mkdir(path.join(modules, '.pnpm'));
  await fs.symlink('./native.node', alias);
  const transition = await prepare();
  await fs.unlink(alias);
  if (change === 'retarget') await fs.symlink('native.node', alias);
  else await fs.copyFile(path.join(modules, 'native.node'), alias);
  await expect(beginSdkTransition(transition)).rejects.toThrow('files changed');
  expect(await fs.readFile(alias, 'utf8')).toBe('old native bytes');
  expect((await sdkTransitionStatus(root))?.phase).toBe('prepared');
});

it('rejects substitution of the measured root between inventory and worker admission', async () => {
  await fs.mkdir(path.join(modules, '.pnpm'));
  const original = modules + '-original';
  const opendir = fs.opendir;
  vi.spyOn(fs, 'opendir').mockImplementation(async (file, options) => {
    if (file === modules) {
      await fs.rename(modules, original);
      await fs.symlink(original, modules);
    }
    return opendir(file, options);
  });
  await expect(prepare()).rejects.toThrow('SDK directory changed before measurement');
  expect(await sdkTransitionStatus(root)).toBeNull();
  expect(await fs.readlink(modules)).toBe(original);
  expect(await fs.readFile(path.join(original, 'native.node'), 'utf8')).toBe('old native bytes');
});

it('cancels an admitted node_modules scan without retaining files, listeners or an installation receipt', async () => {
  await fs.mkdir(path.join(modules, '.pnpm'));
  const controller = new AbortController(), { signal } = controller;
  const reason = Error('SDK measurement cancelled');
  const listen = signal.addEventListener.bind(signal);
  // Cancel after the scan subscribes, without a timing race against the file system.
  vi.spyOn(signal, 'addEventListener').mockImplementationOnce((...args) => {
    listen(...args);
    queueMicrotask(() => controller.abort(reason));
  });
  const cp = vi.spyOn(fs, 'cp');
  const scan = () => prepareSdkTransition({ root, source, paths: [modules], guards: [], signal });
  await expect(scan()).rejects.toBe(reason);
  await expect(scan()).rejects.toBe(reason);
  expect(cp).not.toHaveBeenCalled();
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  expect(await sdkTransitionStatus(root)).toBeNull();
  expect(await present(path.join(cache, 'sdk-transitions'))).toBe(false);
});

it('bounds simultaneous SDK tree measurements and releases each subscription before returning', async () => {
  const trees = Array.from({ length: 9 }, (_, i) => path.join(source, 'pkg-' + i, 'node_modules'));
  await Promise.all(trees.map(tree => fs.mkdir(path.join(tree, '.pnpm'), { recursive: true })));
  const { signal } = new AbortController();
  const listen = signal.addEventListener.bind(signal);
  let peak = 0;
  vi.spyOn(signal, 'addEventListener').mockImplementation((...args) => {
    listen(...args);
    peak = Math.max(peak, getEventListeners(signal, 'abort').length);
  });
  // Guard verification allows more concurrent paths than the tree worker limit.
  await prepareSdkTransition({ root, source, paths: [output], guards: trees, signal });
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
});

it('bounds parallel file readers and closes every descriptor before completing', async () => {
  const files = Array.from({ length: 48 }, (_, index) => path.join(source, `part-${index}`));
  for (const [index, file] of files.entries()) await fs.writeFile(file, Buffer.alloc(2048, index));
  const open = fs.open;
  let active = 0, peak = 0;
  vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    active++; peak = Math.max(peak, active);
    const close = handle.close.bind(handle);
    handle.close = async () => { try { await close(); } finally { active--; } };
    return handle;
  });
  await prepareSdkTransition({ root, source, paths: [output], guards: files });
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(16);
  expect(active).toBe(0);
});

it.each(['inventory', 'prepare', 'verify'])('reads independent SDK paths concurrently during %s and retains their order', async phase => {
  const files = Array.from({ length: 32 }, (_, index) => path.join(source, `input-${index}.ts`));
  await Promise.all(files.map((file, index) => fs.writeFile(file, String(index))));
  const repeated = [...files, files[0]!];
  const inventory = phase === 'inventory';
  const retain = () => prepareSdkTransition({ root, source, paths: inventory ? repeated : [output], guards: inventory ? [] : repeated });
  if (phase === 'verify') await retain();

  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const opened = new Set<string>();
  const open = fs.open;
  vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
    if (files.includes(String(args[0]))) {
      opened.add(String(args[0]));
      await barrier;
    }
    return open(...args);
  });
  const operation = phase === 'verify' ? sdkTransitionStatus(root, true) : retain();
  try {
    await vi.waitFor(() => expect(opened.size).toBeGreaterThan(1));
    expect(opened.size).toBeLessThanOrEqual(inventory ? 4 : 16);
  } finally {
    release();
    await operation;
  }
  const journal = await json(path.join(state, 'transition.json'));
  const proof = await json(path.join(journal.snapshot, 'proof.json'));
  const entries = inventory ? proof.entries : proof.guards;
  expect(entries.map((item: { path: string }) => item.path)).toEqual(files);
  expect(opened.size).toBe(files.length);
});

it('drains concurrent copies before removing a failed staging directory', async () => {
  const cp = fs.cp;
  let started!: () => void;
  const copying = new Promise<void>(resolve => { started = resolve; });
  let active = 0, completed = false;
  vi.spyOn(fs, 'cp').mockImplementation(async (from, to, options) => {
    if (String(from) === output) { await copying; throw Error('synthetic copy failure'); }
    if (String(from) !== modules) return cp(from, to, options);
    active++; started();
    try { await cp(from, to, options); completed = true; } finally { active--; }
  });
  await expect(prepare()).rejects.toThrow('synthetic copy failure');
  expect(completed).toBe(true);
  expect(active).toBe(0);
  expect(await fs.readdir(path.join(cache, 'sdk-transitions'))).toEqual([]);
  expect(await sdkTransitionStatus(root)).toBeNull();
});

it('rejects a changing source during retention and leaves the foreign contents intact', async () => {
  const cp = fs.cp;
  vi.spyOn(fs, 'cp').mockImplementation(async (from, to, options) => {
    await cp(from, to, options);
    if (String(from) === output) await fs.writeFile(path.join(output, 'index.js'), 'concurrent edit');
  });
  await expect(prepare()).rejects.toThrow('changed while retaining');
  expect(await sdkTransitionStatus(root)).toBeNull();
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('concurrent edit');
});

it('refuses a change after retention before admitting the build', async () => {
  const transition = await prepare();
  await fs.writeFile(path.join(output, 'index.js'), 'foreign edit after snapshot');
  await expect(beginSdkTransition(transition)).rejects.toThrow('changed after retaining');
  expect(await sdkTransitionStatus(root)).toMatchObject({ phase: 'prepared' });
});

it.each(['shared-source', 'unknown-binding'])('requires stopped or proven independent consumers before public recovery: %s', async binding => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, false);
  const other = path.join(temporary, 'other'); await fs.mkdir(other);
  rpc.projects.mockResolvedValue([{ name: 'consumer', path: root }, { name: 'other', path: binding === 'shared-source' ? source : other }]);
  rpc.stacks.mockImplementation(async ({ project }: { project: string }) => [{ name: 'dev', type: 'local',
    apps: [{ name: 'app', status: project === 'consumer' ? 'stopped' : 'online' }] }]);
  rpc.status.mockResolvedValue({ execution: { ownerCapabilities: { applicationRuntimeResolution: 2 },
    connection: { status: 'connected' }, ownerRuntime: { node: process.version, abi: process.versions.modules, platform: process.platform, arch: process.arch } } });
  await expect(sdkCommand(['recover', '--project-dir', root, '--stack', 'dev']))
    .rejects.toThrow(binding === 'shared-source' ? 'before changing shared SDK outputs' : 'Cannot prove SDK isolation');
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('partially rebuilt');
  expect(await sdkTransitionStatus(root)).toMatchObject({ phase: 'recoverable' });
});

it('does not certify a second consumer while the shared source has an unfinished selection', async () => {
  const transition = await prepare(); await beginSdkTransition(transition);
  const sourceState = path.join(source, '.omnitron/dev-sdk'); await fs.mkdir(sourceState, { recursive: true });
  await fs.writeFile(path.join(sourceState, 'pending-selection'), JSON.stringify({ root, id: transition.journal.id }));
  const other = path.join(temporary, 'other'), otherState = path.join(other, '.omnitron/dev-sdk');
  await fs.mkdir(otherState, { recursive: true });
  await fs.writeFile(path.join(otherState, 'active.json'), JSON.stringify({ schema: 1, root: other, source, links: {} }));
  await expect(inspectSdk(other)).rejects.toThrow('Shared SDK source has an unfinished selection');
});

it('checks the configured owner socket for an unscoped SDK mutation', async () => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, false);
  const socket = path.join(temporary, 'isolated-owner.sock'); await fs.writeFile(socket, '');
  vi.stubEnv('OMNITRON_SOCKET', socket);
  rpc.projects.mockResolvedValue([{ name: 'example', path: root }]);
  rpc.stacks.mockResolvedValue([{ name: 'serving', type: 'local', apps: [{ status: 'online' }] }]);
  await expect(sdkCommand(['recover', '--project-dir', root])).rejects.toThrow('Stop example/serving');
  expect((await sdkTransitionStatus(root))?.phase).toBe('recoverable');
});

it('rejects an overlapping cache and paths outside the admitted workspaces', async () => {
  vi.stubEnv('OMNITRON_DEV_CACHE', root);
  await expect(prepare()).rejects.toThrow('separate from both workspaces');
  vi.stubEnv('OMNITRON_DEV_CACHE', cache);
  await expect(prepareSdkTransition({ root, source, paths: [cache], guards: [] })).rejects.toThrow('escapes its workspace');
  expect(await sdkTransitionStatus(root)).toBeNull();
});

it('uses the canonical XDG development cache without an OMNITRON_DEV_CACHE prerequisite', async () => {
  vi.stubEnv('OMNITRON_DEV_CACHE', undefined); vi.stubEnv('XDG_CACHE_HOME', path.join(temporary, 'xdg'));
  const transition = await prepare();
  expect(transition.journal.cache).toBe(path.join(temporary, 'xdg/omnitron/development'));
  expect((await fs.stat(transition.journal.snapshot)).mode & 0o777).toBe(0o700);
});

it('refuses a symbolic cache prefix before creating anything through it', async () => {
  const outside = path.join(temporary, 'outside'); await fs.mkdir(outside);
  const alias = path.join(temporary, 'alias'); await fs.symlink(outside, alias);
  vi.stubEnv('OMNITRON_DEV_CACHE', path.join(alias, 'new-cache'));
  await expect(prepare()).rejects.toThrow('prefix is not physical');
  expect(await present(path.join(outside, 'new-cache'))).toBe(false);
});

it.each(['journal', 'cache', 'snapshot'])('refuses an unprotected %s without restoring dependencies', async target => {
  const transition = await prepare(); await beginSdkTransition(transition); await mutate(); await finishSdkTransition(transition, true);
  const file = target === 'journal' ? path.join(state, 'transition.json') : target === 'cache' ? path.dirname(transition.journal.snapshot) : transition.journal.snapshot;
  await fs.chmod(file, target === 'journal' ? 0o644 : 0o755);
  await expect(recoverSdkTransition(root)).rejects.toThrow('owned, protected path');
  expect(await fs.readFile(path.join(output, 'index.js'), 'utf8')).toBe('partially rebuilt');
});

it('rejects a symlinked destination parent instead of following it during recovery', async () => {
  const nested = path.join(source, 'package'); await fs.mkdir(nested);
  const destination = path.join(nested, 'dist'); await fs.mkdir(destination); await fs.writeFile(path.join(destination, 'code'), 'old');
  const transition = await prepareSdkTransition({ root, source, paths: [destination], guards: [] });
  await beginSdkTransition(transition); await fs.writeFile(path.join(destination, 'code'), 'new'); await finishSdkTransition(transition, true);
  await fs.rename(nested, nested + '-moved'); await fs.symlink(nested + '-moved', nested);
  await expect(recoverSdkTransition(root)).rejects.toThrow('physical directory');
  expect(await fs.readFile(path.join(nested, 'dist/code'), 'utf8')).toBe('new');
});
