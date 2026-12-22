import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defineSystem, type ProcessRateLimit } from '../../src/index.js';
import { definitionAsData, loadBootstrapConfig } from '../../src/orchestrator/bootstrap-loader.js';
import BootstrapProcess from '../../src/orchestrator/bootstrap-process.js';
import { linkFixtureDependencies } from '../helpers/installed-dependencies.js';

const listeners = {
  http: { host: '127.0.0.1', port: 8100 },
  websocket: { host: '127.0.0.1', port: 8101 },
};

function system(rateLimit: ProcessRateLimit) {
  return defineSystem({
    name: 'admission',
    version: '1.0.0',
    processes: [{ name: 'api', module: './module.mjs', transports: listeners, rateLimit }],
  });
}

describe('managed transport policy', () => {
  it('preserves a declarative policy through daemon metadata extraction', () => {
    const policy = { maxRequests: 0, globalMaxRequests: 10, windowMs: 750, trustProxy: false };
    expect(definitionAsData(system(policy))).toMatchObject({ processes: [{ rateLimit: policy }] });
  });

  it.each([
    { maxRequests: -1 }, { windowMs: 0 }, { globalMaxRequests: 1.5 },
    { maxRequests: Number.MAX_SAFE_INTEGER + 1 }, { trustProxy: 'false' },
    { keyGenerator: () => 'custom' }, { whitelist: [true] }, { enabled: null },
    { maxRequest: 10 }, new Map(), Object.defineProperty({}, 'maxRequests', { value: 0 }),
  ])('rejects a policy that cannot be enforced as declared (%#)', policy => {
    expect(() => system(policy as ProcessRateLimit)).toThrow(/rateLimit/);
  });

  it('rejects a misplaced per-listener policy and a budget without listeners', () => {
    const definition = system({});
    const misplaced = { ...listeners.http, rateLimit: { maxRequests: 1 } };
    const proc = { ...definition.processes[0]!, transports: { http: misplaced } };
    expect(() => defineSystem({ ...definition, processes: [proc] })).toThrow(/rateLimit/);
    expect(() => defineSystem({ ...definition, processes: [{ ...proc, transports: {} }] })).toThrow(/rateLimit/);
    const misplacedApp = { ...definition, rateLimit: { maxRequests: 10 } };
    expect(() => defineSystem(misplacedApp)).toThrow(/rateLimit/);
  });
});

describe('BootstrapProcess with live HTTP and WebSocket listeners', () => {
  let directory: string | undefined;
  let boot: BootstrapProcess | undefined;
  afterEach(async () => {
    try {
      await boot?.shutdown();
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
      directory = undefined;
      boot = undefined;
    }
  });

  it('refuses a raw export before a function can disappear from its metadata', async () => {
    directory = await mkdtemp(join(tmpdir(), 'managed-policy-'));
    const file = join(directory, 'bootstrap.mjs');
    await writeFile(file, `export default {name:'raw',processes:[{name:'api',transports:{http:{port:8181}},
      rateLimit:{keyGenerator: () => 'key'}}]};`);
    await expect(loadBootstrapConfig(file)).rejects.toThrow(/rateLimit/);
    await expect(loadBootstrapConfig(file, { freshModuleGraph: true })).rejects.toThrow(/rateLimit/);
  });

  async function start(rateLimit: ProcessRateLimit) {
    const definition = system(rateLimit);
    // Ask the OS for ephemeral ports only in the isolated listener fixture.
    const transports = definition.processes[0]!.transports!;
    transports.http!.port = 0;
    transports.websocket!.port = 0;
    directory = await realpath(await mkdtemp(join(tmpdir(), 'managed-admission-')));
    await linkFixtureDependencies(directory, ['@omnitron-dev/titan']);
    await writeFile(join(directory, 'module.mjs'),
      "import {Module} from '@omnitron-dev/titan'; class App {} Module({})(App); export default App;");
    const bootstrapPath = join(directory, 'bootstrap.mjs');
    await writeFile(bootstrapPath, `export default ${JSON.stringify(definitionAsData(definition))};`);
    boot = new BootstrapProcess();
    await boot.init({ bootstrapPath, processName: 'api' });
    const servers = Reflect.get(boot, 'app').netron.transportServers as Map<string, { port: number }>;
    const http = `http://127.0.0.1:${servers.get('http')!.port}`;
    const ws = servers.get('websocket')!.port;
    return {
      health: () => fetch(http + '/health', { signal: AbortSignal.timeout(5000) }),
      metrics: () => fetch(http + '/metrics', { signal: AbortSignal.timeout(5000) }),
      post: (path: string, body: string) => fetch(http + path, {
        method: 'POST', body, signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.42' },
      }),
      upgrade: () => new Promise<number | undefined>((resolve, reject) => {
        const req = request({
          hostname: '127.0.0.1', port: ws, path: '/ws', signal: AbortSignal.timeout(5000),
          headers: {
            Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          },
        });
        req.once('error', reject);
        req.once('response', res => { res.resume(); resolve(res.statusCode); });
        req.once('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
        req.end();
      }),
    };
  }

  it('charges an upgrade against HTTP before JSON parsing and leaves PM health independent', async () => {
    const server = await start({ maxRequests: 2 });
    expect(await server.upgrade()).toBe(101);
    expect((await server.health()).status).toBe(200);
    const limited = await server.post('/netron/invoke', '{');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await server.health()).status).toBe(429);
    expect((await server.metrics()).status).toBe(429);
    expect(await boot!.checkHealth()).toMatchObject({ status: 'healthy' });
  });

  it('charges extra batch items before dispatch and refuses the next WebSocket upgrade', async () => {
    const server = await start({ globalMaxRequests: 2, maxRequests: 10 });
    expect((await server.health()).status).toBe(200);
    const requests = ['a', 'b'].map(id => ({ id, service: 'Example', method: 'read', input: [] }));
    const response = await server.post('/netron/batch', JSON.stringify({ id: 'test', requests }));
    expect(response.status).toBe(429);
    expect(await server.upgrade()).toBe(429);
  });

  it('respects explicit opt-out for both transports', async () => {
    const server = await start({ enabled: false, maxRequests: 0 });
    expect((await server.health()).status).toBe(200);
    expect(await server.upgrade()).toBe(101);
  });
});
