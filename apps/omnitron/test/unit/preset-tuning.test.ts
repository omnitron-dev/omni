/**
 * The tuning block in a service config reaches the container.
 *
 * `PostgresServiceConfig.config` declared six settings with documented
 * defaults; the preset hardcoded `max_connections` and `shared_buffers` into
 * `defaultDocker.command` and read the block nowhere. An operator who raised
 * `sharedBuffers` to 4GB in omnitron.stacks.json got 256MB and no word about
 * it — the value was carried as far as `_presetConfig` and handed only to
 * `postProvision`, which reads `databases`.
 *
 * Redis was the same shape with a sharper edge: `maxmemory` was never passed
 * at all, so an eviction policy was configured against no ceiling and
 * therefore never evicted.
 */

import { describe, it, expect } from 'vitest';

import { postgresPreset } from '../../src/infrastructure/presets/postgres.js';
import { redisPreset } from '../../src/infrastructure/presets/redis.js';
import { createDefaultRegistry } from '../../src/infrastructure/presets/index.js';
import { normalizeInfraConfig } from '../../src/infrastructure/config-normalizer.js';
import { resolveServiceRequirement } from '../../src/infrastructure/service-resolver.js';
import { containerSpecHash } from '../../src/infrastructure/container-runtime.js';

it('retains identical container receipts when service setup wraps the tuning block', () => {
  const config = { maxConnections: 40, sharedBuffers: '64MB', logMinDurationStatement: -1 };
  const cache = { maxmemory: '128mb', maxmemoryPolicy: 'noeviction' };
  const databases = { example: { extensions: ['pg_trgm'] } };
  const registry = createDefaultRegistry();
  const shorthand = normalizeInfraConfig({ postgres: { databases, config }, redis: { config: cache } }, registry);
  const requests = normalizeInfraConfig({ services: {
    postgres: { preset: 'postgres', config: { databases, config } },
    redis: { preset: 'redis', config: { config: cache } },
  } }, registry);
  expect(requests['postgres']!._presetConfig?.['databases']).toEqual(databases);
  for (const name of ['postgres', 'redis']) {
    const actual = resolveServiceRequirement(name, requests[name]!)!;
    const expected = resolveServiceRequirement(name, shorthand[name]!)!;
    expect(actual.command).toEqual(expected.command);
    expect(containerSpecHash(actual)).toBe(containerSpecHash(expected));
  }
});

it('rejects conflicting or malformed database options before planning a replacement', () => {
  const registry = createDefaultRegistry();
  for (const config of [{ maxmemory: '256mb', config: { maxmemory: '1gb' } }, { config: [] },
    { config: null }, { appendonly: 'false' }, { config: { config: { maxmemory: '1gb' } } }]) {
    expect(() => registry.expand('cache', { preset: 'redis', config })).toThrow(/config|appendonly/);
  }
  const request = registry.expand('cache', { preset: 'redis', config: { config: { appendonly: 'no' } } });
  expect(request.docker?.command?.slice(0, 3)).toEqual(['redis-server', '--appendonly', 'no']);
});

it('keeps tuning and database setup together through the public infrastructure declarations', () => {
  const services = normalizeInfraConfig({
    postgres: { databases: {}, config: { maxConnections: 91, logMinDurationStatement: 0 } },
    redis: { config: { maxmemory: '2gb', maxmemoryPolicy: 'noeviction', appendonly: false } },
  }, createDefaultRegistry());
  expect(resolveServiceRequirement('postgres', services['postgres']!)?.command)
    .toEqual(expect.arrayContaining(['max_connections=91', 'log_min_duration_statement=0']));
  expect(services['postgres']!._presetConfig?.['databases']).toEqual({});
  expect(resolveServiceRequirement('redis', services['redis']!)?.command)
    .toEqual(['redis-server', '--appendonly', 'no', '--maxmemory-policy', 'noeviction', '--maxmemory', '2gb']);
  const explicit = normalizeInfraConfig({ services: {
    cache: { preset: 'redis', config: { maxmemory: '2gb', maxmemoryPolicy: 'noeviction', appendonly: false } },
    store: { preset: 'postgres', config: { maxConnections: 91, logMinDurationStatement: 0 } },
  } }, createDefaultRegistry());
  expect(explicit['cache']!.docker!.command).toEqual(services['redis']!.docker!.command);
  expect(explicit['store']!.docker!.command).toEqual(services['postgres']!.docker!.command);
});

it('carries first-probe budgets through presets, requirements and stack overrides', () => {
  const services = normalizeInfraConfig({
    redis: {}, services: { index: { preset: 'redis', startupTimeout: 450_000, critical: false } },
  }, createDefaultRegistry());
  expect(resolveServiceRequirement('redis', services['redis']!)?.startupTimeout).toBe(1_800_000);
  expect(resolveServiceRequirement('index', services['index']!)).toMatchObject({ startupTimeout: 450_000, critical: false });
  expect(resolveServiceRequirement('index', services['index']!, { startupTimeout: 90_000 })?.startupTimeout).toBe(90_000);
  for (const startupTimeout of [-1, 0, NaN, 0.1, 86_400_001]) {
    expect(() => resolveServiceRequirement('index', { ...services['index']!, startupTimeout })).toThrow(/startupTimeout/);
  }
});

