/**
 * Six applications running on a node, reported as six stopped.
 *
 * `toStackInfo` builds a stack's app list from THIS daemon's orchestrator
 * handles. For a remote stack there are none: the applications run on the
 * nodes, under the node's own naming — `sample/deployed/main` — so every app
 * fell through to the "configured but not running" branch. Measured thirty
 * seconds after this same master installed, migrated and started them:
 *
 *     Stack sample/test: only 0/6 apps came online. Not online: main (stopped),
 *     storage (stopped), quotes (stopped), payments (stopped),
 *     messaging (stopped), geo (stopped)
 *
 * against a node answering `appsTotal: 6, appsOnline: 6` with 3001, 3002,
 * 3003, 3004, 3005 and 3007 listening. `stack start` exits 1 on that count,
 * so a correct deployment fails a script, and the console's stack page shows
 * the same six rows stopped.
 *
 * The nodes are asked over the mesh, the way everything else about a node is
 * asked. A node that cannot be asked leaves its apps as they were, with a
 * line saying why: "we could not ask" is not "they are down".
 */

import { describe, it, expect, vi } from 'vitest';

import { ProjectService } from '../../src/services/project.service.js';

const logger: any = {
  info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {},
  child() { return logger; },
};

const app = (name: string) => ({
  name,
  handleKey: `sample/test/${name}`,
  status: 'stopped' as const,
  pid: null,
  instances: 0,
  uptime: 0,
  restarts: 0,
  cpu: 0,
  memory: 0,
  port: null,
});

const info = (type: 'remote' | 'local') =>
  ({
    name: 'test',
    type,
    status: 'running',
    config: { type, apps: 'all', nodes: [{ host: '203.0.113.185', port: 9700 }] },
    nodes: [],
    apps: [app('main'), app('geo'), app('payments')],
    infrastructure: { ready: true, services: {} },
    portRange: null,
    startedAt: null,
    uptime: 0,
  }) as never;

/** What the node answers about itself. */
const nodeStatus = (apps: Array<{ name: string; status: string; port?: number }>) => ({
  version: '0.2.0',
  pid: 1,
  uptime: 1,
  totalCpu: 3,
  totalMemory: 4,
  apps: apps.map((a) => ({
    name: a.name,
    pid: 42,
    status: a.status,
    cpu: 1,
    memory: 2,
    uptime: 3,
    restarts: 0,
    instances: 1,
    port: a.port ?? null,
    mode: 'bootstrap',
    critical: false,
  })),
});

function service(invoke: (host: string, port: number, svc: string, method: string) => Promise<unknown>) {
  const orchestrator: any = { list: () => [], listHandleNames: () => [] };
  const stateStore: any = { selectProjectsSync: () => [], kvGetSync: () => null, save() {}, load: () => null, get: () => null, set() {} };
  const svc = new ProjectService(logger, orchestrator, stateStore) as unknown as {
    slaveConnector: unknown;
    withRemoteAppStatuses(project: string, info: never): Promise<{ apps: Array<{ name: string; status: string; port: number | null; handleKey: string }> }>;
  };
  svc.slaveConnector = { invokeOnSlave: invoke };
  return svc;
}

/** What the node answers about its containers. */
const nodeInfra = () => ({
  ready: true,
  services: {
    'sample-test-postgres': { name: 'sample-test-postgres', status: 'running', ports: { '5432': 5432 } },
    'sample-test-tor': { name: 'sample-test-tor', status: 'running', ports: {} },
  },
});

