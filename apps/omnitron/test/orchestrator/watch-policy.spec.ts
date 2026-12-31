import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { BuildService } from '../../src/orchestrator/build-service.js';
import { classicIssue, compilerIssue } from '../../src/orchestrator/watch-incident.js';
import * as metadata from '../../src/project/bootstrap-metadata.js';
import type { IEcosystemAppEntry, IAppDefinition } from '../../src/config/types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
function harness() {
  const logger: any = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  logger.child = () => logger;
  const service = new OrchestratorService(logger, {} as never, { getExecutionIntent: () => ({ phase: 'running', revision: 0 }), getStackIntent: () => ({ phase: 'running', revision: 0 }) } as never, process.cwd());
  service.devMode = true;
  const internals = service as any;
  cleanups.push(async () => { await internals.buildService?.dispose(); });
  const add = (entry: IEcosystemAppEntry) => {
    const handle = new AppHandle(entry, entry.bootstrap ? 'bootstrap' : 'classic');
    handle.status = 'online';
    internals.handles.set(entry.name, handle);
    return handle;
  };
  return { service, internals, add };
}

describe('development inventory', () => {
  it('admits only an in-project source label and a numeric line, never the raw build error', () => {
    const root = path.resolve('example'), source = path.join(root, 'src', 'worker.ts');
    const issue = (file: string, namespace = 'file') => compilerIssue(root, source, {
      text: 'Unexpected token: "private"', pluginName: 'internal', id: '', notes: [], detail: { value: 'private' },
      location: { file, namespace, line: 7, column: 13, length: 2, lineText: 'key = "private"', suggestion: 'private' },
    });
    expect(issue('lib/handler.ts')).toEqual({ reason: 'syntax', file: 'src/lib/handler.ts', line: 7 });
    for (const file of ['../../external.ts', '/private/outside.ts', 'C:\\private\\host.ts', '../.env', '.local/secret.ts',
      '../node_modules/private/main.ts', 'key=secret.ts', 'input.ts\nprivate.ts'])
      expect(issue(file)).toEqual({ reason: 'syntax' });
    expect(issue('private.ts', 'virtual')).toEqual({ reason: 'syntax' });
    expect(classicIssue(root, source, { cause: { stderr: '/private/outside.ts:7\nprivate' } }))
      .toEqual({ reason: 'compile', file: 'src/worker.ts' });
  });

  it('retains the latest source failure and first accepted repair without an open Console', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'watch-history-')));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));
    const { service, internals, add } = harness();
    const entry = { name: 'demo/dev/api', bootstrap: path.join(root, 'bootstrap.ts') };
    const definition = { name: 'api', version: '1', processes: [{ name: 'worker', module: './worker.ts' }] };
    const write = (text: string) => fs.writeFileSync(path.join(root, 'worker.ts'), text);
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    fs.writeFileSync(entry.bootstrap, 'export default ' + JSON.stringify(definition));
    write('export default 1;');
    const original = add(entry);
    // Drive the launch boundary explicitly so no child process or RPC is needed.
    const changed = vi.fn();
    internals.bootstrapChangeListener = () => changed;
    await internals.prepareBootstrapBuild(entry, entry.bootstrap, definition);
    internals.confirmBootstrapWatch(entry.name);
    const builder = internals.buildService as BuildService;
    const reading = () => service.list({ watchedApps: service.getWatchedApps() })[0]!.watch!;
    const refresh = () => builder.prepareWatchBuild(entry.name, entry.bootstrap, definition);
    write('// secret-label\nimport "./missing-api-key.js";');
    await vi.waitFor(() => expect(builder.watchBuildStatus(entry.name, 'observe')?.state).toBe('failed'), { timeout: 3000 });
    const failed = reading();
    expect(failed.incident).toEqual({ failed: { reason: 'import', file: 'worker.ts', line: 2,
      generation: original.generation, definitionRevision: 0, attempt: expect.any(Number), at: expect.any(Number) } });
    expect(JSON.stringify(failed)).not.toMatch(/secret-label|missing-api-key|watch-history-/);
    write('export default 2;');
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce(), { timeout: 3000 });
    const next = await refresh();
    next.commit();
    expect(reading().incident).toEqual(failed.incident);
    const resumed = add(entry);
    expect(builder.acceptWatchBuild(entry.name, next.result)).toBe(true);
    const accepted = builder.watchBuildStatus(entry.name, 'observe')!.accepted;
    const later = await refresh();
    later.commit();
    add(entry);
    expect(builder.acceptWatchBuild(entry.name, later.result)).toBe(true);
    const history = reading().incident;
    expect(history).toEqual({ failed: failed.incident!.failed, recovered: { generation: resumed.generation,
      definitionRevision: 0, attempt: accepted, at: expect.any(Number) } });
    history!.failed.file = 'changed by caller';
    expect(reading().incident?.failed.file).toBe('worker.ts');
    write('export default ; // private');
    await vi.waitFor(() => expect(reading().incident?.failed.reason).toBe('syntax'), { timeout: 3000 });
    expect(reading().incident?.recovered).toBeUndefined();
    add({ ...entry });
    expect(reading().incident).toBeUndefined();
  }, 10_000);

  it('reports edits and serving state together for the same binding without carrying control data', () => {
    const { service, internals, add } = harness();
    const app = add({ name: 'sample/dev/api', script: 'server.js' });
    add({ name: 'sample/dev/client', script: 'client.js', watch: false });
    const watchStatus = vi.fn(() => ({ state: 'failed', attempt: 5, accepted: 4 }));
    internals.fileWatcher = { watchStatus };
    const registration = { name: app.name, generation: app.generation, definitionRevision: app.definitionRevision, directory: '/source' };
    expect(service.list()[0]!.watch).toBeUndefined();
    expect(service.list({ watchedApps: [{ ...registration, generation: 'old' }] })[0]!.watch?.state).toBe('unavailable');
    expect(watchStatus).not.toHaveBeenCalled();
    const [server, client] = service.list({ watchedApps: [registration] });
    expect(server).toMatchObject({ status: 'online', generation: app.generation });
    expect(server!.watch).toEqual({ state: 'failed', attempt: 5, accepted: 4, observedAt: expect.any(Number), definitionRevision: 0 });
    expect(client!.watch?.state).toBe('disabled');
    expect(watchStatus).toHaveBeenCalledTimes(1);
    service.devMode = false;
    expect(service.list({ watchedApps: [registration] })[0]!.watch).toBeUndefined();
  });
});

