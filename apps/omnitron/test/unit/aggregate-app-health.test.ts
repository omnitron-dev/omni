import { describe, expect, it, vi } from 'vitest';
import { aggregateAppHealth, type AppHealthAnswer } from '../../src/health/index.js';
import { checkReadiness } from '../../src/health/readiness.js';
import { combineProcessHealth } from '../../src/orchestrator/app-health.js';

const pass = { name: 'cycle', status: 'pass' } as const;
const warn = { name: 'queue', status: 'warn' } as const;
const fail = { name: 'optional-feed', status: 'fail', message: 'Upstream unavailable' } as const;
const strict = { running: true };
const worker = { running: true, nonCritical: [fail.name] };

describe('aggregateAppHealth', () => {
  it('requires a live process and at least one observation', () => {
    expect(aggregateAppHealth(undefined, strict)).toEqual({ status: 'unhealthy', checks: [] });
    expect(aggregateAppHealth([], worker).status).toBe('unhealthy');
    expect(aggregateAppHealth([pass], { running: false }).status).toBe('unhealthy');
    expect(aggregateAppHealth([pass, pass], strict).status).toBe('healthy');
    expect(aggregateAppHealth([warn, pass], strict).status).toBe('degraded');
  });

  it('keeps a critical failure terminal in every position', () => {
    for (const checks of [[pass, warn, fail], [warn, fail, pass], [fail, pass, warn]]) {
      expect(aggregateAppHealth(checks, strict)).toEqual({ status: 'unhealthy', checks });
    }
  });

  it('preserves failures through the worker handoff for explicitly tolerated dependencies', () => {
    const checks = Object.freeze([Object.freeze(fail), pass]);
    const answer: AppHealthAnswer = aggregateAppHealth(checks, worker);
    expect(answer).toEqual({ status: 'degraded', checks });
    const app = combineProcessHealth([['worker', { status: answer.status, checks: answer.checks!, timestamp: 1 }]]);
    expect(app.status).toBe('degraded');
    expect(app.checks[0]).toEqual({ ...fail, name: 'worker: optional-feed' });
    expect(aggregateAppHealth(checks, { ...worker, running: false }).status).toBe('unhealthy');
    expect(aggregateAppHealth([...checks, { ...fail, name: 'optional-feed-v2' }], worker).status).toBe('unhealthy');
    expect(aggregateAppHealth([{ ...fail, status: 'unknown' as 'fail' }], worker).status).toBe('unhealthy');
  });

  it('keeps the classic readiness consumer strict without repeating any probes', async () => {
    const fetch = vi.fn(async (url: string) => new Response(null, { status: url.endsWith('/failed') ? 503 : 200 }));
    vi.stubGlobal('fetch', fetch);
    try {
      for (const names of [['failed', 'ok'], ['ok', 'failed']]) {
        const probes = names.map(name => ({ type: 'http' as const, name, url: `http://127.0.0.1:8080/${name}` }));
        const result = await checkReadiness({ probes }, '/');
        expect(result.status).toBe('unhealthy');
        expect(aggregateAppHealth(result.checks, strict).status).toBe(result.status);
      }
      expect(fetch).toHaveBeenCalledTimes(4);
    } finally { vi.unstubAllGlobals(); }
  });
});
