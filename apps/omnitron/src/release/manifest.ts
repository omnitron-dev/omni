/**
 * What a release is, and what earns one the right to reach a stack.
 *
 * There is one test server and one production estate, and any number of
 * development machines. Today a deployment is whichever developer's disk
 * reached the node last: the artifacts are compiled from that machine's
 * working tree, by that machine's toolchain, and the only thing recorded
 * afterwards is the project's commit. Measured over one day, that produced
 * every failure this file exists to make impossible —
 *
 *   - two deployments ran concurrently and one emptied a package's `dist`
 *     while the other compiled against it;
 *   - an artifact's inputs included the deploying machine's own checkout of
 *     `@omnitron-dev/omnitron`, which the trail does not record at all, so
 *     «what is running there» cannot be answered from the row that says a
 *     deployment happened;
 *   - a project carries checks for a CI provider it does not use, so the
 *     expected typecheck, lint and tests never run on its release path.
 *
 * A release is the answer to all three: one object, built from a named
 * commit of BOTH repositories in a clean clone, carrying the artifacts by
 * checksum, the outcome of every gate that was asked to run, and what it was
 * built with. A stack accepts a release or refuses it; nothing else reaches
 * test or production.
 *
 * The rule this file is built around, and the reason it is a module of its
 * own with a suite of its own: **a gate that did not run is not a gate that
 * passed.** «No gate failed» is satisfied by a scanner that was deleted, a
 * suite whose runner exited before collecting, and a CI file for a forge the
 * repository does not live on. «Every required gate ran and passed» is
 * satisfied by none of those.
 */

import { importedReleaseRefusal } from './origin.js';

/** A local owner can launch this exact member without resolving anything in a developer checkout. */
export interface ReleaseLaunch {
  readonly mode: 'bootstrap' | 'script';
  readonly file: string;
  /** Binds the checked payload tree and execution target in .omnitron-closure.json to this manifest. */
  readonly closureSha256: string;
}

/** Git evidence for the package compiled into this artifact. Paths use Git's slash separator. */
export interface ReleasePackageSource {
  /** Physical package path within project.commit. A repository-root package uses a single dot. */
  readonly directory: string;
  /** Git blob id of its package.json. */
  readonly manifestBlob: string;
  /** Package-relative tracked migration source files and SHA-256 of their contents. */
  readonly migrations: Readonly<Record<string, string>>;
  /** Declared entry provenance. Registry/configuration modules may evolve when
   * migrations are added; these records are not an applied-migration ledger. */
  readonly migrationPrograms?: readonly ReleaseMigrationProgram[];
}

export interface ReleaseMigrationProgram {
  readonly mode: 'script' | 'config';
  /** Physical package-relative source entry at project.commit. */
  readonly source: string;
  readonly sourceBlob: string;
  readonly sourceSha256: string;
  /** Physical compiled entry inside this artifact's verified closure. */
  readonly release: string;
  readonly releaseSha256: string;
  /** Static ESM inputs, verified independently on each side. Null means this
   * packer could not close the graph. Older packers did not supply this field. */
  readonly graph?: {
    readonly source: import('./migration-graph.js').MigrationGraph;
    readonly release: import('./migration-graph.js').MigrationGraph;
  } | null;
}

/** A named application from an exact, independently admitted release. */
export interface ReleaseArtifactReference {
  readonly release: string;
  readonly manifestSha256: string;
  readonly app: string;
}

/** Exact manifest bytes retain their producer's digest across storage and publication. */
export interface ReleaseManifestImport {
  readonly sha256: string;
  readonly manifestJson: string;
}

/** One packed application, identified by content rather than by name. */
export interface ReleaseArtifact {
  readonly app: string;
  readonly version: string;
  /** sha256 of the tarball, as the receiving side will recompute it. */
  readonly sha256: string;
  /**
   * Size in bytes, carried BESIDE the checksum rather than instead of it.
   *
   * A zero-length file with the right sum is impossible; a truncated one
   * with the wrong sum is ordinary, and `sha mismatch` alone does not say
   * whether anything arrived. Both numbers travel so the refusal can name
   * both.
   */
  readonly bytes: number;
  /**
   * The hash of the build INPUTS, as a working-tree deployment records it on
   * the node — what `decideRedeploy` compares to tell an app that changed from
   * one that did not. Carried so a release deployed over the same code leaves
   * the app running, as a deployment of the tree would.
   */
  readonly inputs?: string;
  readonly launch?: ReleaseLaunch;
  /** Explicit alternate bootstrap in this same closure, with its own installed runtime origin. */
  readonly requestOnlyLaunch?: ReleaseLaunch;
  /** Payload proof independent of an executable entry. Older applications carry this in launch. */
  readonly closureSha256?: string;
  /** Digest of the issuer's esbuild replay receipt included in the payload closure. */
  readonly esbuildRecoverySha256?: string;
  /** Older releases did not attribute migration files to individual packages. */
  readonly packageSource?: ReleasePackageSource;
  /** Consumer alias; all other metadata and archive bytes remain those of this producer. */
  readonly origin?: ReleaseArtifactReference;
}

