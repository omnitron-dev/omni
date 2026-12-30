/**
 * Temporary ESM entry points for bootstrap imports and classic TypeScript apps.
 * BuildService handles topology workers. A running classic child and an
 * evaluating definition each own one private file beside the source so relative
 * ESM imports, import.meta.url and createRequire retain their original base.
 */
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bootstrapInputs, externalizeNonRelativePlugin } from './runtime-package-resolution.js';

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

function temporaryPath(source: string): string {
  const { dir, name } = path.parse(source);
  // FileWatcher ignores dotfiles. Creating and releasing this module must
  // not schedule a second restart while the first one is launching.
  return path.join(dir, `.${name}.${randomUUID()}.omnitron-compiled.mjs`);
}

function reserve(outputPath: string) {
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
  return { outputPath, fd, release };
}

const REQUEST_OUTPUT = 'omnitron:bootstrap:reserve';
type Reservation = { outputPath: string; dev: bigint; ino: bigint } | { error: string };

/**
 * A fresh reader can be killed inside an import, bypassing its exit handlers.
 * Only reserve a file if compilation was necessary. Never accept a path from
 * application IPC; the parent chooses the path and pins the inode until exit.
 */
export function ownReaderOutput(source: string, child: ChildProcess): void {
  let output: ReturnType<typeof reserve> | undefined;
  const request = (message: unknown) => {
    if (message !== REQUEST_OUTPUT || !child.connected) return;
    let reply: Reservation;
    try {
      if (output) throw Error('Duplicate bootstrap output request');
      output = reserve(temporaryPath(source));
      const { dev, ino } = fs.fstatSync(output.fd, { bigint: true });
      reply = { outputPath: output.outputPath, dev, ino };
    } catch (error) {
      reply = { error: (error as NodeJS.ErrnoException).code ?? 'unavailable' };
    }
    child.send(reply, () => { /* IPC disconnect also ends the reader. */ });
  };
  child.on('message', request);
  child.once('exit', () => {
    child.off('message', request);
    output?.release();
  });
}

async function borrowReaderOutput() {
  if (!process.send) throw Error('Missing bootstrap reader channel');
  const reply = once(process, 'message');
  process.send(REQUEST_OUTPUT);
  const [reservation] = await reply as [Reservation];
  if ('error' in reservation) throw Error(`Failed to reserve temporary bootstrap (${reservation.error})`);
  const { outputPath, dev, ino } = reservation;
  // Never truncate a replacement before verifying the descriptor.
  const fd = fs.openSync(outputPath, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const current = fs.fstatSync(fd, { bigint: true });
    if (!ino || current.dev !== dev || current.ino !== ino) throw Error('Temporary bootstrap was replaced');
    return { outputPath, fd, release: () => fs.closeSync(fd) };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export async function compileBootstrap(sourcePath: string, reader = false, onInputs?: (digest: string) => void): Promise<BootstrapOutput> {
  const absSource = path.resolve(sourcePath);
  const sourceDir = path.dirname(absSource);
  const outputPath = temporaryPath(absSource);
  const esbuild = await import('esbuild');
  const result = await esbuild.build({
    absWorkingDir: sourceDir,
    entryPoints: [absSource],
    outfile: outputPath,
    write: false,
    bundle: true, // Bundle to resolve relative imports
    format: 'esm',
    platform: 'node',
    target: 'node22',
    sourcemap: onInputs ? 'external' : false,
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

  const output = result.outputFiles.find(file => file.path === outputPath);
  if (!output) throw Error('Missing compiled bootstrap');
  if (onInputs) {
    const map = result.outputFiles.find(file => file.path === outputPath + '.map');
    if (!map) throw Error('Missing compiled bootstrap map');
    onInputs(bootstrapInputs(map));
  }
  const owned = reader ? await borrowReaderOutput() : reserve(outputPath);
  try {
    fs.writeFileSync(owned.fd, output.contents);
    return { outputUrl: pathToFileURL(owned.outputPath).href, release: owned.release };
  } catch (error) {
    owned.release();
    throw error;
  }
}
