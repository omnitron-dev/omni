/**
 * `omnitron remote` denied a machine the product already knew.
 *
 * Measured 2026-09-23 on the live master:
 *
 *     $ omnitron remote list
 *     No remote servers registered                        (exit 0)
 *     $ omnitron remote status sample-test
 *     Server 'sample-test' not found                        (exit 0)
 *
 * while sample-test sat in the node registry running six apps. `remote` read
 * `servers.json` alone — absent on this installation — though the merge of
 * both registries (`known-machines.ts`) was already what `fleet` used. And
 * `remote status` for a name it did know WROTE `servers.json` with the
 * result and asked only by dialling the daemon port directly, never over
 * the master's mesh, so a hardened node always read «offline».
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Writable } from 'node:stream';
import type { TableOptions } from '@xec-sh/kit';
import { resetEnvCache, setEnvOverride } from '../../src/shared/env-config.js';

const said: Array<{ level: string; text: string }> = [];
const tables: unknown[][] = [];
let printed = '';
const terminal = Object.assign(new Writable({ write(chunk, _encoding, done) { printed += String(chunk); done(); } }), { columns: 80 });
vi.mock('@xec-sh/kit', async original => {
  const kit = await original<typeof import('@xec-sh/kit')>();
  return {
    log: {
      info: (t: string) => said.push({ level: 'info', text: t }),
      warn: (t: string) => said.push({ level: 'warn', text: t }),
      error: (t: string) => said.push({ level: 'error', text: t }),
      success: (t: string) => said.push({ level: 'success', text: t }),
      step: (t: string) => said.push({ level: 'step', text: t }),
    },
    table: (opts: TableOptions) => { tables.push(opts.data); kit.table({ ...opts, output: terminal }); },
    prism: new Proxy({}, { get: () => (s: string) => s }),
  };
});

/** `servers.json`: what it holds, and every write made to it. */
let servers: Array<Record<string, unknown>> = [];
const writes: unknown[] = [];
vi.mock('../../src/infrastructure/server-registry.js', () => ({
  ServerRegistry: class {
    list() {
      return servers;
    }
    get(alias: string) {
      return servers.find((s) => s['alias'] === alias) ?? null;
    }
    add(server: unknown) {
      writes.push(server);
    }
    remove() {
      return false;
    }
  },
}));

const SAMPLE_TEST = 'ab10cd01-0000-4000-8000-000000000001';
const SIX_APPS = ['main', 'storage', 'quotes', 'payments', 'messaging', 'geo'].map((name) => ({ name, status: 'online' }));
const cli = vi.hoisted(() => ({ origin: 'build', version: '2.0.0', pid: 404, commit: 'c'.repeat(40), dirty: false }));
vi.mock('../../src/cli/identity.js', () => ({ requestingCli: async () => cli }));
const localStatus = vi.fn();

const nodesService = {
  listNodes: vi.fn(async () => [
    { id: 'local', name: 'Local Machine', host: '127.0.0.1', daemonPort: 9700, tags: [], isLocal: true, status: null },
    {
      id: SAMPLE_TEST, name: 'sample-test', host: '203.0.113.185', daemonPort: 9700, tags: ['test'], isLocal: false,
      status: { omnitronConnected: true, omnitronVersion: '0.2.0', checkedAt: new Date().toISOString() },
    },
  ]),
  getMeshStatus: vi.fn(async () => [
    { nodeId: SAMPLE_TEST, inMesh: true, status: 'connected', via: 'ssh-tunnel', authenticated: true, lastHeartbeat: 1, lastError: null },
  ]),
  getNodeDaemonStatus: vi.fn(async ({ nodeId }: { nodeId: string }) => ({
    nodeId, reachable: true, error: null,
    answer: { version: '0.2.0', pid: 1186017, uptime: 3_000_000, apps: SIX_APPS, totalCpu: 1, totalMemory: 1 },
  })),
};

/** Every direct dial, and what the far end does with it. */
const dials: string[] = [];
let directAnswers = false;

vi.mock('../../src/daemon/daemon-client.js', () => ({
  createDaemonClient: () => ({
    isReachable: async () => true,
    whyUnreachable: async () => null,
    status: localStatus,
    service: async () => nodesService,
    disconnect: async () => {},
  }),
  createRemoteDaemonClient: (host: string, port: number) => ({
    async service() {
      dials.push(`${host}:${port}`);
      if (!directAnswers) throw new Error(`Connection timeout to tcp://${host}:${port} via tcp`);
      return {
        status: async () => ({ version: '0.2.0', pid: 42, uptime: 1000, apps: [], totalCpu: 0, totalMemory: 0 }),
      };
    },
    async disconnect() {},
  }),
}));

const { remoteListCommand, remoteStatusCommand, remoteRemoveCommand } = await import('../../src/commands/remote.js');
const { statusCommand } = await import('../../src/commands/status.js');

const text = () => said.map((s) => s.text).join('\n');

