import { strict as assert } from 'node:assert';
import { createHistogram } from 'node:perf_hooks';
import { Writable } from 'node:stream';
import { it } from 'vitest';
import { Public, Service } from '../../src/decorators/core.js';
import { Netron, TransportRequestLimiter } from '../../src/netron/index.js';
import { HttpTransport } from '../../src/netron/transport/http/index.js';
import { createRequestMessage } from '../../src/netron/transport/http/types.js';
import { createStreamLogger } from './test-utils.js';

const name = 'ReadLoad@1.0.0';

@Service(name)
class ReadProbe {
  calls = 0;

  @Public()
  async read(sequence: number): Promise<number> {
    this.calls++;
    return sequence;
  }
}

// A small smoke test for CI. Opt in to one million simultaneous *limiter windows*.
// Only the local listener below accepts a synthetic identity selected by the test.
it('serves distinct HTTP RPC readers and enforces per-reader and shared budgets before dispatch', async () => {
  const users = Number(process.env['TITAN_RPC_LOAD_USERS'] ?? 256);
  assert.ok(Number.isSafeInteger(users) && users >= 128 && users <= 1_000_000);
  const workers = 64;
  const limiter = new TransportRequestLimiter({
    enabled: true, windowMs: 1_200_000, maxRequests: 1, globalMaxRequests: users,
    keyGenerator: request => request.headers.get('x-test-reader') ?? 'missing',
  });
  const logger = createStreamLogger(new Writable({ write(_chunk, _encoding, next) { next(); } }), 'silent');
  const server = new Netron(logger);
  const probe = new ReadProbe();
  server.registerTransport('http', () => new HttpTransport());
  server.registerTransportServer('http', {
    name: 'http', options: { host: '127.0.0.1', port: 0, requestLimiter: limiter },
  });
  await server.start();
  try {
    await server.peer.exposeService(probe);
    const url = 'http://127.0.0.1:' + server.transportServers.get('http')!.port + '/netron/invoke';
    const latency = createHistogram();
    let next = 0, completed = 0, active = 0, peak = 0;
    const abort = new AbortController();
    const invoke = async (i: number) => {
      const message = createRequestMessage(name, 'read', [i]);
      return fetch(url, {
        method: 'POST', signal: abort.signal,
        headers: { 'Content-Type': 'application/json', 'x-test-reader': 'reader-' + i },
        body: JSON.stringify(message),
      });
    };
    const worker = async () => {
      while (next < users && !abort.signal.aborted) {
        const i = next++;
        peak = Math.max(peak, ++active);
        const begin = performance.now();
        const response = await invoke(i);
        const data = await response.json();
        assert.equal(response.status, 200);
        assert.equal(data.success, true);
        assert.equal(data.data, i);
        latency.record(Math.max(1, Math.round(1000 * (performance.now() - begin))));
        active--;
        if (++completed % 100_000 === 0) process.stdout.write('RPC completed ' + completed + '\n');
      }
    };
    const start = performance.now();
    const runs = Array.from({ length: workers }, worker);
    try {
      await Promise.all(runs);
    } catch (error) {
      abort.abort();
      await Promise.allSettled(runs);
      throw error;
    }
    const seconds = (performance.now() - start) / 1000;
    assert.equal(completed, users);
    assert.equal(peak, workers);
    // Charge neither budget on a refusal. Half are repeats and half are new keys.
    await Promise.all(Array.from({ length: workers }, async (_, i) => {
      const response = await invoke(i % 2 ? i : users + i);
      await response.arrayBuffer();
      assert.equal(response.status, 429);
      assert.ok(Number(response.headers.get('retry-after')) > 0);
    }));
    assert.equal(probe.calls, users);
    const stats = limiter.getStats();
    assert.equal(stats.activeClients, users);
    assert.deepEqual(stats.totals, {
      admitted: users, refunded: 0, clientRefusals: workers / 2, globalRefusals: workers / 2,
    });
    if (users >= 10_000) process.stdout.write(JSON.stringify({
      users, peak, seconds, callsPerSecond: Math.round(users / seconds), ...stats.totals,
      p50ms: latency.percentile(50) / 1000, p95ms: latency.percentile(95) / 1000,
      p99ms: latency.percentile(99) / 1000, maxMs: latency.max / 1000,
      heapUsedMiB: Math.round(process.memoryUsage().heapUsed / 2 ** 20),
      rssMiB: Math.round(process.memoryUsage.rss() / 2 ** 20),
    }) + '\n');
    limiter.cleanup(Date.now() + 1_200_000);
    assert.equal(limiter.getStats().activeClients, 0);
  } finally {
    await server.stop();
    limiter.destroy();
  }
}, 1_200_000);
