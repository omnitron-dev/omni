import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { consumerCommit, sameConsumerFormat } from '../../bin/sdk-git.js';
import { readLocalGit } from '../release/workspace-source.js';
import { resolveAppPath } from '../config/app-path.js';
import type { ReviewedRuntimeUpdateStack, RuntimeRegistrySdk, RuntimeUpdatePlan } from '../shared/dto/runtime-update.js';
import { readRestartConfiguration } from './runtime-restart.js';

function refuse(reason: string): never {
  throw Error('Checkout-only SDK review refused: ' + reason +
    '. Use a fresh keep-infrastructure stop and preserve start.');
}

const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const blobId = (object: string) => object.slice('100644 blob '.length);
const relative = (value: string) => value && !/[\\:\0\r\n\uFFFD]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git' && part !== 'node_modules');

// Only the previously approved private configuration can opt in. Never infer
// ownership from an app name, an absent watcher or today's checkout contents.
async function declaredAssets(plan: RuntimeUpdatePlan, prior: ReviewedRuntimeUpdateStack, root: string) {
  if (plan.configuration?.basis !== 'retained-next-start') refuse('missing retained launch');
  const config = await readRestartConfiguration(plan.instance, plan.configuration.sha256)
    .catch(() => refuse('unverified retained launch'));
  const stacks = config.stacks.filter(s => s.project === prior.project && s.stack === prior.stack);
  const source = stacks[0];
  if (config.ownerId !== plan.before.ownerId || !source || stacks.length !== 1 || source.selection ||
      source.path !== root || source.path !== prior.path || source.definition.type !== 'local' ||
      source.review.digest !== prior.startReview || source.review.selection?.workingTree !== true ||
      source.entries.length !== prior.apps.length || source.launches.length !== prior.apps.length)
    refuse('retained configuration differs from the accepted launch');

  const entries = source.entries.filter(entry => entry.staticCheckoutFiles !== undefined);
  if (entries.length !== 1) refuse('one accepted application must explicitly declare staticCheckoutFiles');
  const entry = entries[0]!;
  const member = prior.apps.find(app => app.name === entry.name);
  const active = source.launches.find(app => app.name === member?.handleKey);
  const files = entry.staticCheckoutFiles;
  const cwd = resolveAppPath(root, entry);
  if (!active || entry.watch !== false || active.watch !== false || !entry.script || entry.bootstrap ||
      active.script !== entry.script || active.bootstrap ||
      entry.releaseFrom || active.cwd !== cwd || !relative(path.relative(root, cwd)) ||
      !Array.isArray(files) || !files.length || !isDeepStrictEqual(files, active.staticCheckoutFiles) ||
      plan.watches.some(w => w.name === active.name))
    refuse('expected a dedicated classic application with watch: false and an approved static file list');

  const scripts = source.entries.map(app => path.relative(root, resolveAppPath(root, app, app.bootstrap ?? app.script)));
  // The public watch inventory reports only each primary directory.
  const roots = plan.watches.filter(w => prior.apps.some(app => app.handleKey === w.name)).map(w => path.resolve(w.directory));
  for (const launch of source.launches) {
    if (launch.watch && typeof launch.watch === 'object')
      for (const extra of launch.watch.include ?? []) roots.push(resolveAppPath(root, launch, extra));
  }
  for (const directory of roots) {
    if (!relative(path.relative(root, directory)) || await fs.realpath(directory).catch(() => null) !== directory)
      refuse('unverifiable watch boundary');
  }
  const allowed = new Set<string>();
  for (const file of files) {
    if (typeof file !== 'string' || !relative(file) || /[*?[\]{}]/.test(file) || !/\.(?:css|png|jpg|jpeg|webp|gif|ico|woff2?)$/.test(file))
      refuse('only exact, non-script static asset paths are supported');
    const absolute = path.resolve(cwd, file);
    if (scripts.includes(path.relative(root, absolute)) ||
        roots.some(directory => absolute === directory || absolute.startsWith(directory + path.sep)))
      refuse('a static asset overlaps a launch or watch input');
    allowed.add(path.relative(root, absolute));
  }
  if (allowed.size !== files.length) refuse('ambiguous static asset list');
  return { app: active.name, allowed, scripts, manifest: path.relative(root, path.join(cwd, 'package.json')) };
}

