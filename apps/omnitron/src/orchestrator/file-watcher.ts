/**
 * FileWatcher — Watches app source directories for file changes
 *
 * Uses Node.js native `fs.watch({ recursive: true })` (stable since Node 20+).
 * On file change → debounce → orchestrator.restartAfterChange() which handles
 * any topology: single-process, multi-process (server + worker pools), classic fork.
 *
 * Platform note (macOS): `{ recursive: true }` is backed by FSEvents, which
 * behaves materially differently from inotify. The stream takes a few hundred
 * milliseconds to arm after `fs.watch()` returns, and writes in that window
 * are dropped outright — not delivered late. Steady-state delivery then lags
 * by roughly a second. In practice this means an edit made in the first
 * moments after the daemon starts watching may not trigger a restart, and
 * every restart is ~1s behind the save. Node exposes no readiness signal for
 * `fs.watch`, so this is a property of the platform rather than something the
 * watcher can correct; `test/unit/file-watcher.test.ts` documents the
 * measurements and works around it by waiting for observed delivery.
 *
 * Design:
 *   - One recursive watcher per app directory
 *   - Debounce: 300ms per app (accumulates changes, then triggers single restart)
 *   - Ignore: node_modules, dist, .git, build, coverage, test fixtures
 *   - Restart-aware: won't trigger new restart while one is in progress
 *   - Owner policy and coalescing govern automatic topology teardown/startup
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import type { IEcosystemConfig, IEcosystemAppEntry, IWatchConfig } from '../config/types.js';
import type { SourceWatchBuild } from '../shared/dto/services.js';
import type { OrchestratorService } from './orchestrator.service.js';

/** Directories/patterns to always ignore */
/**
 * Path SEGMENTS that never warrant a restart.
 *
 * `test` and `__tests__` are here because a running application does not load
 * its own tests — in any project. That is a property of what a test is, not a
 * per-app preference, which is why it lives at this level rather than in each
 * `omnitron.config.ts`.
 *
 * The cost of their absence was real: editing a file under `apps/<app>/test/`
 * restarted the application, and on a loaded host those restarts do not always
 * fit inside the app's startup budget. A day of writing tests produced a
 * stream of restarts that could not change anything about the running code.
 */
const IGNORE_PATTERNS = [
  'node_modules',
  'dist',
  '.git',
  'build',
  'coverage',
  '.turbo',
  '.next',
  '.cache',
  '__pycache__',
  '.omnitron-build',
  'test',
  'tests',
  '__tests__',
];

/**
 * File-name suffixes that never warrant a restart, wherever they live.
 *
 * The segment list above cannot catch a test that sits NEXT TO the code it
 * tests — `src/foo.spec.ts` has no `test` segment — and several packages in
 * this repository are laid out that way.
 */
const IGNORE_FILE_SUFFIXES = ['.test.ts', '.test.js', '.spec.ts', '.spec.js', '.test.tsx', '.spec.tsx'];

/** File extensions to watch */
const WATCH_EXTENSIONS = new Set([
  '.ts',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.yaml',
  '.yml',
  '.env',
  '.graphql',
  '.gql',
  '.sql',
]);

// An execution owner can replace its entire FileWatcher on disable/enable.
// Reusing an observation number would make a re-armed subscription look unchanged.
let nextObservation = 0;

interface WatchedApp {
  entry: IEcosystemAppEntry;
  configuration: string;
  attempt: number;
  accepted: number;
  watchDir: string;
  watchers: fs.FSWatcher[];
  debounceTimer: NodeJS.Timeout | null;
  pendingFiles: Set<string>;
  restarting: boolean;
  extraIgnore: string[];
  debounceMs: number;
}

export class FileWatcher {
  private readonly apps = new Map<string, WatchedApp>();
  private running = false;

  constructor(
    private readonly logger: ILogger,
    private readonly orchestrator: OrchestratorService,
    private config: IEcosystemConfig,
    private readonly cwd: string,
    private readonly debounceMs: number = 300,
    private readonly onAccepted?: (entry: IEcosystemAppEntry, attempt: number) => void,
  ) {}

  /** Subscribe to the authoritative inventory selected by the owner. */
  start(): void {
    if (this.running) return;
    this.running = true;
    for (const entry of this.config.apps) {
      this.watchApp(entry);
    }
  }

  stop(): void {
    this.running = false;

    for (const name of this.apps.keys()) this.removeApp(name);
    this.logger.info('File watcher stopped');
  }

