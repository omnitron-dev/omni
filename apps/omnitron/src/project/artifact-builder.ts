/**
 * Artifact Builder — Builds and packages apps for remote deployment
 *
 * For production environments, omnitron:
 * 1. Builds the app (pnpm build or tsc)
 * 2. Packages dist/ + node_modules + package.json into a tarball
 * 3. Transfers to remote node via SSH (xec SFTP)
 * 4. Remote omnitron extracts and starts
 *
 * The seed project stays on the developer's machine — only compiled
 * artifacts are deployed to production nodes.
 *
 * Artifact structure:
 *   /opt/omnitron/artifacts/<project>/<app>/<version>/
 *   ├── dist/           (compiled JS)
 *   ├── node_modules/   (production deps only)
 *   ├── package.json
 *   └── config/         (omnitron-generated, no secrets in files)
 */

import { resolveAppPath } from '../config/app-path.js';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import type { IEcosystemAppEntry } from '../config/types.js';
import { isVendorableRange, type PackageManifest } from '../services/local-bundle.js';
import { resolvePnpm, resolvePnpmForTests } from '../shared/pnpm.js';
import { clearBuildInfo } from '../services/bundle-builder.js';
import { decideBuild, buildRecordPath, type BuildDecision, type BuildRecord } from './build-decision.js';

export { resolvePnpmForTests };

import { sha256File } from '../release/portable-archive.js';

import { must, runStep, uncertainBuildStep } from '../release/build-step.js';

// =============================================================================
// Types
// =============================================================================

export interface ArtifactInfo {
  /** Present only for an artifact admitted through a checked release manifest. */
  release?: import('../release/runtime-provenance.js').ReleaseArtifactOrigin;
  app: string;
  version: string;
  path: string; // Local tarball path
  size: number;
  builtAt: string;
  /**
   * Hash of the build INPUTS — sources plus vendored dependencies — which is
   * what tells the next deployment whether it has anything to do. NOT the
   * hash of the file below, despite `.artifact-sha256` being the name it is
   * stored under on the node.
   */
  checksum: string;
  /**
   * sha256 of the tarball itself, as the receiving side recomputes it.
   *
   * The pair `{ tarballSha256, size }` is what makes a transfer checkable at
   * the one moment the bytes cross a machine boundary. Absent for an
   * artifact found on disk rather than built here — `listArtifacts` reads a
   * directory and does not hash what it finds.
   */
  tarballSha256?: string;
  launch?: import('../release/manifest.js').ReleaseLaunch;
  requestOnlyLaunch?: import('../release/manifest.js').ReleaseLaunch;
  closureSha256?: string;
  esbuildRecoverySha256?: string;
  /** Workspace-relative physical package whose build and closure produced this checked archive. */
  sourceDirectory?: string;
  migrationPrograms?: readonly import('../release/migration-programs.js').PackedMigrationProgram[];
}

export interface BuildOptions {
  /** Skip npm install (use existing node_modules) */
  skipInstall?: boolean;
  /** Skip tsc build (use existing dist/) */
  skipBuild?: boolean;
  /** For a checked release, ship the installed production closure of these isolated checkouts. */
  readonly releaseCheckouts?: readonly string[];
  /** Exact issuer-selected Git commit, independent of the post-build checkout. */
  readonly projectCommit?: string;
  /** A newly cloned release tree with no prior development build records. */
  readonly freshRelease?: boolean;
  readonly verifyFrameworkPackage?: import('../release/registry-framework.js').RegistryFramework['verifyPackage'];
  /** Environment shared with the release dependency installation and gates. */
  readonly env?: NodeJS.ProcessEnv;
  /** Declared compiled migration entries, verified inside the staged closure. */
  readonly migrationPrograms?: ReadonlyMap<string, readonly import('../release/migration-programs.js').MigrationProgramInput[]>;
  /** Output directory for artifacts */
  outputDir?: string;
}

interface ReleasePipeline {
  compiled(): void;
  copied(): void;
  beforeArchive(): Promise<void>;
}

// =============================================================================
// Builder
// =============================================================================

/**
 * The artifact was built, and it cannot run where it lands.
 *
 * Thrown rather than logged so a caller cannot report a deployment as
 * successful: an artifact with no dependencies installs fine, extracts fine,
 * and fails at the first import — which is the least useful moment to learn
 * it.
 */
