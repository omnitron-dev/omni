import { isDeepStrictEqual } from 'node:util';
import { RuntimeCopyRefused, runtimeReserveBytes } from '../shared/runtime-space.js';
import type { loadReceiver } from './fleet-receiver-inputs.js';

type Inventory = Awaited<ReturnType<typeof loadReceiver>>['descriptor'];
type Operation = 'review' | 'install' | 'inspect';
// Fixed labels only. Never forward command output, paths or exception text to Fleet.
export type ReceiverStep = 'host platform' | 'administrator directory' | 'previous directories'
  | 'previous release' | 'maintenance directory or staging slot' | 'release slot' | 'available space'
  | 'staging' | 'verifier transfer' | 'archive transfer' | 'retained archive' | 'archive extraction' | 'source tree'
  | 'source runtime' | 'installation space' | 'passive install' | 'installed directories' | 'installed path'
  | 'installed verifier' | 'installed tree' | 'installed manifest' | 'installed runtime';
interface IO {
  requireCopySpace?: boolean;
  /** Collect extra evidence for an unresolved extension, never for admission. */
  observeVacancy?: boolean;
  step?(name: ReceiverStep): void;
  shortfall?(role: 'Shared' | 'Staging' | 'Release', available: bigint, required: bigint, reserve: bigint): void;
  run(args: string[]): Promise<{ stdout: string; stderr: string; code: number }>;
  begin(): void;
  authorizeExtension?(): void;
  supportsRetention?(): void;
  refusedBeforeCopy?(): void;
  upload(file: 'archive' | 'binary', path: string): Promise<void>;
}
const home = '/root/.omnitron-maintenance';
const releases = home + '/runtime/releases';
const hash = /^[a-f0-9]{64}$/;
const inbox = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

interface PreviousReceiver { inboxId: string; descriptor: Inventory }
export class VacantReceiverSlot extends Error {
  readonly observedAt: string | undefined;
  constructor(observedAt?: string) {
    super('The reviewed receiver slot is currently empty');
    this.observedAt = observedAt;
  }
}

function checkInventory(id: string, d: Inventory) {
  if (!inbox.test(id) || ![d.entry.artifact, d.entry.archive, d.manifestSha256, d.verifier.sha256, d.tree.sha256]
    .every(value => hash.test(value)) || d.entry.arch !== 'x64' || d.entry.platform !== 'linux' ||
    d.activationAuthorized !== false) throw Error('Invalid passive receiver request');
}

