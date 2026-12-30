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

import { execFile, fork, type ChildProcess } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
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
const run = promisify(execFile);

function classicSource(entry: IEcosystemAppEntry, cwd: string) {
  const directory = path.resolve(cwd, entry.cwd ?? '.');
  return { directory, script: path.resolve(directory, entry.script!) };
}

async function compileClassic(script: string) {
  const { compileBootstrap } = await import('./ts-compiler.js');
  return compileBootstrap(script);
}

/** Check the candidate while its predecessor still serves. The caller owns
 * the bundle until launchClassic is called, including a cancelled stop. */
export async function prepareClassicWatch(entry: IEcosystemAppEntry, cwd: string): Promise<BootstrapOutput | undefined> {
  const { directory, script } = classicSource(entry, cwd);
  if (!(await stat(script)).isFile()) throw Error('Classic entry must be a file: ' + script);
  if (script.endsWith('.ts')) return compileClassic(script);
  // Let the same Node executable choose ESM or CommonJS from the real path.
  // Do not inherit NODE_OPTIONS which can run preloads even under --check.
  try {
    await run(process.execPath, ['--check', script], { cwd: directory, env: {}, timeout: 10_000 });
  } catch (cause) {
    throw Error('Node syntax check failed for ' + script, { cause });
  }
  return undefined;
}

/** Takes ownership of prepared on entry, even if setup fails before fork. */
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
  prepared?: BootstrapOutput,
): Promise<ChildProcess> {
  let compiled = prepared;
  let runId: string;
  let child: ChildProcess;
  try {
    const { directory, script } = classicSource(entry, cwd);
    runId = randomUUID();
    const heartbeat = entry.readiness?.probes.find((probe) => probe.type === 'heartbeat');
    const spawnEnv = withClosureLibraryPath(entry.env, entry.releaseRoot
      ? { verifiedRoot: entry.releaseRoot } : [directory, script]);
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...spawnEnv,
      OMNITRON_MANAGED: '1',
      OMNITRON_APP_NAME: entry.name,
      OMNITRON_RUN_ID: runId,
      OMNITRON_HEALTH_FILE: heartbeat?.type === 'heartbeat' ? path.resolve(directory, heartbeat.file) : undefined,
    };
    if (!compiled && script.endsWith('.ts')) {
      try {
        compiled = await compileClassic(script);
      } catch {
        logger.warn({ app: entry.name }, 'Could not compile classic script — falling back to tsx');
      }
    }
    handle.healthRunId = runId;
    handle.markStarting();
    const scriptPath = compiled ? fileURLToPath(compiled.outputUrl) : script;
    // Detach the process group so stop can reap grandchildren via -pid.
    // Keep the child referenced for daemon lifecycle accounting.
    child = fork(scriptPath, [], {
      cwd: directory,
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
