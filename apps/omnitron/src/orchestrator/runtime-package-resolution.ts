import path from 'node:path';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { pathToFileURL } from 'node:url';
import { moduleResolve } from 'import-meta-resolve';
import type { Plugin } from 'esbuild';

const nodeConditions = new Set(['node', 'import', 'module-sync', 'node-addons']);

/** Compare inputs actually used by esbuild, not fresh reads of paths that may
 * have changed again. The isolated reader and the worker emit to different
 * directories, so resolve source labels relative to their respective maps. */
export function bootstrapInputs(map: { path: string; text: string }): string {
  const { sources, sourcesContent } = JSON.parse(map.text);
  if (!Array.isArray(sources) || !Array.isArray(sourcesContent) || sources.length !== sourcesContent.length)
    throw new Error('Missing bootstrap source contents');
  const hash = createHash('sha256');
  for (const [index, source] of sources.entries()) {
    if (typeof source !== 'string' || typeof sourcesContent[index] !== 'string')
      throw new Error('Incomplete bootstrap source map');
    hash.update(path.resolve(path.dirname(map.path), source)).update('\0')
      .update(createHash('sha256').update(sourcesContent[index]).digest());
  }
  return hash.digest('hex');
}

/** One package policy for definition reads, process builds and watched rebuilds.
 * Source workspace entries must be compiled, including their relative imports
 * and decorators. Built packages remain external so runtime DI and module
 * identities are shared with the application installation.
 */
export function externalizeNonRelativePlugin({ watch = false } = {}): Plugin {
  const resolving = Symbol('runtime-package-resolution');
  return {
    name: 'externalize-non-relative',
    setup(build) {
      const runtimeOutput = async () => {
        const { outfile, absWorkingDir } = build.initialOptions;
        if (!outfile) throw new Error('Runtime package resolution requires one output file');
        const output = path.resolve(absWorkingDir ?? process.cwd(), outfile);
        // The output's directory exists even on a first build. Use its physical
        // location for both the relative specifier and Node's package lookup.
        return path.join(await realpath(path.dirname(output)), path.basename(output));
      };
      build.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (path.isAbsolute(args.path) || args.pluginData?.[resolving]) return undefined;
        // Use the actual import kind and build conditions. require.resolve()
        // cannot identify a package that exposes only an ESM import condition.
        const resolved = await build.resolve(args.path, {
          kind: args.kind, importer: args.importer, resolveDir: args.resolveDir,
          pluginData: { [resolving]: true },
        });
        if (!resolved.errors.length && !resolved.external &&
            ['.ts', '.tsx', '.mts', '.cts'].includes(path.extname(resolved.path).toLowerCase())) {
          return { path: resolved.path, namespace: resolved.namespace, suffix: resolved.suffix };
        }
        if (!resolved.errors.length && !resolved.external && resolved.namespace === 'file') {
          // A bundled workspace library may own a dependency that the app does
          // not declare, or a different version of one the app also imports.
          // Preserve that resolver result instead of resolving the bare name
          // again from the generated bundle. Relative paths keep this local
          // build movable with its installation and retain one module identity.
          const outputDirectory = path.dirname(await runtimeOutput());
          const relative = path.relative(outputDirectory, resolved.path);
          if (path.isAbsolute(relative)) throw new Error('Runtime dependencies and output must share a filesystem volume');
          // ESM specifiers are URLs; require() paths are filesystem names.
          const urlImport = args.kind === 'import-statement' || args.kind === 'dynamic-import';
          const specifier = relative.split(path.sep).map(part => urlImport ? encodeURIComponent(part) : part).join('/');
          return { path: specifier.startsWith('.') ? specifier : `./${specifier}`, external: true, suffix: resolved.suffix };
        }
        if (watch && args.kind === 'import-statement') {
          // esbuild treats *every* node: name as external, even an invalid one.
          if (args.path.startsWith('node:') && !isBuiltin(args.path))
            return { errors: [{ text: `Unknown Node builtin "${args.path}"` }] };
          if (resolved.errors.length) {
            // A source workspace may rely on a dependency at the destination.
            // Check the worker's ESM lookup without evaluating package code.
            const output = await runtimeOutput();
            try {
              moduleResolve(args.path, pathToFileURL(output), nodeConditions);
            } catch {
              // Native resolution reports the error at the import and watches
              // the failed lookup so installing the package alone can recover.
              return undefined;
            }
          }
        }
        // One-shot builds may be installed later. Optional require() and
        // dynamic import() remain decisions for the running application.
        return { path: args.path, external: true };
      });
    },
  };
}