/**
 * What one gate answered.
 *
 * `not-run` exists so that absence is a value rather than a hole. A gate
 * missing from this list and a gate listed as `not-run` are the same
 * refusal, and both differ from `passed`.
 *
 * `timed-out` is a third thing and not a fourth spelling of `failed`. A
 * gate that answered «no» judged the code; a gate that did not answer in
 * time judged the machine it ran on. Measured 2026-09-22: one scanner that
 * walks 3502 files finishes in under a second alone and twice blew a
 * 180-second limit while other work ran beside it, and a full unit suite
 * failed one test at load average 41.7 and passed it alone. Recording both
 * as `failed` would attribute the machine's hour to the commit.
 */
export interface GateOutcome {
  readonly name: string;
  /** Deadline taken from the committed script policy, in milliseconds. */
  readonly timeoutMs?: number;
  /**
   * `killed` is the machine as well: a signal from outside — the OS
   * reclaiming memory — ended the gate before it answered. `gates.mjs`
   * reports it apart from its own timeout, and so does this.
   */
  readonly status: 'passed' | 'failed' | 'not-run' | 'timed-out' | 'killed';
  /** The gate's own words — an exit code and a line, not a paraphrase. */
  readonly detail?: string;
  /**
   * The last of what a probe printed, when the producer sends it: a finding
   * in its own words — which column, which value — that `detail`, one line,
   * cannot carry. Without it a probe that found something on a node reported
   * a verdict and kept the evidence on the node (2026-09-22:
   * `a-state-no-path-produced-live` on test, «something writes a word the
   * declared vocabulary lacks», and nowhere to read which). At most
   * `OUTPUT_TAIL_CHARS` from the end.
   */
  readonly output?: string;
  readonly durationMs?: number;
  /**
   * How many checks this gate is made of, when it is made of several.
   *
   * `run-checks` discovers its gates by reading a directory, so a new
   * scanner becomes a gate by existing — which is right, and means a
   * DISAPPEARED one is equally silent. A release whose `scans` ran 61
   * checks where the last ran 78 passed the same way and guarded less; the
   * number travels so that the difference is visible without re-running
   * anything.
   */
  readonly checks?: number;
}

/**
 * What the release was built WITH, as opposed to what it was built FROM.
 *
 * Measured 2026-09-22: of three fixes committed together, two reached the
 * stand and one did not, because the daemon started sixteen seconds before
 * the package holding the third was rebuilt. The commit was identical in
 * all three cases; the `dist` that was packed was not. A release that names
 * only its commits therefore names something that was true of two of them.
 */
export interface BuiltWith {
  /** Exact execution target of the frozen application archives. Absent in legacy manifests. */
  readonly target?: import('./target-runtime.js').TargetRuntime;
  /** The omnitron that packed this, by its own version string. */
  readonly omnitron: string;
  /** Each linked package, and when the `dist` that went in was produced. */
  readonly packages: ReadonlyArray<{ readonly name: string; readonly distBuiltAt: string }>;
}

/** A repository and the commit taken from it. */
export interface ReleaseSource {
  /** Project directory inside this Git commit when the checkout contains multiple projects. */
  readonly directory?: string;
  /** Workspace that supplied the lock and gates when the selected config lives deeper in Git. */
  readonly workspace?: string;
  readonly repo: string;
  readonly commit: string;
  /** Explicit source constraint, when configured; no provider or branch is implied by its absence. */
  readonly ref?: string;
  /** Registry archives whose verified manifests named this exact source commit. */
  readonly registry?: {
    readonly packages: ReadonlyArray<{ readonly name: string; readonly version: string; readonly integrity: string; readonly tarball?: string }>;
  };
  /** The project committed these archives; each was reproduced byte for byte from this upstream Git tree. */
  readonly reproduced?: {
    readonly tree: string;
    /** Serving manifest whose verified reproduction matched this exact Git inventory and execution target. */
    readonly verifiedManifestSha256?: string;
    readonly packages: ReadonlyArray<{ readonly name: string; readonly version: string; readonly file: string; readonly integrity: string }>;
  };
  /**
   * Publication observed when building: true only when an origin ref
   * advertises this commit or a provable descendant; false when unpublished,
   * null when the remote or its ancestry cannot be verified. Historical
   * manifests may have recorded cached tracking refs instead of an online
   * observation. This field never establishes a deployment location.
   */
  readonly onRemote?: boolean | null;
}

