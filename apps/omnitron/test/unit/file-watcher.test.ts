import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
/**
 * FileWatcher behaviour.
 *
 * ## Why these tests drive a fake watcher
 *
 * What is worth testing here is this class's logic: which paths it ignores,
 * how it debounces, and what happens to changes that land while a restart is
 * in flight. What is NOT worth testing is `fs.watch`.
 *
 * On macOS `fs.watch(dir, { recursive: true })` is FSEvents, and it behaves
 * nothing like inotify: the stream needs a few hundred milliseconds to arm
 * (writes before that are dropped outright, never delivered late), and
 * steady-state delivery then lags by seconds — 3.6s in one measured run
 * under load.
 *
 * The earlier version of this file wrote real files and slept 300ms. On macOS
 * that meant the four "should trigger restart" cases failed every run, and —
 * worse — the three "should NOT trigger restart" cases passed for the wrong
 * reason: they sampled the mock before delivery, so they would have passed
 * just as happily if the watcher restarted on every `node_modules`, `dist`
 * and `.png` write. Two carried `retry: 2` and a comment blaming FS timing,
 * which is how a vacuous test survives.
 *
 * So the tests below inject events through the `watchDirectory` seam and
 * assert exactly. The last case pins the seam itself to `fs.watch` with a
 * spy, so it cannot silently stop matching reality — asserting the call
 * rather than waiting for an OS event, which is what kept this suite honest
 * without making it hostage to FSEvents' latency.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { FileWatcher } from '../../src/orchestrator/file-watcher.js';
import { compileBootstrap } from '../../src/orchestrator/ts-compiler.js';
import type { IEcosystemConfig, IEcosystemAppEntry } from '../../src/config/types.js';
import type { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';

function createMockLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: vi.fn().mockReturnThis(),
    level: 'debug' as const,
  };
}

function createMockOrchestrator(overrides: Record<string, unknown> = {}) {
  const restart = vi.fn().mockResolvedValue(undefined);
  return {
    restartApp: restart,
    restartAfterChange: overrides['restartApp'] ?? restart,
    // The real orchestrator has this, and `triggerRestart` calls it from
    // inside its own catch — a double without it made the failure path
    // throw rather than log. See «survives a diagnostic that throws».
    explainPortConflict: vi.fn().mockResolvedValue(null),
    ...overrides,
  } as unknown as OrchestratorService;
}

function createTestConfig(apps: IEcosystemAppEntry[]): IEcosystemConfig {
  return { ...DEFAULT_ECOSYSTEM, apps };
}

/**
 * A FileWatcher whose platform watcher is a hand-driven emitter.
 *
 * `emit()` delivers the change synchronously, the way inotify effectively
 * does, so a test can assert on the debounce window without racing the OS.
 */
class TestFileWatcher extends FileWatcher {
  public watchedDirs: string[] = [];
  public resources: Array<{ emitter: EventEmitter; close: ReturnType<typeof vi.fn> }> = [];
  private handlers = new Map<string, (eventType: string, filename: string | null) => void>();

  protected override watchDirectory(
    dir: string,
    onEvent: (eventType: string, filename: string | null) => void
  ): fs.FSWatcher {
    this.watchedDirs.push(dir);
    this.handlers.set(dir, onEvent);
    const emitter = new EventEmitter();
    const close = vi.fn(() => this.handlers.delete(dir));
    this.resources.push({ emitter, close });
    return Object.assign(emitter, { close }) as unknown as fs.FSWatcher;
  }

  /** Deliver a change for `relativePath` under the first watched directory. */
  emit(relativePath: string, eventType = 'change'): void {
    const handler = [...this.handlers.values()][0];
    if (!handler) throw new Error('no directory is being watched');
    handler(eventType, relativePath);
  }
}

