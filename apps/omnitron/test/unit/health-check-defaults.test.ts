/**
 * Defaults for a container health check.
 *
 * `IServiceHealthCheck` documents four: interval '30s', timeout '10s',
 * retries 5, startPeriod '30s'. Three of them were applied; the timeout got
 * the interval's, because one helper — `parseInterval = (s) => s ?? '30s'` —
 * served every duration field on the type. Its name said interval and its
 * default was the interval's, and it was called for the timeout too.
 *
 * That is not a cosmetic difference. Docker treats the timeout as the
 * deadline for a single probe and the interval as the gap between probes;
 * setting them equal lets probes overlap, and it delays the unhealthy
 * verdict on a wedged service by three times what the type promises.
 */

import { describe, it, expect } from 'vitest';

import { resolveServiceRequirement } from '../../src/infrastructure/service-resolver.js';
import type { IServiceHealthCheck, IServiceRequirement } from '../../src/infrastructure/types.js';

/** Minimal service that reaches `convertHealthCheck` with nothing set. */
function withHealthCheck(healthCheck: IServiceRequirement['healthCheck']): IServiceRequirement {
  return {
    ports: { main: 5432 },
    env: {},
    healthCheck,
    docker: { image: 'postgres:17-alpine' },
  } as IServiceRequirement;
}

describe('bounded JSON-RPC probes', () => {
  function probe(timeout?: string, options: Partial<NonNullable<IServiceHealthCheck['jsonrpc']>> = {}) {
    return resolveServiceRequirement('fixture', withHealthCheck({
      type: 'jsonrpc', target: 'ready', ...(timeout === undefined ? {} : { timeout }),
      jsonrpc: { port: 'main', method: 'ready', boundedProbe: true, ...options },
    }))!.healthCheck!;
  }

  it.each([
    [undefined, 2, 8], ['30s', 2, 24], ['1m2.5s', 2, 50], ['1s250ms', 0.5, 1],
    ['12500us', 0.005, 0.01], ['2ms', 0.001, 0.001],
  ] as const)('fits connection and transfer inside %s', (timeout, connect, total) => {
    const check = probe(timeout);
    expect(check).toMatchObject({ timeout: timeout ?? '10s', retries: 5, interval: '30s', startPeriod: '30s' });
    const command = check.test[1]!;
    expect(command).toMatch(/^exec curl -q /);
    expect(command).toContain(`--connect-timeout ${connect} --max-time ${total} `);
    expect(command).toContain('http://localhost:5432/json_rpc');
    expect(command).not.toMatch(/--retry|\|\|/);
  });

  it.each(['', '0s', '-10s', '1.99ms', '5', '4seconds', '2502h'])('rejects unrepresentable budget %s', timeout => {
    expect(() => probe(timeout)).toThrow(/duration|timeout/);
  });

  it('rejects ambiguous settings without embedding credentials in errors or in the native command', () => {
    const auth = { type: 'digest' as const, user: 'fixture-user', password: 'fixture-value' };
    const probeNetrcFile = '/run/secrets/health.netrc';
    for (const request of [{ auth }, { auth, probeNetrcFile: 'relative' }, { probeNetrcFile },
      { auth: { type: 'cookie' as const, file: '/tmp/fixture' }, probeNetrcFile }, { probeNetrcFile, boundedProbe: false },
      { requireResult: true, boundedProbe: false }, { requireResult: 'true' as unknown as boolean }]) {
      expect(() => probe('3s', request)).toThrow(/JSON-RPC/);
    }
    const command = probe('3s', { auth, probeNetrcFile, path: '' }).test[1]!;
    expect(command).toContain("--netrc-file '/run/secrets/health.netrc' --digest");
    expect(command).not.toContain('fixture-');
    expect(() => probe('3s', { port: 'missing' })).toThrow(/port/);
    expect(() => probe('3s', { path: 'relative' })).toThrow(/endpoint/);
  });
});

describe('health check defaults', () => {
  it('gives the probe deadline its own default, not the interval’s', () => {
    const resolved = resolveServiceRequirement(
      'pg',
      withHealthCheck({ type: 'command', target: 'pg_isready' })
    );

    expect(resolved?.healthCheck).toMatchObject({
      interval: '30s',
      timeout: '10s',
      retries: 5,
      startPeriod: '30s',
    });
  });

  it('applies the same defaults for every check type', () => {
    // The four branches of the switch are copies of one another, so a fix
    // applied to one and missed in another would look correct in review.
    for (const check of [
      { type: 'command', target: 'true' },
      { type: 'tcp', target: 'main' },
      { type: 'http', target: '/healthz' },
      { type: 'jsonrpc', target: 'get_info' },
    ] as const) {
      const resolved = resolveServiceRequirement('svc', withHealthCheck({ ...check }));
      expect(resolved?.healthCheck?.timeout, check.type).toBe('10s');
      expect(resolved?.healthCheck?.interval, check.type).toBe('30s');
      expect(resolved?.healthCheck?.retries, check.type).toBe(5);
    }
  });

  it('passes explicit values through untouched', () => {
    const resolved = resolveServiceRequirement(
      'pg',
      withHealthCheck({
        type: 'command',
        target: 'pg_isready',
        interval: '5s',
        timeout: '2s',
        retries: 30,
        startPeriod: '0s',
      })
    );

    expect(resolved?.healthCheck).toMatchObject({
      interval: '5s',
      timeout: '2s',
      retries: 30,
      startPeriod: '0s',
    });
  });
});