  /** Dynamically add watch for a new app */
  addApp(entry: IEcosystemAppEntry): void {
    if (!this.running) return;
    if (this.apps.has(entry.name)) return;
    this.watchApp(entry);
  }

  /** Dynamically remove watch for an app */
  removeApp(name: string): void {
    const app = this.apps.get(name);
    if (!app) return;

    this.apps.delete(name);
    if (app.debounceTimer) clearTimeout(app.debounceTimer);
    for (const w of app.watchers) w.close();
    this.logger.debug({ app: name }, 'Stopped watching app');
  }

  /** Revoke observations made before a canonical definition change. */
  revokePending(name: string): void {
    const app = this.apps.get(name);
    if (!app) return;
    if (app.debounceTimer) clearTimeout(app.debounceTimer);
    app.debounceTimer = null;
    app.pendingFiles.clear();
    app.attempt = ++nextObservation;
  }

  /** Reconcile subscriptions against the owner's current application handles. */
  applyConfig(config: IEcosystemConfig): void {
    this.config = config;
    if (!this.running) return;

    const desired = new Map(
      config.apps.filter((a) => a.watch !== false && !a.releaseRoot).map((a) => [a.name, a] as const)
    );

    for (const name of [...this.apps.keys()]) {
      const next = desired.get(name), previous = this.apps.get(name)!;
      if (!next || this.watchConfiguration(next) !== previous.configuration) this.removeApp(name);
    }
    for (const [name, entry] of desired) {
      if (!this.apps.has(name)) this.addApp(entry);
      else {
        const app = this.apps.get(name)!;
        if (app.entry !== entry) {
          // A redefinition revokes events observed under the previous launch
          // definition, even when the native source paths can stay subscribed.
          this.revokePending(name);
          app.entry = entry;
        }
      }
    }
  }

  /** Keep a source subscription across child replacement, never across retargeting. */
  isWatching(entry: IEcosystemAppEntry): boolean {
    const app = this.apps.get(entry.name);
    return app?.entry === entry && app.configuration === this.watchConfiguration(entry);
  }

  private watchConfiguration(entry: IEcosystemAppEntry): string {
    return JSON.stringify([entry.watch, entry.cwd, entry.script, entry.bootstrap]);
  }

  /** Synchronous snapshot of delivered events, including the debounce window. */
  watchStatus(name: string): SourceWatchBuild | undefined {
    const app = this.apps.get(name);
    if (!this.running || !app) return undefined;
    const { attempt, accepted } = app;
    const pending = app.restarting || app.debounceTimer !== null || app.pendingFiles.size > 0;
    return { attempt, accepted, state: pending ? 'pending' : attempt === accepted ? 'stable' : 'failed' };
  }

  /** The owner confirms the exact observation that led to a live generation. */
  acceptWatchBuild(name: string, attempt: number | undefined): boolean {
    const app = this.apps.get(name);
    if (!this.running || !app || app.attempt !== attempt || app.debounceTimer || app.pendingFiles.size) return false;
    if (app.accepted !== attempt) {
      app.accepted = attempt;
      this.onAccepted?.(app.entry, attempt);
    }
    return true;
  }

  /** A timer can expire after fork but before the first ready message. */
  ready(name: string, initial: number | undefined): void {
    const app = this.apps.get(name);
    if (!app) return;
    if (initial !== undefined) this.acceptWatchBuild(name, initial);
    if (!app.debounceTimer && app.pendingFiles.size) void this.triggerRestart(app);
  }

  /** Get list of watched apps and their directories */
  getWatchedApps(): Array<{ name: string; directory: string }> {
    return Array.from(this.apps.values()).map((a) => ({
      name: a.entry.name,
      directory: a.watchDir,
    }));
  }

  /**
   * The single call into the platform watcher.
   *
   * Exists as an overridable seam because the behaviour worth testing here —
   * ignore rules, debouncing, the restart queue — is this class's, while
   * `fs.watch` on macOS is FSEvents: it drops writes issued before the stream
   * arms and then delivers with a delay measured in seconds (3.6s under load
   * in one measured run). Driving the tests through real file writes made
   * them slow, flaky, and — before they were rewritten — silently vacuous.
   * Tests substitute a deterministic emitter through this method; one
   * end-to-end case still exercises the real thing.
   *
   * Production callers must not override it.
   */
  protected watchDirectory(dir: string, onEvent: (eventType: string, filename: string | null) => void): fs.FSWatcher {
    return fs.watch(dir, { recursive: true }, onEvent);
  }

