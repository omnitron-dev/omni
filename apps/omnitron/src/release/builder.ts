/**
 * The decisions of a release build that do not need a disk.
 *
 * `commands/release.ts` clones, installs, runs and packs; everything it then
 * has to CONCLUDE — what the release is called, what each gate said, what
 * the manifest records — is here, where it can be checked without a
 * forty-minute build.
 */

import type { GateOutcome, ReleaseArtifact, ReleaseManifest, ReleaseSource } from './manifest.js';

/** `sample-202609221432-81c8a074-c64963f6`: what, when (UTC), from which two commits. */
export function releaseId(project: string, at: Date, projectCommit: string, omniCommit: string): string {
  const stamp = at.toISOString().replace(/[-:T]/g, '').slice(0, 12);
  return `${project}-${stamp}-${projectCommit.slice(0, 8)}-${omniCommit.slice(0, 8)}`;
}

const OUTCOMES: Record<string, GateOutcome['status']> = {
  passed: 'passed',
  failed: 'failed',
  'timed-out': 'timed-out',
  killed: 'killed',
  'not-run': 'not-run',
};

/** The mark `gates.mjs` prints on each gate's own line as it lands. */
const MARKS: Record<string, GateOutcome['status']> = {
  PASS: 'passed',
  FAIL: 'failed',
  TIME: 'timed-out',
  KILL: 'killed',
  NRUN: 'not-run',
};

/**
 * What the gates said, from `gates.mjs --json`.
 *
 * The script prints one JSON object as its last line. No such line is not
 * "no gates failed" — it is one outcome, `not-run`, under the name `gates`,
 * with the reason; a release that then requires any gate is refused by its
 * absence. An outcome word this does not know is `not-run` too, named in the
 * detail: a status nobody recognises must not read as a pass.
 */
export function gateOutcomesFromGates(stdout: string, exitCode: number | null, termination?: 'timed-out' | 'killed'): GateOutcome[] {
  if (termination) return [{ name: 'gates', status: termination,
    detail: termination === 'timed-out' ? 'The release gate runner exceeded its deadline' : 'The release gate runner was cancelled or killed' }];
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.startsWith('{')) continue;
    let parsed: { gates?: unknown } | null;
    try {
      parsed = JSON.parse(line) as { gates?: unknown };
    } catch {
      continue;
    }
    if (!parsed || !Array.isArray(parsed.gates)) continue;
    const outcomes = (parsed.gates as Array<Record<string, unknown>>).map((g): GateOutcome => {
      const name = String(g['name'] ?? '(unnamed)');
      const word = String(g['outcome'] ?? '');
      const status = OUTCOMES[word];
      const detail = typeof g['detail'] === 'string' ? g['detail'] : undefined;
      const ms = typeof g['ms'] === 'number' ? g['ms'] : undefined;
      return {
        name,
        status: status ?? 'not-run',
        ...(status ? (detail ? { detail } : {}) : { detail: `unrecognised outcome '${word}'${detail ? ` — ${detail}` : ''}` }),
        ...(ms !== undefined ? { durationMs: ms } : {}),
      };
    });
    if (exitCode !== 0 && outcomes.every(gate => gate.status === 'passed')) {
      let name = 'gates';
      while (outcomes.some(gate => gate.name === name)) name += ':runner';
      outcomes.push({ name, status: exitCode === null ? 'killed' : 'failed', detail: `The release gate runner exited ${exitCode === null ? 'by signal' : 'with code ' + exitCode}` });
    }
    return outcomes;
  }
  // No result object: the script was stopped, or died, before its last line.
  // The verdicts that had landed are still in their own lines — `PASS  scans
  // 138s  69 of 69` — and a tally over nothing but the missing object said
  // «gates: 0 of 1 passed» of two builds stopped on 2026-09-25 after six and
  // seven gates had reported. They are kept; the missing result stays a
  // `not-run` of its own, so what landed never reads as the whole run.
  const landed: GateOutcome[] = [];
  for (const line of lines) {
    const m = /^(PASS|FAIL|TIME|KILL|NRUN)\s+(\S+)\s+(\d+)s(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    landed.push({ name: m[2]!, status: MARKS[m[1]!]!, durationMs: Number(m[3]) * 1000, ...(m[4] ? { detail: m[4] } : {}) });
  }
  return [
    ...landed,
    {
      name: 'gates',
      status: 'not-run',
      detail:
        `the gates script printed no result object (exit ${exitCode === null ? 'by signal' : exitCode})` +
        (landed.length > 0 ? `; ${landed.length} gate(s) had reported before it did` : ''),
    },
  ];
}

