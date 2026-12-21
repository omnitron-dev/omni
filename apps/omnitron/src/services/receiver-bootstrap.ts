import { isDeepStrictEqual } from 'node:util';
import type { loadReceiver } from './fleet-receiver-inputs.js';

type Inventory = Awaited<ReturnType<typeof loadReceiver>>['descriptor'];
type Operation = 'review' | 'install' | 'inspect';
interface IO {
  run(args: string[]): Promise<{ stdout: string; stderr: string; code: number }>;
  begin(): void;
  upload(file: 'archive' | 'binary', path: string): Promise<void>;
}
const home = '/root/.omnitron-maintenance';
const hash = /^[a-f0-9]{64}$/;

// A closed sequence of installed tools. The only executable supplied before
// the independent walk is the separately pinned Xec verifier.
export async function bootstrapReceiver(operation: Operation, id: string, d: Inventory, io: IO) {
  const { entry, tree, verifier, manifestSha256 } = d;
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) ||
      ![entry.artifact, entry.archive, manifestSha256, verifier.sha256, tree.sha256].every(value => hash.test(value)) ||
      entry.arch !== 'x64' || entry.platform !== 'linux' || d.activationAuthorized !== false ||
      !['review', 'install', 'inspect'].includes(operation)) throw Error('Invalid passive receiver request');
  const stage = '/root/.omnitron-receiver-' + id;
  const helper = stage + '/verify-tree', source = stage + '/source', archive = stage + '/runtime.tgz';
  const installed = home + '/runtime/releases/' + entry.artifact;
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
  const privateDirectory = async (dir: string) => {
    await physical(dir);
    await stat(dir, '700:directory');
  };
  const digest = (file: string, expected: string) =>
    expect(expected + '  ' + file + '\n', '/usr/bin/sha256sum', '--', file);
  const verify = async (dir: string) => {
    await physical(dir);
    await stat(helper, '500:regular file');
    await digest(helper, verifier.sha256);
    await expect(JSON.stringify(tree) + '\n', helper, dir, tree.sha256);
    await digest(dir + '/RUNTIME.json', manifestSha256);
  };
  const cli = async (dir: string, ...args: string[]) => {
    const reply = JSON.parse(await run('OMNITRON_HOME=' + home, dir + '/node',
      dir + '/packages/0/dist/cli/omnitron.js', '--json', ...args));
    if (reply?.ok !== true || !reply.data) throw Error('Missing runtime confirmation');
    return reply.data;
  };
  const protocol = async (dir: string) => {
    const result = await cli(dir, 'runtime', 'verify', dir);
    if (!Number.isSafeInteger(result.packages) || result.packages < 1 || !isDeepStrictEqual(result,
      { protocol: 1, sha256: entry.artifact, platform: entry.platform, arch: entry.arch,
        nodeVersion: entry.nodeVersion, packages: result.packages })) throw Error('Unexpected runtime identity');
  };

  await expect('Linux x86_64\n', '/usr/bin/uname', '-sm');
  await privateDirectory('/root');
  if (operation !== 'inspect') {
    for (const file of [home, stage])
      await silent('/usr/bin/find', '/root', '-maxdepth', '1', '-name', file.slice(6), '-print');
    const space = await run('/usr/bin/df', '-B1', '--output=avail', '/root');
    const remaining = Number(space.trim().split('\n')[1]);
    if (!Number.isSafeInteger(remaining) || remaining < entry.bytes + 2 * tree.bytes + 1024 ** 3)
      throw Error('Insufficient storage for an independent receiver');
    if (operation === 'review') return;
    io.begin();
    await silent('/usr/bin/mkdir', '-m', '0700', '--', stage);
    await privateDirectory(stage);
    await io.upload('binary', helper);
    await stat(helper, '600:regular file');
    await digest(helper, verifier.sha256);
    await silent('/usr/bin/chmod', '0500', '--', helper);
    await io.upload('archive', archive);
    await stat(archive, '600:regular file');
    await digest(archive, entry.archive);
    await silent('/usr/bin/mkdir', '-m', '0755', '--', source);
    await silent('/usr/bin/tar', '--no-same-owner', '-xzpf', archive, '-C', source);
    await verify(source);
    await silent('/usr/bin/mkdir', '-m', '0700', '--', home);
    await privateDirectory(home);
    await protocol(source);
    await verify(source);
    const result = await cli(source, 'backend', 'install', source);
    if (result.id !== entry.artifact || result.directory !== installed || result.selected !== false)
      throw Error('No matching passive installation receipt');
  }

  // Inspection must work after loss of the install reply. Never unpack,
  // chmod, select, or invoke the original installer during reconciliation.
  await privateDirectory(stage);
  await privateDirectory(home);
  await verify(installed);
  await protocol(installed);
  const state = await cli(installed, 'backend', 'installation');
  if (state.directory !== home + '/runtime' || state.selection !== null || state.activation !== null)
    throw Error('Maintenance installation is not passive');
}
