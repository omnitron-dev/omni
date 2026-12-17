import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'acorn';
import { moduleResolve } from 'import-meta-resolve';
import { isWorkspacePackage, type InstalledPackage } from './installed-graph.js';

const conditions = new Set(['node', 'node-addons', 'import', 'module-sync']);

async function* compiledFiles(directory: string, esm: boolean): AsyncGenerator<string> {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules') yield* compiledFiles(file, esm);
    if (entry.isFile() && (entry.name.endsWith('.mjs') || (esm && entry.name.endsWith('.js')))) yield file;
  }
}

/** Only the materialized package contains the export map and files that ship.
 * Resolve static ESM edges there, without evaluating any application code.
 * A private development-only export is fine until a compiled module uses it. */
export async function verifyPublishedImports(packages: readonly InstalledPackage[], destinations: readonly string[]) {
  for (const [id, item] of packages.entries()) {
    if (!isWorkspacePackage(item)) continue;
    const targets = new Map<string, string>();
    for (const [name, index] of item.dependencies) {
      const child = packages[index]!;
      if (isWorkspacePackage(child) && child.metadata.publishConfig?.['exports'] !== undefined)
        targets.set(name, await fs.realpath(destinations[index]!));
    }
    if (!targets.size) continue;
    const root = destinations[id]!, dist = path.join(root, 'dist');
    try {
      if (!(await fs.lstat(dist)).isDirectory()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for await (const file of compiledFiles(dist, item.metadata.type === 'module')) {
      const code = await fs.readFile(file, 'utf8');
      const location = item.metadata.name + ' ' + path.relative(root, file);
      let program;
      try {
        program = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
      } catch (cause) {
        throw Error('Cannot inspect compiled imports in ' + location, { cause });
      }
      for (const node of program.body) {
        if (node.type !== 'ImportDeclaration' && node.type !== 'ExportAllDeclaration' && node.type !== 'ExportNamedDeclaration') continue;
        const specifier = node.source?.value;
        if (typeof specifier !== 'string') continue;
        const target = targets.get(specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/'));
        if (!target) continue;
        try {
          const resolved = fileURLToPath(moduleResolve(specifier, pathToFileURL(file), conditions));
          if (!resolved.startsWith(target + path.sep)) throw Error('Resolved outside the packaged dependency');
        } catch (cause) {
          const reason = (cause as NodeJS.ErrnoException).code ?? (cause as Error).message;
          throw Error(`${location} cannot import ${specifier} after packaging (${reason})`, { cause });
        }
      }
    }
  }
}