export interface ManifestInput {
  readonly id: string;
  readonly project: ReleaseSource;
  readonly omni: ReleaseSource;
  readonly artifacts: ReadonlyArray<{ app: string; version: string; tarballSha256?: string; size: number; checksum?: string;
    launch?: ReleaseArtifact['launch']; requestOnlyLaunch?: ReleaseArtifact['requestOnlyLaunch'];
    closureSha256?: string; esbuildRecoverySha256?: string; packageSource?: ReleaseArtifact['packageSource'] }>;
  readonly artifactFailures: ReadonlyArray<{ app: string; error: string }>;
  readonly importedArtifacts?: readonly ReleaseArtifact[];
  readonly imports?: ReleaseManifest['imports'];
  readonly gates: readonly GateOutcome[];
  readonly testPlan?: ReleaseManifest['testPlan'];
  readonly omnitron: string;
  readonly target?: ReleaseManifest['builtWith']['target'];
  readonly packages: ReadonlyArray<{ name: string; distBuiltAt: string }>;
  readonly machine?: ReleaseManifest['machine'];
  readonly builtAt: Date;
  readonly builtBy: string;
  readonly statics?: ReleaseManifest['statics'];
  readonly migrations?: ReleaseManifest['migrations'];
}

/**
 * The manifest, from what the build produced.
 *
 * An artifact without a tarball checksum is not dropped and not given a
 * made-up one: its sha256 is written empty, and `decideRelease` refuses it
 * by name — "carries no usable checksum" — which is the truth about it.
 */
export function assembleManifest(input: ManifestInput): ReleaseManifest {
  const artifacts: ReleaseArtifact[] = input.artifacts.map((a) => ({
    app: a.app,
    version: a.version,
    sha256: a.tarballSha256 ?? '',
    bytes: a.size,
    ...(a.launch ? { launch: a.launch } : {}),
    ...(a.requestOnlyLaunch !== undefined && { requestOnlyLaunch: a.requestOnlyLaunch }),
    ...(a.closureSha256 ? { closureSha256: a.closureSha256 } : {}),
    ...(a.esbuildRecoverySha256 !== undefined && { esbuildRecoverySha256: a.esbuildRecoverySha256 }),
    ...(a.packageSource ? { packageSource: a.packageSource } : {}),
    ...(a.checksum ? { inputs: a.checksum } : {}),
  }));
  return {
    id: input.id,
    project: input.project,
    omni: input.omni,
    artifacts: [...artifacts, ...(input.importedArtifacts ?? [])],
    ...(input.imports?.length ? { imports: input.imports } : {}),
    ...(input.artifactFailures.length > 0 ? { artifactFailures: input.artifactFailures } : {}),
    gates: input.gates,
    ...(input.testPlan && { testPlan: input.testPlan }),
    ...(input.machine ? { machine: input.machine } : {}),
    builtWith: { omnitron: input.omnitron, packages: input.packages, ...(input.target ? { target: input.target } : {}) },
    builtAt: input.builtAt.toISOString(),
    builtBy: input.builtBy,
    ...(input.statics ? { statics: input.statics } : {}),
    ...(input.migrations ? { migrations: input.migrations } : {}),
  };
}