describe('FileWatcher', () => {
  let tmpDir: string;
  let appDir: string;
  let srcDir: string;
  let watcher: FileWatcher;
  let logger: ReturnType<typeof createMockLogger>;
  let orchestrator: ReturnType<typeof createMockOrchestrator>;

  const restartMock = () => orchestrator.restartApp as ReturnType<typeof vi.fn>;

  /** Let the debounce timer fire and the async restart chain settle. */
  async function settle(debounceMs = 50): Promise<void> {
    await new Promise((r) => setTimeout(r, debounceMs + 150));
  }

  function startWatcher(debounceMs = 50, apps?: IEcosystemAppEntry[]): TestFileWatcher {
    const config = createTestConfig(
      apps ?? [{ name: 'test-app', script: path.join(appDir, 'src', 'bootstrap.ts') }]
    );
    const w = new TestFileWatcher(logger as any, orchestrator as any, config, tmpDir, debounceMs);
    watcher = w;
    w.start();
    return w;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnitron-watcher-test-'));
    appDir = path.join(tmpDir, 'test-app');
    srcDir = path.join(appDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), '{"name":"test-app"}');
    fs.writeFileSync(path.join(srcDir, 'bootstrap.ts'), 'export default {}');

    logger = createMockLogger();
    orchestrator = createMockOrchestrator();
  });

  afterEach(() => {
    if (watcher) watcher.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // --- Registration ------------------------------------------------------

  it('watches the app directory resolved from its entry point', () => {
    const w = startWatcher();

    expect(w.getWatchedApps()).toEqual([{ name: 'test-app', directory: appDir }]);
    expect(w.watchedDirs).toEqual([appDir]);
  });

  it('watches nothing when the entry file is not where the base says', () => {
    // The defect this guards. `bootstrap: './apps/storage/src/bootstrap.ts'`
    // is relative to the PROJECT root; when the entry carries no `cwd` the
    // base falls back to the daemon's cwd. Resolving against the wrong base
    // gives a path that does not exist — and walking UP from it finds the
    // first `package.json` on the way to the filesystem root, which was the
    // daemon's own package.
    //
    // Every downstream app ended up watching `apps/omnitron`. One edit to
    // `src/commands/doctor.ts` restarted four of them in the same
    // millisecond, and editing their own sources restarted nothing.
    // The entry must be a path that does NOT exist but sits under a
    // directory that DOES have a package.json — that is what makes the walk
    // find something. A nonexistent path with no package.json above it fails
    // for a different reason and would let the defect through; the first
    // version of this test did exactly that and passed with the fix removed.
    const w = startWatcher(50, [
      { name: 'ghost', script: path.join(appDir, 'nested', 'no-such', 'main.ts') },
    ]);

    expect(w.watchedDirs, 'must not fall back to an ancestor package').toEqual([]);
    expect(w.getWatchedApps()).toEqual([]);
  });

  it('does not climb out of the app when the entry is real', () => {
    // The other half: a real entry must still resolve to its own package,
    // not to an ancestor that happens to have a package.json. `appDir` has
    // one; `tmpDir` above it does not, but the walk must stop at the first
    // either way.
    const w = startWatcher();
    expect(w.watchedDirs).toEqual([appDir]);
    expect(w.watchedDirs[0]).not.toBe(tmpDir);
  });

  it('refuses to restart an app that only shares a name', async () => {
    // `resolveAppName` matches on the short name — that is what makes stack
    // namespacing work, and it is also what lets a stray ecosystem config
    // in the daemon's working directory (`omnitron init` writes one, with
    // apps called `main`, `storage`, `payments`) point at somebody else's
    // running app. A change under that config's tree then restarts an app it
    // has nothing to do with.
    //
    // Observed: four downstream apps restarted in the same millisecond from one
    // edit to `apps/omnitron/src/commands/doctor.ts`.
    const restartApp = vi.fn().mockResolvedValue(undefined);
    orchestrator = createMockOrchestrator({
      restartApp,
      getAppStatus: () => 'online',
      resolveAppName: () => 'acme/dev/test-app',
      getHandle: () => ({ entry: { name: 'acme/dev/test-app', bootstrap: '/elsewhere/src/bootstrap.ts' } }),
    });

    const w = startWatcher();
    w.emit('src/changed.ts');
    await settle();

    expect(restartApp, 'a different entry point is a different app').not.toHaveBeenCalled();
  });

  it('restarts when the entry points agree', async () => {
    // The other half — without this the check above passes by refusing
    // everything, which would be worse than the defect.
    const restartApp = vi.fn().mockResolvedValue(undefined);
    const script = path.join(appDir, 'src', 'bootstrap.ts');
    orchestrator = createMockOrchestrator({
      restartApp,
      getAppStatus: () => 'online',
      resolveAppName: () => 'acme/dev/test-app',
      getHandle: () => ({ entry: { name: 'acme/dev/test-app', script } }),
    });

    const w = startWatcher(50, [{ name: 'test-app', script }]);
    w.emit('src/changed.ts');
    await settle();

    expect(restartApp).toHaveBeenCalledWith('acme/dev/test-app');
  });

  it('applies watch:false to an existing watcher and cancels its pending debounce', async () => {
    const script = path.join(appDir, 'src', 'bootstrap.ts');
    const w = startWatcher(50, [{ name: 'test-app', script }]);
    w.emit('src/changed.ts');
    w.applyConfig(createTestConfig([{ name: 'test-app', script, watch: false }]));
    expect(w.getWatchedApps()).toEqual([]);
    await settle();
    expect(restartMock()).not.toHaveBeenCalled();
    w.applyConfig(createTestConfig([{ name: 'test-app', script }]));
    w.emit('src/changed-again.ts');
    await settle();
    expect(restartMock()).toHaveBeenCalledTimes(1);
  });

  it('never watches declared installed entries even with an explicit watch request', () => {
    const script = path.join(appDir, 'src', 'bootstrap.ts');
    const w = startWatcher(50, [{ name: 'test-app', script, releaseRoot: appDir, watch: srcDir }]);
    expect(w.getWatchedApps()).toEqual([]);
    expect(w.watchedDirs).toEqual([]);
    w.addApp({ name: 'another-installed-app', script, releaseRoot: appDir, watch: srcDir });
    expect(w.getWatchedApps()).toEqual([]);
    expect(w.watchedDirs).toEqual([]);
    // Conservative source policy is not a receipt authenticity assertion.
    w.addApp({ name: 'unverified-boundary', script, releaseRoot: '/missing-boundary' });
    expect(w.watchedDirs).toEqual([]);
  });

  it('removes a same-path source watcher when config declares an installed boundary', async () => {
    const script = path.join(appDir, 'src', 'bootstrap.ts');
    const source = { name: 'test-app', script };
    const w = startWatcher(50, [source]);
    w.emit('src/changed.ts');
    w.applyConfig(createTestConfig([{ ...source, releaseRoot: appDir }]));
    expect(w.getWatchedApps()).toEqual([]);
    expect(() => w.emit('src/late.ts')).toThrow(/no directory is being watched/);
    await settle();
    expect(restartMock()).not.toHaveBeenCalled();
    // Returning explicitly to source mode can watch again; no global disable.
    w.applyConfig(createTestConfig([source]));
    w.emit('src/changed-again.ts');
    await settle();
    expect(restartMock()).toHaveBeenCalledTimes(1);
  });

  it.each(['releaseRoot', 'watch'] as const)('revokes a queued event when the owner changes %s before config reload', async (policy) => {
    const script = path.join(appDir, 'src', 'bootstrap.ts');
    const handle = { entry: { name: 'test-app', script } as IEcosystemAppEntry };
    orchestrator = createMockOrchestrator({ getHandle: () => handle, getAppStatus: () => 'online' });
    const w = startWatcher(50, [{ name: 'test-app', script }]);
    w.emit('src/positive-control.ts');
    await settle();
    expect(restartMock()).toHaveBeenCalledTimes(1);
    w.emit('src/queued.ts');
    handle.entry = { ...handle.entry, ...(policy === 'releaseRoot' ? { releaseRoot: appDir } : { watch: false as const }) };
    await settle();
    expect(restartMock()).toHaveBeenCalledTimes(1);
    expect(w.getWatchedApps()).toEqual([]);
    expect(() => w.emit('src/late.ts')).toThrow(/no directory is being watched/);
  });

  it('watches every application in the owner-selected inventory', () => {
    const app2Dir = path.join(tmpDir, 'other-app');
    const app2Src = path.join(app2Dir, 'src');
    fs.mkdirSync(app2Src, { recursive: true });
    fs.writeFileSync(path.join(app2Dir, 'package.json'), '{"name":"other-app"}');
    fs.writeFileSync(path.join(app2Src, 'main.ts'), 'export {}');

    const config = createTestConfig([
      { name: 'test-app', script: path.join(appDir, 'src', 'bootstrap.ts') },
      { name: 'other-app', script: path.join(app2Src, 'main.ts') },
    ]);
    const w = new TestFileWatcher(logger as any, orchestrator as any, config, tmpDir, 50);
    watcher = w;
    w.start();

    expect(w.getWatchedApps().map(app => app.name)).toEqual(['test-app', 'other-app']);
  });

  it('skips apps with no entry point and says so', () => {
    startWatcher(50, [{ name: 'no-entry' } as IEcosystemAppEntry]);

    expect(watcher.getWatchedApps()).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ app: 'no-entry' }),
      expect.stringContaining('skipping watch')
    );
  });

  it('watches owned apps independently of their autostart setting', () => {
    startWatcher(50, [
      { name: 'test-app', script: path.join(appDir, 'src', 'bootstrap.ts'), enabled: false },
    ]);
    expect(watcher.getWatchedApps()).toEqual([{ name: 'test-app', directory: appDir }]);
  });

  it('adds and removes apps at runtime', () => {
    startWatcher(50, []);
    expect(watcher.getWatchedApps()).toHaveLength(0);

    watcher.addApp({ name: 'test-app', script: path.join(appDir, 'src', 'bootstrap.ts') });
    expect(watcher.getWatchedApps()).toHaveLength(1);

    watcher.removeApp('test-app');
    expect(watcher.getWatchedApps()).toHaveLength(0);
  });

  describe('applyConfig — a reload changes the watch set', () => {
    /**
     * `addApp` / `removeApp` were the mechanism for this and had no caller
     * outside the test above, so a config reload updated the orchestrator
     * and left the watcher on the old app list. The test that exercised
     * them proved they worked; nothing proved they were reached.
     */
    const entry = (name: string) => ({ name, script: path.join(appDir, 'src', 'bootstrap.ts') });

    it('watches an app that the reloaded config added', () => {
      const w = startWatcher(50, [entry('test-app')]);

      w.applyConfig(createTestConfig([entry('test-app'), entry('second-app')]));

      expect(w.getWatchedApps().map((a) => a.name).sort()).toEqual(['second-app', 'test-app']);
    });

    it('stops watching an app the reloaded config removed', async () => {
      // The consequence, not just the bookkeeping: a stale watcher went on
      // restarting an app the config no longer describes.
      const w = startWatcher(50, [entry('test-app')]);
      w.applyConfig(createTestConfig([]));

      expect(w.getWatchedApps()).toHaveLength(0);

      restartMock().mockClear();
      expect(() => w.emit('src/index.ts')).toThrow(/no directory is being watched/);
      await settle();
      expect(restartMock()).not.toHaveBeenCalled();
    });

    it('handles a rename as a removal and an addition together', () => {
      const w = startWatcher(50, [entry('old-name')]);

      w.applyConfig(createTestConfig([entry('new-name')]));

      expect(w.getWatchedApps().map((a) => a.name)).toEqual(['new-name']);
    });

    it('leaves an unchanged app’s watcher in place', () => {
      // Re-arming every watcher on every reload would drop the debounce
      // state and re-trigger builds — the fix must be a diff, not a restart.
      const w = startWatcher(50, [entry('test-app')]);
      const before = w.watchedDirs.length;

      w.applyConfig(createTestConfig([entry('test-app')]));

      expect(w.watchedDirs.length).toBe(before);
      expect(w.getWatchedApps().map((a) => a.name)).toEqual(['test-app']);
    });

    it('does not revoke an owned app when only autostart is disabled', () => {
      const w = startWatcher(50, [entry('test-app')]);

      w.applyConfig(createTestConfig([{ ...entry('test-app'), enabled: false }]));

      expect(w.getWatchedApps()).toEqual([{ name: 'test-app', directory: appDir }]);
    });
  });

  it('closes partial subscriptions when a required include directory is missing', () => {
    const w = startWatcher(50, [{ name: 'test-app', script: path.join(srcDir, 'bootstrap.ts'),
      watch: { directory: srcDir, include: [path.join(appDir, 'missing')] } }]);
    expect(w.resources).toHaveLength(1);
    expect(w.resources[0]!.close).toHaveBeenCalledTimes(1);
    expect(w.getWatchedApps()).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
      error: expect.stringContaining('Watch directory does not exist'),
    }), 'Failed to start file watcher');
  });

  it('revokes the whole registration on a native error and cancels pending edits', async () => {
    const w = startWatcher();
    w.emit('src/changed.ts');
    w.resources[0]!.emitter.emit('error', new Error('watch descriptor lost'));
    expect(w.resources[0]!.close).toHaveBeenCalledTimes(1);
    expect(w.getWatchedApps()).toEqual([]);
    await settle();
    expect(restartMock()).not.toHaveBeenCalled();
  });

  it('drops every watcher on stop()', () => {
    startWatcher();
    expect(watcher.getWatchedApps()).toHaveLength(1);

    watcher.stop();
    expect(watcher.getWatchedApps()).toHaveLength(0);
  });

  // --- What triggers a restart -------------------------------------------

  it('restarts on a .ts change', async () => {
    const w = startWatcher();
    w.emit('src/service.ts');
    await settle();

    expect(orchestrator.restartApp).toHaveBeenCalledWith('test-app');
  });

  it('restarts on a .json change', async () => {
    const w = startWatcher();
    w.emit('src/config.json');
    await settle();

    expect(orchestrator.restartApp).toHaveBeenCalledWith('test-app');
  });

  it('ignores its own temporary bootstrap events but watches ordinary .mjs files', async () => {
    const w = startWatcher();
    const output = await compileBootstrap(path.join(srcDir, 'bootstrap.ts'));
    const relative = path.relative(appDir, fileURLToPath(output.outputUrl));
    try {
      w.emit(relative, 'rename');
      w.emit(relative);
    } finally {
      output.release();
    }
    w.emit(relative, 'rename');
    await settle();
    expect(restartMock()).not.toHaveBeenCalled();
    w.emit('src/entry.omnitron-compiled.mjs');
    await settle();
    expect(restartMock()).toHaveBeenCalledExactlyOnceWith('test-app');
  });

  it('does not report a completed restart when the owner returns no confirmation', async () => {
    const w = startWatcher();
    w.emit('src/service.ts');
    await settle();
    expect(restartMock()).toHaveBeenCalledExactlyOnceWith('test-app');
    expect(logger.info).not.toHaveBeenCalledWith({ app: 'test-app' }, 'Restart complete');
    expect(logger.debug).toHaveBeenCalledWith({ app: 'test-app' }, 'Source refresh was cancelled or not confirmed');
  });

  it.each([
    ['node_modules/some-pkg/index.js', 'node_modules'],
    ['dist/index.js', 'dist'],
    ['.git/HEAD', 'a dotted directory'],
    ['coverage/lcov.info', 'coverage'],
    ['src/logo.png', 'an unwatched extension'],
    ['src/notes.md', 'an unwatched extension'],
    ['src/no-extension', 'no extension at all'],
  ])('does not restart for %s (%s)', async (changedPath) => {
    const w = startWatcher();
    w.emit(changedPath);
    await settle();

    expect(orchestrator.restartApp).not.toHaveBeenCalled();
  });

  it('debounces a burst into a single restart', async () => {
    const w = startWatcher(80);
    w.emit('src/a.ts');
    w.emit('src/b.ts');
    w.emit('src/c.ts');
    await settle(80);

    expect(restartMock().mock.calls.length).toBe(1);
    expect(orchestrator.restartApp).toHaveBeenCalledWith('test-app');
  });

  it('logs a failed restart instead of throwing', async () => {
    restartMock().mockRejectedValueOnce(new Error('restart failed'));
    const w = startWatcher();

    w.emit('src/broken.ts');
    await settle();

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ app: 'test-app', error: 'restart failed' }),
      'Restart failed'
    );
  });

  it('names who holds the port when the orchestrator can work it out', async () => {
    orchestrator = createMockOrchestrator({
      restartApp: vi.fn().mockRejectedValue(new Error('listen EADDRINUSE: address already in use :::3001')),
      explainPortConflict: vi.fn().mockResolvedValue('port 3001 is held by pid 4242 (main)'),
    });
    const w = startWatcher();

    w.emit('src/broken.ts');
    await settle();

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ app: 'test-app' }),
      'Restart failed — port 3001 is held by pid 4242 (main)'
    );
  });

  it('survives a diagnostic that throws — the failure it explains still stands', async () => {
    // This runs inside the catch that reports the restart failure, and
    // `triggerRestart` is called as `void triggerRestart(app)`: an error
    // here has nothing left to catch it and lands as an unhandled
    // rejection, which is how the whole file started throwing.
    orchestrator = createMockOrchestrator({
      restartApp: vi.fn().mockRejectedValue(new Error('restart failed')),
      explainPortConflict: vi.fn().mockRejectedValue(new Error('lsof: command not found')),
    });
    const w = startWatcher();

    w.emit('src/broken.ts');
    await settle();

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ app: 'test-app', error: 'restart failed' }),
      'Restart failed'
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ app: 'test-app', error: 'lsof: command not found' }),
      'Could not work out who holds the port — the restart failure above stands'
    );
  });

  describe('classic source observations', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('records each eligible change before debounce and accepts only a confirmed refresh', async () => {
      const w = startWatcher();
      const status = () => w.watchStatus('test-app')!;
      expect(status()).toMatchObject({ accepted: 0, state: 'failed' });
      expect(w.acceptWatchBuild('test-app', status().attempt)).toBe(true);
      const initial = status();
      expect(initial).toMatchObject({ attempt: initial.accepted, state: 'stable' });
      w.emit('src/service.test.ts');
      expect(status()).toEqual(initial);
      w.emit('src/service.ts');
      const first = status().attempt;
      expect(first).toBeGreaterThan(initial.attempt);
      w.emit('src/service.ts');
      const second = status().attempt;
      expect(second).toBeGreaterThan(first);
      expect(w.acceptWatchBuild('test-app', first)).toBe(false);
      expect(w.acceptWatchBuild('test-app', second)).toBe(false);
      expect(status()).toEqual({ attempt: second, accepted: initial.accepted, state: 'pending' });
      expect(restartMock()).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(50);
      expect(status()).toEqual({ attempt: second, accepted: initial.accepted, state: 'failed' });
      restartMock().mockRejectedValueOnce(new Error('invalid source')).mockResolvedValueOnce({});
      w.emit('src/service.ts');
      await vi.advanceTimersByTimeAsync(50);
      expect(status()).toMatchObject({ accepted: initial.accepted, state: 'failed' });
      w.emit('src/service.ts');
      const repaired = status().attempt;
      await vi.advanceTimersByTimeAsync(50);
      expect(status()).toEqual({ attempt: repaired, accepted: repaired, state: 'stable' });
      expect(restartMock()).toHaveBeenCalledTimes(3);
    });

    it('keeps a later edit pending until its own debounce ends, then restarts exactly once', async () => {
      let finish!: () => void;
      restartMock().mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({}); })).mockResolvedValue({});
      const w = startWatcher();
      const status = () => w.watchStatus('test-app')!;
      w.emit('src/first.ts');
      const first = status().attempt;
      await vi.advanceTimersByTimeAsync(50);
      expect(status().state).toBe('pending');
      w.emit('src/second.ts');
      const second = status().attempt;
      finish();
      await vi.advanceTimersByTimeAsync(49);
      expect(w.acceptWatchBuild('test-app', first)).toBe(false);
      expect(status()).toEqual({ attempt: second, accepted: 0, state: 'pending' });
      expect(restartMock()).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(restartMock()).toHaveBeenCalledTimes(2);
      expect(status()).toEqual({ attempt: second, accepted: second, state: 'stable' });
    });

    it('cannot confirm a new watcher using a receipt from before a global disable', () => {
      const old = startWatcher();
      const previous = old.watchStatus('test-app')!.attempt;
      expect(old.acceptWatchBuild('test-app', previous)).toBe(true);
      old.stop();
      const current = startWatcher();
      expect(current.watchStatus('test-app')!.attempt).toBeGreaterThan(previous);
      expect(current.acceptWatchBuild('test-app', previous)).toBe(false);
      expect(current.acceptWatchBuild('test-app', undefined)).toBe(false);
      expect(current.watchStatus('test-app')).toMatchObject({ accepted: 0, state: 'failed' });
    });

    it.each(['stop', 'remove', 'revoke'])('invalidates queued edits and late receipts on %s', async action => {
      const entry = { name: 'test-app', script: path.join(srcDir, 'bootstrap.ts') };
      const w = startWatcher(50, [entry]);
      const status = () => w.watchStatus(entry.name);
      const baseline = status()!.attempt;
      expect(w.acceptWatchBuild(entry.name, baseline)).toBe(true);
      let finish!: () => void;
      restartMock().mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({}); }));
      w.emit('src/first.ts');
      await vi.advanceTimersByTimeAsync(50);
      w.emit('src/second.ts');
      const queued = status()!.attempt;
      if (action === 'revoke') {
        w.revokePending(entry.name);
      } else {
        if (action === 'stop') w.stop();
        else w.removeApp(entry.name);
        expect(status()).toBeUndefined();
        if (action === 'stop') w.start();
        else w.addApp(entry);
      }
      const current = status()!.attempt;
      expect(current).toBeGreaterThan(queued);
      finish();
      await vi.advanceTimersByTimeAsync(100);
      expect(restartMock()).toHaveBeenCalledTimes(1);
      expect(status()).toEqual({ attempt: current, accepted: action === 'revoke' ? baseline : 0, state: 'failed' });
      expect(w.acceptWatchBuild(entry.name, queued)).toBe(false);
      expect(logger.info).not.toHaveBeenCalledWith({ app: entry.name }, 'Restart complete');
    });
  });

  // --- The in-flight queue -----------------------------------------------

  it('does not drop changes that arrive while a restart is in flight', async () => {
    // `triggerRestart` used to `clear()` the pending set when it found a
    // restart already running — the exact opposite of the hand-off its own
    // `finally` block implements, which only re-triggers when the set is
    // non-empty. An edit saved during a restart was therefore lost silently
    // and the app kept running the previous code.
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((started) => {
      restartMock().mockImplementationOnce(
        () =>
          new Promise<void>((done) => {
            started();
            releaseFirst = done;
          })
      );
    });

    const w = startWatcher();
    w.emit('src/first.ts');
    await firstStarted;

    // Arrives while the first restart is still running.
    w.emit('src/during-restart.ts');
    await settle();
    expect(restartMock().mock.calls.length).toBe(1);

    releaseFirst();
    await settle();

    expect(restartMock().mock.calls.length).toBe(2);
  });

  // --- The seam matches reality ------------------------------------------

  it('wires the seam to a real recursive fs.watch', () => {
    // Guards the seam: every test above talks to a substitute, so if
    // `watchDirectory` stopped calling `fs.watch` — or dropped `recursive` —
    // they would all still pass while the daemon watched nothing.
    //
    // This asserts the call rather than waiting for an event on purpose. The
    // earlier end-to-end version wrote a real file and waited, which made it
    // hostage to FSEvents: it needs hundreds of ms to arm and delivers
    // seconds late, so on a loaded machine it timed out at 30s and failed a
    // suite that had nothing wrong with it. Whether `fs.watch` delivers is
    // Node's contract to keep, not this repo's to re-verify on every run.
    //
    // That rewrite removed the wait and kept the real watcher, which left
    // most of the cost in place: tearing down a recursive FSEvents stream on
    // macOS is load-dependent, measured here between 0 ms idle and 19 s at
    // load 93, and it is paid in `afterEach`. The suite went on failing on a
    // 30 s hook timeout, now with an explanation that no longer described it.
    //
    // So the watcher is a stub. The seam — `fs.watch` called with this
    // directory, `recursive: true`, and a callback — is exactly what is
    // asserted, and it is asserted without asking the operating system for
    // anything.
    const fakeWatcher = { close: vi.fn(), on: vi.fn(), unref: vi.fn() } as unknown as fs.FSWatcher;
    const watchSpy = vi.spyOn(fs, 'watch').mockReturnValue(fakeWatcher);
    try {
      const config = createTestConfig([{ name: 'test-app', script: path.join(appDir, 'src', 'bootstrap.ts') }]);
      watcher = new FileWatcher(logger as any, orchestrator as any, config, tmpDir, 50);
      watcher.start();

      expect(watchSpy).toHaveBeenCalledTimes(1);
      const [dir, options] = watchSpy.mock.calls[0]!;
      expect(dir).toBe(appDir);
      expect(options).toMatchObject({ recursive: true });
      expect(watchSpy).toHaveBeenCalledWith(appDir, expect.objectContaining({ recursive: true }), expect.any(Function));
    } finally {
      watchSpy.mockRestore();
    }
  });

  describe('tests do not restart the thing they test', () => {
    /**
     * `IGNORE_PATTERNS` had no `test` segment and `.ts` is a watched
     * extension, so `test/unit/foo.test.ts` was a watched file: saving it
     * restarted an application that never loads it. On a loaded host those
     * restarts do not always fit inside the app's startup budget, so a day of
     * writing tests produced a stream of restarts that could not change
     * anything about the running code.
     *
     * Every existing case in this file emits `src/changed.ts` or
     * `src/index.ts` — the path that mattered was never exercised, so the
     * defect survived a test file covering the very function that held it.
     */
    it.each([
      'test/unit/foo.test.ts',
      'tests/integration/bar.ts',
      '__tests__/baz.ts',
      'src/service.spec.ts',
      'src/service.test.ts',
      'src/component.test.tsx',
    ])('does not restart for %s', async (changed) => {
      const w = startWatcher();
      w.emit(changed);
      await settle();
      expect(restartMock()).not.toHaveBeenCalled();
    });

    it('still restarts for the source sitting beside them', async () => {
      // The guard must not be so wide that it swallows what the watcher is
      // for: `service.ts` lives in the same directory as `service.spec.ts`.
      const w = startWatcher();
      w.emit('src/service.ts');
      await settle();
      expect(restartMock()).toHaveBeenCalled();
    });
  });

});
