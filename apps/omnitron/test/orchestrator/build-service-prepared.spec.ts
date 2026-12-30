import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { BuildOptions, Plugin } from 'esbuild';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuildService } from '../../src/orchestrator/build-service.js';
import type { IAppDefinition } from '../../src/config/types.js';

const builders: Array<{ service: BuildService; root: string }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { service, root } of builders.splice(0)) {
    await service.dispose();
    fs.rmSync(root, { force: true, recursive: true });
  }
});

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-prepared-'));
  const bootstrap = path.join(root, 'bootstrap.ts');
  const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
  const definition: IAppDefinition = { name: 'sample', version: '1', processes: [{ name: 'worker', module: './worker.js' }] };
  write('package.json', '{"type":"module"}');
  write('bootstrap.ts', 'export default ' + JSON.stringify(definition));
  write('worker.ts', 'export default "original";');
  const service = new BuildService(true);
  builders.push({ service, root });
  return { service, definition, root, bootstrap, write, changed: vi.fn() };
}

async function fixture() {
  const { service, definition, root, bootstrap, write, changed } = workspace();
  const initial = await service.buildApp('sample', bootstrap, definition);
  await service.watchApp('sample', bootstrap, definition, changed);
  const prepare = (next = definition) => service.prepareWatchBuild('sample', bootstrap, next, true);
  const dir = path.dirname(initial.bootstrapPath);
  const outputs = () => Object.fromEntries(fs.readdirSync(dir).map(file => [file, fs.readFileSync(path.join(dir, file), 'utf8')]));
  const previous = outputs();
  return { service, prepare, definition, initial, changed, root, bootstrap, previous, outputs, write };
}

