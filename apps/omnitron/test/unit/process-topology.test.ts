import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defineRequestOnly, defineSystem, validateProcessTopology, type IProcessEntry } from '../../src/index.js';
import { verifyGatewayPorts } from '../../src/infrastructure/gateway-listeners.js';
import { clearCacheFor, loadBootstrapConfig } from '../../src/orchestrator/bootstrap-loader.js';
import { standbyTopology } from '../../src/orchestrator/standby-topology.js';

const worker = { name: 'worker', module: './worker.js' };
const http = { host: '127.0.0.1', port: 4100 };
const websocket = { host: '127.0.0.1', port: 4101 };
const api = { name: 'api', module: './api.js', transports: { http, websocket } };
const app = (...processes: IProcessEntry[]) => ({ name: 'sample', version: '1.0.0', processes });

describe('process topology preflight', () => {
  it('accepts independent workers, exposed providers and automatic pools without a fixed listener', () => {
    const input = app(api, { ...worker, instances: 4, env: { PORT: '4100' } }, {
      name: 'render', module: './render.js', topology: { expose: true }, instances: 2,
      scaling: { strategy: 'auto', maxInstances: 3 },
    });
    validateProcessTopology(input);
    expect(defineSystem(input).processes.map(p => p.instances ?? 1)).toEqual([1, 4, 2]);
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '2', null])(
    'rejects an invalid worker count (%#) before selecting singleton or pool', instances => {
      const input = app({ ...worker, instances: instances as number });
      expect(() => validateProcessTopology(input)).toThrow('instances');
      expect(() => defineSystem(input)).toThrow('instances');
    });

  it('requires a real pool and a usable maximum for automatic scaling', () => {
    for (const [instances, maxInstances] of [[1, 4], [3, 2], [2, 2.5], [Number.MAX_SAFE_INTEGER, undefined]] as const) {
      const pooled = { ...worker, instances, scaling: { strategy: 'auto' as const, ...(maxInstances === undefined ? {} : { maxInstances }) } };
      expect(() => validateProcessTopology(app(pooled))).toThrow('maxInstances');
    }
  });

  it.each(['http', 'websocket'])('does not share a fixed %s socket among independent workers', protocol => {
    const transports = { [protocol]: { ...http, reusePort: true } };
    expect(() => defineSystem(app({ ...worker, instances: 2, transports }))).toThrow('requires instances: 1');
  });

  it('distinguishes bindings, including independent HTTP and WebSocket servers, without resolving DNS', () => {
    const pair = (a: string | undefined, b: string) => app(
      { ...api, transports: { http: { ...http, ...(a === undefined ? {} : { host: a }) } } },
      { ...worker, transports: { websocket: { ...http, host: b } } },
    );
    validateProcessTopology(pair('127.0.0.1', '127.0.0.2'));
    validateProcessTopology(pair('0.0.0.0', '::1'));
    for (const input of [
      pair(undefined, '127.0.0.1'), pair('127.0.0.1', '0.0.0.0'), pair('::', '::1'),
      pair('::1', '0:0:0:0:0:0:0:1'), pair('Host', 'host'),
      app({ ...api, transports: { http, websocket: http } }),
    ]) expect(() => validateProcessTopology(input)).toThrow('duplicate');
  });

  it('applies the same binding rules to supplied live listeners without guessing DNS', () => {
    const occupied = [{ name: 'live', transports: { websocket: http } }];
    expect(() => validateProcessTopology(app(api), { occupied })).toThrow('live');
    for (const host of ['127.0.0.2', '::1', 'localhost'])
      validateProcessTopology(app({ ...worker, transports: { http: { ...http, host } } }), { occupied });
  });

  it('allows reviewed gateway handoff with a fixed provider pool and an explicit return', () => {
    const provider = { ...worker, instances: 3, topology: { expose: true } };
    const input = app(api, provider);
    const processes = [api, provider].map(({ name, module }, i) =>
      ({ name, module, instances: i ? 3 : 1, provides: i ? ['Render'] : [], tasks: [] }));
    const next = defineRequestOnly(input, { portOffset: 100, processes });
    const binding = { ports: { api: http.port, ws: websocket.port }, offset: 100,
      container: 'f'.repeat(64), volume: 'sample-upstreams' };
    verifyGatewayPorts(binding, [input.processes], [next.processes]);
    const approved = processes.map(p => ({ ...p, sideEffects: 'none' as const }));
    const returned = standbyTopology(input.processes, { source: 'sample/deployed-b/web', replaces: 'previous',
      portOffset: 0, processes: approved }, [4200, 4201]);
    expect(returned).toEqual(input.processes);
    expect(() => defineRequestOnly(input, { portOffset: 1, processes })).toThrow('duplicate');
    expect(() => standbyTopology([{ ...api, instances: 2 }, provider], { portOffset: 100,
      processes: [{ ...approved[0]!, instances: 2 }, approved[1]!] })).toThrow('requires instances: 1');
  });

  it('checks raw exports in the worker and the fresh owner reader before hooks or modules run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'process-topology-'));
    const file = join(dir, 'bootstrap.mjs');
    try {
      for (const entry of [
        "{ name: 'worker', instances: 0 }",
        "{ name: 'worker', instances: 2, transports: { http: { port: 4100 } } }",
        "Object.defineProperty({ name: 'worker' }, 'instances', { value: 2 })",
      ]) {
        await writeFile(file, `export default {name:'sample', processes:[${entry}]};`);
        clearCacheFor(file);
        for (const freshModuleGraph of [false, true])
          await expect(loadBootstrapConfig(file, { freshModuleGraph })).rejects.toThrow(/instances|enumerable/);
      }
      const ephemeral = app({ ...worker, instances: 2, transports: { http: { port: 0 }, websocket: { port: 0 } } });
      expect(() => defineSystem(ephemeral)).toThrow('invalid HTTP port');
      await writeFile(file, `export default ${JSON.stringify(ephemeral)};`);
      await expect(loadBootstrapConfig(file, { freshModuleGraph: true })).resolves.toEqual(ephemeral);
    } finally {
      clearCacheFor(file);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
