import { isDeepStrictEqual } from 'node:util';
import type { loadReceiver } from './fleet-receiver-inputs.js';

type Inventory = Awaited<ReturnType<typeof loadReceiver>>['descriptor'];
type Operation = 'review' | 'install' | 'inspect';
// Fixed labels only. Never forward command output, paths or exception text to Fleet.
export type ReceiverStep = 'host platform' | 'administrator directory' | 'previous directories'
  | 'previous release' | 'maintenance directory or staging slot' | 'release slot' | 'available space'
  | 'staging' | 'verifier transfer' | 'archive transfer' | 'archive extraction' | 'source tree'
  | 'source runtime' | 'passive install' | 'installed directories' | 'installed tree' | 'installed runtime';
interface IO {
  step?(name: ReceiverStep): void;
  run(args: string[]): Promise<{ stdout: string; stderr: string; code: number }>;
  begin(): void;
  authorizeExtension?(): void;
  upload(file: 'archive' | 'binary', path: string): Promise<void>;
}
const home = '/root/.omnitron-maintenance';
const releases = home + '/runtime/releases';
const hash = /^[a-f0-9]{64}$/;
const inbox = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

interface PreviousReceiver { inboxId: string; descriptor: Inventory }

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
  const run = async (...argv: string[]) => {
    const result = await io.run(['/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LC_ALL=C', ...argv]);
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
    await physical(dir);
    await stat(binary, '500:regular file');
    await digest(binary, inventory.verifier.sha256);
    await expect(JSON.stringify(inventory.tree) + '\n', binary, dir, inventory.tree.sha256);
    await digest(dir + '/RUNTIME.json', inventory.manifestSha256);
  };
  const cli = async (dir: string, ...args: string[]) => {
    const reply = JSON.parse(await run('OMNITRON_HOME=' + home, dir + '/node',
      dir + '/packages/0/dist/cli/omnitron.js', '--json', ...args));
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
  const vacant = () => {
    io.step?.('release slot');
    return silent('/usr/bin/find', releases, '-maxdepth', '1', '-name', entry.artifact, '-print');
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
    io.step?.('available space');
    const space = await run('/usr/bin/df', '-B1', '--output=avail', '/root');
    const remaining = Number(space.trim().split('\n')[1]);
    if (!Number.isSafeInteger(remaining) || remaining < entry.bytes + 2 * tree.bytes + 1024 ** 3)
      throw Error('Insufficient storage for an independent receiver');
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
  }

  // Inspection must work after loss of the install reply. Never unpack,
  // chmod, select, or invoke the original installer during reconciliation.
  io.step?.('installed directories');
  await privateDirectories(stage, home);
  io.step?.('installed tree');
  await verify(installed);
  io.step?.('installed runtime');
  await protocol(installed);
  await passive(installed);
  if (operation === 'install') await checkPrevious();
}