describe('rolling reload admission', () => {
  function fixture() {
    const { service, internals, add } = harness();
    const handle = add({ name: 'sample/dev/api', bootstrap: '/fixture/bootstrap.ts' });
    handle.declareChildren(['http', 'worker'], 'http');
    handle.childStarted('http', 101);
    handle.childStarted('worker', 102);
    const restartChild = vi.fn(async (_name: string) => {});
    const getChildHealth = vi.fn(async (_name: string) => ({ status: 'healthy' }));
    const getChildProcessId = vi.fn((name: string) => name + '-1');
    handle.supervisor = { getChildNames: () => ['http', 'worker'], restartChild, getChildHealth, getChildProcessId } as never;
    internals.persistState = vi.fn();
    return { service, handle, restartChild, getChildHealth, getChildProcessId };
  }

  it.each([['worker'], [], ['worker', 'other']].map(live => ({ live })))(
    'rejects a partial or different process set before restarting a sibling ($live)', async ({ live }) => {
      const f = fixture();
      const wholeRestart = vi.spyOn(f.service, 'restartApp').mockResolvedValue(f.handle);
      vi.spyOn(f.handle.supervisor!, 'getChildNames').mockReturnValue(live);
      await expect(f.service.reloadApp(f.handle.name)).rejects.toThrow(/incomplete/i);
      expect(f.restartChild).not.toHaveBeenCalled();
      expect(wholeRestart).not.toHaveBeenCalled();
    });

  it('does not roll a surviving worker on a second reload after HTTP failed to start', async () => {
    const f = fixture();
    const generation = f.handle.generation;
    const supervisor = f.handle.supervisor!;
    f.restartChild.mockImplementationOnce(async child => {
      f.handle.childGone(child);
      vi.spyOn(supervisor, 'getChildNames').mockReturnValue(['worker']);
      throw Error('HTTP failed to start');
    });
    await expect(f.service.reloadApp(f.handle.name)).rejects.toThrow(/HTTP failed/);
    await expect(f.service.reloadApp(f.handle.name)).rejects.toThrow(/incomplete/i);
    expect(f.restartChild.mock.calls).toEqual([['http']]);
    expect(f.handle.supervisor).toBe(supervisor);
    expect(f.handle.generation).toBe(generation);
    expect(f.handle.pid).toBeNull();
  });

  it.each(['unhealthy', 'hung', 'replaced'])('leaves later children untouched after a %s replacement', async failure => {
    vi.useFakeTimers();
    const f = fixture();
    if (failure === 'hung') f.getChildHealth.mockImplementation(() => new Promise(() => {}));
    if (failure === 'unhealthy') f.getChildHealth.mockResolvedValue({ status: 'unhealthy' });
    if (failure === 'replaced') f.getChildProcessId.mockReturnValueOnce('http-0');
    const refused = expect(f.service.reloadApp(f.handle.name)).rejects.toThrow(/Reload failed.*http/);
    await vi.advanceTimersByTimeAsync(30_001);
    await refused;
    expect(f.restartChild.mock.calls).toEqual([['http']]);
  });

  it('continues in order when the replacement becomes ready', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.getChildHealth.mockResolvedValueOnce({ status: 'unhealthy' });
    const completion = f.service.reloadApp(f.handle.name);
    await vi.advanceTimersByTimeAsync(999);
    expect(f.restartChild.mock.calls).toEqual([['http']]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await completion).toBe(f.handle);
    expect(f.getChildHealth.mock.calls).toEqual([['http'], ['http'], ['worker']]);
    expect(f.restartChild.mock.calls).toEqual([['http'], ['worker']]);
  });
});