  private watchApp(entry: IEcosystemAppEntry): void {
    // A declared installed boundary is never a source watch target. This
    // conservative policy grants no release trust; launch verification owns it.
    if (entry.watch === false || entry.releaseRoot) {
      this.logger.debug({ app: entry.name }, 'File watching disabled for this app');
      return;
    }

    // Bootstrap-mode apps get their import graph watched precisely by
    // BuildService (esbuild context.watch) — running fs.watch on the same
    // tree on top of that would deliver duplicate restart triggers (often
    // staggered, often within the same debounce window) and was a primary
    // contributor to the dev-mode restart storms. esbuild watch knows
    // EXACTLY which files contribute to the bundle; fs.watch is a
    // strictly less-precise superset that includes generated files,
    // editor scratch artefacts, and unrelated paths.
    if (entry.bootstrap) {
      this.logger.debug(
        { app: entry.name },
        'Bootstrap-mode app — using esbuild import-graph watcher only (fs.watch skipped)'
      );
      return;
    }

    // Resolve watch directories from config
    const { dirs, extraIgnore, debounce } = this.resolveWatchConfig(entry);

    if (dirs.length === 0) {
      this.logger.warn({ app: entry.name }, 'No watch directory resolved — skipping watch');
      return;
    }

    const watched: WatchedApp = {
      entry,
      // Keep the configuration that created these native resources. The owner
      // can accept a redefinition using the same mutated entry object.
      configuration: this.watchConfiguration(entry),
      // Registration alone cannot certify edits made while watch was off.
      attempt: ++nextObservation,
      accepted: 0,
      watchDir: dirs[0]!, // primary directory for display
      watchers: [],
      debounceTimer: null,
      pendingFiles: new Set(),
      restarting: false,
      extraIgnore: [...extraIgnore],
      debounceMs: debounce,
    };

    try {
      for (const dir of dirs) {
        if (!fs.existsSync(dir)) {
          // ERROR — not WARN — because a missing watch directory means
          // dev-mode hot reload is silently broken for this app. Misconfig
          // (relative path resolved against the wrong base) used to slip
          // through unnoticed; surface it loudly.
          throw new Error(`Watch directory does not exist: ${dir}`);
        }

        const w = this.watchDirectory(dir, (eventType, filename) => {
          if (!filename) return;
          this.onFileChange(watched, filename, eventType);
        });

        w.on('error', (err) => {
          this.logger.error({ app: entry.name, error: (err as Error).message }, 'File watcher error');
          if (this.apps.get(entry.name) === watched) this.removeApp(entry.name);
        });

        watched.watchers.push(w);
      }

      if (watched.watchers.length === 0) {
        this.logger.error(
          { app: entry.name, attempted: dirs },
          'No valid watch directories — dev-mode hot reload is DISABLED for this app',
        );
        return;
      }

      this.apps.set(entry.name, watched);

      const allDirs = dirs.filter((d) => fs.existsSync(d));
      if (allDirs.length === 1) {
        this.logger.info({ app: entry.name, directory: allDirs[0] }, 'Watching for file changes');
      } else {
        this.logger.info({ app: entry.name, directories: allDirs }, 'Watching for file changes');
      }
    } catch (err) {
      for (const watcher of watched.watchers) watcher.close();
      this.logger.error({ app: entry.name, error: (err as Error).message }, 'Failed to start file watcher');
    }
  }

  private resolveWatchConfig(entry: IEcosystemAppEntry): {
    dirs: string[];
    extraIgnore: string[];
    debounce: number;
  } {
    const watchValue = entry.watch;

    // Resolve relative paths against the entry's PROJECT root, not the
    // daemon's cwd. The daemon may have been launched from anywhere; only
    // the entry knows where its config came from. Stamped by the config
    // loader; falls back to daemon cwd only when the entry pre-dates that
    // stamping (e.g., synthetic / test configs).
    const resolveBase = entry.cwd ?? this.cwd;

    // Explicit string — single directory
    if (typeof watchValue === 'string') {
      return {
        dirs: [path.resolve(resolveBase, watchValue)],
        extraIgnore: [],
        debounce: this.debounceMs,
      };
    }

    // Full IWatchConfig
    if (watchValue && typeof watchValue === 'object') {
      const cfg = watchValue as IWatchConfig;
      const dirs = [path.resolve(resolveBase, cfg.directory)];
      if (cfg.include) {
        for (const inc of cfg.include) {
          dirs.push(path.resolve(resolveBase, inc));
        }
      }
      return {
        dirs,
        extraIgnore: cfg.ignore ?? [],
        debounce: cfg.debounce ?? this.debounceMs,
      };
    }

    // Auto-detect from bootstrap/script path
    const entryFile = entry.bootstrap ?? entry.script;
    if (!entryFile) {
      return { dirs: [], extraIgnore: [], debounce: this.debounceMs };
    }

    const resolved = this.resolveAppRoot(entryFile, resolveBase);
    return {
      dirs: resolved ? [resolved] : [],
      extraIgnore: [],
      debounce: this.debounceMs,
    };
  }

