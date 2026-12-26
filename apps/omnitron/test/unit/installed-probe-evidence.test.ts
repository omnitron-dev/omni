import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { createConnection } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import type { ExecutionSnapshot } from '../../src/daemon/execution-host.js';
import { installedHttpTarget, observeInstalledFailures, retainedMeasurement, socketDescriptor } from '../../src/daemon/installed-probe-evidence.js';
import { connectedReadinessFailure } from '../../src/health/readiness.js';

const name = 'example/deployed/server';
const generation = 'launch';
const answer = { generation, timestamp: 1000, status: 'unhealthy' as const,
  checks: [{ name: 'readiness: api', status: 'fail' as const }] };
const probe = (port: number) => ({ name: 'api', type: 'http' as const, url: `http://127.0.0.1:${port}/health`, expect: { status: 'online' } });

function inventory(port = 8080) {
  const pid = process.pid;
  return {
    revision: 1, inventoryDigest: 'c'.repeat(64), capabilities: { installedStackStart: 1 },
    status: { phase: 'active', owner: { id: 'owner' }, controller: { ownerId: 'owner', epoch: 1 }, pending: null },
    devMode: false, watchEnabled: false, watchedApps: [],
    workers: [{ pid, info: { id: 'child', status: 'running', startTime: 100 } }],
    apps: [{ declaredReadiness: true, startedAt: 100,
      entry: { name, bootstrap: '/release/bootstrap.js', releaseRoot: '/release', cwd: '/release',
        readiness: { probes: [probe(port)] } },
      info: { name, generation, pid, mode: 'bootstrap', status: 'online', restarts: 0,
        release: { state: 'confirmed', launchId: generation, basis: 'verified-launch' },
        processes: [{ name: 'http', instances: 1, declaredInstances: 1, pid, restarts: 0, status: 'online' }] },
      children: [{ name: name + '/http', processId: 'child' }],
      topology: [{ name: 'http', transports: { http: { host: '127.0.0.1', port } } }],
    }],
  } as unknown as ExecutionSnapshot;
}

const servers: ReturnType<typeof createServer>[] = [];
async function listen(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as { port: number }).port;
}
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
  }
});

