import { afterEach, describe, expect, it, vi } from 'vitest';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DatabaseManager } from '../src/database.manager.js';
import type { DatabaseConnection } from '../src/database.types.js';

// Compile and execute the manager's actual SQL through Kysely. Only the
// driver's response is controlled here, including when it never comes back.
function makePool() {
  const execute = vi.fn(async (): Promise<void> => {});
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    async executeQuery() {
      await execute();
      return { rows: [] };
    },
    async *streamQuery() {
      throw new Error('Unexpected streaming query');
    },
  });
  const instance = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { instance, execute };
}

function holdQuery(pool: ReturnType<typeof makePool>) {
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  pool.execute.mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  return { started: started.promise, succeed: pending.resolve, fail: pending.reject };
}

describe('DatabaseManager health checks per pool', () => {
  let manager: DatabaseManager;

  afterEach(async () => {
    vi.useRealTimers();
    await manager.closeAll();
  });

  async function setup() {
    const config = { dialect: 'postgres', connection: 'unused' } as const;
    manager = new DatabaseManager(
      { connection: config, connections: { replica: config }, healthCheck: false },
      createNullLogger(),
    );
    const internal = manager as unknown as {
      createKyselyInstance(config: DatabaseConnection): Promise<ReturnType<typeof makePool>>;
      runHealthChecks(): Promise<void>;
      reconnect(name: string): Promise<void>;
    };
    const pools = new Map<string, ReturnType<typeof makePool>>();
    internal.createKyselyInstance = async ({ name }) => {
      const pool = makePool();
      pools.set(name!, pool);
      return pool;
    };
    await manager.init();
    for (const pool of pools.values()) pool.execute.mockClear();
    const failures = vi.fn();
    manager.on('database.error', failures);
    return {
      tick: () => internal.runHealthChecks(),
      internal,
      pool: (name = 'default') => pools.get(name)!,
      failures,
    };
  }

  it('shares SQL with manual checks and accounts once while the replica progresses independently', async () => {
    const { tick, pool, failures } = await setup();
    const primary = holdQuery(pool());
    const replica = holdQuery(pool('replica'));
    const first = tick();
    await Promise.all([primary.started, replica.started]);
    const second = tick();
    const manual = manager.checkConnectionHealth();
    replica.succeed();
    primary.fail(new Error('probe failed'));
    await Promise.all([first, second]);
    await expect(manual).resolves.toMatchObject({ healthy: false, error: 'probe failed' });
    expect(pool().execute).toHaveBeenCalledTimes(1);
    expect(pool('replica').execute).toHaveBeenCalledTimes(1);
    expect(failures).toHaveBeenCalledTimes(1);
    expect(manager.getHealthStatus().get('default')).toMatchObject({
      consecutiveFailures: 1, poolMetrics: { errorCount: 1 },
    });

    await tick();
    expect(pool().execute).toHaveBeenCalledTimes(2);
    expect(manager.getHealthStatus().get('default')?.consecutiveFailures).toBe(0);
  });

  it('discards an error after explicit close', async () => {
    const { tick, pool, failures } = await setup();
    const pending = holdQuery(pool());
    const check = tick();
    await pending.started;
    await manager.close();
    pending.fail(new Error('closed'));
    await check;
    expect(failures).not.toHaveBeenCalled();
    expect(manager.getHealthStatus().has('default')).toBe(false);
  });

  it('rejects the old answer while recovery still retains the disconnected entry', async () => {
    const { tick, pool, internal, failures } = await setup();
    const old = holdQuery(pool());
    const check = tick();
    await old.started;
    const manual = manager.checkConnectionHealth();
    const replacement = makePool();
    const opening = holdQuery(replacement);
    vi.spyOn(internal, 'createKyselyInstance').mockResolvedValueOnce(replacement);
    const restoring = internal.reconnect('default');
    await opening.started;
    old.fail(new Error('retired'));
    await check;
    await expect(manual).resolves.toMatchObject({ healthy: false, error: 'Connection changed during health check' });
    expect(failures).not.toHaveBeenCalled();
    expect(manager.isConnected()).toBe(false);
    opening.succeed();
    await restoring;
    expect(manager.isConnected()).toBe(true);
  });

  it.each(['success', 'failure'])('ignores late %s after a same-name replacement', async (outcome) => {
    const { tick, pool, internal, failures } = await setup();
    const old = holdQuery(pool());
    const check = tick();
    await old.started;
    const manual = manager.checkConnectionHealth();
    await internal.reconnect('default');
    const replacement = pool();
    replacement.execute.mockRejectedValueOnce(new Error('first')).mockRejectedValueOnce(new Error('second'));
    await tick();
    await tick();
    if (outcome === 'success') old.succeed();
    else old.fail(new Error('old pool'));
    await check;
    await expect(manual).resolves.toMatchObject({ healthy: false, error: 'Connection changed during health check' });
    expect(pool()).toBe(replacement);
    expect(failures).toHaveBeenCalledTimes(2);
    expect(manager.getHealthStatus().get('default')?.consecutiveFailures).toBe(2);
  });

  it('reaches the recovery threshold across deadlines without issuing another stalled query', async () => {
    const { tick, pool, failures } = await setup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const original = pool();
    const pending = holdQuery(original);
    for (let period = 1; period <= 3; period++) {
      const check = tick();
      await vi.advanceTimersByTimeAsync(5000);
      await check;
      expect(original.execute).toHaveBeenCalledTimes(1);
      expect(failures).toHaveBeenCalledTimes(period);
      if (period < 3) expect(pool()).toBe(original);
    }
    expect(pool()).not.toBe(original);
    expect(manager.getHealthStatus().get('default')).toMatchObject({ connected: true, consecutiveFailures: 0 });
    pending.fail(new Error('released by old driver'));
    await expect(manager.checkConnectionHealth()).resolves.toMatchObject({ healthy: true });
    expect(failures).toHaveBeenCalledTimes(3);
  });
});