export class ArtifactWithoutDependencies extends Error {
  constructor(
    readonly app: string,
    readonly reason: string,
    readonly artifactPath: string,
  ) {
    super(
      `The artifact for '${app}' carries no dependencies and will not start on a node: ${reason}. ` +
        `Its package.json names them with pnpm's workspace protocol and with \`link:\` paths, neither of ` +
        `which npm can resolve on the far side — they have to be packed here or they do not travel.`,
    );
    this.name = 'ArtifactWithoutDependencies';
  }
}

/**
 * Refuse an artifact that only works on the machine that built it.
 *
 * Three ways a build can produce one, all of them silent, all of them cheap
 * to rule out here and expensive to find on a node:
 *
 *   - a symlink that resolves outside the artifact. This is what shipped for
 *     weeks: `ls` listed every `@omnitron-dev/*` entry and `ls <entry>/`
 *     answered `No such file or directory`, because the target was ten `..`
 *     segments up, in a home directory the node does not have.
 *   - a dependency range that still names a directory. `workspace:*` and
 *     `link:…` are instructions to symlink, and `npm` on the node either
 *     refuses them outright or makes another link to nothing.
 *   - an override pointing at a tarball that was not packed. Then the install
 *     succeeds, resolves the package from the REGISTRY, and the node runs a
 *     published version of code this bundle exists to replace.
 *
 * Thrown rather than logged: an artifact is a file, and a file that is wrong
 * in these ways is indistinguishable from a good one until something imports
 * it.
 */
export function assertNothingEscapes(bundleDir: string): void {
  const root = fs.realpathSync(bundleDir);
  const escaping: string[] = [];

  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target: string;
        try {
          target = fs.realpathSync(full);
        } catch {
          // A link that resolves to nothing at all — dangling here and
          // dangling there.
          escaping.push(`${path.relative(root, full)} -> ${fs.readlinkSync(full)} (broken)`);
          continue;
        }
        if (target !== root && !target.startsWith(root + path.sep)) {
          escaping.push(`${path.relative(root, full)} -> ${target}`);
        }
        continue;
      }
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);

  const manifestPath = path.join(root, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
    dependencies?: Record<string, string>;
    overrides?: Record<string, string>;
  };

  const unresolved: string[] = [];
  const missingTarballs: string[] = [];
  for (const [group, entries] of Object.entries({
    dependencies: manifest.dependencies ?? {},
    overrides: manifest.overrides ?? {},
  })) {
    for (const [name, range] of Object.entries(entries)) {
      if (isVendorableRange(range)) {
        unresolved.push(`${group}.${name} = ${range}`);
        continue;
      }
      if (!range.startsWith('file:')) continue;
      const rel = range.slice('file:'.length).replace(/^\.\//, '');
      if (!fs.existsSync(path.join(root, rel))) missingTarballs.push(`${group}.${name} -> ${rel}`);
    }
  }

  const problems = [
    ...escaping.map((e) => `symlink leaves the artifact: ${e}`),
    ...unresolved.map((u) => `dependency still names a directory: ${u}`),
    ...missingTarballs.map((m) => `override points at a tarball that was not packed: ${m}`),
  ];
  if (problems.length > 0) {
    throw new Error(`This artifact would not run anywhere but here:\n  ${problems.join('\n  ')}`);
  }
}

/** Isolated for one multi-app build; concurrent builds cannot invalidate it. */
interface PackSession {
  packCache: Map<string, string>;
  packDirectory: string;
}

export class ArtifactBuilder {
  private readonly outputDir: string;

  constructor(
    private readonly projectRoot: string,
    outputDir?: string,
    /**
     * Where to report progress.
     *
     * Packing twenty-one packages is the longest phase of a deployment and
     * it wrote nothing anywhere: the daemon log went quiet for minutes
     * between `Starting remote stack` and the first transfer, which reads
     * exactly like a hang. An operator watching the console had no way to
     * tell the two apart.
     */
    private readonly logger?: { info(msg: string): void } | undefined,
  ) {
    this.outputDir = outputDir ?? path.join(projectRoot, '.omnitron', 'artifacts');
    fs.mkdirSync(this.outputDir, { recursive: true });
  }

