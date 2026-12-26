import { describe, expect, it, vi } from 'vitest';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';
import { listenerPorts, standbyName, standbyReadiness, standbyTopology, verifyStandbyServices, type StandbyPermit } from '../../src/orchestrator/standby-topology.js';

const topology = [
  { name: 'api', module: 'api.js', transports: { http: { port: 8000 }, websocket: { port: 8001 } }, topology: { access: ['Render'] } },
  { name: 'render', module: 'render.js', instances: 2, topology: { expose: true } },
];
const permit: StandbyPermit = {
  source: 'sample/deployed/example', generation: 'source', sourceManifest: 'a'.repeat(64), expiresAt: Date.now() + 60000,
  installed: { artifactSha256: 'b'.repeat(64), entrySha256: 'c'.repeat(64), manifestSha256: 'd'.repeat(64),
    releaseId: 'release', treeSha256: 'e'.repeat(64) },
  portOffset: 100, processes: [
    { name: 'api', module: 'api.js', instances: 1, sideEffects: 'none', provides: [], tasks: [] },
    { name: 'render', module: 'render.js', instances: 2, sideEffects: 'none', provides: ['Render'], tasks: [] },
  ],
};

describe('owner standby admission', () => {
  it('probes the standby HTTP port without changing the source, dependency or websocket', () => {
    const http = (url: string) => ({ type: 'http' as const, url, name: url, expect: { status: 'online' } });
    const config = { intervalMs: 5000, probes: [
      http('http://127.0.0.1:8000/health'), http('http://localhost:8000/ready?x=a'),
      http('http://peer:8000/health'), http('http://127.0.0.1:8001/health'), http('http://127.0.0.1:7000/health'),
    ] };
    const source = structuredClone(config);
    const shifted = standbyTopology(topology, permit);
    const result = standbyReadiness(config, shifted, permit.portOffset);
    expect(result.probes).toEqual([
      { ...config.probes[0], url: 'http://127.0.0.1:8100/health' },
      { ...config.probes[1], url: 'http://127.0.0.1:8100/ready?x=a' }, ...config.probes.slice(2),
    ]);
    expect(config).toEqual(source);
    expect(standbyReadiness(config, topology, 0)).toEqual(source);
  });

  const returning = { ...permit, source: 'sample/deployed-b/example', replaces: 'stopped-a', portOffset: 0 };
  it('reclaims the original ports on loopback only for an explicit return to a stopped generation', () => {
    expect(standbyName(returning)).toBe('sample/deployed/example');
    const restored = standbyTopology(topology, returning, [8100, 8101]);
    expect(restored[0]?.transports).toEqual({
      http: { host: '127.0.0.1', port: 8000 }, websocket: { host: '127.0.0.1', port: 8001 },
    });
    expect(topology[0]?.transports?.http).toEqual({ port: 8000 });
    expect(() => standbyTopology(topology, returning, [8001])).toThrow('duplicate');
    expect(() => standbyTopology([{ ...topology[0]!, transports: {
      http: { port: 8000 }, websocket: { port: 8000 },
    } }, topology[1]!], returning)).toThrow('duplicate');
    const again = { ...permit, replaces: 'stopped-b' };
    expect(standbyName(again)).toBe('sample/deployed-b/example');
    expect(listenerPorts(standbyTopology(topology, again, [8000, 8001]))).toEqual([8100, 8101]);
  });
  it('rejects offset and slot mismatches in the owner and in the child', () => {
    for (const invalid of [
      { ...permit, portOffset: 0 },
      { ...permit, source: returning.source, portOffset: 0 },
      { ...returning, replaces: ' ' },
      { ...returning, portOffset: -1 },
      { ...returning, portOffset: 100 },
      { ...returning, source: 'sample/deployed-b/example/extra' },
      { ...returning, source: 'sample/deployed-x/example' },
      { ...returning, source: permit.source },
    ]) {
      expect(() => standbyName(invalid)).toThrow();
      expect(() => standbyTopology(topology, invalid)).toThrow();
    }
    expect(() => standbyName({ ...returning, replaces: permit.generation })).toThrow();
    expect(() => standbyTopology(topology, { processes: permit.processes, source: returning.source, portOffset: 0 })).toThrow();
    expect(() => standbyTopology(topology, { processes: permit.processes, portOffset: 0 })).toThrow();
    expect(() => standbyTopology(topology, { processes: permit.processes, replaces: 'stopped-a', portOffset: 0 })).toThrow();
  });
  it('binds both effective listeners to loopback without mutating the serving declaration', () => {
    const handle = new AppHandle({ name: standbyName(permit), bootstrap: '/app.js' }, 'bootstrap');
    handle.topologyProcesses = standbyTopology(topology, permit);
    expect(handle.port).toBe(8100);
    expect(handle.topologyProcesses[0]?.transports).toEqual({
      http: { host: '127.0.0.1', port: 8100 }, websocket: { host: '127.0.0.1', port: 8101 },
    });
    expect(listenerPorts(topology)).toEqual([8000, 8001]);
  });
  it.each([0, 1, -1, 60000, 1.5, NaN])('refuses invalid, conflicting or overflowing offset %s', portOffset => {
    expect(() => standbyTopology(topology, { ...permit, portOffset })).toThrow();
  });
  it('rejects stale grants, overlapping listeners, extra workers and missing dependencies', () => {
    expect(() => standbyName({ ...permit, expiresAt: Date.now() })).toThrow();
    expect(() => standbyTopology(topology, permit, [8101])).toThrow();
    expect(() => standbyTopology([...topology, { name: 'jobs', module: 'jobs.js' }], permit)).toThrow();
    expect(() => standbyTopology(topology.slice(0, 1), { ...permit, processes: permit.processes.slice(0, 1) })).toThrow();
    expect(() => verifyStandbyServices(permit, 'render', [{ name: 'Wrong' }])).toThrow();
  });
  it('does not infer passivity from a matching HTTP declaration', () => {
    expect(() => standbyTopology(topology, {
      ...permit, processes: permit.processes.map(process => ({ ...process, module: 'background.js' })),
    })).toThrow();
    expect(() => standbyTopology([...topology, topology[0]!], permit)).toThrow();
  });
  it('allows a background-only process only as a single explicitly deferred worker', () => {
    const app = [...topology, { name: 'jobs', module: 'jobs.js' }];
    const worker = { name: 'jobs', module: 'jobs.js', instances: 1, sideEffects: 'deferred' as const, provides: [], tasks: [] };
    expect(standbyTopology(app, { ...permit, processes: [...permit.processes, worker] })).toHaveLength(3);
    expect(() => standbyTopology(app, { ...permit, processes: [...permit.processes, { ...worker, sideEffects: 'none' }] }))
      .toThrow('Unreviewed');
    expect(() => standbyTopology(topology, { ...permit, processes: permit.processes.map(p =>
      p.name === 'render' ? { ...p, sideEffects: 'deferred' } : p) })).toThrow('Unreviewed');
  });
  it('requires a task inventory consistent with immediate startup and deferred listeners', () => {
    const api = permit.processes[0]!, render = permit.processes[1]!;
    const task = { label: 'timer', order: 'scheduler' as const };
    const check = (entry: typeof api) => standbyTopology(topology, { ...permit, processes: [entry, render] });
    expect(() => check({ ...api, tasks: [task] })).toThrow('task inventory');
    expect(() => check({ ...api, sideEffects: 'deferred' })).toThrow('task inventory');
    expect(() => check({ ...api, sideEffects: 'deferred', tasks: [task, task] })).toThrow('task inventory');
    expect(check({ ...api, sideEffects: 'deferred', tasks: [task] })).toHaveLength(2);
  });
  it('refuses ordinary starts even when the caller supplies an environment flag', async () => {
    const owner = new OrchestratorService({ child: vi.fn() } as never, {} as never, {} as never);
    await expect(owner.startApp({ name: standbyName(permit), bootstrap: '/app.js', env: { STANDBY: 'true' } }))
      .rejects.toThrow(/standby/);
  });
});
