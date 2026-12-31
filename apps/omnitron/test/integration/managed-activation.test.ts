import 'reflect-metadata';
import fs from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { ProcessManager } from '@omnitron-dev/titan-pm';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { defineEcosystem } from '../../src/config/define-ecosystem.js';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';
import { linkFixtureDependencies } from '../helpers/installed-dependencies.js';

const home = await vi.hoisted(async () => {
  const io = await import('node:fs/promises');
  const dir = await io.realpath(await io.mkdtemp('/tmp/prepared-'));
  vi.stubEnv('OMNITRON_HOME', dir);
  return dir;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

// The PM forks real JS, outside Vitest. Supply just the current adapter,
// declaration and Titan work gate through normal application resolution.
beforeAll(async () => {
  await linkFixtureDependencies(home);
  const sdk = path.join(home, 'node_modules/@omnitron-dev/omnitron');
  await fs.mkdir(sdk);
  await fs.writeFile(path.join(sdk, 'package.json'), JSON.stringify({
    type: 'module', exports: { '.': './index.js', './config': './index.js' },
  }));
  const source = path.resolve(import.meta.dirname, '../../src');
  await build({
    entryPoints: { index: path.join(source, 'config/define-system.ts'),
      'orchestrator/bootstrap-process': path.join(source, 'orchestrator/bootstrap-process.ts') },
    alias: { '@omnitron-dev/titan/lifecycle': path.resolve(source, '../../../packages/titan/src/lifecycle/index.ts') },
    outdir: sdk, bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node22',
  });
});

it.each(['prepare error', 'unknown claim', 'lost reply', 'success'])('gates two supervised children — %s', async mode => {
  const cwd = await fs.mkdtemp(path.join(home, 'pair-'));
  const log = path.join(cwd, 'events');
  const rows = async () => (await fs.readFile(log, 'utf8')).trim().split('\n').map(line => {
    const [pid, name, event] = line.split(' ');
    return { pid: Number(pid), name, event };
  });
  const history = async () => (await rows()).map(r => r.name + '/' + r.event);
  async function exited(count: number) {
    const pids = new Set((await rows()).map(row => row.pid));
    expect(pids.size).toBe(count);
    for (const pid of pids) {
      expect(pid).toBeGreaterThan(1);
      expect(pid).not.toBe(process.pid);
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })));
    }
  }
  await fs.writeFile(path.join(cwd, 'worker.mjs'), `
    import { Module } from '@omnitron-dev/titan';
    class Worker {}
    Module({})(Worker);
    export default Worker;
  `);
  await fs.writeFile(path.join(cwd, 'bootstrap.mjs'), `
    import { appendFileSync, existsSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    import { defineSystem } from '@omnitron-dev/omnitron/config';
    const mode = ${JSON.stringify(mode)};
    export default defineSystem({ name: 'fixture', version: '1',
      processes: ['jobs', 'peer'].map(name => {
        const record = event => appendFileSync('events', [process.pid, name, event].join(' ') + '\\n');
        return { name, module: './worker.mjs', activation: 'after-ready', health: { enabled: false }, hooks: {
          async prepare(app, signal) {
            record('prepare');
            signal.addEventListener('abort', () => record('abort'), { once: true });
            if (mode === 'prepare error' && name === 'peer') throw Error('peer failed to prepare');
            let active = false;
            return {
              operationId: name + '-first',
              async claim(id) {
                if (id !== name + '-first') throw Error('changed claim identity');
                record('claim');
                if (mode === 'unknown claim' && name === 'peer') return 'unknown';
                if (existsSync(id)) { record('committed'); return 'committed'; }
                return 'claimed';
              },
              async activate(id) {
                if (id !== name + '-first') throw Error('changed operation identity');
                appendFileSync(id, process.pid + '\\n');
                record('effect');
                if (mode === 'lost reply' && name === 'jobs') throw Error('reply lost after commit');
                active = mode === 'success';
              },
              async drain() {
                record('drain');
                while (active && !existsSync('finish')) await delay(10);
                record('drained');
              },
            };
          },
          async beforeStop() { record('stop'); },
        }};
      }),
    });
  `);
  const logger = createNullLogger();
  const pm = new ProcessManager(logger, { isolation: 'child', testing: { useMockSpawner: false },
    advanced: { tempDir: path.join(cwd, 'ipc') }, livenessSweepIntervalMs: 0 });
  const owner = new OrchestratorService(logger, pm, { save: vi.fn() } as never, cwd, { reapForeignOrphans: false });
  const entry = { name: 'fixture', cwd, bootstrap: 'bootstrap.mjs', watch: false as const, restartPolicy: { enabled: false } };
  const start = () => owner.startApp(entry, defineEcosystem({ apps: [entry] }));
  const claimed = ['jobs/prepare', 'peer/prepare', 'jobs/claim', 'peer/claim'];
  const ended = ['abort', 'drain', 'drained', 'stop'];
  const trace = async (name: string) => (await rows()).filter(row => row.name === name).map(row => row.event);
  try {
    if (mode === 'prepare error') {
      await expect(start()).rejects.toThrow(/peer failed to prepare/);
      expect(await history()).toEqual(['jobs/prepare', 'peer/prepare', 'peer/abort', 'peer/stop',
        'jobs/abort', 'jobs/drain', 'jobs/drained', 'jobs/stop']);
    } else if (mode === 'unknown claim') {
      await expect(start()).rejects.toThrow(/uncertain/);
      expect((await history()).slice(0, 4)).toEqual(claimed);
      for (const name of ['jobs', 'peer']) expect(await trace(name)).toEqual(['prepare', 'claim', ...ended]);
    } else if (mode === 'lost reply') {
      await expect(start()).rejects.toThrow(/reply lost after commit/);
      await exited(2);
      const first = await rows();
      const effect = first.find(row => row.event === 'effect')!;
      expect(effect.name).toBe('jobs');
      const committed = () => fs.readFile(path.join(cwd, 'jobs-first'), 'utf8');
      expect(await committed()).toBe(effect.pid + '\n');
      expect(await trace('jobs')).toEqual(['prepare', 'claim', 'effect', ...ended]);
      expect(await trace('peer')).toEqual(['prepare', 'claim', ...ended]);
      // Only an explicit next generation can reconcile the first durable
      // result. Its peer still needs to perform the never-started operation.
      await expect(start()).resolves.toMatchObject({ status: 'online' });
      expect((await history()).slice(first.length)).toEqual([
        'jobs/prepare', 'peer/prepare', 'jobs/claim', 'jobs/committed', 'peer/claim', 'peer/effect',
      ]);
      await owner.stopApp('fixture');
      expect(await committed()).toBe(effect.pid + '\n');
      expect((await rows()).filter(row => row.event === 'effect').map(row => row.name)).toEqual(['jobs', 'peer']);
    } else {
      await expect(start()).resolves.toMatchObject({ status: 'online' });
      expect(await history()).toEqual([...claimed, 'jobs/effect', 'peer/effect']);
      const stop = owner.stopApp('fixture');
      await vi.waitFor(async () => expect((await history()).some(e => e.endsWith('/drain'))).toBe(true));
      expect((await history()).some(e => e.endsWith('/stop'))).toBe(false);
      await fs.writeFile(path.join(cwd, 'finish'), '');
      await stop;
      for (const name of ['jobs', 'peer']) expect(await trace(name)).toEqual(['prepare', 'claim', 'effect', ...ended]);
    }
    await exited(mode === 'lost reply' ? 4 : 2);
  } finally {
    await fs.writeFile(path.join(cwd, 'finish'), '');
    try { await owner.stopAll(true); } finally { await pm.shutdown({ force: true, timeout: 5_000 }); }
  }
});
