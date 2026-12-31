/**
 * BuildService — Pre-bundle TypeScript entry points via esbuild
 *
 * Replaces tsx runtime in child processes with pre-bundled JS files.
 * Each process entry point is bundled separately into .omnitron-build/.
 *
 * Pipeline:
 *   bootstrap.ts → BuildService.buildApp() → .omnitron-build/
 *     ├── bootstrap.js       (topology config — for daemon import)
 *     ├── http.js             (app.module bundled — for child process)
 *     ├── worker.js           (worker.module bundled — for child process)
 *     └── *.js.map            (sourcemaps in dev)
 *
 * All packages use "type": "module" — .js is ESM by default.
 * Child processes spawn with plain node (no tsx, no execArgv).
 * esbuild watch mode for dev, fs.watch on dist/ for prod.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { OutputFile } from 'esbuild';
import { ResilientHandle, type ResetInfo } from '@omnitron-dev/titan/utils';
import type { IAppDefinition } from '../config/types.js';
import type { SourceWatchBuild, SourceWatchIssue } from '../shared/dto/services.js';
import { compilerIssue } from './watch-incident.js';
import { bootstrapInputs, externalizeNonRelativePlugin } from './runtime-package-resolution.js';

// =============================================================================
// Types
// =============================================================================

export interface BuildResult {
  /** Bundled bootstrap path for daemon import (.omnitron-build/bootstrap.js) */
  bootstrapPath: string;
  /** processName → bundled .js path for child processes */
  modulePaths: Map<string, string>;
  /** Inputs that determine the process entry graph, independent of bundle bytes. */
  sourceSignature?: string;
  /** Ephemeral provenance for the watched declaration, never persisted. */
  declarationInputs?: string;
}

export interface PreparedWatchBuild {
  result: BuildResult;
  commit(): void;
  discard(): void;
}

interface WatchEntry {
  source: string;
  output: string;
  candidates?: string[];
}

interface WatchHandle {
  entry: WatchEntry;
  /** Latest executable hash, or pending/failed while there is no valid result. */
  observed(): string;
  rebuild: () => Promise<OutputFile[]>;
  dispose: () => Promise<void>;
}

interface WatchSession {
  bootstrap: string;
  definition: IAppDefinition;
  sourceMaps: boolean;
  pending: WatchHandle[];
  revision: object;
  attempt: number;
  accepted: number;
  failed: boolean;
  report: (outcome: SourceWatchIssue | 'accepted') => void;
  published?: BuildResult;
  acknowledged?: string[];
  busy: boolean;
  discard?: () => void;
  closed: boolean;
  handles: WatchHandle[];
  registering?: Set<() => void>;
  initial?: Promise<PreparedWatchBuild>;
  ready: Promise<void>;
  timer: NodeJS.Timeout | null;
  firstChangeAt: number;
  notify: () => void;
}

// A same-name replacement or an in-place edit revokes the retained digest.
// Inspect only metadata on the normal owner status path.
function outputStamp(file: string): string | null {
  try {
    const s = fs.lstatSync(file, { bigint: true });
    return s.isFile() ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':') : null;
  } catch { return null; }
}

function escapeForRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * SHA-1 of a file's bytes, or `null` on any I/O error. SHA-1 is fine here —
 * we use it only as a fast content-fingerprint to detect "the bundle didn't
 * actually change" and skip a needless restart, not for security.
 */