async function tree(root: string, anchor: RuntimeRegistrySdk) {
  const read = (args: string[]) => readLocalGit(root, args).catch(() => refuse('Git object unavailable'));
  const commit = await consumerCommit(anchor.revision, read).catch(() => refuse('Git commit or object format differs from its SDK anchor'));
  if (commit.tree !== anchor.tree) refuse('Git tree differs from its SDK anchor');
  const list = await read(['ls-tree', '--full-tree', '-rz', anchor.tree]);
  const files = new Map<string, string>();
  if (!list.endsWith('\0')) refuse('incomplete Git tree');
  for (const row of list.slice(0, -1).split('\0')) {
    const [object, file, extra] = row.split('\t');
    if (!object || !/^100(?:644|755) blob /.test(object) || !sameConsumerFormat(anchor.tree, blobId(object)) ||
        !file || !relative(file) || extra !== undefined || files.has(file))
      refuse('Git tree contains a link, submodule or ambiguous path');
    files.set(file, object);
  }
  return { files, manifest: digest(list), format: commit.format };
}

// Status and index stat caching alone are insufficient (skip-worktree,
// assume-unchanged, clean/smudge filters). Check actual tracked bytes and
// modes once, without materializing a second checkout or following links.
async function verifyFile(file: string, object: string, format: 'sha1' | 'sha256', buffer: Buffer) {
  if (await fs.realpath(file) !== file) refuse('indirect checkout path');
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o111n) !== (object.startsWith('100755 ') ? 0o111n : 0n))
      refuse('checkout mode or link changed');
    const hash = createHash(format).update('blob ' + stat.size + '\0');
    for (;;) {
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    const end = await fs.lstat(file, { bigint: true });
    if (hash.digest('hex') !== blobId(object) || end.dev !== stat.dev || end.ino !== stat.ino || end.ctimeNs !== stat.ctimeNs)
      refuse('checkout differs from committed files');
  } finally { await fd.close(); }
}

/** The caller independently measures the SDK, lock and workspace manifests
 * and brackets this read with the live owner and preserve-start checks. */
export async function staticCheckoutProof(plan: RuntimeUpdatePlan, prior: ReviewedRuntimeUpdateStack, next: RuntimeRegistrySdk) {
  const base = prior.registrySdk!;
  const root = base.root;
  const { app, allowed, scripts, manifest } = await declaredAssets(plan, prior, root);
  if (await readLocalGit(root, ['rev-parse', '--show-toplevel']).catch(() => null) !== root)
    refuse('the registered workspace must be the repository root');
  const before = await tree(root, base), after = await tree(root, next);
  if (before.format !== after.format) refuse('Git object format changed');
  if (!scripts.every(name => before.files.has(name)) ||
      !['ts', 'js', 'mjs'].some(ext => before.files.has('omnitron.config.' + ext)))
    refuse('the accepted application scripts and configuration must be tracked');
  if (before.files.size !== after.files.size || !['package.json', 'pnpm-lock.yaml', manifest, ...allowed]
    .every(name => before.files.get(name)?.startsWith('100644 ') && after.files.get(name)?.startsWith('100644 ')))
    refuse('missing or changed file set or manifest');
  let changes = 0;
  for (const [name, object] of after.files) {
    if (before.files.get(name) === object) continue;
    if (!allowed.has(name)) refuse('a file outside the accepted static boundary changed');
    changes++;
  }
  if (!changes) refuse('no reviewed static asset changed');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (const [name, object] of after.files)
    await verifyFile(path.join(root, name), object, after.format, buffer).catch(() => refuse('physical checkout differs from its Git manifest'));
  return { app, changes, revision: base.revision, tree: base.tree, before: before.manifest, after: after.manifest };
}
