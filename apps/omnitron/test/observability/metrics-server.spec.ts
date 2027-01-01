/**
 * MetricsServer smoke test — boots the http server on an ephemeral port,
 * issues a real GET /metrics, and checks the response is well-formed
 * Prometheus text. Also verifies /healthz and 404 for unknown paths.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { MemoryMetricsStorage, MetricsService } from '@omnitron-dev/titan-metrics';
import { MetricsServer } from '../../src/observability/metrics-server.js';
import { MetricsBridge } from '../../src/observability/metrics-bridge.js';

const noopLogger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child () {
    return this;
  },
} as unknown as ConstructorParameters<typeof MetricsServer>[0]['logger'];

async function fetchText(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('timeout')));
  });
}

describe('MetricsServer', () => {
  let server: MetricsServer;
  let port: number;
  const app = { name: 'main', status: 'online', cpu: 11, memory: 1024, uptime: 60, restarts: 0 };

  beforeAll(async () => {
    const metrics = new MetricsService({ appName: 'control', collection: { enabled: false } }, new MemoryMetricsStorage(64));
    const bridge = new MetricsBridge(metrics);
    bridge.attachOrchestrator({ list: () => [app] } as unknown as Parameters<MetricsBridge['attachOrchestrator']>[0]);
    bridge.recordJanitorSweep({
      swept: true,
      scannedAt: new Date(),
      forkWorkersAlive: 7,
      ownedPids: 7,
      orphansFound: 0,
      orphansKilled: 0,
      killErrors: 0,
    });
    // Bind ephemeral (port 0) and use the port the server actually got. The
    // old pickPort()→close→reuse dance raced other test files for the same
    // freed port and made this suite intermittently flaky.
    server = new MetricsServer({
      port: 0,
      host: '127.0.0.1',
      metrics,
      bridge,
      logger: noopLogger,
    });
    ({ port } = await server.start());
  });

  afterAll(async () => {
    await server.stop();
  });

  it('GET /metrics returns Prometheus text', async () => {
    const r = await fetchText(`http://127.0.0.1:${port}/metrics`);
    expect(r.status).toBe(200);
    expect(r.body).toContain('omnitron_workers_alive 7');
    expect(r.body).toContain('# HELP omnitron_workers_alive');
    expect(r.body).toContain('omnitron_app_cpu_percent{app="main"} 11');
    app.cpu = 42;
    const next = await fetchText(`http://127.0.0.1:${port}/metrics`);
    expect(next.status).toBe(200);
    expect(next.body).toContain('omnitron_app_cpu_percent{app="main"} 42');
  });

  it('GET /healthz returns ok', async () => {
    const r = await fetchText(`http://127.0.0.1:${port}/healthz`);
    expect(r.status).toBe(200);
    expect(r.body.trim()).toBe('ok');
  });

  it('GET /unknown returns 404', async () => {
    const r = await fetchText(`http://127.0.0.1:${port}/unknown`);
    expect(r.status).toBe(404);
  });
});
