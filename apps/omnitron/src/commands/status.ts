/**
 * omnitron status — Rich daemon status overview
 *
 * Shows daemon info, per-app status table, and aggregate metrics.
 * Uses both socket connection and PID file for robust detection.
 * Cleans up stale state from crashed daemons automatically.
 */

import { createDaemonClient } from '../daemon/daemon-client.js';
import { PidManager } from '../daemon/pid-manager.js';
import { DEFAULT_DAEMON_CONFIG } from '../config/defaults.js';
import { expandPath } from '../shared/paths.js';
import { reportAbsence } from './daemon-required.js';
import { emitError, emitInfo } from './output.js';
import { beginStatus, printDaemonStatus } from './status-display.js';

export async function statusCommand(): Promise<void> {
  const cli = await beginStatus();
  const target = { target: 'local', nodeId: 'local', via: 'unix' } as const;
  const client = createDaemonClient();

  try {
    const absence = await client.whyUnreachable();
    if (absence) {
      // This command's own copy of the pid-file check was, for a long time, the
      // only place in the CLI that told a stopped daemon from a silent one.
      // That copy is now `DaemonClient.whyUnreachable()`, so every command gets
      // the distinction; what stays here is the part only `status` does —
      // clearing up after a daemon that crashed.
      reportAbsence(absence, undefined, { cli, target: target.target });
      process.exitCode = 1;
      if (absence.kind === 'stale') {
        try {
          const dc = DEFAULT_DAEMON_CONFIG;
          const pidManager = new PidManager(expandPath(dc.pidFile));
          if (pidManager.cleanupStale(expandPath(dc.socketPath))) {
            emitInfo('Cleaned up the PID file and socket it left behind');
          }
        } catch { /* diagnostics only — the report above is what matters */ }
      }
      if (absence.kind === 'silent') {
        emitInfo('  omnitron down          # stop through the configured supervisor');
      }

      return;
    }

    printDaemonStatus(cli, target, await client.status());
  } catch (err) {
    emitError(err, { cli, target: target.target });
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}