describe('watch policy at execution time', () => {
  it.each(['capture', 'publish', 'import', 'syntax'])('only retries a racing edit at %s, keeping the serving generation', async stage => {
    const { service, internals, add } = harness();
    const entry = { name: 'sample/dev/web', bootstrap: '/fixture/bootstrap.ts' };
    const handle = add(entry);
    const candidate = { result: { declarationInputs: 'new' }, commit: vi.fn(), discard: vi.fn() };
    const revision = {};
    const retryWatch = vi.fn();
    internals.buildService = { isWatching: () => true, watchRevision: () => revision, prepareWatchBuild: async () => candidate,
      retryWatch, rejectWatchBuild: vi.fn(), dispose: vi.fn() };
    const stop = vi.spyOn(internals, 'stopAppQueued');
    const read = vi.spyOn(metadata, 'readBootstrapMetadata');
    if (stage === 'publish') read.mockResolvedValue({ definition: { processes: [] },
      metadata: { source: { path: entry.bootstrap, sha256: 'old' } } } as never);
    else if (stage === 'import') read.mockResolvedValue({ definition: { processes: [] }, inputs: 'old',
      metadata: metadata.captureBootstrapMetadata(entry.bootstrap, import.meta.filename, {}) } as never);
    else read.mockRejectedValue(stage === 'capture' ? new metadata.BootstrapSourceChanged() : new SyntaxError('syntax'));
    try {
      await expect(service.restartAfterChange(entry.name)).rejects.toThrow(/declaration capture|syntax/);
      expect(retryWatch.mock.calls).toEqual(stage === 'syntax' ? [] : [[entry.name, revision]]);
      expect(internals.buildService.rejectWatchBuild.mock.calls).toEqual(stage === 'syntax' ? [[entry.name, revision]] : []);
      expect(candidate.discard).toHaveBeenCalledTimes(stage === 'publish' || stage === 'import' ? 1 : 0);
      expect(candidate.commit).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(handle.status).toBe('online');
    } finally { read.mockRestore(); }
  });
  it.each(['redefine', 'disable', 'stop'])('discards an in-flight build on %s before the serving process is drained', async action => {
    const { service, internals, add } = harness();
    const entry = { name: 'sample/dev/web', bootstrap: '/fixture/bootstrap.ts' };
    const handle = add(entry);
    const candidate = { commit: vi.fn(), discard: vi.fn() };
    const build = Promise.withResolvers<typeof candidate>();
    const prepare = vi.fn(() => build.promise);
    internals.buildService = { isWatching: () => true, watchRevision: () => ({}), prepareWatchBuild: prepare,
      unwatchApp: vi.fn(), dispose: vi.fn() };
    internals.readLaunchDefinition = vi.fn(async () => ({ definition: { processes: [] } }));
    const stop = vi.spyOn(internals, 'stopAppQueued');
    const refresh = service.restartAfterChange(entry.name);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    if (action === 'redefine') await service.redefineApp(entry.name, { ...entry, env: { VERSION: '2' } });
    if (action === 'disable') await service.setWatchMode(false);
    if (action === 'stop') internals.appStopIntents.set(entry.name, { revision: 1, stopped: true });
    build.resolve(candidate);
    await expect(refresh).rejects.toThrow(/changed while preparing|stop/i);
    expect(candidate.commit).not.toHaveBeenCalled();
    expect(candidate.discard).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    expect(service.getHandle(entry.name)).toBe(handle);
    expect(handle.status).toBe('online');
  });

  it('revokes a queued automatic restart even after watch is enabled again', async () => {
    vi.useFakeTimers();
    const { service, internals, add } = harness();
    const entry = { name: 'lab/local/worker', script: 'worker.js' };
    const handle = add(entry);
    const restart = vi.fn(async () => handle);
    internals.restartAppNow = restart;
    internals.getCoalescerState(entry.name).cooldownUntil = Date.now() + 3000;
    const queued = service.restartAfterChange(entry.name);
    await service.redefineApp(entry.name, { ...entry, watch: false });
    await service.redefineApp(entry.name, entry);
    await vi.advanceTimersByTimeAsync(3100);
    await queued;
    expect(restart).not.toHaveBeenCalled();
    await service.restartAfterChange(entry.name);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('cancels a trailing watch request without dropping a manual restart', async () => {
    const { service, internals, add } = harness();
    const entry = { name: 'lab/local/worker', script: 'worker.js' }, handle = add(entry);
    let finish!: (value: AppHandle) => void;
    const restart = vi.fn().mockImplementationOnce(() => new Promise((r) => { finish = r; })).mockResolvedValue(handle);
    internals.restartAppNow = restart;
    const first = service.restartApp(entry.name);
    const watch = service.restartAfterChange(entry.name);
    await service.redefineApp(entry.name, { ...entry, watch: false });
    finish(handle);
    await Promise.all([first, watch]);
    expect(restart).toHaveBeenCalledTimes(1);
    await service.restartApp(entry.name);
    expect(restart).toHaveBeenCalledTimes(2);
  });

  it('global disable cancels cooldown requests; manual restart still works', async () => {
    vi.useFakeTimers();
    const { service, internals, add } = harness();
    const entry = { name: 'lab/local/worker', script: 'worker.js' }, handle = add(entry);
    const restart = vi.fn(async () => handle);
    internals.restartAppNow = restart;
    internals.getCoalescerState(entry.name).cooldownUntil = Date.now() + 3000;
    const queued = service.restartAfterChange(entry.name);
    await service.setWatchMode(false);
    await vi.advanceTimersByTimeAsync(3100);
    await queued;
    expect(restart).not.toHaveBeenCalled();
    await service.restartApp(entry.name);
    expect(restart).toHaveBeenCalledTimes(1);
  });
});

describe('definition ownership during an in-flight restart', () => {
  function pendingStop() {
    const { service, internals, add } = harness();
    const entry = { name: 'lab/local/worker', bootstrap: '/fixture/source/bootstrap.ts' };
    const handle = add(entry);
    let signalStopping!: () => void;
    const stopping = new Promise<void>(resolve => { signalStopping = resolve; });
    let finishStop!: () => void;
    // Keep the real coalescer, stop intent, lifecycle queue and redefine path.
    // Only process teardown and the final spawn are replaced with probes.
    internals.tearDownApp = vi.fn(async () => {
      signalStopping();
      await new Promise<void>(resolve => { finishStop = resolve; });
    });
    const start = vi.spyOn(service, 'startApp').mockImplementation(async next => add(next));
    const restarted = service.restartAfterChange(entry.name);
    // Attach rejection handling before the test releases the paused stop.
    const outcome = restarted.then(value => ({ value }), error => ({ error }));
    return { service, entry, handle, start, stopping, finish: () => finishStop(), outcome };
  }

  it('refuses the captured source restart after promotion to a sealed classic entry', async () => {
    const run = pendingStop();
    await run.stopping;
    const installed = { name: run.entry.name, script: 'dist/main.js', cwd: '/fixture/release',
      releaseRoot: '/fixture/release', watch: false as const };
    await run.service.redefineApp(run.entry.name, installed);
    run.finish();
    expect(await run.outcome).toMatchObject({ error: { message: expect.stringMatching(/definition changed while stopping/) } });
    expect(run.start).not.toHaveBeenCalled();
    expect(run.handle.status).toBe('stopped');
    expect(run.handle.entry).toBe(installed);
    await run.service.startKnownApp(run.entry.name);
    expect(run.start).toHaveBeenCalledExactlyOnceWith(installed);
  });

  it('revokes a source restart when its own watch policy changes during stop', async () => {
    const run = pendingStop();
    await run.stopping;
    await run.service.redefineApp(run.entry.name, { ...run.entry, watch: false });
    run.finish();
    expect(await run.outcome).toHaveProperty('error');
    expect(run.start).not.toHaveBeenCalled();
  });

  it('does not revive a revoked request when the same entry object is restored', async () => {
    const run = pendingStop();
    await run.stopping;
    await run.service.redefineApp(run.entry.name, { ...run.entry, watch: false });
    await run.service.redefineApp(run.entry.name, run.entry);
    run.finish();
    expect(await run.outcome).toHaveProperty('error');
    expect(run.start).not.toHaveBeenCalled();
  });

  it('treats an explicit identical redefinition as revocation, without respawning the captured entry', async () => {
    const run = pendingStop();
    await run.stopping;
    await run.service.redefineApp(run.entry.name, run.entry);
    run.finish();
    expect(await run.outcome).toHaveProperty('error');
    expect(run.start).not.toHaveBeenCalled();
    expect(run.handle.entry).toBe(run.entry);
  });

  it('finishes an admitted restart of an unchanged entry when global watching is disabled', async () => {
    const run = pendingStop();
    await run.stopping;
    await run.service.setWatchMode(false);
    run.finish();
    expect(await run.outcome).toHaveProperty('value');
    expect(run.start).toHaveBeenCalledExactlyOnceWith(run.entry);
    expect(run.service.devMode).toBe(false);
  });
});

describe('shared source edits, real esbuild and real child processes', () => {
  it('binds the cold workers to the declaration bundled from imported TypeScript', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitron-cold-import-'));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));
    const { internals, service, add } = harness();
    const entry = { name: 'sample', bootstrap: path.join(root, 'bootstrap.ts') };
    add(entry);
    const write = (name: string, text: string) => fs.writeFileSync(path.join(root, name), text);
    write('package.json', '{"type":"module"}');
    write('bootstrap.ts', "import { target } from './settings.js';" +
      "export default {name:'sample',version:'1',processes:[{name:'worker',module:target}]};");
    write('settings.ts', "export const target: string = './first.ts';");
    write('first.ts', "export const value: string = 'first-worker';");
    write('next.ts', "export const value: string = 'next-worker';");

    // Only move the save into the gap. The definition reader and both esbuild
    // contexts are real, and the same bootstrap.ts bytes survive both reads.
    const prepare = internals.prepareBootstrapBuild.bind(internals);
    let edited = false;
    internals.prepareBootstrapBuild = (...args: unknown[]) => {
      if (!edited) {
        edited = true;
        write('settings.ts', "export const target: string = './next.ts';");
      }
      return prepare(...args);
    };
    const captured = await internals.prepareInitialGraph(entry, entry.bootstrap);
    const graph = internals.buildResults.get(entry.name);
    internals.confirmBootstrapWatch(entry.name);
    const { build } = await service.inspectSourceWatch(entry.name);
    const { default: bundled } = await import(pathToFileURL(graph.bootstrapPath).href);
    const { value } = await import(pathToFileURL(graph.modulePaths.get('worker')).href);
    expect({ declared: captured.definition.processes[0].module, bundled: bundled.processes[0].module,
      worker: value, state: build?.state }).toEqual({
      declared: './next.ts', bundled: './next.ts', worker: 'next-worker', state: 'stable',
    });
  }, 10_000);

  it.each(['replace', 'remove', 'keep-editing'])('never admits a mixed cold graph during %s', async edit => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitron-watch-cold-'));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));
    const { internals, add } = harness();
    const bootstrap = path.join(root, 'bootstrap.ts');
    const entry = { name: 'sample', bootstrap };
    add(entry);
    const definition = (module: string) => ({ name: entry.name, requires: {}, version: '1', processes: [{ name: 'worker', module }] });
    const write = (module: string) => fs.writeFileSync(bootstrap, 'export default ' + JSON.stringify(definition(module)));
    write('./first.ts');
    fs.writeFileSync(path.join(root, 'first.ts'), 'export const value = "first-worker";');
    fs.writeFileSync(path.join(root, 'next.ts'), 'export const value = "next-worker";');
    let reads = 0;
    internals.readLaunchDefinition = async () => {
      const current = definition(reads === 0 ? './first.ts' : './next.ts');
      const observed = metadata.captureBootstrapMetadata(bootstrap, bootstrap, current);
      if (++reads === 1) {
        write('./next.ts');
        if (edit === 'remove') fs.unlinkSync(path.join(root, 'first.ts'));
      } else if (edit === 'keep-editing') write('./first.ts');
      return { definition: current, metadata: observed };
    };
    const capture = internals.prepareInitialGraph(entry, bootstrap);
    if (edit === 'keep-editing') await expect(capture).rejects.toThrow(metadata.BootstrapSourceChanged);
    else {
      expect((await capture).definition).toEqual(definition('./next.ts'));
      const graph = internals.buildResults.get(entry.name);
      expect(fs.readFileSync(graph.bootstrapPath, 'utf8')).toContain('./next.ts');
      expect(fs.readFileSync(graph.modulePaths.get('worker'), 'utf8')).toContain('next-worker');
    }
    expect(reads).toBe(2);
  });

  it('preserves watch:false apps, reconfigures live builds and drains a stopped app without affecting its neighbour', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitron-watch-policy-'));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'source.ts'), 'export const value = 1;');
    const { service, internals, add } = harness();
    const workers = new Map<string, { child: ChildProcess; value: number }>();
    const definitions = new Map<string, IAppDefinition>();
    const entries: IEcosystemAppEntry[] = [];
    async function stop(name: string) {
      const child = workers.get(name)?.child;
      if (child && child.exitCode === null && child.signalCode === null) {
        const exit = once(child, 'exit'); child.kill(); await exit;
      }
    }
    cleanups.push(async () => { await internals.buildService?.dispose(); await Promise.all([...workers.keys()].map(stop)); });
    async function launch(entry: IEcosystemAppEntry) {
      await stop(entry.name);
      await internals.prepareBootstrapBuild(entry, entry.bootstrap, definitions.get(entry.name));
      const bundle = internals.buildResults.get(entry.name).modulePaths.get('worker');
      const child = fork(bundle, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [] });
      workers.set(entry.name, { child, value: -1 });
      const [message] = await once(child, 'message');
      workers.set(entry.name, { child, value: (message as any).value });
      return service.getHandle(entry.name)!;
    }
    internals.restartAppNow = (name: string) => launch(service.getHandle(name)!.entry);
    for (const name of ['frozen', 'live', 'switchable']) {
      const dir = path.join(root, name); fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
      const definition = { name, version: '1.0.0', processes: [{ name: 'worker', module: './worker.ts' }] };
      fs.writeFileSync(path.join(dir, 'bootstrap.ts'), 'export default ' + JSON.stringify(definition));
      fs.writeFileSync(path.join(dir, 'worker.ts'), "import {value} from '../source.ts'; process.send?.({value}); setInterval(() => {}, 1000);");
      const entry = { name, bootstrap: path.join(dir, 'bootstrap.ts'), ...(name === 'frozen' && { watch: false as const }) };
      definitions.set(name, definition); entries.push(entry); add(entry); await launch(entry);
    }
    const frozenPid = workers.get('frozen')!.child.pid;
    const frozenBundle = internals.buildResults.get('frozen').modulePaths.get('worker');
    const frozenBytes = fs.readFileSync(frozenBundle, 'utf8');
    expect(service.getWatchedApps().map((a) => a.name).sort()).toEqual(['live', 'switchable']);
    await pause(400); // initial watch builds; positive control below proves event delivery
    fs.writeFileSync(path.join(root, 'source.ts'), 'export const value = 2;');
    await vi.waitFor(() => {
      expect(workers.get('live')!.value).toBe(2);
      expect(workers.get('switchable')!.value).toBe(2);
    }, { timeout: 10000 });
    expect(workers.get('frozen')!.child.pid).toBe(frozenPid);
    expect(workers.get('frozen')!.value).toBe(1);
    expect(fs.readFileSync(frozenBundle, 'utf8')).toBe(frozenBytes);

    // Reconfiguration must stop rebuilding, not merely suppress the restart log.
    await service.redefineApp('switchable', { ...entries[2]!, watch: false });
    const switchedPid = workers.get('switchable')!.child.pid;
    const switchedBundle = internals.buildResults.get('switchable').modulePaths.get('worker');
    const switchedBytes = fs.readFileSync(switchedBundle, 'utf8');
    fs.writeFileSync(path.join(root, 'source.ts'), 'export const value = 3;');
    await vi.waitFor(() => expect(workers.get('live')!.value).toBe(3), { timeout: 10000 });
    expect(workers.get('switchable')!.child.pid).toBe(switchedPid);
    expect(fs.readFileSync(switchedBundle, 'utf8')).toBe(switchedBytes);
    expect(workers.get('frozen')!.child.pid).toBe(frozenPid);

    await service.restartApp('frozen');
    expect(workers.get('frozen')!.value).toBe(3);
    expect(workers.get('frozen')!.child.pid).not.toBe(frozenPid);
    expect(service.getWatchedApps().map((a) => a.name)).toEqual(['live']);

    await service.setWatchMode(false);
    expect(service.getWatchedApps()).toEqual([]);
    const livePid = workers.get('live')!.child.pid;
    const liveBundle = internals.buildResults.get('live').modulePaths.get('worker');
    const liveBytes = fs.readFileSync(liveBundle, 'utf8');
    fs.writeFileSync(path.join(root, 'source.ts'), 'export const value = 4;');
    await pause(1000);
    expect(workers.get('live')!.child.pid).toBe(livePid);
    expect(fs.readFileSync(liveBundle, 'utf8')).toBe(liveBytes);
    await service.setWatchMode(true, ['live']);
    // A change made while watch was disabled must reach the running process
    // on enable, without requiring another source edit to reveal it.
    await vi.waitFor(() => expect(workers.get('live')!.value).toBe(4), { timeout: 10000 });
    fs.writeFileSync(path.join(root, 'source.ts'), 'export const value = 5;');
    await vi.waitFor(() => expect(workers.get('live')!.value).toBe(5), { timeout: 10000 });
    expect(workers.get('switchable')!.child.pid).toBe(switchedPid);

    await service.redefineApp('switchable', entries[2]!);
    await service.setWatchMode(true);
    await vi.waitFor(() => expect(workers.get('switchable')!.value).toBe(5), { timeout: 10000 });
    // Keep the real stop intent and lifecycle queue; the harness children are
    // stopped through their actual process exit rather than a mocked status.
    internals.tearDownApp = (handle: AppHandle) => stop(handle.name);
    const stoppedChild = workers.get('live')!.child;
    await service.stopApp('live');
    expect(stoppedChild.exitCode !== null || stoppedChild.signalCode !== null).toBe(true);
    expect(service.getAppStatus('live')).toBe('stopped');
    expect(service.getWatchedApps().map(app => app.name)).toEqual(['switchable']);
    const stoppedBytes = fs.readFileSync(liveBundle, 'utf8');
    // Global reconfiguration must not resurrect a stopped source builder.
    await service.setWatchMode(true);
    await service.redefineApp('live', entries[1]!);
    fs.writeFileSync(path.join(root, 'source.ts'), 'export const value = 6;');
    await vi.waitFor(() => expect(workers.get('switchable')!.value).toBe(6), { timeout: 10000 });
    expect(service.getWatchedApps().map(app => app.name)).toEqual(['switchable']);
    expect(fs.readFileSync(liveBundle, 'utf8')).toBe(stoppedBytes);
    expect(workers.get('live')!.child).toBe(stoppedChild);
    expect(service.getAppStatus('live')).toBe('stopped');
  }, 30000);

  it('arms watches after a production source build and keeps sealed entries out of automatic restarts', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitron-watch-enable-'));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    const bootstrap = path.join(root, 'bootstrap.ts');
    fs.writeFileSync(bootstrap, 'export default {name:"source",processes:[]};');
    const { service, internals, add } = harness();
    service.devMode = false;
    const entry = { name: 'source', bootstrap };
    const handle = add(entry);
    const definition = { name: 'source', processes: [] };
    await internals.prepareBootstrapBuild(entry, bootstrap, definition);
    const buildService = internals.buildService;
    expect(service.getWatchedApps()).toEqual([]);
    const restart = vi.fn(async () => handle);
    internals.restartAppNow = restart;
    fs.writeFileSync(bootstrap, 'export default {name:"changed",processes:[]};');
    await service.setWatchMode(true);
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1), { timeout: 10000 });
    expect(internals.buildService).toBe(buildService);
    expect(service.getWatchedApps().map(app => app.name)).toEqual(['source']);
    // The restart above is a spy. The watcher must not publish on its own.
    expect(fs.existsSync(path.join(root, '.omnitron-build/bootstrap.js.map'))).toBe(false);
    const candidate = await buildService.prepareWatchBuild('source', bootstrap, definition, true);
    candidate.commit();
    expect(fs.existsSync(path.join(root, '.omnitron-build/bootstrap.js.map'))).toBe(true);
    const sealed = add({ name: 'sealed', script: 'main.js', releaseRoot: '/installed/release' });
    await service.restartAfterChange(sealed.name);
    expect(restart).toHaveBeenCalledTimes(1);
    await service.setWatchMode(false);
    expect(service.devMode).toBe(false);
    expect(service.getWatchedApps()).toEqual([]);
  }, 15000);

  it('cancels an already scheduled debounce and an unfinished watch registration', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitron-watch-cancel-'));
    cleanups.push(async () => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    const source = path.join(root, 'bootstrap.ts');
    fs.writeFileSync(source, 'export default 1;');
    const definition = { name: 'probe', version: '1.0.0', processes: [] };
    const service = new BuildService(true), callback = vi.fn();
    cleanups.push(() => service.dispose());
    const initial = await service.buildApp('probe', source, definition);
    const bytes = fs.readFileSync(initial.bootstrapPath, 'utf8');
    await service.watchApp('probe', source, definition, callback);
    await pause(300);
    const revision = service.watchRevision('probe');
    fs.writeFileSync(source, 'export default 2;');
    const output = path.join(root, '.omnitron-build/bootstrap.js');
    await vi.waitFor(() => expect(service.watchRevision('probe')).not.toBe(revision), { timeout: 5000, interval: 10 });
    expect(fs.readFileSync(output, 'utf8')).toBe(bytes);
    await service.unwatchApp('probe');
    await pause(1000);
    expect(callback).not.toHaveBeenCalled();
    const pending = service.watchApp('probe', source, definition, callback);
    await service.unwatchApp('probe');
    await pending;
    expect(service.isWatching('probe')).toBe(false);
    fs.writeFileSync(source, 'export default 3;');
    await pause(1000);
    expect(fs.readFileSync(output, 'utf8')).toBe(bytes);
    expect(callback).not.toHaveBeenCalled();
  });
});