function hashFileSafe(filePath: string): string | null {
  try {
    return createHash('sha1').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Post-process bundled output to fix `createRequire` + relative `require()` calls.
 *
 * Problem: After bundling, multiple source files with `createRequire(import.meta.url)`
 * and different relative paths (e.g., `require('../package.json')` from `src/`,
 * `require('../../package.json')` from `src/config/`) are flattened into one bundle.
 * `import.meta.url` now points to `.omnitron-build/foo.js`, breaking all relative paths.
 *
 * Earlier the patcher rewrote those calls to ABSOLUTE paths
 * (`require("/Users/me/.../package.json")`). The bundles ran on the
 * developer's machine but were non-portable: shipping the artifact to
 * staging/CI surfaced cryptic ENOENT errors against a path that never
 * existed there.
 *
 * Fix (C12): inline the parsed package.json content directly into the
 * bundle. After patching, the runtime never touches the filesystem to
 * read package.json — it reads a JS object literal that captures the
 * fields at build time. The bundle becomes environment-independent and
 * a downstream `verify-bundle-portability.sh` CI gate can refuse to
 * ship anything still containing `/Users/`, `/home/`, or `C:\\`.
 */
function patchCreateRequire(content: string, entrySourcePath: string): string {
  if (!content.includes('createRequire')) return content;

  // Find the app root (where package.json lives) from the entry source path
  let appRoot = path.dirname(entrySourcePath);
  const fsRoot = path.parse(appRoot).root;
  while (appRoot !== fsRoot) {
    if (fs.existsSync(path.join(appRoot, 'package.json'))) break;
    const parent = path.dirname(appRoot);
    if (parent === appRoot) break;
    appRoot = parent;
  }

  const pkgJsonPath = path.join(appRoot, 'package.json');
  let pkgInline: string;
  try {
    // Inlining the FULL package.json would bake workspace `link:` paths
    // into the bundle (`"@omnitron-dev/foo":"link:/Users/me/..."`), which
    // is exactly the dev-path leakage C12 set out to fix. We project a
    // small allowlist of public-facing string fields — these are what
    // application code actually reads from package.json (version checks,
    // service identification, license/author display). Anything else
    // (dependencies, scripts, exports, devDependencies) is config that
    // belongs in the build environment, not the runtime bundle.
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as Record<string, unknown>;
    const safeFields: ReadonlyArray<keyof typeof parsed> = [
      'name',
      'version',
      'description',
      'keywords',
      'author',
      'license',
      'homepage',
      'bugs',
      'repository',
    ];
    const projection: Record<string, unknown> = {};
    for (const k of safeFields) {
      if (k in parsed) projection[k as string] = parsed[k];
    }
    pkgInline = `(${JSON.stringify(projection)})`;
  } catch {
    // If we can't read package.json (deleted? unreadable?), skip
    // patching — better to leave the relative require in place and
    // let it fail at runtime with a recognizable error than to bake
    // a malformed literal into the bundle.
    return content;
  }

  // Replace every relative require to package.json with the inlined
  // object literal. esbuild renames `require` → `require2`/`require3`
  // (digit suffix) AND `createRequire(import.meta.url)` results are
  // commonly assigned to `_require`, `__require`, etc. We must match
  // the WHOLE identifier so the replacement consumes it entirely —
  // otherwise leftover prefix characters end up referencing an
  // undefined identifier (`_({"name": …})` blows up at runtime with
  // `ReferenceError: _ is not defined`).
  //
  // Pattern: identifier ([A-Za-z_$][\w$]*) at a non-identifier
  // boundary, immediately followed by the call.
  let patched = content.replace(
    /(?<![A-Za-z0-9_$])[A-Za-z_$][\w$]*\(["'](?:\.\.\/)+package\.json["']\)/g,
    pkgInline,
  );
  patched = patched.replace(
    new RegExp(
      `(?<![A-Za-z0-9_$])[A-Za-z_$][\\w$]*\\(["']${escapeForRegex(pkgJsonPath)}["']\\)`,
      'g',
    ),
    pkgInline,
  );

  return patched;
}

function patchCreateRequireInOutput(outPath: string, entrySourcePath: string): void {
  const content = fs.readFileSync(outPath, 'utf8');
  const patched = patchCreateRequire(content, entrySourcePath);
  if (patched !== content) fs.writeFileSync(outPath, patched, 'utf8');
}

// Stage on the output filesystem. No live executable is replaced until
// every file exists. Keep original inodes until the last rename succeeds.
async function stageOutputs(files: OutputFile[]) {
  const nonce = randomUUID();
  const unchanged = new Map<string, fs.BigIntStats>();
  const candidates = files.map(({ path: target }) => {
    const prefix = path.join(path.dirname(target), '.' + nonce);
    return { target, candidate: prefix + '.next.' + path.basename(target),
      backup: prefix + '.old.' + path.basename(target), saved: false, published: false };
  });
  const staged: typeof candidates = [];
  const discard = () => {
    for (const file of staged) {
      try {
        if (!file.published) fs.rmSync(file.candidate, { force: true });
        if (file.saved) fs.rmSync(file.backup, { force: true });
      } catch (error) {
        // Cleanup cannot turn a fully published generation into a failed commit.
        console.error('[BuildService] failed to clean up staged output:', (error as Error).message);
      }
    }
  };
  try {
    // Compare the actual serving files, including maps. A successful watch
    // callback alone says nothing about whether those bytes were published.
    // Bound extra memory to one existing output and keep bulk I/O off the loop.
    for (const [index, file] of candidates.entries()) {
      const contents = files[index]!.contents;
      const current = await fs.promises.lstat(file.target, { bigint: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (current?.isFile() && current.size === BigInt(contents.byteLength) &&
          (await fs.promises.readFile(file.target)).equals(contents)) {
        unchanged.set(file.target, current);
        continue;
      }
      staged.push(file);
      await fs.promises.writeFile(file.candidate, contents, { flag: 'wx' });
    }
  } catch (error) { discard(); throw error; }
  return {
    discard,
    publish() {
      try {
        // No await between the final check and publication. Reject a skipped
        // target replaced or edited since its byte comparison.
        for (const [target, prior] of unchanged) {
          const current = fs.lstatSync(target, { bigint: true });
          if (!current.isFile() || current.dev !== prior.dev || current.ino !== prior.ino ||
              current.ctimeNs !== prior.ctimeNs || current.mtimeNs !== prior.mtimeNs || current.size !== prior.size)
            throw new Error(`Build output changed during preparation: ${target}`);
        }
        for (const file of staged) {
          if (!fs.existsSync(file.target)) continue;
          fs.linkSync(file.target, file.backup);
          file.saved = true;
        }
        for (const file of staged) {
          fs.renameSync(file.candidate, file.target);
          file.published = true;
        }
      } catch (error) {
        const failures = [error];
        for (const file of staged) {
          if (!file.published) continue;
          try {
            if (file.saved) {
              file.saved = false; // Preserve the backup if restoration itself fails.
              fs.renameSync(file.backup, file.target);
            } else fs.unlinkSync(file.target);
          } catch (rollback) { failures.push(rollback); }
        }
        if (failures.length > 1) throw new AggregateError(failures, 'Failed to restore previous build after publication error', { cause: error });
        throw error;
      }
    },
  };
}

// =============================================================================
// BuildService
// =============================================================================

export interface BuildServiceTelemetry {
  onWatchOutcome?: (name: string, bootstrap: string, attempt: number, outcome: SourceWatchIssue | 'accepted') => void;
  /** Forwarded from the internal ResilientHandle whenever esbuild resets. */
  onEsbuildReset?: (info: ResetInfo) => void;
  /**
   * Called once per terminal build attempt (not per recovery retry).
   * `kind` is `'build'` for the initial bundle and `'rebuild'` for
   * watch-mode rebuilds. `durationMs` is wall-clock time spent in
   * esbuild; `ok` reflects whether the build produced output.
   */
  onBuildResult?: (info: {
    app: string;
    kind: 'build' | 'rebuild';
    durationMs: number;
    ok: boolean;
  }) => void;
}

export class BuildService {
  private watchAttempt = 0;
  private readonly publications = new WeakMap<BuildResult, { app: string; stamps: Map<string, string | null> }>();
  private readonly watchHandles = new Map<string, WatchSession>();
  private readonly isDev: boolean;
  private readonly telemetry: BuildServiceTelemetry;
  /**
   * esbuild's Go sidecar can exit out from under us when the last
   * build/watch context is disposed; subsequent calls through the
   * cached module fail with "service is no longer running".
   * ResilientHandle (titan utility) drops the cached module on a
   * fatal error, re-imports, and retries the call once.
   */
  private readonly esbuildHandle: ResilientHandle<typeof import('esbuild')>;

  constructor(isDev = false, telemetry: BuildServiceTelemetry = {}) {
    this.isDev = isDev;
    this.telemetry = telemetry;
    this.esbuildHandle = new ResilientHandle<typeof import('esbuild')>({
      name: 'esbuild',
      factory: async () => {
        try {
          return (await import('esbuild')) as unknown as typeof import('esbuild');
        } catch {
          throw new Error(
            'esbuild is required for the build pipeline. Install it: pnpm add -D esbuild',
          );
        }
      },
      isFatal: (err) => {
        const msg = (err as Error)?.message ?? '';
        return msg.includes('service is no longer running');
      },
      resetCooldownMs: 1000,
      onReset: (info) => this.telemetry.onEsbuildReset?.(info),
    });
  }

  /** Emit a build-result telemetry event. */
  private recordBuildResult(app: string, kind: 'build' | 'rebuild', durationMs: number, ok: boolean): void {
    try {
      this.telemetry.onBuildResult?.({ app, kind, durationMs, ok });
    } catch {
      // Telemetry must never break the build pipeline.
    }
  }

  /**
   * Build all entry points for an app.
   *
   * 1. Bundles the bootstrap.ts file (for daemon topology import)
   * 2. Bundles each process entry module (for child process spawning)
   *
   * Output goes to: apps/<appName>/.omnitron-build/
   */
  async buildApp(
    _appName: string,
    bootstrapAbsPath: string,
    definition: IAppDefinition,
    sourceMaps = this.isDev,
  ): Promise<BuildResult> {
    const startedAt = Date.now();
    let ok = false;
    try {
      const result = await this.esbuildHandle.use(async (esbuild) => {
        const appDir = this.resolveAppDir(bootstrapAbsPath);
        const outDir = path.join(appDir, '.omnitron-build');

        // Ensure output directory exists
        fs.mkdirSync(outDir, { recursive: true });

        const modulePaths = new Map<string, string>();

        // Build bootstrap file (for daemon to import topology config)
        const bootstrapOutPath = path.join(outDir, 'bootstrap.js');
        await this.buildEntry(esbuild, bootstrapAbsPath, bootstrapOutPath, sourceMaps);

        // Build each process module entry point
        const buildPromises = definition.processes.map(async (proc) => {
          const moduleSourcePath = this.resolveModuleSource(bootstrapAbsPath, proc.module);
          const outPath = path.join(outDir, `${proc.name}.js`);

          await this.buildEntry(esbuild, moduleSourcePath, outPath, sourceMaps);
          modulePaths.set(proc.name, outPath);
        });

        await Promise.all(buildPromises);

        return {
          bootstrapPath: bootstrapOutPath,
          modulePaths,
          sourceSignature: this.sourceSignature(bootstrapAbsPath, definition, sourceMaps),
        };
      });
      this.rememberPublication(_appName, result, sourceMaps);
      ok = true;
      return result;
    } finally {
      this.recordBuildResult(_appName, 'build', Date.now() - startedAt, ok);
    }
  }

  private openWatch(
    appName: string, bootstrapAbsPath: string, definition: IAppDefinition, onChange: () => void, sourceMaps: boolean,
  ): WatchSession {
    // Publish ownership before the first await: unwatch must also cancel a
    // context that is still being created, not just one already watching.
    const previous = this.unwatchApp(appName);
    const session: WatchSession = {
      closed: false, handles: [], ready: previous, timer: null, firstChangeAt: 0,
      notify: () => debouncedOnChange(),
      attempt: ++this.watchAttempt, accepted: 0, failed: false,
      report: outcome => {
        if (session.closed) return;
        if (outcome !== 'accepted') session.failed = true;
        try { this.telemetry.onWatchOutcome?.(appName, bootstrapAbsPath, session.attempt, outcome); }
        catch { /* An observer cannot change build admission. */ }
      },
      bootstrap: bootstrapAbsPath, definition, sourceMaps, pending: [], revision: {}, busy: false,
    };
    this.watchHandles.set(appName, session);
    const debouncedOnChange = () => {
      if (session.closed) return;
      session.revision = {};
      session.attempt = ++this.watchAttempt;
      if (session.firstChangeAt === 0) session.firstChangeAt = Date.now();
      if (session.timer) clearTimeout(session.timer);
      const wait = Math.min(750, Math.max(0, 5_000 - (Date.now() - session.firstChangeAt)));
      session.timer = setTimeout(() => {
        session.firstChangeAt = 0;
        session.timer = null;
        if (!session.closed) onChange();
      }, wait);
    };
    return session;
  }

  /** Start from an empty graph so preparation uses each context's initial
   * output, with the same publication and cancellation rules as a refresh. */
  async buildAndWatchApp(
    appName: string, bootstrapAbsPath: string, definition: IAppDefinition, onChange: () => void, sourceMaps = this.isDev,
  ): Promise<BuildResult> {
    const session = this.openWatch(appName, bootstrapAbsPath, definition, onChange, sourceMaps);
    session.initial = this.prepareWatchBuild(appName, bootstrapAbsPath, definition, sourceMaps, session.revision);
    try {
      const candidate = await session.initial;
      candidate.commit();
      return candidate.result;
    } catch (error) {
      if (this.watchHandles.get(appName) === session) await this.unwatchApp(appName);
      throw error;
    } finally {
      delete session.initial;
    }
  }

  /** Attach to a previous launch, optionally reconciling edits made while watch was off. */
  async watchApp(
    appName: string,
    bootstrapAbsPath: string,
    definition: IAppDefinition,
    onChange: () => void,
    sourceMaps = this.isDev,
    initialBuild: 'reconcile' | 'baseline' = 'reconcile',
  ): Promise<void> {
    const session = this.openWatch(appName, bootstrapAbsPath, definition, onChange, sourceMaps);
    const previous = session.ready;
    session.ready = (async () => {
      await previous;
      if (session.closed) return;
      await this.esbuildHandle.use(async (esbuild) => {
        for (const entry of this.watchEntries(bootstrapAbsPath, definition)) {
          if (session.closed) break;
          session.handles.push(await this.createWatchContext(esbuild, entry, session, sourceMaps, initialBuild));
        }
      });
    })();
    try {
      await session.ready;
    } catch (error) {
      if (this.watchHandles.get(appName) === session) this.watchHandles.delete(appName);
      session.closed = true;
      if (session.timer) clearTimeout(session.timer);
      await Promise.all(session.handles.map((handle) => handle.dispose()));
      throw error;
    }
  }

  /** Revokes callbacks synchronously, then waits for all contexts to stop writing. */
  async unwatchApp(appName: string): Promise<void> {
    const session = this.watchHandles.get(appName);
    if (!session) return;
    this.watchHandles.delete(appName);
    session.closed = true;
    if (session.timer) clearTimeout(session.timer);
    session.discard?.();
    // watch() may have acknowledged registration while its first completion
    // is still missing. Release those waits before joining session.ready.
    for (const cancel of session.registering ?? []) cancel();
    await session.ready.catch(() => {});
    await session.initial?.catch(() => {});
    await Promise.all([...session.handles, ...session.pending].map((handle) => handle.dispose()));
  }

  isWatching(appName: string): boolean {
    return this.watchHandles.has(appName);
  }

  private rememberPublication(app: string, result: BuildResult, sourceMaps: boolean): void {
    const stamps = new Map<string, string | null>();
    for (const output of [result.bootstrapPath, ...result.modulePaths.values()]) {
      stamps.set(output, outputStamp(output));
      if (sourceMaps) stamps.set(output + '.map', outputStamp(output + '.map'));
    }
    this.publications.set(result, { app, stamps });
  }

  /** Confirm only the graph actually admitted by the owner. A watch reattached
   * to an existing process still needs its original publication receipt. */
  acceptWatchBuild(appName: string, result: BuildResult): boolean {
    const session = this.watchHandles.get(appName);
    const publication = this.publications.get(result);
    if (!session || publication?.app !== appName || session.closed || session.busy || session.failed || session.timer ||
        session.pending.length || session.registering?.size ||
        session.published && session.published !== result ||
        !this.canReuseBuild(result, session.bootstrap, session.definition, session.sourceMaps) ||
        session.handles.length !== session.definition.processes.length + 1) return false;
    // The owner launched the published files. An automatic compile may be in
    // flight when it reports online. Keep those digests, never the pending
    // marker, so an identical onEnd can settle without another restart.
    const launched: string[] = [];
    for (const handle of session.handles) {
      const output = handle.entry.output;
      if (!publication.stamps.has(output)) return false;
      const digest = hashFileSafe(output);
      const observed = handle.observed();
      if (!digest || (observed !== 'pending' && observed !== digest)) return false;
      launched.push(digest);
    }
    session.published = result;
    session.acknowledged = launched;
    return this.watchBuildStatus(appName)?.state === 'stable';
  }

  /** Failure to read the declaration precedes the compiler's own callbacks. */
  rejectWatchBuild(appName: string, revision: object | undefined): void {
    const session = this.watchHandles.get(appName);
    if (!session || session.closed || session.revision !== revision) return;
    session.attempt = ++this.watchAttempt;
    session.revision = {};
    session.report({ reason: 'definition' });
  }

  watchBuildStatus(appName: string, mode: 'verify' | 'observe' = 'verify'): SourceWatchBuild | undefined {
    const session = this.watchHandles.get(appName);
    if (!session || session.closed) return undefined;
    return this.readWatchSession(session, mode);
  }

  private readWatchSession(session: WatchSession, mode: 'verify' | 'observe'): SourceWatchBuild {
    const snapshot = (state: SourceWatchBuild['state']) =>
      ({ state, attempt: session.attempt, accepted: session.accepted });
    if (session.busy || session.initial || session.timer || session.registering?.size ||
        session.handles.length !== session.definition.processes.length + 1) return snapshot('pending');
    const observed = session.handles.map(handle => handle.observed());
    if (observed.includes('pending') || session.pending.some(handle => handle.observed() === 'pending'))
      return snapshot('pending');
    if (session.failed || observed.includes('failed')) return snapshot('failed');
    if (session.pending.length) return snapshot('pending');
    const stamps = session.published && this.publications.get(session.published)?.stamps;
    if (!stamps || !session.acknowledged || observed.some((hash, i) => hash !== session.acknowledged![i]))
      return snapshot('pending');
    // A background inventory must never touch output files or acknowledge
    // a build. Only an explicit check or the build itself verifies the stamps.
    if (mode === 'observe') return snapshot(session.accepted === session.attempt ? 'stable' : 'pending');
    for (const [file, stamp] of stamps) {
      if (!stamp || outputStamp(file) !== stamp) {
        // An inventory cannot keep reporting a publication already rejected
        // by a strict read. A fresh commit supplies new stamps and clears this.
        session.report({ reason: 'changed' });
        delete session.acknowledged;
        return snapshot('failed');
      }
    }
    // A no-op rebuild is accepted only for the same complete serving graph.
    if (session.accepted !== session.attempt) {
      session.accepted = session.attempt;
      session.report('accepted');
    }
    return snapshot('stable');
  }

  /** Capture before reading bootstrap metadata, including across re-registration. */
  watchRevision(appName: string): object | undefined {
    return this.watchHandles.get(appName)?.revision;
  }

  /** Explicit recompilation can consume an edit before esbuild's next poll.
   * Retry a stale declaration once, including edits with identical JS output.
   * notify() consumes this token. Newer edits already have their own timer. */
  retryWatch(appName: string, revision: object | undefined): void {
    const session = this.watchHandles.get(appName);
    if (session && !session.closed && session.revision === revision) session.notify();
  }

  /** Prepare a complete generation while the previous executable stays live.
   * The caller confirms its application generation and commits before drain.
   * Watch notifications never publish files into a prepared session. */
  async prepareWatchBuild(
    appName: string, bootstrapAbsPath: string, definition: IAppDefinition, sourceMaps = this.isDev,
    revision = this.watchRevision(appName),
  ): Promise<PreparedWatchBuild> {
    const session = this.watchHandles.get(appName);
    if (!session || session.bootstrap !== bootstrapAbsPath || session.sourceMaps !== sourceMaps)
      throw new Error(`No matching prepared source context for '${appName}'`);
    if (session.busy) throw new Error(`Source refresh already pending for '${appName}'`);
    session.busy = true;
    session.attempt = ++this.watchAttempt;
    const kind = session.handles.length ? 'rebuild' : 'build';
    const started = Date.now();
    const assertCurrent = () => {
      if (session.closed || this.watchHandles.get(appName) !== session || revision !== session.revision)
        throw new Error(`Source context for '${appName}' changed during preparation`);
    };
    try {
      await session.ready;
      assertCurrent();
      if (session.timer) clearTimeout(session.timer);
      session.timer = null;
      session.firstChangeAt = 0;
      const entries = this.watchEntries(bootstrapAbsPath, definition);
      const matches = (handle: WatchHandle, entry: WatchEntry) =>
        handle.entry.source === entry.source && handle.entry.output === entry.output;
      const unused = session.pending.filter(handle => !entries.some(entry => matches(handle, entry)));
      session.pending = session.pending.filter(handle => !unused.includes(handle));
      await Promise.all(unused.map(handle => handle.dispose()));
      assertCurrent();
      const refreshed = await this.esbuildHandle.use(async engine => {
        const scans = await Promise.allSettled(entries.map(async entry => {
          let handle = [...session.handles, ...session.pending].find(item => matches(item, entry));
          if (!handle) {
            handle = await this.createWatchContext(engine, entry, session, sourceMaps, 'baseline', true);
            if (session.closed) {
              await handle.dispose();
              throw new Error('Watch closed during source preparation');
            }
            // The new graph may fail to compile. Keep watching it for a fix,
            // without releasing the previous graph until successful commit.
            session.pending.push(handle);
          }
          const files = await handle.rebuild();
          if (files.length !== (sourceMaps ? 2 : 1) || !files.some(file => file.path === entry.output) ||
              sourceMaps && !files.some(file => file.path === entry.output + '.map'))
            throw new Error(`Incomplete build of '${entry.source}'`);
          return { handle, files };
        }));
        const errors = scans.filter(scan => scan.status === 'rejected').map(scan => scan.reason);
        if (errors.length) throw new AggregateError(errors,
          `Source rebuild failed for '${appName}': ${errors.map(String).join('; ')}`);
        return scans.filter(scan => scan.status === 'fulfilled').map(scan => scan.value);
      });
      assertCurrent();
      const map = refreshed[0]!.files.find(file => file.path === entries[0]!.output + '.map');
      const result = {
        bootstrapPath: entries[0]!.output,
        ...(map && { declarationInputs: bootstrapInputs(map) }),
        modulePaths: new Map(definition.processes.map((process, index) => [process.name, entries[index + 1]!.output])),
        sourceSignature: this.sourceSignature(bootstrapAbsPath, definition, sourceMaps),
      };
      const handles = refreshed.map(scan => scan.handle);
      const staged = await stageOutputs(refreshed.flatMap(scan => scan.files));
      try { assertCurrent(); }
      catch (error) { staged.discard(); throw error; }
      const discard = () => {
        if (session.discard !== discard) return;
        delete session.discard;
        session.busy = false;
        staged.discard();
      };
      session.discard = discard;
      const commit = () => {
        if (session.discard !== discard) throw new Error('Source preparation is no longer current');
        let ok = false;
        try {
          assertCurrent();
          staged.publish();
          this.rememberPublication(appName, result, sourceMaps);
          session.published = result;
          delete session.acknowledged;
          session.failed = false;
          const previous = session.handles;
          session.handles = handles;
          session.definition = definition;
          session.pending = [];
          for (const handle of previous) {
            if (!handles.includes(handle)) void handle.dispose().catch(error => {
              console.error('[BuildService] failed to retire watch context:', (error as Error).message);
            });
          }
          ok = true;
        } finally {
          if (!ok && revision === session.revision) session.report({ reason: 'publication' });
          discard();
          this.recordBuildResult(appName, kind, Date.now() - started, ok);
        }
      };
      return { result, commit, discard };
    } catch (error) {
      if (revision === session.revision) session.report({ reason: 'compile' });
      session.busy = false;
      this.recordBuildResult(appName, kind, Date.now() - started, false);
      throw error;
    }
  }

  /** Re-resolve every entry before launch, including dependencies replaced by an install. */
  async rebuildApp(appName: string): Promise<BuildResult> {
    const session = this.watchHandles.get(appName);
    if (!session) throw new Error(`No source build context for '${appName}'`);
    const next = await this.prepareWatchBuild(appName, session.bootstrap, session.definition, session.sourceMaps);
    next.commit();
    return next.result;
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.watchHandles.keys()].map((name) => this.unwatchApp(name)));
  }

  // ===========================================================================
  // Private
  // ===========================================================================

  private watchEntries(bootstrap: string, definition: IAppDefinition): WatchEntry[] {
    const dir = path.join(this.resolveAppDir(bootstrap), '.omnitron-build');
    fs.mkdirSync(dir, { recursive: true });
    const entries: WatchEntry[] = [{ source: bootstrap, output: path.join(dir, 'bootstrap.js') }];
    for (const process of definition.processes) {
      const output = path.join(dir, process.name + '.js');
      if (path.dirname(output) !== dir || entries.some(entry => entry.output === output))
        throw new Error(`Invalid or duplicate source build output '${process.name}'`);
      const source = path.resolve(path.dirname(bootstrap), process.module);
      entries.push({ source, output, candidates: this.moduleCandidates(source) });
    }
    return entries;
  }

  private async buildEntry(esbuild: any, entryPath: string, outPath: string, sourceMaps: boolean): Promise<void> {
    const result = await esbuild.build({
      // Source labels and diagnostics belong to the application, not the
      // controller's working directory (which differs between hosts).
      absWorkingDir: path.dirname(entryPath),
      entryPoints: [entryPath],
      outfile: outPath,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      sourcemap: sourceMaps,
      plugins: [externalizeNonRelativePlugin()],
      tsconfigRaw: JSON.stringify({
        compilerOptions: {
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
          verbatimModuleSyntax: false,
        },
      }),
      logLevel: 'silent',
    });

    if (result.errors.length > 0) {
      const errorMsg = result.errors.map((e: any) => e.text).join('\n');
      throw new Error(`esbuild failed for ${entryPath}:\n${errorMsg}`);
    }

    // Post-process: fix createRequire(import.meta.url) to use original source path
    patchCreateRequireInOutput(outPath, entryPath);
  }

  private async createWatchContext(
    esbuild: any,
    entry: WatchEntry,
    session: WatchSession,
    sourceMaps: boolean,
    initialBuild: 'reconcile' | 'baseline',
    candidate = false,
  ): Promise<WatchHandle> {
    const { source: entryPath, output: outPath, candidates } = entry;
    // Self-healing wrapper: when esbuild reports build errors that
    // reference lines past the current source's EOF, the watch
    // context's metafile has gone stale (a file was edited+saved
    // mid-rebuild, or a partial write produced a torn read). Recreating
    // the context with a fresh metafile fixes it. This is rare in
    // practice — every error path triggers a recreate, but errors
    // themselves are operator-typos and equally rare.
    //
    // We track the current ctx in a closure so dispose() always hits
    // the latest one (recreations swap the reference out from under
    // the caller's handle).
    let currentCtx: any = null;
    let consecutiveStaleErrors = 0;
    let disposed = false;
    let recreation: Promise<void> | null = null;
    let recreationTimer: NodeJS.Immediate | null = null;
    let explicitRebuilds = 0;
    let compiling = false;
    let failed = false;
    let first: { error: Error | undefined; files: OutputFile[] } | undefined;
    // SHA-1 of the previous successful bundle output. If a rebuild produces
    // byte-identical bytes (input mtime touched without an actual content
    // change — common with atime updates, IDE re-saves, formatter idempotency,
    // and concurrent workspace-package rebuilds that emit the same bytes), we
    // skip onRebuild() entirely. Eliminates the dominant source of phantom
    // restart storms.
    // Re-enabling watch must reconcile changes made while watching was off.
    // Keep the previous executable fingerprint before the initial rebuild.
    let lastBundleHash = initialBuild === 'baseline' ? null : hashFileSafe(outPath);

    const buildOptions = (onFirstBuild?: (error?: Error, files?: OutputFile[]) => void): unknown => ({
      absWorkingDir: path.dirname(entryPath),
      entryPoints: [entryPath],
      outfile: outPath,
      write: false,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      sourcemap: sourceMaps,
      plugins: [
        externalizeNonRelativePlugin({ watch: true }),
        {
          name: 'rebuild-notify',
          setup: (build: any) => {
            // String-valued process modules are not imports of bootstrap.ts.
            // Track all candidate paths even when their directory is missing.
            if (candidates) build.onResolve({ filter: /.*/ }, (args: { kind: string }) =>
              args.kind === 'entry-point' ? {
                path: candidates.find(file => fs.existsSync(file)) ?? entryPath,
                watchFiles: candidates,
              } : undefined);
            build.onStart?.(() => {
              if (disposed || session.closed) return;
              compiling = true;
              session.attempt = ++this.watchAttempt;
            });
            let isInitialBuild = true;
            build.onEnd((result: any) => {
              if (disposed || session.closed) return;
              compiling = false;
              const recovering = failed;
              failed = result.errors.length > 0;
              let nextHash: string | null = null;
              if (failed) session.report(compilerIssue(path.dirname(path.dirname(outPath)), entryPath, result.errors[0]));
              if (failed && !isInitialBuild && !explicitRebuilds) session.revision = {};
              if (result.errors.length === 0) {
                try {
                  const js = (result.outputFiles as OutputFile[]).find(file => file.path === outPath);
                  if (!js) throw new Error(`Missing watched output ${outPath}`);
                  const text = js.text;
                  const patched = patchCreateRequire(text, entryPath);
                  if (patched !== text) js.contents = Buffer.from(patched);
                  nextHash = createHash('sha1').update(js.contents).digest('hex');
                } catch (error) {
                  failed = true;
                  session.report({ reason: 'compile' });
                  if (!isInitialBuild && !explicitRebuilds) session.revision = {};
                  if (isInitialBuild) onFirstBuild?.(error instanceof Error ? error : new Error(String(error)));
                  throw error;
                }
                consecutiveStaleErrors = 0;
              } else if (this.looksLikeStaleMetafile(result.errors, entryPath)) {
                consecutiveStaleErrors += 1;
                // Schedule context recreation outside the onEnd handler
                // (don't dispose the context that's currently calling us).
                if (!recreation && !recreationTimer && consecutiveStaleErrors >= 1) {
                  recreationTimer = setImmediate(() => {
                    recreationTimer = null;
                    if (disposed) return;
                    void recreate();
                  });
                }
              }
              if (isInitialBuild) {
                isInitialBuild = false;
                onFirstBuild?.(result.errors.length ? new Error(result.errors.map((e: { text: string }) => e.text).join('\n')) : undefined,
                  result.outputFiles);
                // A new context without a prior executable only establishes
                // its baseline. An existing executable must be reconciled.
                if (lastBundleHash === null && !recovering) {
                  lastBundleHash = nextHash;
                  return;
                }
              }
              if (result.errors.length > 0) return;
              // Content-equality gate. If esbuild fired onEnd but the output
              // bytes are unchanged, this rebuild was a no-op (some upstream
              // file's mtime moved without altering the bundle) — suppress
              // the restart entirely.
              if (!recovering && nextHash && nextHash === lastBundleHash) {
                if (!explicitRebuilds && session.acknowledged) this.readWatchSession(session, 'verify');
                return;
              }
              lastBundleHash = nextHash;
              // This caller will launch these exact outputs after rebuild()
              // resolves. A separate watched build still gets its own event.
              if (explicitRebuilds === 0) session.notify();
            });
          },
        },
      ],
      tsconfigRaw: JSON.stringify({
        compilerOptions: {
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
          verbatimModuleSyntax: false,
        },
      }),
      logLevel: 'silent',
    });

    const recreate = (): Promise<void> => {
      recreation ??= this.recreateWatchContextSafely(
        currentCtx, esbuild, buildOptions,
        (next) => { currentCtx = next; consecutiveStaleErrors = 0; },
        () => disposed,
      ).finally(() => { recreation = null; });
      return recreation;
    };

    // watch() returns before the initial compilation. Use its outputs once
    // for a new candidate instead of immediately compiling the entry again.
    let finishFirstBuild!: (error?: Error) => void;
    const firstBuild = new Promise<Error | undefined>(resolve => { finishFirstBuild = resolve; });
    currentCtx = await esbuild.context(buildOptions((error, files) => {
      if (candidate) first = { error, files: files ?? [] };
      finishFirstBuild(error);
    }));
    const registering = session.registering ??= new Set();
    registering.add(finishFirstBuild);
    try {
      if (!session.closed) await currentCtx.watch();
      const error = session.closed ? undefined : await firstBuild;
      // A pending entry remains watched after a failed first compile. Its
      // first successful build must wake the transaction even at the old hash.
      if (error && !candidate && !fs.existsSync(outPath)) throw error;
    }
    catch (error) { disposed = true; await currentCtx.dispose(); throw error; }
    finally { registering.delete(finishFirstBuild); }

    return {
      entry,
      observed: () => {
        if (compiling || recreation || recreationTimer || explicitRebuilds) return 'pending';
        return failed || disposed || !currentCtx || !lastBundleHash ? 'failed' : lastBundleHash;
      },
      rebuild: async () => {
        if (first) {
          const captured = first;
          first = undefined;
          if (captured.error) throw captured.error;
          return captured.files;
        }
        explicitRebuilds += 1;
        try {
          if (recreationTimer) {
            clearImmediate(recreationTimer);
            recreationTimer = null;
            await recreate();
          } else await recreation;
          if (disposed || !currentCtx) throw new Error(`Source build context for '${entryPath}' is unavailable`);
          const result = await currentCtx.rebuild();
          if (disposed) throw new Error(`Source build context for '${entryPath}' was disposed during refresh`);
          return result?.outputFiles ?? [];
        } finally {
          explicitRebuilds -= 1;
        }
      },
      dispose: async () => {
        disposed = true;
        if (recreationTimer) clearImmediate(recreationTimer);
        await recreation;
        if (currentCtx) await currentCtx.dispose();
      },
    };
  }

  /**
   * Detect "build error references a source line past the file's
   * actual length" — the canonical sign that esbuild's metafile is
   * out of sync with disk. Yesterday's bug surfaced exactly this:
   * an error at `apps/main/src/database/repositories/index.ts:299:39`
   * for a file that on disk was 297 lines.
   */
  private looksLikeStaleMetafile(errors: readonly any[], entryPath: string): boolean {
    for (const err of errors) {
      const loc = err?.location;
      if (!loc?.file || typeof loc.line !== 'number') continue;
      try {
        const fullPath = path.isAbsolute(loc.file) ? loc.file : path.resolve(path.dirname(entryPath), loc.file);
        if (!fs.existsSync(fullPath)) continue;
        const fileLines = fs.readFileSync(fullPath, 'utf8').split('\n').length;
        if (loc.line > fileLines + 1) return true; // +1 forgives off-by-one for trailing newlines
      } catch {
        // Ignore — best-effort detection
      }
    }
    return false;
  }

  /**
   * Tear down the current watch context and create a fresh one.
   * Errors during teardown are swallowed — the old ctx is being
   * discarded anyway.
   */
  private async recreateWatchContextSafely(
    oldCtx: any,
    esbuild: any,
    buildOptions: () => unknown,
    onNewCtx: (ctx: any) => void,
    isDisposed: () => boolean,
  ): Promise<void> {
    try {
      if (oldCtx) await oldCtx.dispose();
    } catch {
      // Ignore — old ctx is dying anyway
    }
    let fresh: any = null;
    try {
      if (isDisposed()) { onNewCtx(null); return; }
      fresh = await esbuild.context(buildOptions());
      onNewCtx(fresh);
      if (isDisposed()) return; // dispose() awaits recreation and closes fresh.
      await fresh.watch();
    } catch (err) {
      // Recreate failed — log via this.logger if available; the next
      // rebuild attempt will retry.
      console.error('[BuildService] failed to recreate watch context:', (err as Error).message);
      if (fresh) await fresh.dispose().catch(() => {});
      onNewCtx(null);
    }
  }

  /**
   * Resolve the module source .ts path from a bootstrap-relative module reference.
   *
   * Bootstrap declares `module: './app.module.js'` (relative, .js extension).
   * We resolve to the .ts source file for bundling.
   */
  private resolveModuleSource(bootstrapAbsPath: string, moduleRef: string): string {
    const bootstrapDir = path.dirname(bootstrapAbsPath);
    const resolved = path.resolve(bootstrapDir, moduleRef);

    const candidates = this.moduleCandidates(resolved);
    const found = candidates.find(file => fs.existsSync(file));
    if (found) return found;

    throw new Error(
      `Cannot resolve module source for '${moduleRef}' from ${bootstrapAbsPath}. ` +
      `Tried: ${candidates.join(', ')}`
    );
  }

  private moduleCandidates(resolved: string): string[] {
    return [...new Set([resolved.replace(/\.js$/, '.ts'), resolved.replace(/\.(js|mjs|cjs)$/, '') + '.ts', resolved])];
  }

  /** A watch recompiles existing entry points; it cannot add/remove or retarget them. */
  canReuseBuild(result: BuildResult, bootstrapPath: string, definition: IAppDefinition, sourceMaps = this.isDev): boolean {
    return result.sourceSignature === this.sourceSignature(bootstrapPath, definition, sourceMaps)
      && result.modulePaths.size === definition.processes.length
      && fs.existsSync(result.bootstrapPath)
      && definition.processes.every((process) => {
        const output = result.modulePaths.get(process.name);
        return output !== undefined && fs.existsSync(output);
      });
  }

  private sourceSignature(bootstrapPath: string, definition: IAppDefinition, sourceMaps: boolean): string {
    return JSON.stringify({
      sourceMaps,
      bootstrap: path.resolve(bootstrapPath),
      root: this.resolveAppDir(bootstrapPath),
      processes: definition.processes.map(({ name, module }) => [name, path.resolve(path.dirname(bootstrapPath), module)]),
    });
  }

  /**
   * Resolve the app root directory from a bootstrap path.
   * Goes up from src/ to the app root (where package.json lives).
   */
  private resolveAppDir(bootstrapAbsPath: string): string {
    let dir = path.dirname(bootstrapAbsPath);
    const root = path.parse(dir).root;

    while (dir !== root) {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }

    // Fallback: two levels up from bootstrap (apps/main/src/bootstrap.ts → apps/main/)
    return path.resolve(path.dirname(bootstrapAbsPath), '..');
  }

}
