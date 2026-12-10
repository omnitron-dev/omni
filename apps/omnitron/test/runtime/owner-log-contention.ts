import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { prepareRecoveryTopology } from './managed-reviewed-recovery.mjs';
import type { ExecutionClient } from '../../src/daemon/execution-client.js';
import type { IEcosystemConfig } from '../../src/config/types.js';
import type { ILogger } from '@omnitron-dev/titan/module/logger';

/** Qualify the compiled owner and the same project RPC used by the deployment card. */
export async function qualifyLogContention(directory: string, dist: string, client: ExecutionClient, config: IEcosystemConfig,
  logger: ILogger, delivered: () => Promise<Array<{ message: string }>>) {
  const load = (name: string) => import(pathToFileURL(path.join(dist, name + '.js')).href);
  const { ProjectService } = await load('services/project.service');
  const { ProjectRpcService } = await load('services/project.rpc-service');
  const { DaemonStateStore } = await load('daemon/daemon-state-store.service');
  const root = path.join(directory, 'contention');
  await fs.mkdir(root, { mode: 0o700 });
  await prepareRecoveryTopology(root, dist);
  await fs.symlink(path.dirname(dist), path.join(root, 'node_modules/@omnitron-dev/omnitron'));
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module', name: 'journal-load' }));
  for (const [source, target] of [['peer', 'peer'], ['reader', 'reader'], ['topology', 'bootstrap']] as const) {
    await fs.copyFile(new URL('../fixtures/log-load-' + source + '.js', import.meta.url), path.join(root, target + '.js'));
  }
  const names = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
  const receipt = path.join(root, 'reader.jsonl');
  const entries = [
    ...names.map(name => ({ name, script: './peer.js', cwd: root, enabled: true as const,
      readiness: { intervalMs: 1000, probes: [{ name: 'cycle', type: 'heartbeat' as const, file: name + '.json', maxAgeMs: 3000 }] } })),
    { name: 'objects', bootstrap: './bootstrap.js', cwd: root, enabled: true as const, env: { PROBE_RECEIPT: receipt } },
  ];
  const scope = { project: 'load', stack: 'local' };
  await fs.writeFile(path.join(root, 'omnitron.config.mjs'), 'export default ' + JSON.stringify({
    project: scope.project, stacks: { local: { type: 'local', apps: 'all', infrastructureOwnership: 'external' } }, apps: entries,
  }));
  const state = new DaemonStateStore(logger, path.join(root, 'controller.sqlite'));
  const projects = new ProjectService(logger, client.orchestrator, state);
  const rpc = new ProjectRpcService(projects);
  const deployment = async () => {
    const stacks = await rpc.listStacks({ project: scope.project });
    const stack = stacks.find((item: { name: string }) => item.name === scope.stack);
    assert.ok(stack);
    return stack;
  };
  const Database = createRequire(path.join(dist, 'index.js'))('better-sqlite3');
  const lock = new Database(path.join(directory, 'data/application-logs.sqlite'), { fileMustExist: true });
  const start = (entry: typeof entries[number]) => client.orchestrator.startApp({
    ...entry, name: [scope.project, scope.stack, entry.name].join('/'),
  }, config);
  try {
    await projects.addProject(scope.project, root);
    for (const entry of entries.slice(0, -1)) await start(entry);
    await deployment();
    lock.exec('BEGIN IMMEDIATE');
    let samples = 0, maxAgeMs = 0, maxReadMs = 0;
    const began = performance.now();
    try {
      await fs.writeFile(path.join(root, 'produce'), '');
      // These pipes produce while native capture cannot commit. The reader
      // must still connect to its two-worker pool on its very first launch.
      const last = await start(entries.at(-1)!);
      assert.equal(last.restarts, 0);
      const observed = (await client.controlledOwnerSnapshot()).apps.find(app => app.info.name === 'load/local/objects');
      assert.equal(observed?.children?.length, 1);
      const childName = observed!.children![0]!.name;
      const membership = () => {
        const handle = client.orchestrator.getHandle('load/local/objects')!;
        const reader = handle.supervisor!.getChildProcessId(childName);
        const ids = [...handle.topologyPools.values()].flatMap(pool => pool.getWorkerIds());
        assert.ok(reader && ids.length === 2);
        return [reader, ...ids].map(id => {
          const worker = client.orchestrator.getWorkerHandle(id);
          assert.ok(worker?.pid);
          return worker.pid;
        });
      };
      const pids = membership();
      const end = performance.now() + 10_000;
      const identities = new Map<string, number>();
      while (performance.now() < end) {
        const sampled = performance.now();
        const stack = await deployment();
        const elapsed = performance.now() - sampled;
        const connection = client.state()!;
        assert.equal(connection.connection.status, 'connected', JSON.stringify(connection.connection));
        maxAgeMs = Math.max(maxAgeMs, connection.observedAgeMs);
        maxReadMs = Math.max(maxReadMs, elapsed);
        assert.ok(elapsed < 4000, 'Deployment health exceeded the observation deadline');
        assert.equal(stack.health.status, 'healthy', JSON.stringify(stack.health));
        assert.equal(stack.health.apps.length, 6);
        for (const app of stack.apps) {
          assert.equal(app.health, 'healthy');
          assert.equal(app.restarts, 0);
          if (app.name === 'objects') continue; // Its three supervised children have the PIDs.
          assert.ok(app.pid > 0, 'Missing process for ' + app.name);
          assert.equal(app.pid, identities.get(app.name) ?? app.pid);
          identities.set(app.name, app.pid);
        }
        assert.deepEqual(membership(), pids);
        samples++;
        await delay(250);
      }
      assert.ok(samples >= 10);
      const starts = (await fs.readFile(receipt, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.equal(starts.length, 1, 'Expected exactly one completed cross-process startup handshake');
      assert.ok(starts[0].reader > 0 && starts[0].worker > 0 && starts[0].worker !== starts[0].reader);
      assert.equal((await delivered()).length, 0, 'No frame can be committed during the write lock');
    } finally { lock.exec('ROLLBACK'); }
    const heldMs = Math.round(performance.now() - began);
    const deadline = performance.now() + 60_000;
    let messages: string[] = [];
    do {
      messages = (await delivered()).map(row => row.message);
      if (messages.length === names.length * 200) break;
      await delay(100);
    } while (performance.now() < deadline);
    assert.deepEqual(messages.sort(), names.flatMap(name => Array.from({ length: 200 }, (_, i) => 'load/' + name + '/' + i)).sort());
    return { heldMs, samples, healthy: 6, starts: 1, records: messages.length, maxAgeMs: Math.round(maxAgeMs), maxReadMs: Math.round(maxReadMs) };
  } finally {
    lock.close();
    await state.dispose();
  }
}