  /**
   * Build an app artifact (tarball) ready for remote deployment.
   */
  async buildApp(entry: IEcosystemAppEntry, options?: BuildOptions): Promise<ArtifactInfo> {
    return this.buildWithSession(entry, options);
  }

  private async releasePackage(appDir: string) {
    const workspace = await fs.promises.realpath(this.projectRoot);
    const source = await fs.promises.realpath(appDir);
    const sourceDirectory = path.relative(workspace, source) || '.';
    return { workspace, source, sourceDirectory, directory: sourceDirectory.split(path.sep).join('/') };
  }

  /** Use the same physical package as packing, even before dist exists. */
  async preflightRecovery(entry: IEcosystemAppEntry, commit: string,
    programs: readonly import('../release/migration-programs.js').MigrationProgramInput[] = []) {
    if (entry.releaseFrom || !entry.bootstrap) return;
    const appDir = this.resolveAppDir(entry, true);
    if (!appDir) throw Error(`Cannot resolve app directory for ${entry.name}`);
    const { workspace, directory } = await this.releasePackage(appDir);
    const { preflightRecovery } = await import('../release/application-closure.js');
    await preflightRecovery(entry, { workspace, directory, commit, programs });
  }

  private async buildWithSession(
    entry: IEcosystemAppEntry, options?: BuildOptions, session?: PackSession, pipeline?: ReleasePipeline,
  ): Promise<ArtifactInfo> {
    if (entry.releaseFrom) throw Error('Imported applications must be materialized through a checked release build: ' + entry.name);
    const appDir = this.resolveAppDir(entry, Boolean(options?.releaseCheckouts));
    if (!appDir) throw new Error(`Cannot resolve app directory for ${entry.name}`);

    const version = await this.getVersion(appDir);
    const artifactName = `${entry.name}-${version}.tar.gz`;
    const artifactPath = path.join(this.outputDir, artifactName);

    // 1. Build TypeScript — unless this dist is already what these inputs
    //    produce. See `decideBuild`; every unknown compiles.
    if (!options?.skipBuild) {
      // No other invocation can use a build record keyed by this private checkout.
      const decision = pipeline
        ? { action: 'build', because: 'fresh release checkout' }
        : await this.decideRebuild(appDir, session);
      if (decision.action === 'reuse') {
        this.logger?.info(`${entry.name}: ${decision.because}`);
      } else {
        // Said before it starts, not after. Compiling one app takes minutes on
        // a loaded machine, it writes nothing of its own, and it is the FIRST
        // thing a deployment does — so the daemon log went silent between
        // `Starting remote stack` and the first `packing` line, for six apps
        // in a row, which reads exactly like a hang. Measured during one: `tsc`
        // for a single app at four and a half minutes, with nothing in the log
        // to say so.
        this.logger?.info(`building ${entry.name} — ${decision.because}`);
        await this.runBuild(appDir, entry.name, options?.env);
      }
    }

    // 2. Verify dist/ exists
    const distDir = path.join(appDir, 'dist');
    if (!fs.existsSync(distDir)) {
      throw new Error(`No dist/ directory found for ${entry.name}. Build failed?`);
    }
    pipeline?.compiled();

    // The checked release is identified by delivered bytes. Development builds
    // keep their input checksum for the existing redeployment decision.
    const frozen = options?.releaseCheckouts
      ? await this.createFrozenTarball(appDir, artifactPath, entry, options.releaseCheckouts,
        options.verifyFrameworkPackage, options.migrationPrograms?.get(entry.name), pipeline, options.projectCommit)
      : undefined;
    const checksum = frozen?.sha256 ?? await this.createTarball(appDir, artifactPath, entry.name, session);

    // What this artifact was built from, recorded AFTER it was packed.
    //
    // Two orders are wrong and one is right. Before the compiler runs, the
    // record describes a dist that does not exist yet; after a build that
    // threw, it describes a dist that never will. Both were already
    // avoided. The third was not: packing rebuilds a vendored package whose
    // `dist` is stale (`bundle-builder`, «rebuilding X — src/… is newer»),
    // and that package's directory is part of these inputs — so a record
    // written before the tarball describes a state the same run then
    // changed.
    //
    // Measured 2026-09-22. `main` recorded `inputs 9463e320636e0319` at
    // 08:01:15; packing rebuilt `@omnitron-dev/omnitron` at 08:01:33 and
    // `@omnitron-dev/titan` at 08:01:54, 832 files between them. The next
    // deployment measured `c5fb6c99ecf39c44` with no source touched, and
    // rebuilt an app it could have skipped. Only the FIRST app of a run was
    // affected — by the second the packages were current and the memo had
    // already dropped them — which is why five of six skipped and one did
    // not.
    //
    // Recorded on the reuse path too: a run that compiles nothing can still
    // rebuild a vendored package while packing, and that leaves the record
    // of an app that was never touched describing inputs it no longer has.
    if (!options?.skipBuild && !pipeline) await this.recordBuild(appDir, session);

    const stat = fs.statSync(artifactPath);
    const tarballSha256 = options?.releaseCheckouts ? checksum : await sha256File(artifactPath);

    return {
      app: entry.name,
      version,
      path: artifactPath,
      size: stat.size,
      builtAt: new Date().toISOString(),
      checksum,
      tarballSha256,
      ...(frozen && { sourceDirectory: frozen.sourceDirectory }),
      ...(frozen?.launch && { launch: frozen.launch }),
      ...(frozen?.requestOnlyLaunch && { requestOnlyLaunch: frozen.requestOnlyLaunch }),
      ...(frozen && { closureSha256: frozen.closureSha256 }),
      ...(frozen?.esbuildRecoverySha256 && { esbuildRecoverySha256: frozen.esbuildRecoverySha256 }),
      ...(frozen?.migrationPrograms.length && { migrationPrograms: frozen.migrationPrograms }),
    };
  }