  private onFileChange(app: WatchedApp, filename: string, _eventType: string): void {
    if (!this.running || this.apps.get(app.entry.name) !== app) return;
    // Ignore irrelevant files
    if (this.shouldIgnore(filename, app.extraIgnore)) return;

    app.attempt = ++nextObservation;
    app.pendingFiles.add(filename);

    // Debounce: wait for rapid changes to settle
    if (app.debounceTimer) {
      clearTimeout(app.debounceTimer);
    }

    app.debounceTimer = setTimeout(() => {
      app.debounceTimer = null;
      this.triggerRestart(app);
    }, app.debounceMs);
  }

  private async triggerRestart(app: WatchedApp): Promise<void> {
    if (!this.running || this.apps.get(app.entry.name) !== app) return;
    // A timer that expires during restart leaves its files for the hand-off.
    if (app.restarting || !app.pendingFiles.size || this.orchestrator.getHandle?.(app.entry.name)?.status === 'starting') return;

    const attempt = app.attempt;
    const changedFiles = [...app.pendingFiles];
    app.pendingFiles.clear();
    app.restarting = true;

    // app.restarting MUST be reset on every exit path — use try-finally from here.
    try {
      const filesDisplay =
        changedFiles.length <= 3
          ? changedFiles.join(', ')
          : `${changedFiles.slice(0, 3).join(', ')} +${changedFiles.length - 3} more`;

      this.logger.info({ app: app.entry.name, files: filesDisplay, count: changedFiles.length }, 'File change detected — restarting');

      // Resolve actual app handle name — in stack mode it's namespaced (e.g., 'omni/dev/main')
      const appName = this.orchestrator.resolveAppName?.(app.entry.name) ?? app.entry.name;

      // …and check it is the same app.
      //
      // `resolveAppName` matches on the short name, which is what makes
      // stack namespacing work: a config entry `main` finds the running
      // `acme/dev/main`. It also makes a DIFFERENT app named `main` find it,
      // and an ecosystem config left in the daemon's working directory —
      // `omnitron init` writes one — declares exactly those names. A change
      // under that config's tree then restarts an app it has nothing to do
      // with.
      //
      // Comparing the entry point settles it: the same app has the same one.
      const handle = this.orchestrator.getHandle?.(appName);
      // The owner can change the retained launch entry before its ecosystem
      // config is refreshed. Revoke a queued source event at that boundary too.
      if (handle?.entry?.releaseRoot || handle?.entry?.watch === false) {
        this.removeApp(app.entry.name);
        return;
      }
      const runningEntry = handle?.entry?.bootstrap ?? handle?.entry?.script;
      const watchedEntry = app.entry.bootstrap ?? app.entry.script;
      if (handle && runningEntry && watchedEntry && runningEntry !== watchedEntry) {
        this.logger.error(
          { watchedApp: app.entry.name, resolvedTo: appName, watchedEntry, runningEntry },
          'Refusing to restart — the watched config and the running app share a name but not an entry point'
        );
        return;
      }

      try {
        if (!this.running || this.apps.get(app.entry.name) !== app || app.attempt !== attempt) return;
        const receipt = await this.orchestrator.restartAfterChange(appName);
        if (receipt && this.acceptWatchBuild(app.entry.name, attempt)) this.logger.info({ app: appName }, 'Restart complete');
        else this.logger.debug({ app: appName }, 'Source refresh was cancelled or not confirmed');
      } catch (err) {
        const message = (err as Error).message;
        this.logger.error({ app: appName, error: message }, 'Restart failed');
        // A rebuild that restarts an app whose predecessor still holds the
        // port is the commonest way into this, and the error names the
        // address without ever naming the holder.
        //
        // In a try of its own, because this runs INSIDE the catch that
        // reports the failure and it is only a diagnostic: it shells out to
        // find the holder. Anything it throws here replaces the failure it
        // was added to explain, and `triggerRestart` is invoked as
        // `void this.triggerRestart(app)`, so there is nothing left to
        // catch it — it lands as an unhandled rejection. Measured
        // 2026-09-22: a collaborator that did not have the method turned
        // «logs a failed restart instead of throwing» into a file that
        // threw, and vitest warned that the rest of its tests could not be
        // trusted.
        try {
          const held = await this.orchestrator.explainPortConflict(message);
          if (held) this.logger.error({ app: appName }, `Restart failed — ${held}`);
        } catch (explainErr) {
          this.logger.warn(
            { app: appName, error: (explainErr as Error).message },
            'Could not work out who holds the port — the restart failure above stands',
          );
        }
      }
    } finally {
      app.restarting = false;

      // A live debounce timer still owns the next batch. Starting it here
      // would consume an unfinished save and let its timer restart twice.
      if (app.pendingFiles.size > 0 && app.debounceTimer === null) {
        void this.triggerRestart(app);
      }
    }
  }