/** Selection is provenance. Only actual gate outcomes can satisfy release admission. */
export interface ReleaseTestPlan {
  readonly mode: 'all' | 'affected' | 'none';
  readonly base?: string;
  readonly changedPackages?: readonly string[];
  readonly selected: readonly string[];
  readonly omitted: readonly string[];
}

export interface ReleaseManifest {
  readonly id: string;
  /** The project's repository and the commit this was built from. */
  readonly project: ReleaseSource;
  /**
   * The framework used for this project's own artifacts. Imported artifacts
   * retain their producer's separate framework through their pinned origin.
   *
   * Project and framework repositories may use different Git hosts. Their
   * recorded identities and configured checks do not depend on a CI provider.
   */
  readonly omni: ReleaseSource;
  readonly artifacts: readonly ReleaseArtifact[];
  /** Self-contained source evidence; imported archives do not depend on the producer store remaining present. */
  readonly imports?: readonly ReleaseManifestImport[];
  /**
   * Applications whose artifact did not build, with the builder's words. A
   * release carrying them is still written — it is evidence — and a stack
   * that requires the app refuses it by the missing artifact.
   */
  readonly artifactFailures?: ReadonlyArray<{ readonly app: string; readonly error: string }>;
  /**
   * The static bundle a stack's gateway serves, built in the clone with that
   * stack's `staticEnv`. Per stack, because the build is: a frontend bundle
   * bakes its environment in. Absent when the release was not built for a
   * stack that serves one — and a stack that does refuses the release.
   */
  readonly statics?: {
    readonly stack: string;
    /** The stack's `staticDir`, relative to the project, as declared. */
    readonly dir: string;
    readonly files: number;
    readonly bytes: number;
  };
  /**
   * sha256 of every migration file the release carries, by repository path.
   * Admission compares them with the release running on the stack: a file
   * that ran there and changed since is refused — see `release/migrations.ts`.
   * Absent from a release built by an omnitron that did not record them;
   * admission then says it did not compare.
   */
  readonly migrations?: Readonly<Record<string, string>>;
  readonly gates: readonly GateOutcome[];
  readonly testPlan?: ReleaseTestPlan;
  /**
   * What the machine was doing while the gates ran.
   *
   * Measured 2026-09-22: three builds of the same commit, on one laptop,
   * gave 21/21, 16/21 and 16/21 — with a DIFFERENT five red each time, and
   * in every red gate either zero failing tests or a `connect ETIMEDOUT` to
   * a container that was up. The fifteen-minute load average was 38, then
   * 56; the CPU belonged to another project's arenas, not to anything here.
   *
   * A verdict that changes run to run is not a fact about the code, and the
   * manifest is where that has to be visible — otherwise the next reader
   * spends an hour in a diff looking for a regression that was a loaded
   * machine. Two readings, because one at the end cannot show a spike that
   * has passed.
   */
  readonly machine?: {
    readonly cpus: number;
    readonly loadAtGateStart: readonly [number, number, number];
    readonly loadAtGateEnd: readonly [number, number, number];
  };
  readonly builtWith: BuiltWith;
  readonly builtAt: string;
  readonly builtBy: string;
}

/**
 * What one stack verified about one release, after it was deployed there.
 *
 * Some gates cannot run in a clean clone: the live probes exercise a
 * DEPLOYED system — revocation, token binding, paywall, dead-drop location
 * — and there is nowhere to run them before a stack is carrying the
 * release. So they are attached to the pair, not to the build.
 */
export interface StackAttestation {
  readonly stack: string;
  readonly release: string;
  readonly gates: readonly GateOutcome[];
}

/** What a stack demands of a release before it will take it. */
export interface StackReleasePolicy {
  /** Gates that must have RUN and PASSED at build time. Absence is refusal. */
  readonly requiredGates: readonly string[];
  /** Require imported artifacts and these checks on the original producer of each payload. */
  readonly requiredProducerGates?: readonly string[];
  /** Applications the stack expects to receive. */
  readonly requiredApps: readonly string[];
  /**
   * Gates that another stack must have run against this release, and passed.
   *
   * Production does not take what compiled; it takes what a running system
   * was measured to do. «Deployed to test» and «verified on test» are
   * different claims, and only the second is evidence — the same distinction
   * that separated «Left running» in a log from six changed pids on a node.
   */
  readonly verifiedOn?: { readonly stack: string; readonly gates: readonly string[] };
}

