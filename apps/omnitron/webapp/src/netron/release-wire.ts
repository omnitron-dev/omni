/**
 * Release data as the console receives it — normalised at the one door.
 *
 * The console and the daemon it talks to are not the same build. A remote
 * master runs whatever version it was installed with, and even this master
 * spends the seconds of every restart answering from the previous dist. The
 * release contract grew all day (`gateList`, `keptSource`, `machine`,
 * `verified`, `attestations`, the preflight's `load`), and a console built
 * against the newest shape crashed the whole Releases page — «Cannot read
 * properties of undefined (reading 'map')» — the moment it met a daemon that
 * had not been restarted since the field was added. Measured on this master.
 *
 * So every release response passes through here and every field added after
 * the first shipped contract gets an explicit «not reported» value. The
 * pages read the normalised shape and cannot trip over an absent field; a
 * daemon too old to report something shows as «not reported», never as a
 * blank page.
 */

import type {
  BuildRecord,
  IOmnitronReleaseService,
  ReleaseDeploymentDto,
  ReleaseDetail,
  ReleasePreflightDto,
  ReleasePruneAnswer,
  ReleaseSummary,
  StoredAttestation,
} from '@omnitron-dev/omnitron/dto/services';

import { deploymentsAnswer, isReleaseId, readReleaseId, releaseInScope, validProducerGates, type DeploymentsAnswer } from '@omnitron-dev/omnitron/release-reading';

import { audit, releases } from './client';

const deploymentReads = new Map<number, Promise<DeploymentsAnswer>>();
export type TestPreviewRequest = Parameters<IOmnitronReleaseService['previewTests']>[0];

const commit = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const names = (value: unknown) => Array.isArray(value) && value.every(name => typeof name === 'string');

/** A summary with every later field present — `null` / empty meaning «this daemon did not report it». */
export type ReleaseSummaryView = ReleaseSummary;

export interface ReleaseDetailView extends ReleaseSummaryView {
  readonly manifest: ReleaseDetail['manifest'];
  readonly manifestSha256: string | null;
  readonly artifactSources: NonNullable<ReleaseDetail['artifactSources']> | null;
  readonly logs: ReleaseDetail['logs'];
  readonly root: string;
  readonly attestations: readonly StoredAttestation[];
}

/** The machine reading is optional: an older daemon does not take one. */
export interface ReleasePreflightView extends Omit<ReleasePreflightDto, 'load' | 'cpus'> {
  readonly load: readonly [number, number, number] | null;
  readonly cpus: number | null;
}

function summary(r: Partial<ReleaseSummary> & { id: string }): ReleaseSummaryView {
  const fromId = readReleaseId(r.id);
  return {
    id: r.id,
    project: r.project ?? fromId.project,
    complete: r.complete ?? false,
    ...(r.manifestError && { manifestError: r.manifestError }),
    builtAt: r.builtAt ?? null,
    builtBy: r.builtBy ?? null,
    builtWith: r.builtWith ?? null,
    projectCommit: r.projectCommit ?? fromId.projectCommit,
    omniCommit: r.omniCommit ?? fromId.omniCommit,
    projectRepo: r.projectRepo ?? null,
    omniRepo: r.omniRepo ?? null,
    onRemote: { project: r.onRemote?.project ?? null, omni: r.onRemote?.omni ?? null },
    gates: r.gates ?? { total: 0, passed: 0, failed: 0, notRun: 0 },
    ...(r.testPlan && { testPlan: r.testPlan }),
    gateList: r.gateList ?? [],
    artifacts: r.artifacts ?? { count: 0, bytes: 0, apps: [], failed: [] },
    statics: r.statics ?? null,
    bytes: r.bytes ?? 0,
    keptSource: r.keptSource ?? false,
    machine: r.machine ?? null,
    verified: r.verified ?? [],
  };
}

function build(b: BuildRecord): BuildRecord {
  return {
    ...b,
    history: b.history ?? [],
    gates: b.gates ?? [],
    request: b.request ?? { project: '(unknown)' },
  };
}

/** A partial answer is fine for a list, never for destructive review. */
function validPrune(answer: ReleasePruneAnswer, project: string | null, keep: number, plan?: ReleasePruneAnswer) {
  const scoped = (id: string) => releaseInScope(id, project ?? undefined);
  if (answer?.project !== project || answer.keep !== keep || answer.applied !== Boolean(plan) ||
      typeof answer.review !== 'string' || !/^[a-f0-9]{64}$/.test(answer.review) ||
      !(answer.unknown === null || (typeof answer.unknown === 'string' && answer.unknown.trim())) ||
      !Number.isSafeInteger(answer.kept) || answer.kept < 0 || !Array.isArray(answer.doomed) ||
      !Array.isArray(answer.removed) || !Array.isArray(answer.spared) || !Array.isArray(answer.protectedByDeployment)) return false;
  // In-progress builds can be spared independently of deployment history.
  const protectedIds = new Set<string>();
  for (const key of ['protectedByDeployment', 'spared'] as const) {
    const ids = new Set(answer[key]);
    if (ids.size !== answer[key].length || !answer[key].every(scoped) ||
        (plan && (plan[key].length !== ids.size || !plan[key].every(id => ids.has(id))))) return false;
    for (const id of ids) protectedIds.add(id);
  }
  const selected = new Set<string>();
  let totalBytes = 0;
  for (const item of answer.doomed) {
    if (!item || !scoped(item.id) || protectedIds.has(item.id) || selected.has(item.id) ||
        !Number.isSafeInteger(item.bytes) || item.bytes < 0 || typeof item.keptSource !== 'boolean') return false;
    selected.add(item.id);
    totalBytes += item.bytes;
  }
  if (answer.freedBytes !== totalBytes) return false;
  if (!plan) return answer.removed.length === 0;
  return answer.review === plan.review && answer.unknown === null && answer.kept === plan.kept &&
    answer.removed.length === plan.doomed.length && selected.size === plan.doomed.length &&
    plan.doomed.every(({ id, bytes, keptSource }, i) => {
      const item = answer.doomed[i];
      return item?.id === id && answer.removed[i] === id && item.bytes === bytes && item.keptSource === keptSource;
    });
}

