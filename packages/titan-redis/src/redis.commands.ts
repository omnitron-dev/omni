import type { IRedisScanResult } from './redis.interfaces.js';

/** Accept both an injected Titan client and a standalone ioredis connection. */
interface ScanClient {
  scan(cursor: string, match: 'MATCH', pattern: string, count: 'COUNT', size: number): Promise<IRedisScanResult>;
}

/** Escape a literal portion of a Redis MATCH pattern before adding wildcards. */
export function escapeRedisGlob(literal: string): string {
  return literal.replace(/[\\*?[\]]/g, '\\$&');
}

function isCursor(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
}

/** @internal One cursor belongs to one node. A Cluster can route each SCAN to a different node. */
export async function scanRedisPage(
  client: ScanClient,
  cursor: string | number,
  pattern: string,
  count: number
): Promise<IRedisScanResult> {
  if ('nodes' in client && typeof client.nodes === 'function') {
    throw new Error('Redis Cluster requires a separate SCAN cursor per primary');
  }
  if (typeof client.scan !== 'function') throw new TypeError('Redis client does not support SCAN');
  if (typeof cursor === 'number' ? !Number.isSafeInteger(cursor) || cursor < 0 : !isCursor(cursor)) {
    throw new TypeError('Invalid Redis SCAN cursor');
  }
  if (typeof pattern !== 'string' || !Number.isSafeInteger(count) || count < 1) {
    throw new TypeError('Redis SCAN requires a string pattern and positive integer COUNT');
  }

  const reply = await client.scan(String(cursor), 'MATCH', pattern, 'COUNT', count);
  if (!Array.isArray(reply) || reply.length !== 2 || !isCursor(reply[0]) || !Array.isArray(reply[1])) {
    throw new Error('Malformed Redis SCAN reply');
  }
  if (reply[0] !== '0' && reply[0] === String(cursor)) {
    throw new Error('Redis SCAN cursor did not advance');
  }
  for (const key of reply[1]) {
    if (typeof key !== 'string') throw new Error('Malformed Redis SCAN key');
  }
  return reply;
}

/**
 * Yield nonempty pages of physical keys from one node. COUNT is a hint.
 * Callers must tolerate duplicates and supply any physical key prefix.
 */
export async function* scanRedisKeys(client: ScanClient, pattern: string, count = 100): AsyncGenerator<string[]> {
  let cursor = '0';
  do {
    const [next, keys] = await scanRedisPage(client, cursor, pattern, count);
    cursor = next;
    if (keys.length) yield keys;
  } while (cursor !== '0');
}

/**
 * Verify all command replies against the number queued before exec().
 * A failed command may have successful siblings. Never replay the batch here.
 */
export function assertRedisPipelineResults(
  results: unknown,
  expectedCount: number
): asserts results is Array<[null, unknown]> {
  if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) {
    throw new TypeError('Invalid Redis pipeline command count');
  }
  if (!Array.isArray(results) || results.length !== expectedCount) {
    throw new Error('Missing or unexpected Redis pipeline replies');
  }
  for (const [index, reply] of results.entries()) {
    if (Array.isArray(reply) && reply[0] instanceof Error) {
      throw new Error('Redis pipeline command ' + (index + 1) + ' failed', { cause: reply[0] });
    }
    if (!Array.isArray(reply) || reply.length !== 2 || reply[0] !== null || reply[1] === undefined) {
      throw new Error('Malformed Redis pipeline reply ' + (index + 1));
    }
  }
}