it('passes database credentials as data and authenticates the Redis server and its health check with the same value', () => {
  const registry = createDefaultRegistry();
  const value = "fixture 'password' with spaces and $()";
  const redis = registry.expand('redis', { preset: 'redis', secrets: { password: value } });
  expect(redis.docker?.command?.slice(-2)).toEqual(['--requirepass', value]);
  expect(redis.docker?.environment?.['REDISCLI_AUTH']).toBe(value);
  expect(redis.healthCheck?.target).not.toContain(value);
  expect(redis.healthCheck?.target).toContain('PONG');
  expect(() => registry.expand('redis', { preset: 'redis', secrets: { password: value },
    docker: { command: ['redis-server', '--requirepass', 'different'] } })).toThrow('disagree');
  const pg = registry.expand('postgres', { preset: 'postgres', secrets: { user: value } });
  expect(pg.docker?.environment?.['POSTGRES_USER']).toBe(value);
  expect(pg.healthCheck?.target).toContain('"$POSTGRES_USER"');
  expect(pg.healthCheck?.target).not.toContain(value);
});

/** `['-c', 'k=v']` pairs → `{ k: 'v' }`. */
function settings(command: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < command.length - 1; i++) {
    if (command[i] !== '-c') continue;
    const [k, ...rest] = command[i + 1]!.split('=');
    out[k!] = rest.join('=');
  }
  return out;
}

/** `['--flag', 'value']` pairs → `{ flag: 'value' }`. */
function flags(command: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < command.length - 1; i++) {
    const arg = command[i]!;
    if (arg.startsWith('--')) out[arg.slice(2)] = command[i + 1]!;
  }
  return out;
}

describe('postgres tuning', () => {
  it('passes the operator’s values through to the server', () => {
    const cmd = postgresPreset.buildCommand!({
      config: { maxConnections: 500, sharedBuffers: '4GB', workMem: '64MB' },
    });

    expect(settings(cmd)).toMatchObject({
      max_connections: '500',
      shared_buffers: '4GB',
      work_mem: '64MB',
    });
  });

  it('keeps the documented defaults when nothing is configured', () => {
    const s = settings(postgresPreset.buildCommand!({}));

    expect(s['max_connections']).toBe('200');
    expect(s['shared_buffers']).toBe('256MB');
    expect(s['log_min_duration_statement']).toBe('1000');
  });

  it('omits the settings that have no default rather than inventing one', () => {
    // Unset means "let postgres decide", which beats a number chosen without
    // knowing the machine.
    const s = settings(postgresPreset.buildCommand!({}));

    expect(s).not.toHaveProperty('effective_cache_size');
    expect(s).not.toHaveProperty('work_mem');
    expect(s).not.toHaveProperty('maintenance_work_mem');
  });

  it('honours -1 and 0, which a truthiness test would have swallowed', () => {
    // -1 disables slow-query logging and is a value an operator may mean.
    // `cfg.x || default` would restore 1000 for both and say nothing.
    expect(settings(postgresPreset.buildCommand!({ config: { logMinDurationStatement: -1 } }))[
      'log_min_duration_statement'
    ]).toBe('-1');
    expect(settings(postgresPreset.buildCommand!({ config: { logMinDurationStatement: 0 } }))[
      'log_min_duration_statement'
    ]).toBe('0');
  });

  it('keeps the connection-leak guards out of the operator’s reach', () => {
    // These protect the daemon from its own clients; they are not tuning.
    const s = settings(postgresPreset.buildCommand!({ config: { maxConnections: 10 } }));

    expect(s['idle_in_transaction_session_timeout']).toBe('60000');
    expect(s['tcp_keepalives_idle']).toBe('60');
  });

  it('matches the fallback command when nothing is configured', () => {
    // `defaultDocker.command` is what runs on any path that does not call
    // the builder, so the two must not drift apart.
    expect(settings(postgresPreset.buildCommand!({}))).toEqual(
      settings(postgresPreset.defaultDocker.command!)
    );
  });
});

describe('redis tuning', () => {
  it('sets the memory ceiling it was given', () => {
    // The one setting that was never passed at all.
    expect(flags(redisPreset.buildCommand!({ config: { maxmemory: '2gb' } }))['maxmemory']).toBe('2gb');
  });

  it('passes no ceiling when none is configured', () => {
    expect(redisPreset.buildCommand!({})).not.toContain('--maxmemory');
  });

  it('uses the eviction policy that actually runs, not the one that was documented', () => {
    // The type said 'noeviction'; the preset hardcoded 'allkeys-lru'. The two
    // say opposite things about what happens when memory fills.
    expect(flags(redisPreset.buildCommand!({}))['maxmemory-policy']).toBe('allkeys-lru');
    expect(flags(redisPreset.buildCommand!({ config: { maxmemoryPolicy: 'noeviction' } }))[
      'maxmemory-policy'
    ]).toBe('noeviction');
  });

  it('can be told to turn append-only off', () => {
    expect(flags(redisPreset.buildCommand!({ config: { appendonly: false } }))['appendonly']).toBe('no');
    expect(flags(redisPreset.buildCommand!({ config: { appendonly: true } }))['appendonly']).toBe('yes');
    expect(flags(redisPreset.buildCommand!({}))['appendonly']).toBe('yes');
  });

  it('matches the fallback command when nothing is configured', () => {
    expect(redisPreset.buildCommand!({})).toEqual(redisPreset.defaultDocker.command);
  });
});