beforeEach(() => {
  said.length = 0;
  tables.length = 0;
  printed = '';
  writes.length = 0;
  dials.length = 0;
  servers = [];
  directAnswers = false;
  for (const fn of Object.values(nodesService)) fn.mockClear();
});

afterEach(() => {
  resetEnvCache();
  process.exitCode = undefined;
});

describe('remote list', () => {
  it('lists a machine only the node registry holds', async () => {
    await remoteListCommand();

    expect(text()).not.toMatch(/No remote/);
    expect(tables).toHaveLength(1);
    expect(tables[0]).toEqual([
      expect.objectContaining({ alias: 'sample-test', host: '203.0.113.185:9700', registry: 'nodes', status: '● v0.2.0' }),
    ]);
  });
});

describe('remote status', () => {
  it('renders full commits, version gaps, owner diagnostics and application generations in an 80-column terminal', async () => {
    const { answer } = await nodesService.getNodeDaemonStatus({ nodeId: SAMPLE_TEST });
    const stamp = { commit: 'a'.repeat(40), dirty: false, builtAt: '2026-01-03T01:02:03Z', timeBasis: 'source' };
    const ownerCommit = 'b'.repeat(40);
    const generation = '00000000-0000-4000-8000-000000000001';
    const reported = { ...answer, build: stamp, execution: { mode: 'resident', phase: 'active', handoffSupported: true,
      owner: { id: 'owner-id', pid: 102 }, ownerBuild: { ...stamp, commit: ownerCommit },
      supervision: { guardianPid: 103 }, connection: { status: 'unavailable', error: 'owner observation expired' },
      blockers: { pipelineRuns: 2 } }, apps: [{ name: 'sample/service', status: 'online', pid: null, generation }] };
    nodesService.getNodeDaemonStatus.mockResolvedValueOnce({ nodeId: SAMPLE_TEST, reachable: true, error: null, answer: reported });
    await remoteStatusCommand('sample-test');
    expect(said[0]?.text).toContain(`Requesting CLI (local)  ${cli.version} · build ${cli.commit}`);
    expect(printed).toContain(stamp.commit);
    expect(printed).toContain(ownerCommit);
    expect(printed).toContain(generation);
    expect(printed).toContain('owner observation expired');
    expect(printed).toContain('pipelineRuns (2)');
    expect(tables[0]).toMatchObject([
      { name: 'backend', version: answer.version }, { name: 'owner', version: 'not reported' },
      { name: 'guardian', version: 'not reported', commit: 'not reported' },
    ]);
  });

  it.each(['local', 'remote'])('prints each child under its own application in %s status', async target => {
    const { answer } = await nodesService.getNodeDaemonStatus({ nodeId: SAMPLE_TEST });
    const reported = { ...answer, apps: [
      { name: 'sample/jobs', status: 'online', pid: null, processes: [
        { name: 'dispatch', type: 'worker', status: 'online', pid: 3101, instances: 2, declaredInstances: 3 },
        { name: 'cleanup', type: 'scheduler', status: 'stopped', pid: null, instances: 0, declaredInstances: 1 },
      ] },
      { name: 'sample/api', status: 'online', pid: 3201, processes: [
        { name: 'http', type: 'server', status: 'online', pid: 3201, instances: 1, declaredInstances: 1 },
      ] },
      { name: 'standalone', status: 'online', pid: 3301 },
    ] };
    if (target === 'local') {
      localStatus.mockResolvedValueOnce(reported);
      await statusCommand();
    } else {
      nodesService.getNodeDaemonStatus.mockResolvedValueOnce({ nodeId: SAMPLE_TEST, reachable: true, error: null, answer: reported });
      await remoteStatusCommand('sample-test');
    }

    expect(text()).toContain('Applications · 3/3 online');
    const rows = printed.split('\n').filter(line => /sample\/jobs|dispatch|cleanup|sample\/api|└─ http|standalone/.test(line));
    expect(rows).toHaveLength(6);
    expect(rows[0]).toMatch(/sample\/jobs\s*│\s*online\s*│\s*—\s*│/);
    expect(rows[1]).toMatch(/├─ dispatch\s*│\s*online\s*│\s*3101\s*│\s*worker ×2\/3/);
    expect(rows[2]).toMatch(/└─ cleanup\s*│\s*stopped\s*│\s*—\s*│/);
    expect(rows[3]).toMatch(/sample\/api\s*│\s*online\s*│\s*3201\s*│/);
    expect(rows[4]).toMatch(/└─ http\s*│\s*online\s*│\s*3201\s*│/);
    expect(rows[5]).toMatch(/standalone\s*│\s*online\s*│\s*3301\s*│/);
  });

  it('returns the same CLI, roles, resources and full application inventory over the mesh and the local socket', async () => {
    const { answer } = await nodesService.getNodeDaemonStatus({ nodeId: SAMPLE_TEST });
    const stamp = { commit: 'a'.repeat(40), dirty: false, builtAt: '2026-01-03T01:02:03Z' };
    const ownerBuild = { ...stamp, commit: 'b'.repeat(40) };
    const execution = { owner: { id: 'fixture-owner', pid: 108 }, ownerBuild, supervision: { guardianPid: 109 } };
    const apps = [{ ...SIX_APPS[0]!, pid: null, cpu: 3, restarts: 2, generation: 'busy-generation',
      processes: [{ name: 'worker', instances: 2, declaredInstances: 2 }] }, ...SIX_APPS.slice(1)];
    const reported = { ...answer, build: stamp, execution, apps, totalCpu: 3, totalMemory: 17, daemonMemory: 12, appsMemory: 5 };
    nodesService.getNodeDaemonStatus.mockResolvedValueOnce({
      nodeId: SAMPLE_TEST, reachable: true, error: null, answer: reported,
    });
    setEnvOverride({ OMNITRON_OUTPUT: 'json' });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await remoteStatusCommand('sample-test');
      expect(output).toHaveBeenCalledTimes(1);
      const receipt = JSON.parse(String(output.mock.calls[0]![0]));
      expect(receipt).toMatchObject({
        ok: true, data: { target: 'sample-test', nodeId: SAMPLE_TEST, via: 'mesh', cli, pid: answer.pid, execution, roles: {
          backend: { version: answer.version, commit: stamp.commit, pid: answer.pid },
          owner: { version: null, commit: ownerBuild.commit, pid: 108 },
          guardian: { version: null, commit: null, pid: 109 },
        } },
      });
      expect(receipt.data).toMatchObject({ apps, appsTotal: 6, appsOnline: 6, errors: [], totalCpu: 3,
        memoryBytes: 17, daemonMemoryBytes: 12, appsMemoryBytes: 5 });
      localStatus.mockResolvedValueOnce(reported);
      output.mockClear();
      await statusCommand();
      expect(output).toHaveBeenCalledTimes(1);
      const local = JSON.parse(String(output.mock.calls[0]![0]));
      const { address, ...remoteData } = receipt.data;
      expect(address).toBe('203.0.113.185:9700');
      expect(local.data).toEqual({ ...remoteData, target: 'local', nodeId: 'local', via: 'unix' });
      expect(writes).toEqual([]);
    } finally { output.mockRestore(); }
  });

  it('answers for a node-registry machine, through the mesh', async () => {
    await remoteStatusCommand('sample-test');

    expect(nodesService.getNodeDaemonStatus).toHaveBeenCalledWith({ nodeId: SAMPLE_TEST });
    expect(text()).toContain('sample-test (203.0.113.185:9700) — online');
    expect(text()).toContain('6/6 online');
    expect(tables.at(-1)).toEqual(SIX_APPS.map(app => ({ ...app, pid: '—', runtime: 'not reported' })));
    expect(process.exitCode).not.toBe(1);
  });

  it('does not write servers.json — a status is a read', async () => {
    servers = [{ alias: 'prod-1', host: '198.51.100.4', port: 9700, tags: [], status: 'unknown', lastSeen: 0 }];
    directAnswers = true;

    await remoteStatusCommand('prod-1');

    expect(dials).toEqual(['198.51.100.4:9700']);
    expect(writes).toEqual([]);
  });

  it('fails, naming what is known, for a name nothing holds', async () => {
    await remoteStatusCommand('nope');

    expect(text()).toMatch(/No machine 'nope'/);
    expect(text()).toContain('sample-test (203.0.113.185:9700)');
    expect(process.exitCode).toBe(1);
  });

  it('fails when the machine does not answer', async () => {
    servers = [{ alias: 'prod-1', host: '198.51.100.4', port: 9700, tags: [], status: 'unknown', lastSeen: 0 }];

    await remoteStatusCommand('prod-1');

    expect(text()).toMatch(/no answer: Connection timeout/);
    expect(process.exitCode).toBe(1);
  });

  it('identifies the requesting CLI in a single JSON error when the target does not answer', async () => {
    servers = [{ alias: 'unavailable', host: '198.51.100.4', port: 9700, tags: [], status: 'unknown', lastSeen: 0 }];
    setEnvOverride({ OMNITRON_OUTPUT: 'json' });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await remoteStatusCommand('unavailable');
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledOnce();
      expect(JSON.parse(String(stderr.mock.calls[0]![0]))).toEqual({ ok: false, error: expect.stringContaining('no answer'),
        cli, target: 'unavailable' });
      expect(process.exitCode).toBe(1);
    } finally { stdout.mockRestore(); stderr.mockRestore(); }
  });
});

describe('remote remove', () => {
  it('points a node-registry name at the command that removes it, and fails', async () => {
    await remoteRemoveCommand('sample-test');

    expect(text()).toContain(`omnitron node remove ${SAMPLE_TEST}`);
    expect(process.exitCode).toBe(1);
  });
});
