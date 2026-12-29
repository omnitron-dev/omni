import { OutputCapture, type ProcessOutputHandler } from '@omnitron-dev/titan-pm';
/**
 * Classic Launcher — Fork existing main.ts as a child process
 *
 * Uses Node's child_process.fork() to spawn the app. The app manages its own
 * lifecycle; the daemon only monitors, restarts, and collects metrics.
 *
 * Readiness detection:
 * 1. IPC message { type: 'ready' } from child (preferred)
 * 2. HTTP health probe on configured port
 * 3. Timeout fallback (assumes ready after N seconds)
 */

import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import type { IEcosystemAppEntry } from '../config/types.js';
import type { AppHandle } from './app-handle.js';
import type { BootstrapOutput } from './ts-compiler.js';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import { withClosureLibraryPath } from '../release/closure-library-path.js';
const READY_TIMEOUT = 30_000;

export async function launchClassic(
  entry: IEcosystemAppEntry,
  handle: AppHandle,
  cwd: string,
  logger: ILogger,
  onOutput: ProcessOutputHandler = (line, stream) => {
    handle.appendLog(line);
    if (stream === 'stderr') handle.appendStderr(line);
  },
  requireReady = false,
  trackOutput?: (drained: Promise<void>) => void,
): Promise<ChildProcess> {
  cwd = path.resolve(cwd, entry.cwd ?? '.');
  let scriptPath = path.resolve(cwd, entry.script!);

  const runId = randomUUID();
  const heartbeat = entry.readiness?.probes.find((probe) => probe.type === 'heartbeat');
  const spawnEnv = withClosureLibraryPath(entry.env, entry.releaseRoot
    ? { verifiedRoot: entry.releaseRoot } : [cwd, scriptPath]);
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...spawnEnv,
    OMNITRON_MANAGED: '1',
    OMNITRON_APP_NAME: entry.name,
    OMNITRON_RUN_ID: runId,
    OMNITRON_HEALTH_FILE: heartbeat?.type === 'heartbeat' ? path.resolve(cwd, heartbeat.file) : undefined,
  };

  let compiled: BootstrapOutput | undefined;
  if (scriptPath.endsWith('.ts')) {
    try {
      const { compileBootstrap } = await import('./ts-compiler.js');
      compiled = await compileBootstrap(scriptPath);
    } catch {
      logger.warn({ app: entry.name }, 'Could not compile classic script — falling back to tsx');
    }
  }

  // `detached: true` puts the child in its own process group with
  // pgid === pid. On stop we send the signal to `-pid` so the entire
  // group (the child plus any grandchildren it forks: ffmpeg, docker,
  // worker pools, etc.) is reaped together. Without this, a classic-
  // mode app that itself spawns long-lived helpers leaves orphans
  // holding ports after `omnitron stop`. The janitor only sweeps
  // `fork-worker.js`, so classic-mode grandchildren survive forever.
  //
  // We do NOT call `child.unref()` — the daemon must remain
  // responsible for the child's lifecycle, so it should keep
  // appearing in `daemon.pid` accounting.
  let child: ChildProcess;
  try {
    handle.healthRunId = runId;
    handle.markStarting();
    if (compiled) scriptPath = fileURLToPath(compiled.outputUrl);
    child = fork(scriptPath, [], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      detached: true,
      execArgv: scriptPath.endsWith('.ts')
        ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href]
        : [],
    });
  } catch (error) {
    compiled?.release();
    throw error;
  }
  if (compiled) {
    // A readiness timeout need not mean the child has exited. Only a failed
    // spawn has no exit event; in that case close still releases the file.
    child.once('exit', compiled.release);
    child.once('close', compiled.release);
  }

  handle.childProcess = child;
  handle.pid = child.pid ?? null;

  const capture = new OutputCapture(runId, onOutput);
  const stdout = capture.attach(child.stdout, 'stdout');
  const stderr = capture.attach(child.stderr, 'stderr');
  trackOutput?.(stdout);
  trackOutput?.(stderr);

  // Wait for readiness
  await waitForReady(child, handle, logger, requireReady);

  return child;
}

/**
 * Say WHY a starting child is gone.
 *
 * Node's `'exit'` carries `(code, signal)` and exactly one of them is set. A
 * signalled exit reports `code === null`, so a handler that reads only `code`
 * turns every kill into "code null" — which reads as though the process chose
 * to exit and returned nothing, and sends the reader to the app's startup path
 * instead of to the machine.
 *
 * The signal is the diagnosis. SIGKILL is the OOM killer, a jetsam eviction
 * under memory pressure, or someone's `kill -9` — nothing in the process chose
 * it and no amount of reading the app will explain it. SIGTERM is a deliberate
 * stop. SIGSEGV is a crash in native code. `doctor` already tells an operator
 * that "SIGKILL usually means the OOM killer or a hard timeout"; it could not
 * say so from this message, because this message did not carry it.
 */
function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  return signal ? `: killed by ${signal}` : `with code ${code}`;
}

export function waitForReady(child: ChildProcess, handle: AppHandle, logger: ILogger, requireReady = false): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (requireReady) {
        handle.markErrored();
        reject(new Error(`App '${handle.name}' did not confirm readiness within ${READY_TIMEOUT}ms`));
        return;
      }
      // Assume ready on timeout
      logger.warn({ app: handle.name }, 'No ready signal received, assuming ready after timeout');
      handle.markOnline(child.pid ?? 0);
      resolve();
    }, READY_TIMEOUT);

    const onMessage = (msg: any) => {
      if (settled) return;
      if (msg && (msg.type === 'ready' || msg === 'ready')) {
        settled = true;
        clearTimeout(timeout);
        handle.markOnline(child.pid ?? 0);
        logger.info({ app: handle.name, pid: child.pid }, 'App ready (IPC signal)');
        resolve();
      }
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      handle.markErrored();
      reject(new Error(`App '${handle.name}' exited during startup ${describeExit(code, signal)}`));
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      handle.markErrored();
      reject(err);
    };

    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}
