import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { privateRedis } from '../../titan-redis/test/fixtures/private-redis.js';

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
  const { createRedisClient } = await import('@omnitron-dev/titan-redis');
  const server = await privateRedis(binary);
  const { socket } = server;
  const peers: ChildProcess[] = [];
  const redis = createRedisClient({ path: socket, retryStrategy: () => null, commandTimeout: 2_000 });
  try {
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
    await server.stop();
    for (const [, reports] of await paired(Date.now(), 2)) {
      expect([...reports.values()].map(t => t.status)).toEqual(['end', 'end']);
      expect([...reports.values()].map(t => t.runs)).toEqual([0, 0]);
    }
    expect(duplicate).toBe(false);
  } finally {
    redis.disconnect();
    await Promise.all([...peers.map(stop), server.stop()]);
  }
  expect(peers.map(peer => peer.exitCode)).toEqual([0, 0]);
}, 45_000);