/** The release service, with every answer normalised. */
export const releaseApi = {
  async prune(project: string | null, keep: number, plan?: ReleasePruneAnswer) {
    if (!Number.isSafeInteger(keep) || keep < 0 || (project !== null && !isReleaseId(project)) ||
        (plan && (!validPrune(plan, project, keep) || plan.unknown !== null || !plan.doomed.length)))
      throw Error('Preview releases again before removing them.');
    // A legacy controller ignores review. Sending apply:true would instead delete across projects.
    const answer = await releases.prune({ ...(project !== null && { project }), keep, ...(plan && { review: plan.review }) });
    if (!validPrune(answer, project, keep, plan))
      throw Error('The controller did not confirm the requested scope and release IDs. Check the controller version and preview again.');
    return answer;
  },

  async list(): Promise<{ releases: ReleaseSummaryView[]; root: string }> {
    const answer = await releases.list();
    return { root: answer?.root ?? '', releases: (answer?.releases ?? []).map(summary) };
  },

  async get(id: string): Promise<ReleaseDetailView> {
    const d = await releases.get({ id });
    return {
      ...summary(d),
      manifest: d.manifest ?? null,
      manifestSha256: d.manifestSha256 ?? null,
      artifactSources: d.artifactSources ?? null,
      logs: d.logs ?? [],
      root: d.root ?? '',
      attestations: d.attestations ?? [],
    };
  },

  async builds(scope?: { project: string; stack: string }): Promise<BuildRecord[]> {
    return ((await (scope ? releases.builds(scope) : releases.builds())) ?? []).map(build);
  },

  async previewTests(request: TestPreviewRequest) {
    const result = await releases.previewTests(request);
    const plan = result?.testPlan;
    if (!plan || plan.mode !== (request.tests ?? 'none') || !commit(result.projectCommit) ||
        (request.projectCommit !== undefined && request.projectCommit !== result.projectCommit) ||
        (plan.mode === 'affected' ? !commit(plan.base) : plan.base !== undefined) ||
        (request.testBase !== undefined && request.testBase !== plan.base) ||
        !names(plan.selected) || !names(plan.omitted) || (plan.changedPackages !== undefined && !names(plan.changedPackages)) ||
        typeof result.shallow !== 'boolean' || typeof result.workspace !== 'string' ||
        (result.requiredProducerGates !== undefined && (result.stackPolicy !== 'declared' || !validProducerGates(result.requiredProducerGates))) ||
        (request.forStack ? !['declared', 'deferred'].includes(result.stackPolicy) : result.stackPolicy !== 'unscoped'))
      throw Error('The controller returned an incomplete or mismatched test preview. Review the selection and try again.');
    return result;
  },

  async preflight(): Promise<ReleasePreflightView> {
    const p = await releases.preflight();
    return {
      ...(p.publish === 1 ? { publish: 1 as const } : {}),
      ...(p.testSelection === 1 ? { testSelection: 1 as const } : {}),
      ...(p.testPreview === 1 ? { testPreview: 1 as const } : {}),
      ...(p.store && { store: p.store }),
      ...(p.buildSlots && { buildSlots: p.buildSlots }),
      ...(p.frameworkSource === 1 ? { frameworkSource: 1 as const } : {}),
      root: p.root,
      canBuild: p.canBuild,
      missingTools: p.missingTools ?? [],
      path: p.path ?? [],
      load: Array.isArray(p.load) && p.load.length === 3 ? p.load : null,
      cpus: typeof p.cpus === 'number' && p.cpus > 0 ? p.cpus : null,
    };
  },

  /** Shared in-flight read of audit history; this does not identify running artifacts. */
  async deployments(limit = 200): Promise<DeploymentsAnswer> {
    const pending = deploymentReads.get(limit);
    if (pending) return pending;
    const read = Promise.all([audit.available().catch(() => null), releases.deployments({ limit })]).then(([trail, rows]) => {
      const deployments: ReleaseDeploymentDto[] = (rows ?? []).map((d) => ({ ...d, releaseUnnamed: d.releaseUnnamed ?? false }));
      return deploymentsAnswer(trail?.available === true, deployments);
    }).finally(() => { if (deploymentReads.get(limit) === read) deploymentReads.delete(limit); });
    deploymentReads.set(limit, read);
    return read;
  },
};