export type ReleaseDecision =
  | { readonly action: 'promote'; readonly because: string }
  | { readonly action: 'refuse'; readonly because: string };

const SHA256 = /^[0-9a-f]{64}$/;

/** How each non-pass reads in a refusal: which one it was is the finding. */
const OUTCOME_WORDS: Record<GateOutcome['status'], string> = {
  passed: 'passed',
  failed: 'failed',
  'not-run': 'did not run',
  'timed-out': 'did not answer in time',
  killed: 'was killed before it answered',
};

/**
 * May this release reach this stack?
 *
 * Every answer is a refusal until the last one, and each refusal names the
 * single fact that produced it — the gate, the application, the field —
 * because «policy not satisfied» sends the reader to re-derive what this
 * already knows.
 */
export function decideRelease(
  manifest: ReleaseManifest,
  policy: StackReleasePolicy,
  /** What other stacks have verified about this release. */
  attestations: readonly StackAttestation[] = [],
): ReleaseDecision {
  if (!manifest.project?.commit) {
    return { action: 'refuse', because: 'the release does not name the project commit it was built from' };
  }
  if (!manifest.omni?.commit) {
    // Not pedantry: omni's packages are inside every artifact, so a release
    // without this commit cannot be rebuilt and cannot be compared.
    return { action: 'refuse', because: 'the release does not name the omni commit its packages came from' };
  }

  try {
    const refusal = importedReleaseRefusal(manifest, policy.requiredApps, false, policy.requiredProducerGates);
    if (refusal) return { action: 'refuse', because: refusal };
  } catch (error) {
    return { action: 'refuse', because: 'invalid imported release: ' + (error instanceof Error ? error.message : String(error)) };
  }

  const names = new Set<string>();
  if (!Array.isArray(manifest.gates) || manifest.gates.some(gate => {
    if (!gate || typeof gate.name !== 'string' || !gate.name || names.has(gate.name) || !Object.hasOwn(OUTCOME_WORDS, gate.status)) return true;
    names.add(gate.name);
    return false;
  })) return { action: 'refuse', because: 'the release carries invalid or duplicate gate outcomes' };
  const byName = new Map(manifest.gates.map((g) => [g.name, g]));
  for (const required of policy.requiredGates) {
    const gate = byName.get(required);
    if (!gate) {
      return { action: 'refuse', because: `the gate '${required}' is not in this release — it did not run` };
    }
    if (gate.status === 'not-run') {
      return {
        action: 'refuse',
        because: `the gate '${required}' did not run${gate.detail ? `: ${gate.detail}` : ''}`,
      };
    }
    if (gate.status === 'killed') {
      return {
        action: 'refuse',
        because: `the gate '${required}' was killed before it answered${gate.detail ? `: ${gate.detail}` : ''}`,
      };
    }
    if (gate.status === 'timed-out') {
      // Refused, like every other non-pass — but named apart, because the
      // answer to this one is «run it on a quiet machine», not «fix the
      // code», and a trail that says `failed` sends the reader to the diff.
      return {
        action: 'refuse',
        because: `the gate '${required}' did not answer in time${gate.detail ? `: ${gate.detail}` : ''}`,
      };
    }
    if (gate.status === 'failed') {
      return {
        action: 'refuse',
        because: `the gate '${required}' failed${gate.detail ? `: ${gate.detail}` : ''}`,
      };
    }
  }

  const artifacts = new Map(manifest.artifacts.map((a) => [a.app, a]));
  for (const app of policy.requiredApps) {
    const artifact = artifacts.get(app);
    if (!artifact) {
      return { action: 'refuse', because: `the release carries no artifact for '${app}'` };
    }
    if (!SHA256.test(artifact.sha256)) {
      return { action: 'refuse', because: `the artifact for '${app}' carries no usable checksum` };
    }
    if (!(artifact.bytes > 0)) {
      return { action: 'refuse', because: `the artifact for '${app}' is recorded as ${artifact.bytes} bytes` };
    }
  }

  if (policy.verifiedOn) {
    const { stack, gates } = policy.verifiedOn;
    const attestation = attestations.find((a) => a.stack === stack && a.release === manifest.id);
    if (!attestation) {
      return {
        action: 'refuse',
        because: `nothing has been verified about this release on '${stack}' — production takes what a running system was measured to do`,
      };
    }
    const byStack = new Map(attestation.gates.map((g) => [g.name, g]));
    for (const required of gates) {
      const gate = byStack.get(required);
      if (!gate) {
        return { action: 'refuse', because: `'${required}' has not been run against this release on '${stack}'` };
      }
      if (gate.status !== 'passed') {
        return {
          action: 'refuse',
          because: `'${required}' ${OUTCOME_WORDS[gate.status]} against this release on '${stack}'` +
            (gate.detail ? `: ${gate.detail}` : ''),
        };
      }
    }
  }

  return {
    action: 'promote',
    because:
      `${policy.requiredGates.length} gate(s) ran and passed, ` +
      `${policy.requiredApps.length} artifact(s) present` +
      (policy.verifiedOn
        ? `, ${policy.verifiedOn.gates.length} verified on '${policy.verifiedOn.stack}'`
        : ''),
  };
}

