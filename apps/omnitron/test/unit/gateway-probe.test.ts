import { randomUUID } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { gatewayProbe } from '../../src/infrastructure/gateway-probe.js';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import type { StackExecutionPlan } from '../../src/shared/dto/stack-execution.js';

const servers = new Set<ReturnType<typeof createServer>>();
afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  servers.clear();
});

async function fixture(respond: RequestListener) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.method + ' ' + request.url);
    respond(request, response);
  });
  servers.add(server);
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing test listener');
  const name = 'sample/deployed-b/store', manifestSha256 = 'f'.repeat(64);
  const http = { host: '127.0.0.1', port: address.port };
  const handle = new AppHandle({ name, bootstrap: 'bootstrap.js' }, 'bootstrap');
  handle.status = 'online';
  handle.topologyProcesses = [{ name: 'web', module: './web.js', transports: { http } }];
  const plan: StackExecutionPlan = { project: 'sample', stack: 'deployed-b', phase: 'running', revision: 1,
    apps: [{ name, generation: handle.generation }] };
  const state = { pid: 42, generation: handle.generation, manifestSha256, refreshed: () => {} };
  const probe = gatewayProbe({
    getHandle: () => handle,
    refreshObservation: async () => { state.refreshed(); },
    getApp: () => ({
      name, generation: state.generation, status: 'online', pid: state.pid, instances: 1, mode: 'bootstrap',
      cpu: 0, memory: 0, uptime: 1, port: null, critical: false, restarts: 0,
      processes: [{ name: 'web', type: 'server', pid: state.pid, status: 'online', cpu: 0, memory: 0,
        uptime: 1, restarts: 0, instances: 1, declaredInstances: 1 }],
      release: { state: 'confirmed', releaseId: 'sample', observedAt: new Date().toISOString(), artifactSha256: 'a'.repeat(64),
        manifestSha256: state.manifestSha256, basis: 'verified-launch', launchId: state.generation },
    }),
  }, plan, manifestSha256, [{ app: name, process: 'web', pid: state.pid, operations: ['catalog.read'] }]);
  const run = (signal = new AbortController().signal) => probe(name, 'web', randomUUID(), signal);
  return { requests, run, state, http };
}

it('uses only the reviewed process and returns the actual reply without deriving readiness from its health', async () => {
  const { run, http, state, requests } = await fixture((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ observed: request.headers['x-request-id'] }));
  });
  http.host = '0.0.0.0';
  await expect(run()).rejects.toThrow('listener changed');
  http.host = '127.0.0.1';
  const generation = state.generation;
  state.generation = randomUUID();
  await expect(run()).rejects.toThrow('listener changed');
  state.generation = generation;
  expect(requests).toEqual([]);
  const first = await run();
  expect(first).toEqual({ observed: expect.any(String) });
  expect(await run()).not.toEqual(first);
  http.port = http.port === 65535 ? 65534 : http.port + 1;
  await expect(run()).rejects.toThrow('listener changed');
  expect(requests).toEqual(['GET /readyz', 'GET /readyz']);
});

it.each(['port', 'pid', 'release'])('rejects a changed %s during the owner refresh', async change => {
  const { run, http, state } = await fixture((_, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  state.refreshed = () => {
    if (change === 'port') http.port++;
    if (change === 'pid') state.pid++;
    if (change === 'release') state.manifestSha256 = '0'.repeat(64);
  };
  await expect(run()).rejects.toThrow('listener changed');
});

it('refuses redirects and oversized streamed answers and honours cancellation', async () => {
  let attempt = 0;
  const controller = new AbortController();
  const { run, requests } = await fixture((_, response) => {
    if (++attempt === 1) {
      response.writeHead(307, { location: '/health', 'content-type': 'application/json' });
      response.end('{}');
    } else if (attempt === 2) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write(' '.repeat(32768));
      response.end('{}');
    } else controller.abort();
  });
  await expect(run()).rejects.toThrow('Invalid readiness response');
  await expect(run()).rejects.toThrow('Invalid readiness response');
  await expect(run(controller.signal)).rejects.toThrow();
  expect(requests).toEqual(['GET /readyz', 'GET /readyz', 'GET /readyz']);
});