describe('transactional source watch', () => {
  it('reads the last accepted attempt without stat calls or consuming a pending change', async () => {
    const f = await fixture();
    expect(f.service.acceptWatchBuild('sample', f.initial)).toBe(true);
    const observe = () => f.service.watchBuildStatus('sample', 'observe')!;
    const accepted = observe();
    const stat = vi.spyOn(fs, 'lstatSync');
    try {
      expect(observe()).toEqual({ ...accepted, state: 'stable' });
      expect(stat).not.toHaveBeenCalled();
      expect(f.service.watchBuildStatus('sample')).toEqual(accepted);
      expect(stat).toHaveBeenCalled();
    } finally {
      stat.mockRestore();
    }
    f.write('worker.ts', 'export default "new";');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalled(), { timeout: 3000 });
    expect(observe()).toMatchObject({ state: 'pending', accepted: accepted.accepted });
    expect(observe().attempt).toBeGreaterThan(accepted.attempt);
  });

  it('binds every accepted watch output to one owner launch and checks registration again', async () => {
    const f = await fixture();
    const status = () => f.service.watchBuildStatus('sample')!;
    expect(status()).toMatchObject({ state: 'pending', accepted: 0 });
    expect(f.service.acceptWatchBuild('sample', { ...f.initial })).toBe(false);
    expect(f.service.acceptWatchBuild('sample', f.initial)).toBe(true);
    const first = status();
    expect(first).toEqual({ state: 'stable', attempt: first.attempt, accepted: first.attempt });
    await f.service.unwatchApp('sample');
    expect(status()).toBeUndefined();
    await f.service.watchApp('sample', f.bootstrap, f.definition, f.changed, true, 'baseline');
    expect(status().state).toBe('pending');
    expect(status().attempt).toBeGreaterThan(first.attempt);
    expect(f.service.acceptWatchBuild('sample', f.initial)).toBe(true);
    fs.appendFileSync(f.initial.modulePaths.get('worker')!, '// drift');
    expect(status().state).toBe('failed');
    expect(f.service.watchBuildStatus('sample', 'observe')?.state).toBe('failed');
    expect(f.service.acceptWatchBuild('sample', f.initial)).toBe(false);
    const repaired = await f.prepare();
    repaired.commit();
    expect(f.service.watchBuildStatus('sample', 'observe')?.state).toBe('pending');
    expect(f.service.acceptWatchBuild('sample', repaired.result)).toBe(true);
    expect(f.service.watchBuildStatus('sample', 'observe')?.state).toBe('stable');
  });

  it.each([
    ['export default "original";\n// no change\n', 'stable'],
    ['export default "different";', 'pending'],
    ['export default ;', 'failed'],
  ])('acknowledges a launch during compilation only after matching output (%s → %s)', async (source, expected) => {
    const f = workspace();
    const esbuild = await import('esbuild');
    let hold = false;
    let release: (() => void) | undefined;
    const pause: Plugin = { name: 'pause-worker', setup(build) {
      if (path.basename(build.initialOptions.outfile!) !== 'worker.js') return;
      build.onEnd(() => hold ? new Promise<void>(resolve => { release = resolve; }) : undefined);
    } };
    const engine = { context: (options: BuildOptions) =>
      esbuild.context({ ...options, plugins: [pause, ...options.plugins!] }) };
    (f.service as any).esbuildHandle = { use: (run: (engine: unknown) => unknown) => run(engine) };
    const launched = await f.service.buildAndWatchApp('sample', f.bootstrap, f.definition, f.changed);
    const status = () => f.service.watchBuildStatus('sample', 'observe')!;
    hold = true;
    try {
      f.write('worker.ts', source);
      await vi.waitFor(() => expect(release).toBeDefined(), { timeout: 3000 });
      expect(f.service.acceptWatchBuild('sample', launched)).toBe(false);
      expect(status()).toMatchObject({ state: 'pending', accepted: 0 });
    } finally {
      hold = false;
      release?.();
    }
    if (expected === 'pending') await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 3000 });
    await vi.waitFor(() => expect(status().state).toBe(expected), { timeout: 3000 });
    if (expected !== 'pending') expect(f.changed).not.toHaveBeenCalled();
    expect(status().accepted).toBe(expected === 'stable' ? status().attempt : 0);
  }, 8000);

  it('retains the accepted generation across a failure and waits for acknowledgement of the whole fix', async () => {
    const f = await fixture();
    const status = () => f.service.watchBuildStatus('sample')!;
    expect(f.service.acceptWatchBuild('sample', f.initial)).toBe(true);
    const { accepted } = status();
    f.write('worker.ts', 'export default ;');
    await vi.waitFor(() => expect(status().state).toBe('failed'), { timeout: 3000 });
    expect(status().attempt).toBeGreaterThan(accepted);
    expect(status().accepted).toBe(accepted);
    expect(f.changed).not.toHaveBeenCalled();
    expect(f.outputs()).toEqual(f.previous);
    f.write('bootstrap.ts', 'export default "another definition";');
    f.write('worker.ts', 'export default "original";');
    await vi.waitFor(() => expect(status().state).toBe('pending'), { timeout: 3000 });
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 3000 });
    const candidate = await f.prepare();
    expect(status()).toMatchObject({ state: 'pending', accepted });
    candidate.commit();
    expect(status()).toMatchObject({ state: 'pending', accepted });
    expect(f.service.acceptWatchBuild('sample', f.initial)).toBe(false);
    expect(f.service.acceptWatchBuild('sample', candidate.result)).toBe(true);
    const final = status();
    expect(final.state).toBe('stable');
    expect(final.accepted).toBe(final.attempt);
    expect(final.accepted).toBeGreaterThan(accepted);
  }, 10000);

  it('keeps failed metadata separate from a stale cancellation and an unchanged executable', async () => {
    const f = await fixture();
    const status = () => f.service.watchBuildStatus('sample')!;
    expect(f.service.acceptWatchBuild('sample', f.initial)).toBe(true);
    const initial = status();
    fs.appendFileSync(f.bootstrap, '\n// same executable\n');
    await vi.waitFor(() => {
      expect(status().attempt).toBeGreaterThan(initial.attempt);
      expect(status().state).toBe('stable');
    }, { timeout: 3000 });
    const revision = f.service.watchRevision('sample');
    f.service.rejectWatchBuild('sample', revision);
    expect(status().state).toBe('failed');
    expect(status().attempt).toBeGreaterThan(status().accepted);
    f.service.retryWatch('sample', f.service.watchRevision('sample'));
    const pending = status();
    expect(pending.state).toBe('pending');
    f.service.rejectWatchBuild('sample', revision);
    expect(status()).toEqual(pending);
    const next = await f.service.rebuildApp('sample');
    expect(status().state).toBe('pending');
    expect(f.service.acceptWatchBuild('sample', next)).toBe(true);
    expect(status().state).toBe('stable');
  });

  it('keeps cancelled topology changes pending and rejects an outdated launch after a metadata failure', async () => {
    const f = await fixture();
    const status = () => f.service.watchBuildStatus('sample')!;
    expect(f.service.acceptWatchBuild('sample', f.initial)).toBe(true);
    f.write('additional.ts', 'export default "new";');
    const added = await f.prepare({ ...f.definition, processes: [
      ...f.definition.processes, { name: 'additional', module: './additional.ts' },
    ] });
    added.discard();
    expect(status().state).toBe('pending');
    expect(f.service.acceptWatchBuild('sample', f.initial)).toBe(false);
    const candidate = await f.prepare();
    f.service.rejectWatchBuild('sample', f.service.watchRevision('sample'));
    expect(candidate.commit).toThrow('changed during preparation');
    expect(status().state).toBe('failed');
    expect(f.outputs()).toEqual(f.previous);
  });

  it('keeps a failure until owner confirmation when a fix emits identical bytes', async () => {
    const f = await fixture();
    const status = () => f.service.watchBuildStatus('sample')!;
    expect(f.service.acceptWatchBuild('sample', f.initial)).toBe(true);
    const accepted = status().accepted;
    f.write('worker.ts', 'export default ;');
    await vi.waitFor(() => expect(status().state).toBe('failed'), { timeout: 3000 });
    fs.appendFileSync(f.bootstrap, '\n// unchanged bootstrap output\n');
    f.write('worker.ts', 'export default "original";');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 3000 });
    expect(status()).toMatchObject({ state: 'failed', accepted });
    expect(f.service.acceptWatchBuild('sample', f.initial)).toBe(false);
    const next = await f.service.rebuildApp('sample');
    expect(status()).toMatchObject({ state: 'pending', accepted });
    expect(f.service.acceptWatchBuild('sample', next)).toBe(true);
    expect(status().state).toBe('stable');
  }, 8000);

  it('compiles each watched entry once at cold start and publishes the initial graph once', async () => {
    const f = workspace();
    f.definition.processes.push({ name: 'second', module: './second.js' });
    f.write('second.ts', 'export default "two";');
    f.write('bootstrap.ts', 'export default ' + JSON.stringify(f.definition));
    const esbuild = await import('esbuild');
    const compiled: string[] = [];
    const counter: Plugin = { name: 'count-entry', setup(build) {
      build.onEnd(() => { compiled.push(path.basename(build.initialOptions.outfile!)); });
    } };
    const engine = { build: vi.fn(), context: (options: BuildOptions) =>
      esbuild.context({ ...options, plugins: [...options.plugins!, counter] }) };
    (f.service as any).esbuildHandle = { use: (run: (engine: unknown) => unknown) => run(engine) };
    const publish = vi.spyOn(fs, 'renameSync');
    const result = await f.service.buildAndWatchApp('sample', f.bootstrap, f.definition, f.changed);
    expect(engine.build).not.toHaveBeenCalled();
    expect(compiled.sort()).toEqual(['bootstrap.js', 'second.js', 'worker.js']);
    expect(publish.mock.calls.filter(([from]) => String(from).startsWith(f.root))).toHaveLength(6);
    expect(f.service.canReuseBuild(result, f.bootstrap, f.definition)).toBe(true);
    expect(f.changed).not.toHaveBeenCalled();
    f.write('worker.ts', 'export default "updated";');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 3000 });
    expect(fs.readFileSync(result.modulePaths.get('worker')!, 'utf8')).toContain('original');
    await f.service.rebuildApp('sample');
    expect(fs.readFileSync(result.modulePaths.get('worker')!, 'utf8')).toContain('updated');
  }, 7000);

  it('cleans up an invalid first graph and cannot revoke a replacement session', async () => {
    const f = workspace();
    const start = () => f.service.buildAndWatchApp('sample', f.bootstrap, f.definition, f.changed);
    f.write('worker.ts', 'export default ;');
    await expect(start()).rejects.toThrow('Source rebuild failed');
    expect(f.service.isWatching('sample')).toBe(false);
    expect(fs.readdirSync(path.join(f.root, '.omnitron-build'))).toEqual([]);
    f.write('worker.ts', 'export default "repaired";');
    const cancelled = start();
    const replacement = start();
    await expect(cancelled).rejects.toThrow('changed during preparation');
    await expect(replacement).resolves.toHaveProperty('bootstrapPath');
    expect(f.service.isWatching('sample')).toBe(true);
  });

  it.each(['attach', 'launch'])('releases %s on unwatch even if the first esbuild completion is lost', async mode => {
    const f = await fixture();
    await f.service.unwatchApp('sample');
    const esbuild = await import('esbuild');
    let delayed: (() => void) | undefined;
    // Run the real sidecar and context teardown. Hold only the callback to
    // BuildService, modelling a watch activation without its initial onEnd.
    const delayCompletion = (plugin: Plugin): Plugin => plugin.name !== 'rebuild-notify' ? plugin : {
      name: plugin.name,
      setup: build => plugin.setup({
        ...build,
        onEnd(callback) {
          build.onEnd(result => { delayed = () => { void callback(result); }; });
        },
      }),
    };
    const engine = { context: (options: BuildOptions) =>
      esbuild.context({ ...options, plugins: options.plugins!.map(delayCompletion) }) };
    (f.service as any).esbuildHandle = { use: (run: (engine: unknown) => unknown) => run(engine) };
    const registration = mode === 'attach'
      ? f.service.watchApp('sample', f.bootstrap, f.definition, f.changed)
      : expect(f.service.buildAndWatchApp('sample', f.bootstrap, f.definition, f.changed)).rejects.toThrow('Watch closed');
    await vi.waitFor(() => expect(delayed).toBeDefined(), { timeout: 3000 });
    let closed = false;
    const shutdown = Promise.all([registration, f.service.unwatchApp('sample')]).then(() => { closed = true; });
    try { await vi.waitFor(() => expect(closed).toBe(true), { timeout: 1500 }); }
    finally { delayed?.(); await shutdown; }
    expect(f.service.isWatching('sample')).toBe(false);
    expect(f.outputs()).toEqual(f.previous);
    expect(f.changed).not.toHaveBeenCalled();
  }, 7000);

  it('keeps all executables and maps on error, retries when the broken entry returns to identical bytes', async () => {
    const f = await fixture();
    f.write('bootstrap.ts', 'export default "changed";');
    f.write('worker.ts', 'export default ;');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 5000 });
    await expect(f.prepare()).rejects.toThrow(/Source rebuild failed/);
    expect(f.outputs()).toEqual(f.previous);
    f.write('worker.ts', 'export default "original";');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledTimes(2), { timeout: 5000 });
    const candidate = await f.prepare();
    expect(fs.readFileSync(f.initial.bootstrapPath, 'utf8')).toEqual(f.previous['bootstrap.js']);
    candidate.commit();
    expect(f.outputs()['bootstrap.js']).toContain('changed');
    expect(f.outputs()['worker.js']).toBe(f.previous['worker.js']);
    expect(Object.keys(f.outputs())).toEqual(Object.keys(f.previous));
  }, 12000);

  it('tracks the creation of an absent directory, entry and transitive import without editing bootstrap again', async () => {
    const f = await fixture();
    const next = { ...f.definition, processes: [{ name: 'second', module: './new/entry.js' }] };
    f.write('bootstrap.ts', 'export default ' + JSON.stringify(next));
    await expect(f.prepare(next)).rejects.toThrow(/Source rebuild failed/);
    expect(f.outputs()).toEqual(f.previous);
    fs.mkdirSync(path.join(f.root, 'new'));
    f.write('new/entry.ts', 'export { value } from "./nested/value.js";');
    fs.mkdirSync(path.join(f.root, 'new/nested'));
    f.write('new/nested/value.ts', 'export const value = "fixed";');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 5000 });
    const candidate = await f.prepare(next);
    candidate.commit();
    expect(f.outputs()['second.js']).toContain('fixed');
    f.write('new/nested/value.ts', 'export const value = "new edit";');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledTimes(2), { timeout: 5000 });
    expect(f.outputs()['second.js']).toContain('fixed');
    (await f.prepare(next)).commit();
    expect(f.outputs()['second.js']).toContain('new edit');
  }, 12000);

  it('rolls back every output on a publication error and releases abandoned work', async () => {
    const f = await fixture();
    f.write('bootstrap.ts', 'export default "another version";');
    f.write('worker.ts', 'export default "next";');
    const candidate = await f.prepare();
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === f.initial.modulePaths.get('worker') && String(from).includes('.next.')) throw Error('publish failed');
      rename(from, to);
    });
    expect(candidate.commit).toThrow('publish failed');
    expect(f.outputs()).toEqual(f.previous);
    const other = await f.prepare();
    other.discard();
    expect(other.commit).toThrow('no longer current');
    expect(f.outputs()).toEqual(f.previous);
    const cancelled = await f.prepare();
    await f.service.unwatchApp('sample');
    expect(cancelled.commit).toThrow('no longer current');
    expect(f.outputs()).toEqual(f.previous);
  });

  it('retains byte-identical executables and maps, repairing same-size drift only on commit', async () => {
    const f = await fixture();
    const stable = [f.initial.bootstrapPath, f.initial.bootstrapPath + '.map'];
    const identity = () => stable.map(file => fs.statSync(file, { bigint: true }).ino);
    const prior = identity();
    f.write('worker.ts', 'export default "new value";');
    (await f.prepare()).commit();
    expect(identity()).toEqual(prior);
    expect(f.outputs()['worker.js']).toContain('new value');
    const damaged = f.previous['bootstrap.js']!.replace('sample', 'broken');
    expect(damaged).not.toBe(f.previous['bootstrap.js']);
    fs.writeFileSync(f.initial.bootstrapPath, damaged);
    const next = await f.prepare();
    expect(f.outputs()['bootstrap.js']).toBe(damaged);
    next.commit();
    expect(f.outputs()['bootstrap.js']).toBe(f.previous['bootstrap.js']);
    expect(identity()[1]).toBe(prior[1]);
  });

  it('refuses to publish a partial graph if a skipped file changes before commit', async () => {
    const f = await fixture();
    f.write('worker.ts', 'export default "next";');
    const candidate = await f.prepare();
    fs.unlinkSync(f.initial.bootstrapPath);
    fs.writeFileSync(f.initial.bootstrapPath, 'replaced');
    expect(candidate.commit).toThrow('Build output changed during preparation');
    expect(f.outputs()['worker.js']).toBe(f.previous['worker.js']);
    expect(Object.keys(f.outputs())).toEqual(Object.keys(f.previous));
  });

  it('retries stale metadata once even if the edit produces byte-identical JS', async () => {
    const f = await fixture();
    const token = f.service.watchRevision('sample');
    fs.appendFileSync(f.bootstrap, '\n// changed between metadata and explicit rebuild\n');
    const candidate = await f.prepare();
    expect(f.service.watchRevision('sample')).toBe(token);
    candidate.discard();
    f.service.retryWatch('sample', token);
    const next = f.service.watchRevision('sample');
    expect(next).not.toBe(token);
    f.service.retryWatch('sample', token);
    expect(f.service.watchRevision('sample')).toBe(next);
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 3000 });
    expect(f.outputs()).toEqual(f.previous);
    await f.service.unwatchApp('sample');
    f.service.retryWatch('sample', next);
    expect(f.service.watchRevision('sample')).toBeUndefined();
  });

  it('recovers a missing import in bootstrap when its new directory appears', async () => {
    const f = await fixture();
    const before = f.service.watchRevision('sample');
    f.write('bootstrap.ts', 'export { definition as default } from "./added/settings.js";');
    await vi.waitFor(() => expect(f.service.watchRevision('sample')).not.toBe(before), { timeout: 3000 });
    expect(f.changed).not.toHaveBeenCalled();
    expect(f.outputs()).toEqual(f.previous);
    fs.mkdirSync(path.join(f.root, 'added'));
    f.write('added/settings.ts', 'export const definition = ' + JSON.stringify(f.definition));
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 3000 });
    (await f.prepare()).commit();
    expect(f.outputs()['bootstrap.js']).toContain('added/settings.ts');
  }, 8000);

  it('rejects a staged graph invalidated by a later watch event', async () => {
    const f = await fixture();
    const candidate = await f.prepare();
    f.write('worker.ts', 'export default "newer";');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(candidate.commit).toThrow('changed during preparation');
    expect(f.outputs()).toEqual(f.previous);
    (await f.prepare()).commit();
    expect(f.outputs()['worker.js']).toContain('newer');
  }, 10000);

  it('keeps the pending notification when metadata was read across a source edit', async () => {
    const f = await fixture();
    const revision = f.service.watchRevision('sample');
    f.write('worker.ts', 'export default "edited during metadata";');
    await vi.waitFor(() => expect(f.service.watchRevision('sample')).not.toBe(revision), { timeout: 3000 });
    const current = f.service.watchRevision('sample');
    f.service.retryWatch('sample', revision);
    expect(f.service.watchRevision('sample')).toBe(current);
    await expect(f.service.prepareWatchBuild('sample', f.bootstrap,
      f.definition, true, revision)).rejects.toThrow('changed during preparation');
    await vi.waitFor(() => expect(f.changed).toHaveBeenCalledOnce(), { timeout: 3000 });
    expect(f.outputs()).toEqual(f.previous);
  }, 8000);
});