/**
 * What a stack declares about the releases it takes — `release` in its
 * config.
 *
 * `required`: the stack takes releases only, and a `stack start` without one
 * is refused. Every gate the release RECORDED must have passed; the gates
 * listed here must additionally be among them — a floor, so a gate that
 * disappears from the build is noticed rather than silently not run. The
 * number of gates is not fixed (they are derived from the manifests), which
 * is why the rule is "all that ran, and at least these", not a list.
 */
export interface StackReleaseRequirements {
  readonly mode: 'required' | 'optional';
  readonly requiredGates?: readonly string[];
  /** For import-only stacks. Includes payloads mounted through artifactVolumes. */
  readonly requiredProducerGates?: readonly string[];
  /** Refuse a release whose commits no remote branch contains. */
  readonly requireOnRemote?: boolean;
  readonly verifiedOn?: { readonly stack: string; readonly gates: readonly string[] };
  /**
   * How a release's probes may run on this stack's node.
   *
   * `provision`: the run creates the accounts its probes sign in with —
   * an admin among them, raised through the stack's own Postgres — and
   * removes them at the end (`attest.mjs --provision`). A stand seeded with
   * nobody's accounts, like test, measures nothing that needs a signed-in
   * person without it: on 2026-09-22 ten probes there failed on the dev
   * passwords and three more could not start. Declared per stack and off
   * unless declared, because a temporary superadmin is not something a
   * production stack should get from a flag nobody chose.
   */
  readonly attest?: { readonly provision?: boolean };
}

/**
 * May this release reach this stack, under what the stack declares?
 *
 * Absent requirements are the weakest honest reading, not a pass-through:
 * every gate the release recorded must still have passed, and every app the
 * stack runs must be in it. A stack that wants less must say so in its
 * config, where a reader can see it.
 */
export function decideStackRelease(
  manifest: ReleaseManifest,
  requirements: StackReleaseRequirements | undefined,
  stackApps: readonly string[],
  attestations: readonly StackAttestation[] = [],
): ReleaseDecision {
  try {
    const refusal = requirements?.requireOnRemote ? importedReleaseRefusal(manifest, stackApps, true) : null;
    if (refusal) return { action: 'refuse', because: refusal };
  } catch (error) {
    return { action: 'refuse', because: 'invalid imported release: ' + (error instanceof Error ? error.message : String(error)) };
  }
  if (requirements?.requireOnRemote) {
    const local = [
      manifest.project.onRemote !== true ? `the project commit ${manifest.project.commit.slice(0, 8)}` : null,
      manifest.omni.onRemote !== true ? `the omni commit ${manifest.omni.commit.slice(0, 8)}` : null,
    ].filter(Boolean);
    if (local.length > 0) {
      return {
        action: 'refuse',
        because: `Source publication is not confirmed in this release for ${local.join(' and ')} — publish the commits and rebuild with a reachable origin`,
      };
    }
  }
  if (!Array.isArray(manifest.gates)) return { action: 'refuse', because: 'the release carries invalid gate outcomes' };
  const recorded = manifest.gates.map((g) => g?.name);
  if (recorded.length === 0) {
    return { action: 'refuse', because: 'the release recorded no gates at all' };
  }
  const requiredGates = [...new Set([...recorded, ...(requirements?.requiredGates ?? [])])];
  return decideRelease(
    manifest,
    {
      requiredGates,
      requiredApps: stackApps,
      ...(requirements?.requiredProducerGates !== undefined && { requiredProducerGates: requirements.requiredProducerGates }),
      ...(requirements?.verifiedOn ? { verifiedOn: requirements.verifiedOn } : {}),
    },
    attestations,
  );
}
