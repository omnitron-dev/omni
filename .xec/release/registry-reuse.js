import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

// A receipt covers the SDK pins, not pnpm's mutable store. Never lend a
// writable store to another issuer. Reinstall offline from the private copy.
export const archivePath = (input, pin) => pin === input.native ? 'pnpm.tgz'
  : path.join('archives', Buffer.from(pin.integrity.slice(7), 'base64').toString('hex') + '.tgz');

const sha = data => createHash('sha256').update(data).digest('hex');
const within = (root, name) => name === root || name.startsWith(root + path.sep);
// The pnpm 12 store contains links to discarded staging directories and a
// platform-local clone cache. Neither is an input to an offline installation.
// Force a new policy check instead of inheriting a previous verification hit.
const ephemeral = new Set(['store/v11/projects', 'store/v11/dir-clone-cache',
  'cache/pnpm/lockfile-verified.jsonl'].map(name => path.normalize(name)));
const config = ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'pnpmfile.*', '.pnpmfile.*',
  '.npmrc', '.pnpmrc', '.yarnrc*', '.node-version', '.nvmrc', 'patches/**', '*.patch', '*.tgz',
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', '.pnpm-config.*']
  .map(name => ':(top,glob)**/' + name);

async function regular(file, limit, read) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= limit, 'Invalid registry bundle member');
    return await read(handle);
  } finally { await handle.close(); }
}

async function checkArchives(root, input) {
  const dir = path.join(root, 'archives');
  assert.ok((await lstat(dir)).isDirectory(), 'Expected an archive directory');
  const files = input.archives.map(pin => path.basename(archivePath(input, pin)));
  assert.deepEqual((await readdir(dir)).sort(), files.sort(), 'Unexpected SDK archive inventory');
  for (const pin of [input.native, ...input.archives]) {
    await regular(path.join(root, archivePath(input, pin)), 512 * 1024 ** 2, async file => {
      const hash = createHash('sha512');
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
      assert.equal('sha512-' + hash.digest('base64'), pin.integrity, 'Registry archive differs from its pin');
    });
  }
}

export async function reviewBundleReuse(values, { git, project, platform, output, input, manifest }) {
  const { reuseDirectory: root, reuseSha256: digest, revision } = values;
  if (root === undefined && digest === undefined) return;
  assert.ok(!values.bootstrap && typeof root === 'string' && path.isAbsolute(root) &&
    typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest), 'Use both reuse options for a registry project');
  assert.ok(await realpath(root) === root && !within(project, root) && !within(platform, root) &&
    !within(root, project) && !within(root, platform) &&
    !within(root, output) && !within(output, root), 'Use a separate physical prior bundle');
  const stats = await lstat(root);
  assert.ok(stats.isDirectory() && stats.uid === process.getuid() && !(stats.mode & 0o077),
    'Use a private registry bundle owned by the controller');
  const receipt = async () => {
    const bytes = await regular(path.join(root, 'bundle.json'), 1024 ** 2, file => file.readFile());
    assert.equal(sha(bytes), digest, 'Prior bundle digest differs');
    return JSON.parse(bytes.toString('utf8'));
  };
  const previous = await receipt();
  const from = previous.projectCommit;
  assert.ok(typeof from === 'string' && /^[a-f0-9]{40}$/.test(from) && from !== revision,
    'Expected a distinct prior project commit');
  assert.deepEqual(previous, { ...manifest, projectCommit: from }, 'Prior bundle inputs differ');
  assert.equal(await git('rev-parse', '--verify', from + '^{commit}'), from);
  await git('merge-base', '--is-ancestor', from, revision);
  // Compare trees, including nested workspace manifests, project hooks,
  // patches and registry policy. No hook or project install is executed.
  const compare = async () => {
    assert.equal(await git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only',
      from, revision, '--', ...config), '', 'Dependency inputs changed between revisions');
    assert.ok(!(await git('status', '--porcelain=v1', '--untracked-files=all', '--', ...config)),
      'Dependency inputs changed in checkout');
  };
  await compare();
  await checkArchives(root, input);
  return {
    source: { projectCommit: from, sha256: digest },
    async copy(data, signal) {
      for (const name of ['archives', 'pnpm.tgz', 'cache', 'store']) {
        const source = path.join(root, name);
        if (name !== 'pnpm.tgz') assert.ok((await lstat(source)).isDirectory(), 'Missing registry directory');
        await cp(source, path.join(data, name), {
          recursive: true, mode: constants.COPYFILE_FICLONE, errorOnExist: true, force: false,
          async filter(file) {
            signal?.throwIfAborted();
            if (ephemeral.has(path.relative(root, file))) return false;
            const item = await lstat(file);
            assert.ok(item.isFile() || item.isDirectory(), 'Unexpected link or special file in registry data');
            return true;
          },
        });
      }
    },
    async recheck(data) {
      await receipt();
      await compare();
      await checkArchives(data, input);
    },
  };
}
