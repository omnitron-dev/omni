import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { moduleResolve } from 'import-meta-resolve';
import { digest, encoded, parseStrict } from '../../data/operations/recovery-observations.js';
import { requiresInstalledDependency, type InstalledPackage } from './installed-graph.js';
import { sha256File } from './portable-archive.js';
import { releaseTreeDigest } from './runtime-provenance.js';
import { externalPackage } from './esbuild-lock.js';

const conditions = new Set(['node', 'import', 'module-sync', 'node-addons']);
const reserved = new Set(['.omnitron-closure.json', '.omnitron-esbuild-recovery.json']);
const packageName = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/;
const slot = /^\.omnitron\/[1-9]\d*$/;

async function metadata(root: string) {
  const file = path.join(root, 'package.json');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2_000_000 || await fs.realpath(file) !== file)
    throw Error('Expected a physical frozen manifest');
  const value = parseStrict(await fs.readFile(file)) as InstalledPackage['metadata'];
  if (!value || typeof value.name !== 'string' || !packageName.test(value.name) ||
      typeof value.version !== 'string' || !value.version) throw Error('Missing frozen package identity');
  for (const declarations of [value.dependencies, value.optionalDependencies, value.peerDependencies]) {
    if (declarations !== undefined && (!declarations || typeof declarations !== 'object' || Array.isArray(declarations) ||
        Object.entries(declarations).some(([name, range]) => !packageName.test(name) || typeof range !== 'string' || !range)))
      throw Error('Invalid frozen dependency declaration');
  }
  return value;
}

/** A bootstrap change may alter its bytes, never its path, mode or sibling files.
 * A single package scope must serve every output, including nested migrators. */
async function unchangedFiles(root: string, outputs: readonly string[]) {
  const pending = new Set(outputs);
  if (!outputs.length || outputs.length > 64 || pending.size !== outputs.length ||
      outputs.some(p => typeof p !== 'string' || !/^dist\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.m?js$/.test(p)))
    throw Error('Expected explicit compiled bootstrap outputs');
  const hash = createHash('sha256');
  let count = 0, bytes = 0;
  async function visit(directory: string, prefix: string): Promise<void> {
    for (const name of (await fs.readdir(directory)).sort()) {
      if (++count > 200_000) throw Error('Too many application files');
      const file = path.join(directory, name), key = prefix + name;
      const stat = await fs.lstat(file);
      if (!prefix && name === 'node_modules' && stat.isDirectory()) continue;
      if (name.toLowerCase() === 'node_modules' || (key.startsWith('dist/') && name.toLowerCase() === 'package.json'))
        throw Error('Shadowed application module resolution');
      if (stat.isDirectory()) {
        if (!prefix && reserved.has(name)) throw Error('Reserved directory in frozen application');
        hash.update(encoded([key, 'directory']));
        await visit(file, key + '/');
      } else {
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 268_435_456 || (bytes += stat.size) > 2_147_483_648)
          throw Error('Invalid application file in frozen esbuild payload');
        if (!prefix && reserved.has(name)) continue;
        hash.update(encoded([key, !!(stat.mode & 0o111), pending.delete(key) ? null : await sha256File(file)]));
      }
    }
  }
  await visit(root, '');
  if (pending.size) throw Error('Missing compiled bootstrap output');
  return hash.digest('hex');
}

/** Reconstruct materializeGraph's explicit edges without hoisting or host lookup.
 * The portable digest covers package bytes, including transitives. Also bind the
 * actual symlink text since the general portable digest follows link targets. */