describe('independent HTTP failure observations for installed applications', () => {
  it('requires the same installed launch and an unambiguous, running supervised listener', () => {
    const source = inventory();
    expect(installedHttpTarget(source, name, answer)).toMatchObject({ pid: process.pid, port: 8080 });
    expect(installedHttpTarget(source, name, { ...answer, generation: 'previous' })).toBeUndefined();
    expect(installedHttpTarget(source, name, { ...answer, checks: [] })).toBeUndefined();
    const changes: ((s: ExecutionSnapshot) => void)[] = [
      s => { s.capabilities = { ...s.capabilities, readinessFailureSamples: 1 }; },
      s => { s.watchEnabled = true; },
      s => { s.watchedApps.push({ name, directory: '/release', generation, definitionRevision: 2 }); },
      s => { s.apps[0]!.entry.watch = 'src'; },
      s => { delete s.apps[0]!.info.release; },
      s => { s.apps[0]!.info.restarts++; },
      s => { s.apps[0]!.info.processes![0]!.restarts = 1; },
      s => { s.apps[0]!.info.processes![0]!.status = 'starting'; },
      s => { s.apps[0]!.children = null; },
      s => { s.apps[0]!.topology = null; },
      s => { s.apps[0]!.topology!.push(s.apps[0]!.topology![0]!); },
      s => { s.workers[0]!.pid = 1; },
      s => { s.workers[0]!.info.startTime = 0; },
      s => { s.apps[0]!.entry.readiness = { probes: [probe(8081)] }; },
      s => { s.apps[0]!.entry.readiness = { probes: [{ ...probe(8080), url: 'http://example.org:8080/health' }] }; },
      s => { s.apps[0]!.entry.readiness = { probes: [{ ...probe(8080), url: 'http://127.0.0.1:8080/admin' }] }; },
    ];
    for (const change of changes) {
      const next = inventory();
      change(next);
      expect(installedHttpTarget(next, name, answer), String(change)).toBeUndefined();
    }
  });

  it('does not accept stale snapshots, changed inventory, grant, watch set or listener identity', () => {
    const before = inventory();
    const next = inventory();
    expect(retainedMeasurement(before, next)).toBe(false);
    next.revision++;
    expect(retainedMeasurement(before, next)).toBe(true);
    expect(retainedMeasurement(before, { ...next, inventoryDigest: 'different' })).toBe(false);
    expect(retainedMeasurement(before, { ...next, watchedApps: [{ name }] as ExecutionSnapshot['watchedApps'] })).toBe(false);
    next.status.controller.epoch++;
    expect(retainedMeasurement(before, next)).toBe(false);
    const target = installedHttpTarget(before, name, answer)!;
    const row = `LISTEN 0 511 127.0.0.1:8080 0.0.0.0:* users:(("node",pid=${process.pid},fd=8))`;
    expect(socketDescriptor(row, target)).toBe('8');
    expect(socketDescriptor(row + '\n' + row, target)).toBeUndefined();
    expect(socketDescriptor(row, { ...target, pid: process.pid + 1 })).toBeUndefined();
    expect(socketDescriptor(row.replace('127.0.0.1', '0.0.0.0'), target)).toBeUndefined();
    const accepted = row.replace('LISTEN', 'ESTAB').replace('0.0.0.0:*', '127.0.0.1:45000');
    expect(socketDescriptor(accepted, target, 45000)).toBe('8');
    expect(socketDescriptor(accepted, target, 45001)).toBeUndefined();
  });

  it('checks a complete fresh reply on the already admitted socket and never follows a redirect', async () => {
    const peers: number[] = [];
    const port = await listen((req, res) => {
      peers.push(req.socket.remotePort!);
      if (peers.length === 1) res.writeHead(503).end();
      else if (peers.length === 2) res.end('{"status":"online"}');
      else if (peers.length === 3) res.writeHead(302, { Location: '/other' }).end();
      else res.end('{"status":"offline"}');
    });
    const check = async () => {
      const socket = createConnection({ host: '127.0.0.1', port });
      try {
        await once(socket, 'connect');
        const expected = socket.localPort;
        const value = await connectedReadinessFailure(probe(port), socket, AbortSignal.timeout(1000));
        expect(peers.at(-1)).toBe(expected);
        return value;
      } finally { socket.destroy(); }
    };
    expect(await check()).toMatchObject({ probe: 'api', measuredAt: expect.any(Number) });
    expect(await check()).toBeUndefined();
    expect(await check()).toMatchObject({ probe: 'api' });
    expect(await check()).toMatchObject({ probe: 'api' });
    expect(peers).toHaveLength(4);
  });

  it('refuses a query, then treats an incomplete 503 as unknown', async () => {
    let requests = 0;
    const port = await listen((_req, res) => {
      requests++;
      res.writeHead(503, { 'Content-Length': '64' });
      res.write('short');
      res.end();
    });
    const socket = createConnection({ host: '127.0.0.1', port });
    try {
      await once(socket, 'connect');
      expect(await connectedReadinessFailure({ ...probe(port), url: probe(port).url + '?extra' }, socket, AbortSignal.timeout(1000))).toBeUndefined();
      expect(requests).toBe(0);
      await expect(connectedReadinessFailure(probe(port), socket, AbortSignal.timeout(1000))).rejects.toThrow();
      expect(requests).toBe(1);
    } finally { socket.destroy(); }
  });

  it.runIf(process.platform === 'linux')('binds an actual Linux socket and ignores a changed watch', async () => {
    let requests = 0;
    const port = await listen((_req, res) => { requests++; res.writeHead(503).end(); });
    const source = inventory(port);
    let change = false;
    const owner = {
      async controlledOwnerSnapshot(grant?: ExecutionSnapshot['status']['controller']) {
        const value = structuredClone(source);
        if (grant) {
          value.revision++;
          if (change) value.watchEnabled = true;
        }
        return value;
      },
    };
    const run = () => observeInstalledFailures(owner, { [name]: answer });
    const [first, second] = await Promise.all([run(), run()]);
    expect(first[name]?.failedProbes).toMatchObject([{ probe: 'api' }]);
    expect(second[name]?.failedProbes).toEqual(first[name]?.failedProbes);
    expect(requests).toBe(1);
    change = true;
    expect((await run())[name]?.failedProbes).toBeUndefined();
    expect(requests).toBe(2);
  });
});