  /**
   * Build all apps in the project.
   */
  /**
   * Build every app, and say which ones did not build.
   *
   * This caught each failure and wrote it to `console.error` — which in a
   * daemon goes nowhere anyone reads — then returned the apps that worked.
   * With all six failing, the caller received `[]` and logged
   * `Artifacts built for deployment`, and the deployment proceeded to ship
   * nothing to a node that then had nothing to run.
   *
   * The failures come back with the successes now. A caller that wants to
   * continue past them still can; a caller that reports success cannot do it
   * without looking.
   */
  async buildAll(
    entries: IEcosystemAppEntry[],
    options?: BuildOptions,
  ): Promise<{ built: ArtifactInfo[]; failed: Array<{ app: string; error: string }> }> {
    const built: ArtifactInfo[] = [];
    const failed: Array<{ app: string; error: string }> = [];

    if (options?.freshRelease && options.releaseCheckouts) {
      // Compile at most one app while verifying or packing the previous one.
      // Finish each private copy before releasing the checkout. The second
      // barrier bounds disk use to two stages and keeps archive writes ordered.
      const results: Array<Promise<ArtifactInfo | { app: string; error: string }>> = [];
      let uncertain: unknown;
      for (const entry of entries) {
        if (entry.enabled === false) continue;
        const previous = results.at(-1);
        let ready!: () => void;
        const staged = new Promise<void>(resolve => { ready = resolve; });
        const started = performance.now();
        let compiledAt = started, copiedAt = started;
        const result = this.buildWithSession(entry, options, undefined, {
          compiled: () => { compiledAt = performance.now(); },
          copied: () => {
            copiedAt = performance.now();
            this.logger?.info(`${entry.name}: build ${Math.round(compiledAt - started)} ms, private copy ${Math.round(copiedAt - compiledAt)} ms`);
            ready();
          },
          beforeArchive: async () => {
            const verifiedAt = performance.now();
            await previous;
            this.logger?.info(`${entry.name}: verified in ${Math.round(verifiedAt - copiedAt)} ms, waited ${Math.round(performance.now() - verifiedAt)} ms for archive slot`);
          },
        }).catch((error: unknown) => {
          if (uncertainBuildStep(error)) uncertain = error;
          return { app: entry.name, error: error instanceof Error ? error.message : String(error) };
        });
        results.push(result);
        // A compiler error before staging must release the barrier as well.
        await Promise.all([previous, Promise.race([staged, result])]);
        if (uncertain) break;
      }
      for (const item of await Promise.all(results)) {
        if ('error' in item) failed.push(item);
        else built.push(item);
      }
      if (uncertain) throw uncertain;
      return { built, failed };
    }

    const session: PackSession = {
      packDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'omnitron-pack-')),
      packCache: new Map(),
    };
    let uncertain = false;
    try {
      for (const entry of entries) {
        if (entry.enabled === false) continue;
        try {
          built.push(await this.buildWithSession(entry, options, session));
        } catch (err) {
          if (uncertainBuildStep(err)) {
            uncertain = true;
            throw err;
          }
          failed.push({ app: entry.name, error: (err as Error).message });
        }
      }
    } finally {
      if (!uncertain) fs.rmSync(session.packDirectory, { recursive: true, force: true });
    }

    return { built, failed };
  }

  /**
   * List available artifacts.
   */
  listArtifacts(): ArtifactInfo[] {
    if (!fs.existsSync(this.outputDir)) return [];
    return fs.readdirSync(this.outputDir)
      .filter((f) => f.endsWith('.tar.gz'))
      .map((f) => {
        const match = f.match(/^(.+?)-(.+?)\.tar\.gz$/);
        if (!match) return null;
        const stat = fs.statSync(path.join(this.outputDir, f));
        return {
          app: match[1]!,
          version: match[2]!,
          path: path.join(this.outputDir, f),
          size: stat.size,
          builtAt: stat.mtime.toISOString(),
          checksum: '',
        };
      })
      .filter(Boolean) as ArtifactInfo[];
  }

  /**
   * Clean old artifacts, keeping only the latest N per app.
   */
  cleanOldArtifacts(keep = 3): number {
    const artifacts = this.listArtifacts();
    const byApp = new Map<string, ArtifactInfo[]>();

    for (const a of artifacts) {
      const list = byApp.get(a.app) ?? [];
      list.push(a);
      byApp.set(a.app, list);
    }

    let removed = 0;
    for (const [, list] of byApp) {
      // Sort by date desc, remove oldest beyond `keep`
      list.sort((a, b) => b.builtAt.localeCompare(a.builtAt));
      for (let i = keep; i < list.length; i++) {
        try {
          fs.unlinkSync(list[i]!.path);
          removed++;
        } catch { /* already removed */ }
      }
    }

    return removed;
  }

  // ===========================================================================
  // Private
  // ===========================================================================

  private resolveAppDir(entry: IEcosystemAppEntry, immutable: boolean): string | null {
    // Derive app directory from bootstrap/script path
    const entryFile = entry.bootstrap ?? entry.script;
    if (!entryFile) return null;

    const absPath = resolveAppPath(this.projectRoot, entry, entryFile);
    const root = path.resolve(this.projectRoot);
    const canonicalRoot = immutable ? fs.realpathSync(root) : undefined;
    const assertInCheckout = (file: string): void => {
      if (!canonicalRoot) return;
      // The compiled entry can be absent before the build. Its nearest existing
      // ancestor must be in the checkout even when reached through a symlink.
      let ancestor = file;
      while (!fs.lstatSync(ancestor, { throwIfNoEntry: false }) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
      const real = fs.realpathSync(ancestor);
      if (!(file === root || file.startsWith(root + path.sep)) || !(real === canonicalRoot || real.startsWith(canonicalRoot + path.sep))) {
        throw new Error(`Release path for ${entry.name} is outside the project checkout`);
      }
    };
    assertInCheckout(resolveAppPath(root, entry));
    assertInCheckout(absPath);
    // Walk up to find the package whose build script would actually run.
    let dir = path.dirname(absPath);
    while (dir !== path.parse(dir).root) {
      const manifest = path.join(dir, 'package.json');
      if (fs.existsSync(manifest)) {
        assertInCheckout(dir);
        assertInCheckout(manifest);
        if (immutable) {
          // runBuild cleans prior TypeScript output and build records here.
          assertInCheckout(path.join(dir, 'dist'));
          assertInCheckout(path.join(dir, 'node_modules', '.tmp'));
        }
        return dir;
      }
      if (immutable && dir === root) throw new Error(`No package for ${entry.name} in the project checkout`);
      dir = path.dirname(dir);
    }
    return path.dirname(absPath);
  }

  private async getVersion(appDir: string): Promise<string> {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf-8'));
      return pkg.version ?? '0.0.0';
    } catch {
      return '0.0.0';
    }
  }

  /**
   * Build the app, and make sure the build has something to do.
   *
   * A `composite: true` project keeps `tsconfig.tsbuildinfo` beside its
   * config, and tsc trusts it: if the inputs have not changed since that file
   * was written, it emits nothing and exits zero. The usual `build` script is
   * `rm -rf dist && tsc`, which removes the OUTPUT and leaves the record
   * saying the output is current.
   *
   * So the build succeeds, `dist/` stays empty, and the next step fails with
   * `No dist/ directory found for messaging. Build failed?` — a question mark
   * that turns out to be the right punctuation, because the build did not
   * fail. Measured: `pnpm build` in that app exits zero with `dist` at zero
   * files; deleting `tsconfig.tsbuildinfo` first gives sixteen.
   *
   * Removed here rather than in each app's script: an artifact build is a
   * from-scratch build by definition — nothing about the machine that ran the
   * last one is evidence about this one — and fixing it per app means fixing
   * it again for every app added later.
   */
  private async runBuild(appDir: string, appName: string, env?: NodeJS.ProcessEnv): Promise<void> {
    // Two spellings were removed here and the workspace uses four: a
    // `tsconfig.build.json` points `tsBuildInfoFile` at
    // `node_modules/.tmp/`, and `tsc` also leaves one inside `dist`. Missing
    // one is missing all of them, because any surviving record is enough for
    // tsc to decide there is nothing to do. See `clearBuildInfo`.
    clearBuildInfo(appDir);

    // And the output itself, because `tsc` only writes — it never removes.
    //
    // A deleted source leaves its compiled file in `dist` forever, and
    // anything that reads that directory as a SET rather than by name keeps
    // reading it. Measured on `@sample/payments`: 34 migrations in `src`, 40 in
    // `dist`, and the artifact ran `002_add_financial_indexes` — a migration
    // whose source had been replaced by `002_deposit_worker_columns` — which
    // failed on `column "sender_asset_id" does not exist` and stopped the
    // app from starting. A removed migration kept being applied.
    //
    // Done here rather than in each app's build script for the same reason
    // the build record is: an artifact build is a from-scratch build by
    // definition, nothing about the last one is evidence about this one, and
    // fixing it per app means fixing it again for every app added later.
    // Clearing the record above is what makes this safe — `rm -rf dist`
    // alone leaves tsc believing the output it just deleted is current.
    // Missing output is normal. Any failure to remove stale code must stop packaging.
    fs.rmSync(path.join(appDir, 'dist'), { recursive: true, force: true });

    await must(`Build for ${appName}`, runStep(resolvePnpm(), ['build'], {
      cwd: appDir, ...(env && { env }), timeoutMs: 30 * 60_000,
    }));
  }

  /** A checked release ships all production packages from its clean, target-specific install. */
  private async createFrozenTarball(appDir: string, artifactPath: string, entry: IEcosystemAppEntry, roots: readonly string[],
    verifyPackage?: import('../release/registry-framework.js').RegistryFramework['verifyPackage'],
    programs: readonly import('../release/migration-programs.js').MigrationProgramInput[] = [], pipeline?: ReleasePipeline,
    projectCommit?: string) {
    const io = await import('node:fs/promises');
    const { stageApplicationClosure } = await import('../release/application-closure.js');
    const { archiveBundle } = await import('../services/bundle-builder.js');
    const staging = await io.mkdtemp(path.join(os.tmpdir(), 'omnitron-closure-'));
    try {
      const relativeScript = entry.script && path.relative(appDir, resolveAppPath(this.projectRoot, entry, entry.script));
      const { workspace, source, sourceDirectory, directory } = await this.releasePackage(appDir);
      const recovery = await stageApplicationClosure(source, staging, entry, roots, verifyPackage, pipeline?.copied,
        projectCommit === undefined ? undefined : { workspace, directory, commit: projectCommit, programs });
      const { describeReleaseLaunch } = await import('../release/local-installation.js');
      const launch = await describeReleaseLaunch(staging, entry, relativeScript);
      if (recovery && (launch?.mode !== 'bootstrap' || launch.file !== recovery.bootstrap))
        throw Error('Esbuild recovery proof does not match the release bootstrap');
      const requestOnlyLaunch = entry.requestOnlyEntry === undefined ? undefined :
        await (await import('../release/request-only-launch.js')).describeRequestOnlyLaunch(staging, entry, launch);
      const { packedMigrationPrograms } = await import('../release/migration-programs.js');
      const migrationPrograms = await packedMigrationPrograms(staging, programs, source);
      await pipeline?.beforeArchive();
      const start = performance.now();
      await archiveBundle(staging, artifactPath);
      const packedAt = performance.now();
      const sha256 = await sha256File(artifactPath);
      const closureSha256 = await sha256File(path.join(staging, '.omnitron-closure.json'));
      if (recovery && (closureSha256 !== launch?.closureSha256 ||
          await sha256File(path.join(staging, '.omnitron-esbuild-recovery.json')) !== recovery.sha256))
        throw Error('Esbuild recovery proof or closure changed during packaging');
      if (requestOnlyLaunch && closureSha256 !== requestOnlyLaunch.closureSha256)
        throw Error('Request-only launch closure changed during packaging');
      this.logger?.info(`${entry.name}: archive packed in ${Math.round(packedAt - start)} ms, hashed in ${Math.round(performance.now() - packedAt)} ms`);
      return { sha256, closureSha256, launch, requestOnlyLaunch, migrationPrograms, sourceDirectory,
        ...(recovery && { esbuildRecoverySha256: recovery.sha256 }) };
    } finally {
      const cleanup = performance.now();
      await io.rm(staging, { recursive: true, force: true });
      this.logger?.info(`${entry.name}: staging cleanup ${Math.round(performance.now() - cleanup)} ms`);
    }
  }

  /**
   * Package an app so it can RUN where it lands.
   *
   * Two earlier shapes of this, and why neither worked:
   *
   * It first packed `dist/`, `package.json` and `config/`, with the header
   * above promising `node_modules/ (production deps only)`. The difference
   * was to be made up on the node by
   * `npm install --production --ignore-scripts 2>/dev/null || true`, which
   * could not work even once — the manifests use pnpm's `workspace:`
   * protocol and npm answers `EUNSUPPORTEDPROTOCOL` — and the `|| true` meant
   * nobody found out.
   *
   * It then used `pnpm deploy --prod --legacy`, whose whole purpose is to
   * write a tree that stands on its own. It does, for dependencies that come
   * from a registry or from this repository. It cannot for the ones declared
   * `link:/Users/…/omni/packages/titan` — a `link:` is an instruction to
   * symlink a directory, and pnpm carried it out faithfully: twenty-three
   * symlinks per artifact, each climbing ten `..` segments past `/` into a
   * home directory that exists on one machine. The guard here was
   * `existsSync(node_modules)`, and a directory full of dangling symlinks
   * exists.
   *
   * `--legacy` was itself the warning. Without it pnpm 10 refuses and asks
   * for `inject-workspace-packages`, which is the setting that makes a deploy
   * self-contained; the flag silenced the refusal and produced the tree the
   * refusal was about.
   *
   * So the artifact is built the way the daemon's own bundle is built, by the
   * same functions: every dependency that names a directory — `workspace:` or
   * `link:` — is packed with `pnpm pack` into `vendor/`, the manifest is
   * rewritten to install those tarballs, and `npm install` runs ON THE NODE.
   * That is also the only way the platform-specific packages come out right:
   * this machine has `@esbuild/darwin-arm64` and the node needs
   * `@esbuild/linux-x64`, and the only computer that knows which is which is
   * the one being installed on.
   */
  private async createTarball(appDir: string, outputPath: string, appName: string, session?: PackSession): Promise<string> {
    const fsp = await import('node:fs/promises');
    const {
      buildBundle,
      archiveBundle,
      bundleChecksum,
      isBuildRecord,
      withoutBuildVersion,
      findWorkspaceRoot,
      linkedWorkspaceRoots,
    } = await import('../services/bundle-builder.js');

    const manifest = this.manifestOf(appDir);
    const pkgName = manifest?.name ?? appName;
    const staging = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnitron-artifact-'));
    const bundleDir = path.join(staging, 'bundle');
    let uncertain = false;

    try {
      // The app's own repository, which is not necessarily omnitron's: this
      // builder runs inside the daemon and builds somebody else's project.
      const appWorkspace = findWorkspaceRoot(appDir);
      if (!appWorkspace) {
        throw new Error(`${appDir} is not inside a pnpm workspace — nothing declares what its packages are.`);
      }

      await buildBundle({
        workspaceRoot: appWorkspace,
        rootPackage: pkgName,
        outDir: bundleDir,
        // What an app ships. `webapp/dist` is the daemon's console and has no
        // meaning here; `config/` does, because an app reads it at startup.
        include: ['dist', 'config', 'README.md'],
        ...(manifest ? { additionalWorkspaceRoots: linkedWorkspaceRoots(manifest, appDir) } : {}),
        ...session,
        ...(this.logger ? { logger: { info: (m: string) => this.logger!.info(`${appName}: ${m}`) } } : {}),
      });

      assertNothingEscapes(bundleDir);
      // Before packing: what the node compares against is these files, not
      // the container they travel in — and not the note the bundle carries
      // about when it was made, which is new on every build by definition.
      const checksum = await bundleChecksum(bundleDir, { skip: isBuildRecord, rewrite: withoutBuildVersion });
      await archiveBundle(bundleDir, outputPath);
      return checksum;
    } catch (err) {
      if (uncertainBuildStep(err)) {
        uncertain = true;
        throw err;
      }
      // A failed pack must not replace a previously usable artifact.
      throw new ArtifactWithoutDependencies(appName, (err as Error).message, outputPath);
    } finally {
      if (!uncertain) await fsp.rm(staging, { recursive: true, force: true });
    }
  }

  /**
   * Where this master keeps what it knows about builds it has run.
   *
   * Under the temporary directory, because losing it costs one compile and
   * nothing else — and because the alternative is writing into a repository
   * that belongs to the project being deployed.
   */
  private buildCacheDir(): string {
    const dir = path.join(os.tmpdir(), 'omnitron-build-cache');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private async decideRebuild(appDir: string, session?: PackSession): Promise<BuildDecision> {
    const { buildInputsChecksum, bundleChecksum, linkedWorkspaceRoots } = await import(
      '../services/bundle-builder.js'
    );
    const manifest = this.manifestOf(appDir);

    const inputs = await buildInputsChecksum(appDir, {
      ...(manifest ? { additionalWorkspaceRoots: linkedWorkspaceRoots(manifest, appDir) } : {}),
      ...(session ? { memo: session.packCache } : {}),
    }).catch(() => null);

    const distDir = path.join(appDir, 'dist');
    const distChecksum = fs.existsSync(distDir) ? await bundleChecksum(distDir).catch(() => null) : null;

    return decideBuild({ recorded: this.readBuildRecord(appDir), inputs, distChecksum });
  }

  /** What the last build of this app recorded, or nothing anybody can use. */
  private readBuildRecord(appDir: string): BuildRecord | null {
    try {
      const raw = fs.readFileSync(buildRecordPath(this.buildCacheDir(), appDir), 'utf8');
      const parsed = JSON.parse(raw) as Partial<BuildRecord>;
      if (typeof parsed.inputs !== 'string' || typeof parsed.dist !== 'string') return null;
      return { inputs: parsed.inputs, dist: parsed.dist };
    } catch {
      // No record, or one nobody can read: the caller compiles either way.
      return null;
    }
  }

  private async recordBuild(appDir: string, session?: PackSession): Promise<void> {
    const { buildInputsChecksum, bundleChecksum, linkedWorkspaceRoots } = await import(
      '../services/bundle-builder.js'
    );
    const manifest = this.manifestOf(appDir);
    const distDir = path.join(appDir, 'dist');

    try {
      const inputs = await buildInputsChecksum(appDir, {
        ...(manifest ? { additionalWorkspaceRoots: linkedWorkspaceRoots(manifest, appDir) } : {}),
        ...(session ? { memo: session.packCache } : {}),
      });
      if (!inputs) return;
      const record: BuildRecord = { inputs, dist: await bundleChecksum(distDir) };
      fs.writeFileSync(buildRecordPath(this.buildCacheDir(), appDir), JSON.stringify(record) + '\n');
    } catch (err) {
      // A record that could not be written costs the next deployment one
      // compile. It must not cost it the artifact it was building.
      this.logger?.info(`${path.basename(appDir)}: could not record this build — ${(err as Error).message}`);
    }
  }

  /** The app's own manifest — its name, and the ranges that say what must travel. */
  private manifestOf(appDir: string): PackageManifest | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf-8')) as PackageManifest;
      return parsed.name ? parsed : null;
    } catch {
      return null;
    }
  }
}
