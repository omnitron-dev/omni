import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { vi } from 'vitest';

/** A disposable server owned by this test. It never reads a Redis URL or opens a TCP port. */
export async function privateRedis(binary: string | undefined) {
  if (!binary || !isAbsolute(binary)) throw new Error('TITAN_TEST_REDIS_BIN must be an absolute executable path');
  const directory = await mkdtemp(join(tmpdir(), 'redis-'));
  const socket = join(directory, 'redis.sock');
  const server = spawn(binary, [
    '--port', '0', '--unixsocket', socket, '--unixsocketperm', '700',
    '--save', '', '--appendonly', 'no', '--daemonize', 'no', '--loglevel', 'warning',
    // Even fast commands must be observable to verify which clients contended for a slot.
    '--slowlog-log-slower-than', '0',
  ], { cwd: directory, stdio: ['ignore', 'ignore', 'inherit'] });
  async function stop() {
    if (server.pid && server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, 'exit');
      server.kill('SIGTERM');
      const force = setTimeout(() => server.kill('SIGKILL'), 3_000);
      try { await stopped; } finally { clearTimeout(force); }
    }
    await rm(directory, { recursive: true, force: true });
  }
  try {
    await once(server, 'spawn');
    // bind(2) creates the socket path before listen(2) accepts clients.
    await vi.waitUntil(async () => {
      if (server.exitCode !== null || server.signalCode) throw new Error('Private Redis exited before startup');
      const probe = connect({ path: socket });
      try {
        await once(probe, 'connect');
        return true;
      } catch (error) {
        if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
        throw error;
      } finally { probe.destroy(); }
    }, { timeout: 5_000 });
    return { socket, pid: server.pid!, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