async function dependencyTree(payload: string, application: InstalledPackage['metadata']) {
  const modules = path.join(payload, 'node_modules');
  const links = new Map<string, string>();
  const exists = await fs.lstat(modules).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  });
  const tree = exists ? await releaseTreeDigest(modules, true, false, [], async (file, target) => {
    const key = path.relative(modules, file), link = await fs.readlink(file);
    if (path.relative(path.dirname(file), target) !== link || !slot.test(path.relative(modules, target)))
      throw Error('Non-canonical frozen dependency link');
    links.set(key, link);
    return undefined;
  }) : null;
  const graph = new Map([['', application]]);
  const limit = 4096;
  const direct = new Map<string, string>();
  let verified = 0;
  for (const [location, manifest] of graph) {
    const at = location ? path.join(modules, location, 'node_modules') : modules;
    const names = new Set(Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }));
    async function scan(dir: string, prefix: string): Promise<void> {
      if (!exists) return;
      const items = await fs.readdir(dir, { withFileTypes: true }).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || prefix) throw error;
        return [];
      });
      for (const item of items) {
        if (item.isDirectory() && !prefix && item.name.startsWith('@')) {
          await scan(path.join(dir, item.name), item.name + '/');
          continue;
        }
        if (!location && !prefix && item.isDirectory() && item.name === '.omnitron') continue;
        const name = prefix + item.name, link = path.join(dir, item.name);
        const binding = links.get(path.relative(modules, link));
        if (!item.isSymbolicLink() || !names.delete(name) || !binding)
          throw Error('Unverified frozen dependency binding: ' + name);
        const dest = path.relative(modules, path.resolve(dir, binding));
        verified++;
        if (!graph.has(dest)) {
          if (graph.size >= limit) throw Error('Frozen dependency limit exceeded');
          graph.set(dest, await metadata(path.join(modules, dest)));
        }
        if (!location) direct.set(name, dest);
      }
    }
    await scan(at, '');
    for (const name of names) if (requiresInstalledDependency(manifest, name))
      throw Error('Missing required frozen dependency: ' + name);
  }
  if (verified !== links.size) throw Error('Unexpected link outside package dependency bindings');
  if (exists) {
    const slots = await fs.readdir(path.join(modules, '.omnitron'), { withFileTypes: true });
    if (slots.some(item => !item.isDirectory() || !graph.has('.omnitron/' + item.name)))
      throw Error('Unreachable frozen dependency');
  }
  return { tree, links: [...links], graph, direct };
}

/** On a private staged or verified, extracted application only. Externals are
 * derived by independent replay of every entry, never from a supplied metafile. */
export async function frozenExternals(payload: string, externals: readonly string[], outputs: readonly string[]) {
  if (await fs.realpath(payload) !== payload || externals.length > 1024)
    throw Error('Invalid frozen application root or external inventory');
  const application = await metadata(payload);
  if (application.type !== 'module') throw Error('Expected a frozen ESM package');
  const unchangedSha256 = await unchangedFiles(payload, outputs);
  const { tree, links, graph, direct } = await dependencyTree(payload, application);
  const resolutions: string[][] = [];
  const base = pathToFileURL(path.join(payload, outputs[0]!));
  for (const specifier of [...new Set(externals)].sort()) {
    if (typeof specifier !== 'string' || specifier.length > 512) throw Error('Invalid external specifier');
    if (specifier.startsWith('node:') && isBuiltin(specifier)) {
      resolutions.push([specifier]);
      continue;
    }
    const name = externalPackage(specifier);
    const bound = direct.get(name), pkg = bound && graph.get(bound);
    if (!bound || !pkg || pkg.name !== name || name === application.name || isBuiltin(specifier) ||
        !packageName.test(name) || specifier.slice(name.length).split('/').slice(1)
          .some(part => !/^[\w-][\w.-]*$/.test(part) || part === 'node_modules'))
      throw Error('Unbound external import: ' + specifier);
    const location = moduleResolve(specifier, base, conditions);
    const file = fileURLToPath(location);
    const root = path.join(payload, 'node_modules', bound);
    if (location.search || location.hash || !file.startsWith(root + path.sep) || !/\.[cm]?js$/.test(file) ||
        await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile())
      throw Error('External import did not resolve to its packaged JavaScript entry');
    resolutions.push([specifier, pkg.version, bound, path.relative(root, file)]);
  }
  return { dependenciesSha256: digest(encoded({ tree, links, resolutions })), unchangedSha256, resolutions };
}
