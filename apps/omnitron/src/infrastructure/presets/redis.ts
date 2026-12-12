/**
 * Redis/Valkey/KeyDB Service Preset
 *
 * Works with Redis, Valkey, KeyDB, Dragonfly — any Redis-compatible store.
 * Override `image` for alternative implementations: { preset: 'redis', image: 'valkey/valkey:8' }
 */

import type { IServicePreset } from './types.js';
import type { RedisServiceConfig } from '../types.js';

function buildCommand({ config: cfg = {} }: Pick<RedisServiceConfig, 'config'>): string[] {
  const command = ['redis-server'];
  const { appendonly = true } = cfg;
  if (typeof appendonly !== 'boolean' && appendonly !== 'yes' && appendonly !== 'no') {
    throw new Error('Redis appendonly must be a boolean, yes or no');
  }
  command.push('--appendonly', appendonly === false || appendonly === 'no' ? 'no' : 'yes');
  command.push('--maxmemory-policy', cfg.maxmemoryPolicy ?? 'allkeys-lru');
  // No default. An eviction policy without a memory ceiling never evicts,
  // so `maxmemory` was the one setting here that mattered — and it was the
  // one the preset never passed at all, whatever the config said.
  if (cfg.maxmemory) command.push('--maxmemory', cfg.maxmemory);
  return command;
}

export const redisPreset: IServicePreset = {
  name: 'redis',
  type: 'cache',
  defaultImage: 'redis:7-alpine',
  defaultPorts: { main: 6379 },
  // Loading a persistent data set can outlive Docker's initial health retries.
  defaultStartupTimeout: 30 * 60_000,
  defaultSecrets: {},

  defaultHealthCheck: {
    // The naive `redis-cli ping` exits 0 even when redis is still
    // loading its RDB and replies "LOADING Redis is loading the dataset
    // in memory" — Docker's HEALTHCHECK then marks the container healthy
    // and apps that try to connect get told their commands aren't
    // accepted yet. The grep below requires the literal "PONG" reply,
    // which redis only sends once it has fully loaded.
    type: 'command',
    target: 'sh -c "redis-cli ping | grep -q PONG"',
    interval: '3s',
    timeout: '3s',
    retries: 30,
  },

  buildCommand,

  defaultDocker: {
    command: buildCommand({}),
    volumes: {
      data: { target: '/data', source: '' },
    },
  },

  generateEnvTemplates(): Record<string, string> {
    return {
      REDIS_URL: 'redis://${host}:${port:main}/0',
    };
  },
};
