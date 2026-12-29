import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { create, extract } from 'tar';

export async function* archiveEntries(root: string, folder = ''): AsyncGenerator<{ relative: string; file: string; directory: boolean; link: boolean }> {
  for (const name of (await fs.readdir(path.join(root, folder))).sort()) {
    const relative = path.join(folder, name);
    const file = path.join(root, relative);
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) {
      const target = await fs.realpath(file);
      if (path.isAbsolute(await fs.readlink(file)) || (target !== root && !target.startsWith(root + path.sep)))
        throw new Error(`Release archive contains a non-portable link: ${relative}`);
    } else if (!stat.isFile() && !stat.isDirectory()) throw new Error(`Unsupported release archive entry: ${relative}`);
    yield { relative, file, directory: stat.isDirectory(), link: stat.isSymbolicLink() };
    if (stat.isDirectory()) yield* archiveEntries(root, relative);
  }
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Deterministic per-file integrity manifest for releases that require a regular-file payload. */
export async function releaseFileHashes(directory: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = Object.create(null);
  for await (const entry of archiveEntries(await fs.realpath(directory))) {
    if (entry.link) throw Error('Release file manifest cannot contain symbolic links: ' + entry.relative);
    if (!entry.directory) hashes[entry.relative.split(path.sep).join('/')] = await sha256File(entry.file);
  }
  return hashes;
}

// The installed graph assigns indices in discovery order. Write later
// discoveries before the packages that pulled them into the graph, then
// the application. A change to the app or its closure seal
// would otherwise invalidate every subsequent compressed frame.
function layer(relative: string): number {
  if (relative === 'node_modules' || relative === 'node_modules/.omnitron') return Number.MAX_SAFE_INTEGER;
  const index = /^node_modules\/\.omnitron\/(\d+)(?:\/|$)/.exec(relative);
  return index ? Number(index[1]) : 0;
}

/** Canonical archive of a staged tree, with executable bits and relative links preserved. */
export async function writePortableArchive(directory: string, destination: string, options: { exclusive?: boolean; preserveExecutableBits?: boolean; regularFilesOnly?: boolean } = {}): Promise<void> {
  const cwd = await fs.realpath(directory);
  const entries: string[] = [];
  for await (const { relative, link } of archiveEntries(cwd)) {
    if (options.regularFilesOnly && link) throw Error('Public content cannot contain symbolic links: ' + relative);
    if (entries.length >= 200_000) throw new Error('Release archive exceeds file count limit');
    entries.push(relative);
  }
  if (!entries.length) throw new Error('Cannot pack an empty release');
  if (entries.includes('.omnitron-closure.json')) entries.sort((a, b) => layer(b) - layer(a));
  const temporary = path.join(path.dirname(destination), '.archive-' + randomUUID());
  try {
    await create({ cwd, file: temporary, gzip: true, portable: true, noMtime: true, strict: true,
    noDirRecurse: true, jobs: 1, filter: (_name, stat) => {
      // Readonly vs writable owner is a property of the staging directory.
      // Preserve executable semantics, never group/other write permission.
      if ('isFile' in stat) {
        const executable = options.preserveExecutableBits ? stat.mode & 0o111 : (stat.mode & 0o111) ? 0o111 : 0;
        stat.mode = (stat.mode & ~0o7777) | (stat.isDirectory() ? 0o755 : 0o644 | executable);
        // Byte-identical files must not change representation because a package
        // store happened to hard-link them on one builder.
        stat.nlink = 1;
      }
      return true;
    } }, entries);
    if (options.exclusive) await fs.link(temporary, destination);
    else await fs.rename(temporary, destination);
  } finally { await fs.rm(temporary, { force: true }); }
}

/** Canonicalize only unordered dependency maps. Export conditions and every
 * other metadata field retain their original order and value. */
export function normalizePackedManifest(metadata: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...metadata };
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'devDependencies']) {
    const map = normalized[key];
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      normalized[key] = Object.fromEntries(Object.keys(map).sort().map(name => [name, (map as Record<string, unknown>)[name]]));
    }
  }
  return normalized;
}

// pnpm also copies upstream declaration maps (sometimes even maps of tests
// without the tests). As with our own declarations, ship the types without
// redirects to a dependency's unpublished TypeScript tree. Only change the
// private unpacked copy. Keep JavaScript, runtime maps and licenses intact.
async function normalizeBundledDeclarations(directory: string): Promise<void> {
  const modules = path.join('package', 'node_modules') + path.sep;
  for await (const entry of archiveEntries(directory)) {
    if (entry.link || entry.directory || !entry.relative.startsWith(modules)) continue;
    if (/\.d\.[cm]?ts\.map$/.test(entry.file)) {
      await fs.unlink(entry.file);
    } else if (/\.d\.[cm]?ts$/.test(entry.file)) {
      const text = await fs.readFile(entry.file, 'utf8');
      const footer = /(?<=^|\n)\/\/#[ \t]*sourceMappingURL=([^\r\n]+?)[ \t]*(?:\r?\n)?$/.exec(text);
      if (footer && footer[1] === path.basename(entry.file) + '.map') {
        await fs.writeFile(entry.file, text.slice(0, footer.index));
      }
    }
  }
}

/** pnpm resolves workspace ranges before packing. Canonicalize dependency
 * metadata without modifying export conditions or executable bytes. */
export async function normalizePackedWorkspace(archive: string, sourceRevision?: string): Promise<void> {
  if (sourceRevision !== undefined && !/^[a-f0-9]{40}$/.test(sourceRevision))
    throw new Error('Packed source revision must be an exact commit');
  const temp = await fs.mkdtemp(path.join(path.dirname(archive), '.pack-'));
  try {
    await extract({ cwd: temp, file: archive, strict: true });
    const manifest = path.join(temp, 'package/package.json');
    const meta = normalizePackedManifest(JSON.parse(await fs.readFile(manifest, 'utf8')) as Record<string, unknown>);
    // The owner also reproduces historical vendored SDKs. Only the packed
    // project's manifest can opt in to changing its declaration bytes.
    if (meta['omnitronBundledDeclarationMaps'] === false) await normalizeBundledDeclarations(temp);
    if (sourceRevision !== undefined) {
      if (meta['gitHead'] !== undefined && meta['gitHead'] !== sourceRevision)
        throw new Error('Packed source revision differs');
      meta['gitHead'] = sourceRevision;
    }
    await fs.writeFile(manifest, JSON.stringify(meta, null, 2) + '\n');
    await writePortableArchive(temp, archive);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
