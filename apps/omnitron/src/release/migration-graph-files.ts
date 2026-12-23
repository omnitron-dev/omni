import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { migrationGraphLimits, UnsupportedMigrationGraph, type MigrationGraphRead } from './migration-graph.js';

/** Resolve the same spelling on case-sensitive and case-insensitive build volumes.
 * Absence is useful to the TS resolver. A link or ambiguous path is never absence. */
export function physicalMigrationReader(root: string): MigrationGraphRead {
  const fold = (s: string) => s.normalize('NFC').toLowerCase();
  const directories = new Map<string, Map<string, string>>();
  return async file => {
    if (await realpath(root) !== root) throw Error('Migration program root is not physical');
    const parts = file.split('/');
    let parent = root;
    for (const [index, part] of parts.entries()) {
      if (!part || part === '.' || part === '..' || /[\\:\0]/.test(part)) throw Error('Invalid migration graph path');
      let names = directories.get(parent);
      if (!names) {
        names = new Map();
        for (const name of await readdir(parent)) {
          const key = fold(name);
          names.set(key, names.has(key) ? '' : name);
        }
        directories.set(parent, names);
      }
      const exact = names.get(fold(part));
      if (exact === undefined) return undefined;
      if (exact !== part) throw new UnsupportedMigrationGraph('Ambiguous migration graph path');
      parent = path.join(parent, part);
      const info = await lstat(parent);
      if (index < parts.length - 1 ? !info.isDirectory() : !info.isFile())
        throw new UnsupportedMigrationGraph('Non-physical migration graph member');
    }
    if (await realpath(parent) !== parent) throw Error('Migration graph member changed during read');
    const handle = await open(parent, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw Error('Expected a physical migration graph file');
      if (info.size > migrationGraphLimits.fileBytes) throw new UnsupportedMigrationGraph('Large migration graph file');
      const buffer = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== info.size) throw Error('Migration graph file changed during read');
      return buffer.subarray(0, length);
    } finally { await handle.close(); }
  };
}
