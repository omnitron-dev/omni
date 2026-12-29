/**
 * TypeScript Compiler — On-the-fly TS→JS compilation for dev mode
 *
 * @deprecated Superseded by BuildService (build-service.ts) which pre-bundles
 * all entry points via esbuild before spawning child processes. This module
 * is retained for bootstrap-loader fallback and classic-launcher compatibility.
 * New code should use BuildService instead.
 *
 * When daemon runs in dev mode, it needs to read bootstrap.ts files
 * from source (not dist/) to get fresh topology and requires declarations.
 * But the daemon process itself runs from compiled JS and can't import .ts.
 *
 * Solution: Use esbuild to compile individual .ts files on-the-fly.
 * esbuild is ~100x faster than tsc (< 10ms per file) and produces
 * standard ES module output that Node.js can import directly.
 *
 * Pipeline:
 *   1. Daemon detects dev mode
 *   2. loadBootstrapConfig requests src/bootstrap.ts
 *   3. ts-compiler compiles it to a temp .mjs file via esbuild
 *   4. Daemon imports the compiled .mjs
 *   5. The reader releases its own file when evaluation settles
 *
 * This approach is:
 *   - Fast: esbuild < 10ms per file
 *   - Reliable: no tsx registration needed in daemon process
 *   - Isolated: temp files don't pollute source or dist
 *   - Classic script launches may reuse a compiled path until the source changes
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { externalizeNonRelativePlugin } from './runtime-package-resolution.js';
// os import removed — cache dir is inside monorepo for package resolution

// =============================================================================
// Types
// =============================================================================

interface CompileResult {
  outputPath: string;
  outputUrl: string;
  fromCache: boolean;
}

interface CacheEntry {
  outputPath: string;
  sourceMtime: number;
}

// =============================================================================
// Compiler
// =============================================================================

const compileCache = new Map<string, CacheEntry>();
// No global cache dir — each compiled file goes next to its source
// so Node.js ESM resolves workspace packages from the correct context.

// (No global cache dir — see getOutputPath below)

/**
 * Compile a TypeScript file to JavaScript using esbuild.
 * Returns the path to the compiled .mjs file.
 *
 * Caching: the compiled output is cached by source file mtime.
 * If the source hasn't changed since last compilation, the cached
 * output is returned instantly (< 1ms).
 *
 * @deprecated Use BuildService.buildApp() instead for full entry point bundling.
 */
export async function compileTypeScript(sourcePath: string): Promise<CompileResult> {
  const absSource = path.resolve(sourcePath);

  // Check source mtime
  let sourceMtime: number;
  try {
    sourceMtime = fs.statSync(absSource).mtimeMs;
  } catch {
    throw new Error(`Source file not found: ${absSource}`);
  }

  // Check cache
  const cached = compileCache.get(absSource);
  if (cached && cached.sourceMtime === sourceMtime && fs.existsSync(cached.outputPath)) {
    return {
      outputPath: cached.outputPath,
      outputUrl: pathToFileURL(cached.outputPath).href,
      fromCache: true,
    };
  }

  const { outputPath } = await buildTypeScript(absSource, true);
  compileCache.set(absSource, { outputPath, sourceMtime });
  return { outputPath, outputUrl: pathToFileURL(outputPath).href, fromCache: false };
}

export interface BootstrapOutput {
  outputUrl: string;
  release(): void;
}

// The reader can exit while the imported module is evaluating. Only track
// descriptors created in this process; never discover files by name.
const pending = new Set<() => void>();
function releasePending(): void {
  for (const release of pending) release();
}

/** Each import owns a fresh file, separate from classic scripts and other readers. */
export async function compileBootstrap(sourcePath: string): Promise<BootstrapOutput> {
  const { outputPath, result } = await buildTypeScript(path.resolve(sourcePath), false);
  const output = result.outputFiles.find((file: { path: string }) => file.path === outputPath);
  if (!output) throw Error('Missing compiled bootstrap');
  const fd = fs.openSync(outputPath, 'wx', 0o600);
  const release = () => {
    if (!pending.delete(release)) return;
    if (!pending.size) process.off('exit', releasePending);
    try {
      try {
        // An open descriptor pins this inode even if the module replaces its path.
        const created = fs.fstatSync(fd, { bigint: true });
        const current = fs.lstatSync(outputPath, { bigint: true, throwIfNoEntry: false });
        if (created.ino !== 0n && current?.dev === created.dev && current.ino === created.ino)
          fs.unlinkSync(outputPath);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      // A cleanup error must not replace the import error or prevent the next release.
      process.emitWarning(`Failed to release temporary bootstrap (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`);
    }
  };
  pending.add(release);
  if (pending.size === 1) process.once('exit', releasePending);
  try {
    fs.writeFileSync(fd, output.contents);
    return { outputUrl: pathToFileURL(outputPath).href, release };
  } catch (error) {
    release();
    throw error;
  }
}

async function buildTypeScript(absSource: string, write: boolean) {
  const esbuild = await loadEsbuild();
  if (!esbuild) {
    throw new Error(
      'esbuild is required for dev mode TypeScript compilation. ' +
      'Install it: pnpm add -D esbuild'
    );
  }

  // Place compiled file next to source — required for correct relative import
  // resolution (e.g., createRequire('../package.json'), import('./app.module.js')).
  const sourceDir = path.dirname(absSource);
  const baseName = path.basename(absSource, path.extname(absSource));
  // Owner and metadata readers can compile the same source concurrently.
  // Each import must own its output until it has completed and unlinked it.
  const outputPath = path.join(sourceDir, `${baseName}.${randomUUID()}.omnitron-compiled.mjs`);

  const result = await esbuild.build({
    absWorkingDir: sourceDir,
    entryPoints: [absSource],
    outfile: outputPath,
    write,
    bundle: true, // Bundle to resolve relative imports
    format: 'esm',
    platform: 'node',
    target: 'node22',
    sourcemap: false,
    // The definition reader must compile source workspace dependencies just as
    // the worker builder does. Built SDK packages stay external in both paths.
    plugins: [externalizeNonRelativePlugin()],
    tsconfigRaw: JSON.stringify({
      compilerOptions: {
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        verbatimModuleSyntax: false,
      },
    }),
    logLevel: 'silent',
  });

  if (result.errors.length > 0) {
    const errorMsg = result.errors.map((e: any) => e.text).join('\n');
    throw new Error(`TypeScript compilation failed for ${absSource}:\n${errorMsg}`);
  }

  return { outputPath, result };
}

/**
 * Clear the compilation cache (for explicit invalidation).
 */
export function clearCompileCache(): void {
  compileCache.clear();
}

/**
 * Check if esbuild is available.
 */
export async function isEsbuildAvailable(): Promise<boolean> {
  return (await loadEsbuild()) !== null;
}

// =============================================================================
// Private
// =============================================================================

let _esbuild: any = null;

async function loadEsbuild(): Promise<any> {
  if (_esbuild !== null) return _esbuild;
  try {
    _esbuild = await import('esbuild');
    return _esbuild;
  } catch {
    _esbuild = false; // Mark as unavailable
    return null;
  }
}

// Hash helper available if needed for cache key generation
/*
function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}
*/
