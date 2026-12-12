/**
 * Daemon lifecycle, as reached from the CLI:
 *
 *   `omnitron up`   → daemonStart   `omnitron ping` → daemonPing
 *   `omnitron down` → daemonStop    `omnitron kill` → daemonKill
 *
 * There is no `daemon` command group; the names here predate its removal and
 * are kept because callers import them.
 */
import { createProgress } from './output.js';

import path from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { log } from '@xec-sh/kit';
import { PidManager } from '../daemon/pid-manager.js';
import { spawnDaemon, describeStartupTimeout } from '../daemon/spawn-daemon.js';
import { createDaemonClient } from '../daemon/daemon-client.js';
import { DEFAULT_DAEMON_CONFIG, instanceLifecycleSocket } from '../config/defaults.js';
import { OmnitronDaemon } from '../daemon/daemon.js';
import { formatUptime } from '../shared/format.js';
import { expandPath } from '../shared/paths.js';
import { reportAbsence } from './daemon-required.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function daemonStart(options: { foreground?: boolean; config?: string } = {}): Promise<void> {
  instanceLifecycleSocket();
  const { installedService } = await import('./service.js');
  if (installedService()?.managed) throw Error('Start this independent owner and backend through their verified registration with omnitron up');
  const dc = DEFAULT_DAEMON_CONFIG;
  const pidFile = expandPath(dc.pidFile);
  const socketPath = expandPath(dc.socketPath);
  const pidManager = new PidManager(pidFile);

  if (pidManager.isRunning()) {
    const pid = pidManager.getPid();
    log.warn(`Daemon already running (PID: ${pid})`);
    return;
  }

  // Clean up stale PID/socket from a crashed daemon
  if (pidManager.cleanupStale(socketPath)) {
    log.info('Cleaned up stale state from a previously crashed daemon');
  }

  if (options.foreground) {
    const { selectedBackend, withRuntimeStartup } = await import('../daemon/runtime-installation.js');
    const installed = await selectedBackend();
    if (installed && (installed.directory !== path.resolve(__dirname, '..') || installed.execPath !== realpathSync(process.execPath))) {
      const { runRuntimeEntry } = await import('../daemon/runtime-launcher.js');
      await runRuntimeEntry(installed, 'cli', ['up', '--foreground', ...(options.config ? ['--config', path.resolve(options.config)] : [])]);
      return;
    }
    const { loadEcosystemConfig } = await import('../config/loader.js');
    const { defineEcosystem } = await import('../config/define-ecosystem.js');
    let config;
    try {
      config = await loadEcosystemConfig();
    } catch {
      config = defineEcosystem({ apps: [] });
    }
    const daemon = new OmnitronDaemon();
    await withRuntimeStartup(path.resolve(__dirname, '..'), () => daemon.start(config));
    return;
  }

  const s = createProgress();
  s.start('Starting Omnitron daemon...');

  const { selectedBackend } = await import('../daemon/runtime-installation.js');
  const installed = await selectedBackend();
  const daemonScript = installed?.entry ?? path.resolve(__dirname, '../daemon/daemon-entry.js');
  // The package root: `dist/commands` → up two. This is where the daemon's
  // `node_modules` is, and it has to be the child's working directory.
  //
  // `--import tsx/esm` is resolved by Node in the CHILD, from the CHILD's
  // cwd, upward. The fork inherited whatever directory the CLI happened to be
  // run from — and over SSH that is the login directory. Measured
  // 2026-09-14 on a node with omnitron installed under `/opt/omnitron`:
  //
  //     Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'tsx'
  //     imported from /root/
  //
  // The daemon exited immediately, `stdio: 'ignore'` swallowed the reason,
  // and `up` reported "verifying connectivity timed out (may still be
  // initializing)" — a message that describes a slow start, about a process
  // that was already gone. The same reasoning is written out in
  // `service.ts`'s `serviceWorkdir`, for the supervisor's `WorkingDirectory`;
  // the fork here needed it too and did not have it.
  //
  // `OMNITRON_CWD` still carries the operator's directory, which is what the
  // daemon uses to find a project — that is a separate question from where
  // its own dependencies live.
  const spawned = spawnDaemon({
    entryPath: daemonScript,
    execPath: installed?.execPath,
    packageRoot: installed ? path.dirname(installed.directory) : path.resolve(__dirname, '../..'),
    operatorCwd: process.cwd(),
    bootLogPath: path.join(expandPath(DEFAULT_DAEMON_CONFIG.logDir), 'daemon-boot.err.log'),
  });

  // Wait for daemon to be reachable via Unix socket
  const client = createDaemonClient(socketPath);
  const maxWait = 15_000;
  const start = Date.now();

  while (Date.now() - start < maxWait) {
    if (await client.isReachable()) {
      const info = await client.ping();
      s.stop(`Daemon started (PID: ${info.pid}, socket: ${socketPath})`);
      await client.disconnect();
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  const outcome = describeStartupTimeout(spawned, maxWait);
  s.stop(outcome.message);
  if (outcome.ok) log.info(`  ${outcome.detail}`);
  else {
    log.error(`  ${outcome.detail}`);
    process.exitCode = 1;
  }
  await client.disconnect();
}

async function forceStop(manager: PidManager, pid: number, identity: string, socket: string): Promise<void> {
  manager.signal(pid, identity, 'SIGKILL');
  if (!await manager.awaitExit(pid, 5_000, socket)) {
    throw Error(`Daemon PID ${pid} did not exit after SIGKILL. Kept its PID record and socket`);
  }
}

export async function daemonStop(): Promise<void> {
  const client = createDaemonClient(instanceLifecycleSocket());
  const dc = DEFAULT_DAEMON_CONFIG;
  const pidManager = new PidManager(expandPath(dc.pidFile));
  const socket = expandPath(dc.socketPath);
  const pid = pidManager.getPid();
  let identity: string | undefined;
  let observed: number;
  const progress = createProgress();
  try {
    if (!await client.isReachable()) {
      if (!pid) {
        pidManager.cleanupStale(socket);
        log.warn('Daemon is not running');
        return;
      }
      identity = pidManager.signalIdentity(pid);
      pidManager.signal(pid, identity, 'SIGTERM');
      if (await pidManager.awaitExit(pid, 3_000, socket)) {
        log.success('Daemon stopped via SIGTERM');
        return;
      }
      await forceStop(pidManager, pid, identity, socket);
      log.success(`Daemon force-killed (PID: ${pid})`);
      return;
    }
    observed = (await client.ping()).pid;
    if (!Number.isSafeInteger(observed) || observed < 2) throw Error('Daemon did not identify its process');
    if (pid && pid !== observed) throw Error('The selected instance socket and PID file identify different processes');
    // A legacy PID record still permits a graceful RPC shutdown.
    if (pid) {
      try { identity = pidManager.signalIdentity(pid); } catch { /* no permission to escalate */ }
    }
    progress.start('Stopping Omnitron daemon...');
    try { await client.shutdown({ force: false }); }
    catch { /* Shutdown can close the transport. Verify exit below. */ }
  } finally { await client.disconnect(); }
  if (!await pidManager.awaitExit(observed, 20_000, socket)) {
    if (!identity || !pid) throw Error('Daemon exit not confirmed and signal identity unavailable');
    await forceStop(pidManager, pid, identity, socket);
  }
  progress.stop('Daemon stopped');
}

export async function daemonPing(): Promise<void> {
  const client = createDaemonClient();

  try {
    const info = await client.ping();
    log.success(`Daemon is running (PID: ${info.pid}, uptime: ${formatUptime(info.uptime)}, v${info.version})`);
  } catch {
    // A ping that did not come back is not proof of a daemon that is not
    // there — this is the command an operator runs precisely to find out
    // which it is, so it must not answer with a guess.
    reportAbsence(await client.whyUnreachable() ?? { kind: 'unknown', reason: 'the ping did not return' });
    // And say so in the exit code, which is the only part a script reads.
    //
    // This printed the reason and exited 0. Measured 2026-09-14, activating a
    // new version on a remote node: the verification ran `omnitron ping`,
    // got a zero exit with output, and reported the node upgraded and
    // serving — while the text it had just captured was
    // "Daemon is not running. Start it with `omnitron up`." Every word true,
    // the verdict wrong, and the caller had no way to tell.
    process.exitCode = 1;
  }

  await client.disconnect();
}

export async function daemonKill(): Promise<void> {
  instanceLifecycleSocket();
  const dc = DEFAULT_DAEMON_CONFIG;
  const pidFile = expandPath(dc.pidFile);
  const socketPath = expandPath(dc.socketPath);
  const pidManager = new PidManager(pidFile);
  const rawPid = pidManager.readPid();

  if (!rawPid) {
    log.warn('No daemon process found');
    return;
  }

  // Alive is not the same as ours. A pid outlives the process that owned it
  // only in the file: the daemon dies, the OS hands the number to something
  // else, and a SIGKILL aimed at "the daemon" lands on a stranger. The rest
  // of this file already knows that — `daemonStop` reaches for `getPid()`,
  // which goes through `isRunning()` and checks the recorded argv signature
  // (T#56). This path used the raw number and only asked whether SOMETHING
  // was alive at it.
  //
  // `cleanupStale` already treats "different process alive at this pid" as
  // stale, so the recovery for that case was written and simply never
  // reached from here.
  if (pidManager.getPid() !== rawPid) {
    if (pidManager.readPid() !== rawPid) { log.warn('Daemon PID changed; inspect current status before retrying'); return; }
    pidManager.cleanupStale(socketPath);
    log.warn(
      PidManager.isProcessAlive(rawPid)
        ? `PID ${rawPid} belongs to another process now, not the daemon — cleaned up stale files, killed nothing`
        : `Daemon (PID: ${rawPid}) was already dead — cleaned up stale files`,
    );
    return;
  }

  await forceStop(pidManager, rawPid, pidManager.signalIdentity(rawPid), socketPath);
  log.success(`Killed daemon (PID: ${rawPid})`);
}
