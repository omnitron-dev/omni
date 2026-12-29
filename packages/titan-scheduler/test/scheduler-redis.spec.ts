import { fork, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { expect, it, vi } from 'vitest';

const binary = process.env['TITAN_TEST_REDIS_BIN'];
const worker = new URL('./fixtures/redis-scheduler.ts', import.meta.url);
interface Tick { slot: number; runs: number; status: string }

async function stop(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const stopped = once(child, 'exit');
  if (child.connected) child.disconnect();
  else child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 3_000);
  try { await stopped; } finally { clearTimeout(force); }
}

// Only a native executable is accepted. Never inherit a Redis endpoint or use Docker.
it.skipIf(binary === undefined)('SC-1: two scheduler processes share cron slots and skip fires during a Redis outage', async () => {
  if (!binary || !isAbsolute(binary)) throw new Error('TITAN_TEST_REDIS_BIN must be an absolute executable path');
  const { createRedisClient } = await import('@omnitron-dev/titan-redis');
  const directory = await mkdtemp(join(tmpdir(), 'sc1-'));
  const socket = join(directory, 'redis.sock');
  const server = spawn(binary, [
    '--port', '0', '--unixsocket', socket, '--unixsocketperm', '700',
    '--save', '', '--appendonly', 'no', '--daemonize', 'no', '--loglevel', 'warning',
    // Record even fast commands in this disposable server, so a silent peer cannot count as a contender.
    '--slowlog-log-slower-than', '0',
  ], { cwd: directory, stdio: ['ignore', 'ignore', 'inherit'] });
  const peers: ChildProcess[] = [];
  const redis = createRedisClient({ path: socket, retryStrategy: () => null, commandTimeout: 2_000 });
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
    await redis.connect();
    expect(await redis.info('server')).toContain(`process_id:${server.pid}\r\n`);

    const slots = new Map<number, Map<number, Tick>>();
    let duplicate = false;
    for (let i = 0; i < 2; i++) {
      const peer = fork(worker, [socket], { execArgv: ['--import', 'tsx/esm'] });
      peers.push(peer);
      peer.on('message', (tick: Tick) => {
        const reports = slots.get(tick.slot) ?? new Map<number, Tick>();
        if (reports.has(peer.pid!)) duplicate = true;
        reports.set(peer.pid!, tick);
        slots.set(tick.slot, reports);
      });
    }
    const paired = (after: number, count: number) => vi.waitUntil(() => {
      if (peers.some(peer => peer.exitCode !== null || peer.signalCode)) throw new Error('Scheduler exited early');
      const rows = [...slots].filter(([slot, reports]) => slot > after && reports.size === 2);
      return rows.length >= count && rows;
    }, { timeout: 12_000 });
    const healthy = await paired(0, 3);
    const entries = await redis.slowlog('GET', 128) as [number, number, number, string[]][];
    const commands = entries.map(row => row[3]);
    for (const [slot, reports] of healthy) {
      expect([...reports.values()].map(t => t.status)).toEqual(['ready', 'ready']);
      expect([...reports.values()].map(t => t.runs).sort()).toEqual([0, 1]);
      const key = `test:scheduler:fire:shared:${slot}`;
      // DistributedLockService issues EVAL script 1 key owner ttl.
      const attempts = commands.filter(args => args[0]?.toUpperCase() === 'EVAL' && args[3] === key);
      expect(attempts).toHaveLength(2);
      const owners = new Set(attempts.map(args => args[4]));
      expect(owners.size).toBe(2);
      expect([...owners]).toContain(await redis.get(key));
      // A late contender must still see the winner's lock after the handler returned.
      expect(await redis.pttl(key)).toBeGreaterThan(0);
    }

    redis.disconnect();
    await stop(server);
    for (const [, reports] of await paired(Date.now(), 2)) {
      expect([...reports.values()].map(t => t.status)).toEqual(['end', 'end']);
      expect([...reports.values()].map(t => t.runs)).toEqual([0, 0]);
    }
    expect(duplicate).toBe(false);
  } finally {
    redis.disconnect();
    await Promise.all([...peers, server].map(stop));
    await rm(directory, { recursive: true, force: true });
  }
  expect(peers.map(peer => peer.exitCode)).toEqual([0, 0]);
}, 45_000);