// A closed sequence of installed tools. The only executable supplied before
// the independent walk is the separately pinned Xec verifier.
export async function bootstrapReceiver(operation: Operation, id: string, d: Inventory, io: IO, previous?: PreviousReceiver) {
  const { entry, tree, verifier } = d;
  checkInventory(id, d);
  if (!['review', 'install', 'inspect'].includes(operation)) throw Error('Invalid passive receiver request');
  if (previous) {
    checkInventory(previous.inboxId, previous.descriptor);
    if (operation === 'install' && !io.authorizeExtension) throw Error('Missing receiver extension journal');
    if (previous.inboxId === id || previous.descriptor.entry.artifact === entry.artifact ||
        previous.descriptor.entry.commit === entry.commit) throw Error('Expected a distinct receiver and inbox');
  }
  const stage = '/root/.omnitron-receiver-' + id;
  const helper = stage + '/verify-tree', source = stage + '/source', archive = stage + '/runtime.tgz';
  const installed = releases + '/' + entry.artifact;
  const command = (dir: string, ...args: string[]) => ['OMNITRON_HOME=' + home, dir + '/node',
    dir + '/packages/0/dist/cli/omnitron.js', '--json', ...args];
  const run = async (...argv: string[]) => {
    const result = await io.run(['/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LC_ALL=C', ...argv]);
    // Only the pinned install command can attest a refusal before staging.
    // stderr, transport errors and older unstructured replies remain unknown.
    if (operation === 'install' && previous && result.code === 1 && result.stderr === '' &&
        isDeepStrictEqual(argv, command(source, 'backend', 'install', source)) &&
        result.stdout === JSON.stringify(RuntimeCopyRefused.reply(entry.artifact)) + '\n')
      io.refusedBeforeCopy?.();
    if (result.code !== 0 || result.stderr !== '' || Buffer.byteLength(result.stdout) > 65536)
      throw Error('Unconfirmed administrative operation');
    return result.stdout;
  };
  const expect = async (out: string, ...args: string[]) => {
    if (await run(...args) !== out) throw Error('Unexpected confirmation from ' + args[0]);
  };
  const silent = (...args: string[]) => expect('', ...args);
  const stat = (file: string, expected: string) =>
    expect('0:0:' + expected + '\n', '/usr/bin/stat', '-c', '%u:%g:%a:%F', '--', file);
  const physical = (dir: string) => expect(dir + '\n', '/usr/bin/realpath', '-e', '--', dir);
  const privateDirectories = async (...dirs: string[]) => {
    // GNU realpath and stat return one line for each operand, in order. Check
    // the entire reply before executing anything below these directories.
    await expect(dirs.join('\n') + '\n', '/usr/bin/realpath', '-e', '--', ...dirs);
    await expect('0:0:700:directory\n'.repeat(dirs.length), '/usr/bin/stat', '-c', '%u:%g:%a:%F', '--', ...dirs);
  };
  const digest = (file: string, expected: string) =>
    expect(expected + '  ' + file + '\n', '/usr/bin/sha256sum', '--', file);
  const verify = async (dir: string, inventory = d, binary = helper) => {
    if (dir === installed) io.step?.('installed path');
    await physical(dir);
    if (dir === installed) io.step?.('installed verifier');
    await stat(binary, '500:regular file');
    await digest(binary, inventory.verifier.sha256);
    if (dir === installed) io.step?.('installed tree');
    await expect(JSON.stringify(inventory.tree) + '\n', binary, dir, inventory.tree.sha256);
    if (dir === installed) io.step?.('installed manifest');
    await digest(dir + '/RUNTIME.json', inventory.manifestSha256);
  };
  const cli = async (dir: string, ...args: string[]) => {
    const reply = JSON.parse(await run(...command(dir, ...args)));
    if (reply?.ok !== true || !reply.data) throw Error('Missing runtime confirmation');
    return reply.data;
  };
  const protocol = async (dir: string, expected = entry) => {
    const result = await cli(dir, 'runtime', 'verify', dir);
    if (!Number.isSafeInteger(result.packages) || result.packages < 1 || !isDeepStrictEqual(result,
      { protocol: 1, sha256: expected.artifact, platform: expected.platform, arch: expected.arch,
        nodeVersion: expected.nodeVersion, packages: result.packages })) throw Error('Unexpected runtime identity');
  };
  const passive = async (dir: string) => {
    const state = await cli(dir, 'backend', 'installation');
    if (!isDeepStrictEqual(state, { directory: home + '/runtime', selection: null, activation: null }))
      throw Error('Maintenance installation is not passive');
  };
  const checkPrevious = async () => {
    if (!previous) return;
    // Only a previously accepted maintenance installation can be extended.
    // Recheck its original verifier and tree before executing even its read-only CLI.
    const priorStage = '/root/.omnitron-receiver-' + previous.inboxId;
    const prior = releases + '/' + previous.descriptor.entry.artifact;
    io.step?.('previous directories');
    await privateDirectories(priorStage, home, home + '/runtime', releases);
    io.step?.('previous release');
    await verify(prior, previous.descriptor, priorStage + '/verify-tree');
    await protocol(prior, previous.descriptor.entry);
    await passive(prior);
  };
  const slot = async (includeStaging = false) => {
    io.step?.('release slot');
    // Depth-first traversal emits the parent last. Missing or truncated
    // stdout must never be mistaken for an observation of an empty slot.
    const found = await run('/usr/bin/find', releases, '-maxdepth', '1', '-depth',
      '(', '-name', entry.artifact, ...(includeStaging ? ['-o', '-name', '.install-*'] : []),
      '-o', '-path', releases, ')', '-print', ...(includeStaging ? ['-quit'] : []));
    const end = releases + '\n';
    if (!found.endsWith(end)) throw Error('Incomplete release slot observation');
    return found.slice(0, -end.length);
  };
  const vacant = async () => {
    if (await slot() !== '') throw Error('Receiver slot not empty');
  };
  // The archive and unpacked source remain on disk while the installer
  // copies the tree. Check the installer's reserve before any upload, and
  // again before issuing the install. A separate release mount must pass too.
  const capacity = async (originalDevices?: string, retained = false) => {
    const staging = originalDevices === undefined && !retained;
    io.step?.(staging ? 'available space' : 'installation space');
    const paths = previous ? ['/root', releases] : ['/root'];
    const devices = await run('/usr/bin/stat', '-c', '%d', '--', ...paths);
    const ids = devices.split('\n');
    if (ids.pop() !== '' || ids.length !== paths.length || ids.some(device => !/^(0|[1-9]\d{0,19})$/.test(device)) ||
        (originalDevices !== undefined && devices !== originalDevices)) throw Error('Receiver filesystems changed or unavailable');
    const shared = ids.length === 1 || ids[0] === ids[1];
    const reply = await run('/usr/bin/stat', '-f', '-c', '%S:%b:%a', '--', ...paths);
    const rows = reply.split('\n');
    if (rows.pop() !== '' || rows.length !== paths.length) throw Error('Incomplete receiver capacity');
    const readings = rows.map(row => {
      if (!/^[1-9]\d{0,15}:[1-9]\d{0,19}:\d{1,20}$/.test(row)) throw Error('Invalid receiver capacity');
      const [block, count, free] = row.split(':').map(BigInt) as [bigint, bigint, bigint];
      if (free > count) throw Error('Inconsistent receiver capacity');
      return { block, count, free };
    });
    // A shared device is sampled twice. Report only after validating both
    // readings and use the lower available count if concurrent writes occurred.
    const first = readings[0]!;
    const second = readings[1];
    if (shared && second) {
      if (first.block !== second.block || first.count !== second.count) throw Error('Inconsistent receiver volume');
      if (second.free < first.free) first.free = second.free;
      readings.pop();
    }
    for (const [index, { block, count, free }] of readings.entries()) {
      const reserve = BigInt(runtimeReserveBytes(Number(block * count)));
      // Allow a block for every rounded-up entry, the root and manifest.
      // The separately pinned verifier is bounded to one MiB on import.
      const copy = BigInt(tree.bytes) + (BigInt(tree.entries) + 2n) * block;
      const scratch = staging && (shared || index === 0) ? BigInt(entry.bytes) + 1048576n + 3n * block + copy : 0n;
      const permanent = shared || index === 1 ? copy : 0n;
      const required = reserve + permanent + scratch;
      if (free * block < required) {
        io.shortfall?.(shared ? 'Shared' : index === 0 ? 'Staging' : 'Release', free * block, required, reserve);
        throw Error('Insufficient receiver capacity');
      }
    }
    return devices;
  };

  io.step?.('host platform');
  await expect('Linux x86_64\n', '/usr/bin/uname', '-sm');
  io.step?.('administrator directory');
  await privateDirectories('/root');
  await checkPrevious();
  if (operation !== 'inspect') {
    io.step?.('maintenance directory or staging slot');
    await silent('/usr/bin/find', '/root', '-maxdepth', '1', '(',
      ...(previous ? [] : ['-name', home.slice(6), '-o']), '-name', stage.slice(6), ')', '-print');
    if (previous) await vacant();
    const devices = await capacity();
    if (operation === 'review') return;
    io.step?.('staging');
    io.begin();
    await silent('/usr/bin/mkdir', '-m', '0700', '--', stage);
    await privateDirectories(stage);
    io.step?.('verifier transfer');
    await io.upload('binary', helper);
    await stat(helper, '600:regular file');
    await digest(helper, verifier.sha256);
    await silent('/usr/bin/chmod', '0500', '--', helper);
    io.step?.('archive transfer');
    await io.upload('archive', archive);
    await stat(archive, '600:regular file');
    await digest(archive, entry.archive);
    io.step?.('archive extraction');
    await silent('/usr/bin/mkdir', '-m', '0755', '--', source);
    await silent('/usr/bin/tar', '--no-same-owner', '-xzpf', archive, '-C', source);
    io.step?.('source tree');
    await verify(source);
    if (!previous) await silent('/usr/bin/mkdir', '-m', '0700', '--', home);
    await privateDirectories(home);
    io.step?.('source runtime');
    await protocol(source);
    await verify(source);
    await capacity(devices);
    if (previous) {
      // Upload may take minutes. Check the original passive selector and the
      // unused, digest-addressed slot again before the exclusive native install.
      await passive(source);
      await vacant();
      io.authorizeExtension!();
    }
    io.step?.('passive install');
    const result = await cli(source, 'backend', 'install', source);
    if (result.id !== entry.artifact || result.directory !== installed || result.selected !== false)
      throw Error('No matching passive installation receipt');
    if (previous && result.receiverRetentionProtocol === 1) io.supportsRetention?.();
  }

  // Inspection must work after loss of the install reply. Never unpack,
  // chmod, select, or invoke the original installer during reconciliation.
  io.step?.('installed directories');
  await privateDirectories(stage, home);
  if (operation === 'inspect' && previous) {
    const found = await slot();
    if (found === '') {
      // Absence today says nothing about the original command's result.
      // Revalidate the retained source and predecessor without installing.
      const identity = async () => {
        // Bind both scans to the same source and release directories. Do
        // not expose OS identifiers or accept them in place of byte checks.
        const paths = [stage, source, helper, archive, releases];
        const value = await run('/usr/bin/stat', '-c', '%d:%i:%z', '--', ...paths);
        const rows = value.split('\n');
        if (rows.pop() !== '' || rows.length !== paths.length ||
            rows.some(row => !/^\d+:[1-9]\d*:\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{9} [+-]\d{4}$/.test(row)) ||
            new Set(rows.map(row => row.split(':', 2).join(':'))).size !== paths.length)
          throw Error('Incomplete receiver identity');
        return value;
      };
      const checkArchive = () => expect('0:0:600:regular file:' + entry.bytes + '\n',
        '/usr/bin/stat', '-c', '%u:%g:%a:%F:%s', '--', archive);
      const before = io.observeVacancy ? await identity() : undefined;
      if (before) {
        if (await slot(true) !== '') throw Error('Unresolved receiver staging');
        io.step?.('retained archive');
        await checkArchive();
        await digest(archive, entry.archive);
      }
      io.step?.('source tree');
      await verify(source);
      await checkPrevious();
      if (io.requireCopySpace) await capacity(undefined, true);
      if (await slot(io.observeVacancy) !== '') throw Error('Receiver slot not empty');
      if (before) {
        await checkArchive();
        if (await identity() !== before) throw Error('Receiver inspection changed');
      }
      throw new VacantReceiverSlot(before ? new Date().toISOString() : undefined);
    }
    if (found !== installed + '\n') throw Error('Unexpected receiver slot');
  }
  await verify(installed);
  io.step?.('installed runtime');
  await protocol(installed);
  await passive(installed);
  if (operation === 'install') await checkPrevious();
}
