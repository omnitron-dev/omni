/**
 * PID File Management
 *
 * Prevents duplicate daemons and enables daemon discovery.
 * Also handles stale PID/socket cleanup for robust restart.
 *
 * T#56 hardening — PID reuse detection
 * ------------------------------------
 * `process.kill(pid, 0)` only answers "is SOMETHING alive at this
 * pid", not "is OUR daemon alive at this pid". After a daemon crash
 * the kernel will eventually recycle the pid for an unrelated
 * process (a Chrome tab, a Node REPL, whatever). The old pid file
 * still pointed at it, so `omnitron up` falsely reported
 * "daemon already running" and refused to come up.
 *
 * Fix: write a signature alongside the pid (the daemon's argv[1] —
 * the entry-point script path). On read, after pid-alive, verify
 * the process at that pid actually has a matching argv. We read
 * argv via `/proc/<pid>/cmdline` on Linux and `ps -p <pid> -o args=`
 * on macOS / BSD; both are read-only and fast. If we can't tell
 * either way (privilege issue, exotic platform), fall back to the
 * pid-only check — strictly an improvement over the historical
 * behaviour.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readProcessLifetime, compareProcessLifetimes } from '@omnitron-dev/common/process-identity';
import { isProcessAlive } from '@omnitron-dev/titan/utils';

export class PidManager {
  constructor(private readonly pidFile: string) {}

  /** A retiring controller must never unlink the successor's marker. */
  removeOwned(): void {
    if (this.readPid() === process.pid) this.remove();
  }

  /**
   * Check if another daemon is already running.
   * Uses process.kill(pid, 0) to verify liveness AND argv signature
   * to verify the live process is actually the same daemon.
   */
  isRunning(): boolean {
    const pid = this.readPid();
    if (pid === null) return false;
    if (!PidManager.isProcessAlive(pid)) return false;
    // T#56: pid is alive — but is it actually OUR daemon? If we
    // recorded a signature and it doesn't match, treat as stale.
    const recordedSignature = this.readSignature();
    if (recordedSignature && !PidManager.processArgvMatches(pid, recordedSignature)) {
      return false;
    }
    return true;
  }

  /**
   * Get the PID of the running daemon (only if alive).
   */
  getPid(): number | null {
    const pid = this.readPid();
    if (pid === null) return null;
    return this.isRunning() && this.readPid() === pid ? pid : null;
  }

  /**
   * Get the raw PID from file (even if process is dead).
   * Useful for stale cleanup diagnostics.
   */
  readPid(): number | null {
    try {
      const raw = fs.readFileSync(this.pidFile, 'utf-8').trim();
      const firstLine = raw.split('\n')[0]?.trim() ?? '';
      if (!/^[1-9]\d*$/.test(firstLine)) return null;
      const pid = Number(firstLine);
      return Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff ? pid : null;
    } catch {
      return null;
    }
  }

  /**
   * Read the signature line from the pidfile, if present.
   * Returns null for legacy (pid-only) files.
   */
  private readSignature(): string | null {
    try {
      const raw = fs.readFileSync(this.pidFile, 'utf-8');
      const second = raw.split('\n')[1]?.trim();
      return second && second.length > 0 ? second : null;
    } catch {
      return null;
    }
  }

  /**
   * Write current process PID + signature using an atomic
   * `open(O_CREAT|O_EXCL)` — fails fast if another daemon already
   * holds the file. Pre-fix `isRunning()` then `writeFileSync` was a
   * TOCTOU race: two `omnitron up` invocations a millisecond
   * apart both passed the liveness check, the second overwrote the
   * first's marker, and then both tried to bind the Unix socket —
   * one died with EADDRINUSE, the other was left orphaned with no
   * legitimate caller. P1-L in the audit.
   *
   * Callers that want overwrite semantics (e.g., after the liveness
   * check confirmed the previous owner is dead and `cleanup()` has
   * run) should call `write({ overwrite: true })`.
   */
  write(options?: { overwrite?: boolean }): void {
    const dir = path.dirname(this.pidFile);
    fs.mkdirSync(dir, { recursive: true });
    const signature = PidManager.currentSignature();
    const content = `${process.pid}\n${signature}\n`;
    const flag = options?.overwrite ? 'w' : 'wx'; // 'wx' = O_CREAT | O_EXCL — fails if file exists
    try {
      fs.writeFileSync(this.pidFile, content, { encoding: 'utf-8', flag });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        // `cause` keeps `errno`, `syscall` and the resolved `path` — the
        // fields that tell a race from a permissions problem, and that say
        // which path was actually attempted when it differs from the
        // configured one. The sentence above is for the operator; this is for
        // whoever has to work out why the sentence is wrong.
        throw new Error(
          `PID file ${this.pidFile} already exists — another daemon is starting or crashed without cleanup. Run \`omnitron down\` or remove the file manually.`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  /**
   * Remove PID file
   */
  remove(): void {
    try {
      fs.unlinkSync(this.pidFile);
    } catch {
      // File may not exist
    }
  }

  /**
   * Clean up stale PID file and optionally a socket file.
   * Called when PID file exists but process is dead OR the live
   * process is a pid-reused stranger.
   * Returns true if stale state was found and cleaned.
   */
  cleanupStale(socketPath?: string): boolean {
    const rawPid = this.readPid();
    if (rawPid === null) return false;

    // T#56: treat both "no process alive" and "different process is
    // alive at this pid" as stale. The old logic only handled the
    // dead-process case, so a recycled pid sat in the file forever.
    if (this.isRunning() || this.readPid() !== rawPid) return false;

    // Keep the marker until its socket is retired so a new daemon cannot
    // acquire an empty slot and bind a replacement that we then unlink.
    if (socketPath) {
      const file = fs.lstatSync(socketPath, { throwIfNoEntry: false });
      if (file) {
        if (!file.isSocket() || (process.getuid && file.uid !== process.getuid())) {
          throw Error('Refusing to remove an unverified daemon socket');
        }
        if (this.readPid() !== rawPid) return false;
        fs.unlinkSync(socketPath);
      }
    }
    if (this.readPid() !== rawPid) return false;
    this.remove();
    return true;
  }

  /**
   * Check if a process with given PID is alive. Thin delegate to
   * the shared helper in `@omnitron-dev/titan/utils` — kept on
   * `PidManager` as a static so existing call sites continue to
   * work, but the actual semantic (EPERM-as-alive,
   * invalid-pid-as-dead) lives in one place. Pre-fix this
   * version caught ALL errors as dead and so mis-classified
   * processes owned by another uid (EPERM) as crashed —
   * potentially triggering false-positive restarts in
   * multi-tenant supervisors.
   */
  static isProcessAlive(pid: number): boolean {
    return isProcessAlive(pid);
  }

  /**
   * The signature this daemon will record in its pidfile. Currently
   * the absolute entry-point script path (argv[1]). Two daemon
   * processes with the same script path are treated as the same
   * service for pid-reuse purposes, which is the right granularity
   * for omnitron.
   */
  static currentSignature(): string {
    return process.argv[1] ?? '';
  }

  /**
   * Best-effort argv check against the recorded signature.
   *
   * Returns true if we positively verified a match, false if we
   * positively verified a mismatch (pid was reused), and — to err
   * on the safe side — true if we couldn't read argv at all. The
   * "unknown → assume same" fallback preserves the legacy behaviour
   * for platforms where we can't introspect the live process.
   */
  static processArgvMatches(pid: number, expectedSignature: string, strict = false): boolean {
    if (!expectedSignature) return !strict;

    // Linux: /proc/<pid>/cmdline is null-separated argv.
    if (process.platform === 'linux') {
      try {
        const buf = fs.readFileSync(`/proc/${pid}/cmdline`);
        const argv = buf.toString('utf-8').split('\0').filter(Boolean);
        return argv.includes(expectedSignature);
      } catch {
        return !strict;
      }
    }

    // macOS / BSD: shell out to `ps`. -o args= prints the command
    // line; bounded output, ms-scale, safe to call in this rare path.
    if (process.platform === 'darwin' || process.platform.includes('bsd')) {
      try {
        const res = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'args='], {
          encoding: 'utf-8',
          timeout: 2_000,
        });
        if (res.status === 0 && typeof res.stdout === 'string') {
          return (' ' + res.stdout.trim() + ' ').includes(' ' + expectedSignature + ' ');
        }
      } catch {
        /* fall through */
      }
      return !strict;
    }
    return !strict;
  }

  /** Liveness can block a duplicate start. A signal needs positive identity. */
  signalIdentity(pid: number): string {
    const lifetime = readProcessLifetime(pid);
    if (pid === process.pid || lifetime.state !== 'alive' || this.readPid() !== pid
      || !PidManager.processArgvMatches(pid, this.readSignature() ?? '', true) || this.readPid() !== pid) {
      throw Error('Cannot verify the daemon process and its PID record');
    }
    return lifetime.identity;
  }

  signal(pid: number, expected: string, signal: 'SIGTERM' | 'SIGKILL'): void {
    if (compareProcessLifetimes(expected, this.signalIdentity(pid)) !== 'same') {
      throw Error('Daemon process changed, refusing to signal its replacement');
    }
    process.kill(pid, signal);
  }

  /** A successful signal and a confirmed exit are distinct outcomes. */
  async awaitExit(pid: number, timeoutMs: number, socketPath: string): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (PidManager.isProcessAlive(pid)) {
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (this.readPid() === pid) this.cleanupStale(socketPath);
    return true;
  }
}
