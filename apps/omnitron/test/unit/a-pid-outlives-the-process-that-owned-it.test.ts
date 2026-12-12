/**
 * A pid in a file is a claim about the past.
 *
 * The daemon dies, the OS hands its number to whatever starts next, and a
 * SIGKILL aimed at "the daemon" lands on a stranger. `PidManager` has known
 * this since T#56 — `isRunning()` checks liveness AND the recorded argv
 * signature, and `cleanupStale()` treats "different process alive at this
 * pid" as stale.
 *
 * `daemonKill` reached past all of it: `readPid()` plus "is something alive
 * there". The recovery for the recycled case was written and never reached
 * from that path. `daemonStop` validated once and then waited twenty seconds
 * before escalating to SIGKILL on the number it had captured — and that
 * branch runs only when the daemon has NOT exited on its own, which is when
 * the file is most likely to be out of date.
 *
 * These tests are about `PidManager`, which is where the rule lives. The two
 * callers now both ask it.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PidManager } from '../../src/daemon/pid-manager.js';

import { readProcessLifetime } from '@omnitron-dev/common/process-identity';

vi.mock('@omnitron-dev/common/process-identity', async (original) => ({
  ...await original<typeof import('@omnitron-dev/common/process-identity')>(),
  readProcessLifetime: vi.fn(),
}));

const made: string[] = [];
function pidFileWith(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitron-pid-'));
  made.push(dir);
  const f = path.join(dir, 'daemon.pid');
  fs.writeFileSync(f, content);
  return f;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('PidManager tells "alive" from "ours"', () => {
  it('claims the pid when the signature matches this very process', () => {
    // `process.execPath` is in our own argv, so the signature matches.
    const f = pidFileWith(`${process.pid}\n${process.execPath}`);

    expect(new PidManager(f).isRunning()).toBe(true);
    expect(new PidManager(f).getPid()).toBe(process.pid);
  });

  it('refuses a live pid whose argv is somebody else', () => {
    // The recycled case: alive, but not the daemon.
    const f = pidFileWith(`${process.pid}\n/opt/not-the-daemon/bin/something-else`);

    expect(new PidManager(f).isRunning()).toBe(false);
    expect(new PidManager(f).getPid(), 'getPid must not hand back a stranger').toBeNull();
  });

  it('still reads the raw number, which is what diagnostics want', () => {
    const f = pidFileWith(`${process.pid}\n/opt/not-the-daemon/bin/something-else`);

    // `readPid` deliberately answers for a dead or recycled pid — the
    // difference between it and `getPid` is the whole point.
    expect(new PidManager(f).readPid()).toBe(process.pid);
  });

  it('treats a recycled pid as stale and cleans up', () => {
    const f = pidFileWith(`${process.pid}\n/opt/not-the-daemon/bin/something-else`);

    expect(new PidManager(f).cleanupStale()).toBe(true);
    expect(fs.existsSync(f), 'the file named a process that is not ours').toBe(false);
  });

  it('does not clean up a pidfile that is still right', () => {
    const f = pidFileWith(`${process.pid}\n${process.execPath}`);

    expect(new PidManager(f).cleanupStale()).toBe(false);
    expect(fs.existsSync(f)).toBe(true);
  });

  it('falls back to liveness alone for a legacy pid-only file', () => {
    // Backward compatibility, and the limit of the protection: without a
    // recorded signature there is nothing to compare against.
    const f = pidFileWith(`${process.pid}`);

    expect(new PidManager(f).isRunning()).toBe(true);
  });

  it('answers null for a pid that is simply gone', () => {
    // 2^22 + 1 — above every default pid_max, so it cannot be live.
    const f = pidFileWith(`4194305\n${process.execPath}`);

    expect(new PidManager(f).getPid()).toBeNull();
  });
});

describe('positive identification for signal delivery', () => {
  const pid = 4194305;
  const born = 'd742bbf4-4a05-4d4a-9b91-5a921131629a:100';
  function target() {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const file = pidFileWith(`${pid}\n/opt/runtime/daemon.js\n`);
    const match = vi.spyOn(PidManager, 'processArgvMatches').mockReturnValue(true);
    vi.mocked(readProcessLifetime).mockReturnValue({ state: 'alive', identity: born });
    return { file, manager: new PidManager(file), kill, match };
  }

  it.each(['1', '0', '-1', '+42', '12xyz', '2147483648'])('rejects unsafe PID %s', invalid => {
    expect(new PidManager(pidFileWith(invalid)).readPid()).toBeNull();
  });

  it('only signals a matching process, including when a new one has the same command', () => {
    const { manager, kill, match } = target();
    const identity = manager.signalIdentity(pid);
    manager.signal(pid, identity, 'SIGTERM');
    expect(match).toHaveBeenCalledWith(pid, '/opt/runtime/daemon.js', true);
    expect(kill).toHaveBeenCalledWith(pid, 'SIGTERM');
    vi.mocked(readProcessLifetime).mockReturnValue({ state: 'alive', identity: born + '1' });
    expect(() => manager.signal(pid, identity, 'SIGKILL')).toThrow('changed');
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('refuses unobservable identity, changed markers and unsigned legacy records', () => {
    const { file, manager, kill, match } = target();
    vi.mocked(readProcessLifetime).mockReturnValueOnce({ state: 'unknown' });
    expect(() => manager.signal(pid, born, 'SIGKILL')).toThrow('verify');
    fs.writeFileSync(file, '4194306\n/opt/runtime/daemon.js');
    expect(() => manager.signal(pid, born, 'SIGKILL')).toThrow('verify');
    match.mockRestore();
    fs.writeFileSync(file, String(pid));
    expect(() => manager.signal(pid, born, 'SIGKILL')).toThrow('verify');
    expect(kill).not.toHaveBeenCalled();
  });

  it('retains the PID record on EPERM, delayed exit or replacement', async () => {
    const { file, manager, kill } = target();
    kill.mockImplementationOnce(() => { throw Object.assign(Error('EPERM'), { code: 'EPERM' }); });
    expect(() => manager.signal(pid, born, 'SIGTERM')).toThrow('EPERM');
    const alive = vi.spyOn(PidManager, 'isProcessAlive').mockReturnValue(true);
    expect(await manager.awaitExit(pid, 0, '')).toBe(false);
    expect(manager.readPid()).toBe(pid);
    fs.writeFileSync(file, '4194306\n/new/unit');
    alive.mockReturnValue(false);
    expect(await manager.awaitExit(pid, 0, '')).toBe(true);
    expect(manager.readPid()).toBe(4194306);
  });

  it('refuses to unlink a regular file at the old socket path', () => {
    const { manager } = target();
    vi.spyOn(PidManager, 'isProcessAlive').mockReturnValue(false);
    const foreign = pidFileWith('other');
    expect(() => manager.cleanupStale(foreign)).toThrow('unverified');
    expect(fs.readFileSync(foreign, 'utf8')).toBe('other');
  });
});