describe('a remote stack\'s infrastructure is on its nodes too', () => {
  it('does not renew process and health evidence when infrastructure takes 31 seconds to answer', async () => {
    const startedAt = '2026-11-10T00:00:00.000Z';
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(startedAt));
      const svc = service(async (_h, _p, service_, method) => {
        if (service_ === 'OmnitronInfra' && method === 'getState') {
          await Promise.resolve();
          vi.setSystemTime(Date.now() + 31_000);
          return nodeInfra();
        }
        if (method === 'getHealth') return { apps: { 'sample/deployed/main': { status: 'healthy', checks: [] } } };
        return nodeStatus([{ name: 'sample/deployed/main', status: 'online' }]);
      });
      const out = await svc.withRemoteAppStatuses('sample', info('remote'));
      expect(Date.now() - Date.parse(startedAt)).toBe(31_000);
      expect(out).toMatchObject({
        health: { observedAt: startedAt },
        placements: [{ observedAt: startedAt, appsObserved: true, infrastructureObserved: true }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the containers from the node', async () => {
    const svc = service(async (_h, _p, service_, method) =>
      service_ === 'OmnitronInfra' && method === 'getState' ? nodeInfra() : nodeStatus([]),
    );

    const out = (await svc.withRemoteAppStatuses('sample', info('remote'))) as unknown as {
      infrastructure: { ready: boolean; services: Record<string, { containerName: string; status: string }> };
    };

    expect(out.infrastructure.ready).toBe(true);
    // Named as the stack names them, not as the node prefixes them.
    expect(Object.keys(out.infrastructure.services).sort()).toEqual(['postgres', 'tor']);
    expect(out.infrastructure.services['postgres']!.containerName).toBe('sample-test-postgres');
  });

  it('projects only the current native probe fields from a node into stack status', async () => {
    const raw = nodeInfra();
    const startedAt = '2026-11-10T00:00:00Z', completedAt = '2026-11-10T00:00:05.789456123Z';
    const containerId = 'a'.repeat(64);
    Object.assign(raw.services['sample-test-postgres'], {
      containerId, startedAt, health: 'unhealthy', healthCheck: { completedAt, exitCode: -1, Output: 'private response' },
    });
    Object.assign(raw.services['sample-test-tor'], {
      containerId: 'b'.repeat(64), startedAt, health: 'starting', healthCheck: { completedAt: '2026-11-09T20:00:00Z', exitCode: 0 },
    });
    const svc = service(async (_h, _p, service_, method) =>
      service_ === 'OmnitronInfra' && method === 'getState' ? raw : nodeStatus([]),
    );
    const result = await svc.withRemoteAppStatuses('sample', info('remote'));
    expect(result).toMatchObject({ infrastructure: { ready: false, services: {
      postgres: { containerId, health: 'unhealthy', startedAt, healthCheck: { completedAt, exitCode: -1 } },
    } } });
    expect(result).not.toHaveProperty('infrastructure.services.tor.healthCheck');
    expect(JSON.stringify(result)).not.toContain('private response');

    Object.assign(raw.services['sample-test-postgres'], { containerId: containerId.slice(0, 12) });
    const unbound = await svc.withRemoteAppStatuses('sample', info('remote'));
    expect(unbound).not.toHaveProperty('infrastructure.services.postgres.healthCheck');
    expect(unbound).not.toHaveProperty('infrastructure.services.postgres.startedAt');
  });

  it('reads the containers when the node\'s state is gone', async () => {
    // A node's infra state is in memory: after its daemon restarts it
    // answers `null` until a master provisions the stack again, while the
    // containers keep running. Measured on the test node minutes after an
    // upgrade — "Infrastructure: not provisioned" beside six healthy
    // containers serving the portal over Tor.
    const svc = service(async (_h, _p, service_, method) => {
      if (service_ !== 'OmnitronInfra') return nodeStatus([]);
      if (method === 'getState') return null;
      return [
        { name: 'sample-test-postgres', status: 'running', ports: { '5432': 5432 } },
        { name: 'sample-test-redis', status: 'running', ports: {} },
        { name: 'other-stack-thing', status: 'running', ports: {} },
      ];
    });

    const out = (await svc.withRemoteAppStatuses('sample', info('remote'))) as unknown as {
      infrastructure: { ready: boolean; services: Record<string, unknown> };
    };

    // This stack's containers only — the node may run others.
    expect(Object.keys(out.infrastructure.services).sort()).toEqual(['postgres', 'redis']);
    expect(out.infrastructure.ready).toBe(true);
  });

  it('is not ready when one of those containers is not running', async () => {
    const svc = service(async (_h, _p, service_, method) => {
      if (service_ !== 'OmnitronInfra') return nodeStatus([]);
      if (method === 'getState') return null;
      return [
        { name: 'sample-test-postgres', status: 'running', ports: {} },
        { name: 'sample-test-tor', status: 'exited', ports: {} },
      ];
    });

    const out = (await svc.withRemoteAppStatuses('sample', info('remote'))) as unknown as {
      infrastructure: { ready: boolean; services: Record<string, { status: string }> };
    };

    expect(out.infrastructure.ready).toBe(false);
    expect(out.infrastructure.services['tor']!.status).toBe('stopped');
  });

  it('does not claim infrastructure readiness when the node cannot say', async () => {
    const svc = service(async (_h, _p, service_) => {
      if (service_ === 'OmnitronInfra') throw new Error('no route');
      return nodeStatus([]);
    });

    const out = (await svc.withRemoteAppStatuses('sample', info('remote'))) as unknown as {
      infrastructure: { ready: boolean };
    };

    expect(out.infrastructure.ready).toBe(false);
  });
});

describe('a remote stack is read from the machines it runs on', () => {
  it('takes each app\'s status from the node', async () => {
    const svc = service(async () =>
      nodeStatus([
        { name: 'sample/deployed/main', status: 'online', port: 3001 },
        { name: 'sample/deployed/geo', status: 'online', port: 3007 },
        { name: 'sample/deployed/payments', status: 'starting', port: 3004 },
      ]),
    );

    const out = await svc.withRemoteAppStatuses('sample', info('remote'));

    expect(out.apps.map((a) => `${a.name}:${a.status}`)).toEqual([
      'main:online',
      'geo:online',
      'payments:starting',
    ]);
    expect(out.apps[0]!.port).toBe(3001);
    // The node's own name for it, so a reader can find it there.
    expect(out.apps[0]!.handleKey).toBe('sample/deployed/main');
  });

  it('calls the stack running when its node runs every app', async () => {
    // The stack's own status is this master's memory of having started it,
    // and a daemon restart forgets it: measured a minute after an upgrade,
    // `Status: ○ stopped` above `Apps (6/6 online)` in one report.
    const svc = service(async (_h, _p, service_) =>
      service_ === 'OmnitronInfra'
        ? null
        : nodeStatus([
            { name: 'sample/deployed/main', status: 'online' },
            { name: 'sample/deployed/geo', status: 'online' },
            { name: 'sample/deployed/payments', status: 'online' },
          ]),
    );

    const out = (await svc.withRemoteAppStatuses('sample', info('remote'))) as unknown as { status: string };

    expect(out.status).toBe('running');
  });

  it('calls it degraded when some of them are not', async () => {
    const svc = service(async (_h, _p, service_) =>
      service_ === 'OmnitronInfra'
        ? null
        : nodeStatus([
            { name: 'sample/deployed/main', status: 'online' },
            { name: 'sample/deployed/geo', status: 'errored' },
          ]),
    );

    const out = (await svc.withRemoteAppStatuses('sample', info('remote'))) as unknown as { status: string };

    expect(out.status).toBe('degraded');
  });

  it('leaves the status alone when the node runs none of them', async () => {
    // A stack nobody has started reads `stopped`, and that is right.
    const svc = service(async () => nodeStatus([]));
    const stopped = { ...(info('remote') as unknown as Record<string, unknown>), status: 'stopped' } as never;

    const out = (await svc.withRemoteAppStatuses('sample', stopped)) as unknown as { status: string };

    expect(out.status).toBe('stopped');
  });

  it('leaves an app the node does not report', async () => {
    // The node answered; this app is genuinely not among what it runs.
    const svc = service(async () => nodeStatus([{ name: 'sample/deployed/main', status: 'online' }]));

    const out = await svc.withRemoteAppStatuses('sample', info('remote'));

    expect(out.apps.find((a) => a.name === 'geo')!.status).toBe('stopped');
  });

  it('does not call a node that cannot be asked "stopped"', async () => {
    // The most expensive mistake available here: reporting a deployment
    // failed because the master could not reach the machine.
    const svc = service(async () => {
      throw new Error('Missing required role');
    });

    const out = await svc.withRemoteAppStatuses('sample', info('remote'));

    expect(out.apps.map((a) => a.status)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(out.apps.map((a) => a.handleKey)).toEqual([
      'sample/test/main',
      'sample/test/geo',
      'sample/test/payments',
    ]);
  });

  it('asks nothing for a local stack', async () => {
    let asked = 0;
    const svc = service(async () => {
      asked += 1;
      return nodeStatus([]);
    });

    vi.spyOn(svc as unknown as ProjectService, 'getStack').mockReturnValue(info('local'));
    await svc.withRemoteAppStatuses('sample', info('local'));

    expect(asked).toBe(0);
  });

  it('reads process, infrastructure and health independently, listing containers only when needed', async () => {
    const calls: string[] = [];
    const answering = async (host: string, port: number, service_: string, method: string) => {
      calls.push(`${host}:${port} ${service_}.${method}`);
      return service_ === 'OmnitronInfra' ? nodeInfra() : nodeStatus([]);
    };

    await service(answering).withRemoteAppStatuses('sample', info('remote'));

    // The state answered, so the containers are not listed as well.
    expect(calls).toEqual([
      '203.0.113.185:9700 OmnitronDaemon.status',
      '203.0.113.185:9700 OmnitronInfra.getState',
      '203.0.113.185:9700 OmnitronDaemon.getHealth',
    ]);

    calls.length = 0;
    const emptyState = async (host: string, port: number, service_: string, method: string) => {
      calls.push(`${host}:${port} ${service_}.${method}`);
      if (service_ !== 'OmnitronInfra') return nodeStatus([]);
      return method === 'getState' ? null : [];
    };

    await service(emptyState).withRemoteAppStatuses('sample', info('remote'));

    expect(calls[3]).toBe('203.0.113.185:9700 OmnitronInfra.listContainers');
  });

  it('applies only the requested stack’s preservation verdict from a shared node inventory', async () => {
    const current = { scope: { project: 'sample', stack: 'test' }, resource: 'sample-test-postgres',
      code: 'infrastructure.preservation-drift', state: 'blocked', message: 'Approved generation changed.' };
    const foreign = { ...current, scope: { project: 'other', stack: 'test' }, resource: 'other-test-postgres' };
    const issues = [foreign];
    const svc = service(async (_host, _port, name) => name === 'OmnitronInfra'
      ? { ...nodeInfra(), ready: false, preservationIssues: issues } : nodeStatus([]));
    expect(await svc.withRemoteAppStatuses('sample', info('remote'))).toMatchObject({ infrastructure: { ready: true } });
    issues.push(current);
    const reading = await svc.withRemoteAppStatuses('sample', info('remote'));
    expect(reading).toMatchObject({ infrastructure: { ready: false, preservationIssues: [current] },
      placements: [{ errors: [current.resource + ': ' + current.message] }] });
    expect(JSON.stringify(reading)).not.toContain(foreign.resource);
  });
});