  /**
   * Whether a changed path is one a restart cannot be a response to.
   *
   * `extraIgnore` — the per-app `ignore` option — is compared as a whole path
   * SEGMENT, which is what it has always done. Its docblock in
   * `config/types.ts` used to call the values "glob patterns", so
   * `ignore: ['test/**']` read as configured and matched nothing: an operator
   * would write the glob, see it in the config, and believe the directory was
   * covered. The documentation now says what this does. Real globs would be a
   * dependency and a deliberate feature, not an accident of wording.
   */
  private shouldIgnore(filename: string, extraIgnore: string[] = []): boolean {
    // Ignore directories/files matching ignore patterns
    const parts = filename.split(path.sep);
    for (const part of parts) {
      if (IGNORE_PATTERNS.includes(part)) return true;
      if (extraIgnore.includes(part)) return true;
      if (part.startsWith('.') && part !== '.env') return true;
    }

    // A test beside the code it tests has no `test` segment to catch it.
    const base = (parts[parts.length - 1] ?? '').toLowerCase();
    if (IGNORE_FILE_SUFFIXES.some((suffix) => base.endsWith(suffix))) return true;

    // Only watch known extensions (files without extension are ignored too)
    const ext = path.extname(filename).toLowerCase();
    if (!WATCH_EXTENSIONS.has(ext)) return true;

    return false;
  }

  /**
   * Resolve the app's root directory from its bootstrap/script entry path.
   * Walks up from the entry file until a package.json is found.
   */
  /**
   * The directory to watch for an app, from its entry file.
   *
   * Returns null when the entry file is not where the base says it is,
   * rather than walking up from a path that does not exist.
   *
   * That walk was the defect. `watch: { directory: './apps/storage' }` and
   * `bootstrap: './apps/storage/src/bootstrap.ts'` are relative to the
   * PROJECT root; when `entry.cwd` is unset the base falls back to the
   * daemon's cwd, which here is `apps/omnitron`. Resolving gives
   * `apps/omnitron/apps/storage/src/bootstrap.ts` — nothing — and the walk
   * up from it finds the first `package.json` on the way to the filesystem
   * root, which is `apps/omnitron` itself.
   *
   * So every downstream app was watching the daemon's own source tree. Editing one
   * file in `src/commands/` restarted all six of them, and editing their own
   * sources restarted nothing: hot reload was broken in both directions and
   * looked like it worked, because restarts kept happening.
   *
   * Measured on this host: `Watching for changes` named
   * `/…/apps/omnitron` for payments, messaging, storage and pricing, and
   * one edit to `src/commands/doctor.ts` produced four restarts in the same
   * millisecond.
   */
  private resolveAppRoot(entryPath: string, base: string = this.cwd): string | null {
    const absPath = path.resolve(base, entryPath);

    if (!fs.existsSync(absPath)) {
      this.logger.error(
        { entry: entryPath, base, resolved: absPath },
        'Entry file does not exist at the resolved path — cannot determine a watch directory. ' +
          'A relative entry is resolved against the project root; if the daemon was started elsewhere ' +
          'and the entry carries no cwd, this is where that goes wrong.'
      );
      return null;
    }

    let dir = path.dirname(absPath);
    const root = path.parse(dir).root;

    while (dir !== root) {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }

    // No package.json above it — the entry file's own directory is the best
    // answer available, and it is at least a directory the entry lives in.
    return path.dirname(absPath);
  }
}
