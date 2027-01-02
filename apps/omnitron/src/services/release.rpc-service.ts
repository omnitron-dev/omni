/**
 * Release RPC Service — what the console can ask about releases.
 *
 * Master-only, like the builds themselves: a release is built from two
 * checkouts, and only the master has both. A slave exposes nothing here
 * rather than exposing methods that would refuse.
 *
 * The split of roles follows what each call DOES. Reading what was built is
 * a viewer's business; starting or stopping a fifteen-minute build that will
 * be deployed is an operator's; deleting one is an administrator's, because
 * it is the only call that destroys evidence.
 */

import { createHash } from 'node:crypto';
import { Service, Public } from '@omnitron-dev/titan/decorators';
import { Errors } from '@omnitron-dev/titan/errors';

import { buildEnv, checkedEnv, missingTools } from '../release/build-run.js';
import { selectedTestBase, validateTestSelection } from '../release/test-selection.js';
import { previewReleaseTests } from '../release/test-preview.js';
import type { ReleaseDetail, ReleaseSummary } from '../release/store.js';
import { retainConfirmedRelease, type ConfirmedRelease } from '../release/confirmed-retention.js';
import { isReleaseId, releaseInScope } from '../shared/release-reading.js';
import { ADMIN_ROLES, OPERATOR_ROLES, VIEWER_ROLES } from '../shared/roles.js';
import { parseFrameworkSource } from '../shared/framework-source.js';
import { daemonPrincipal } from './daemon-principal.js';
import type { AuthService } from './auth.service.js';
import type { AuditService } from './audit.service.js';
import type { BuildRecord, ReleaseService } from './release.service.js';
import type { IOmnitronReleaseService, ReleaseDeploymentDto, ReleasePreflightDto, ReleasePruneAnswer } from '../shared/dto/services.js';

/** The most builds or rows one call may ask for. */
const MAX_DEPLOYMENTS = 200;
type PreviewRequest = Parameters<IOmnitronReleaseService['previewTests']>[0];

@Service({ name: 'OmnitronRelease' })
export class ReleaseRpcService implements IOmnitronReleaseService {
  constructor(
    private readonly releases: ReleaseService,
    private readonly audit?: AuditService | undefined,
    /** The transport to a stack's node, for attestations run there. */
    private readonly projects?: import('./project.service.js').ProjectService | undefined,
    private readonly auth?: Pick<AuthService, 'validateSession'> | undefined,
    private readonly storeStatus?: () => NonNullable<ReleasePreflightDto['store']>,
  ) {
    projects?.on?.('release:confirmed', (event: ConfirmedRelease) => {
      void this.afterConfirmation(event).catch(async () => {
        await audit?.record({ action: 'release.retention.deferred', resourceType: 'release', resourceId: event.release,
          details: { review: event.review } });
      }).catch(() => {});
    });
  }

  private async afterConfirmation(event: ConfirmedRelease): Promise<void> {
    const { projects, audit, releases } = this;
    // Only the daemon-private default store participates in this owner's
    // writer fence. An override can be shared by independent controllers.
    const privateStore = () => process.env['OMNITRON_RELEASES_DIR'] === undefined;
    if (!projects || !audit?.available || releases.activeBuildCount || !privateStore()) return;
    const root = releases.root();
    let history: ReleaseDeploymentDto[] | null = null;
    let publication: string | undefined;
    const idle = () => privateStore() && audit.available && root === releases.root() && !releases.activeBuildCount &&
      !releases.builds().some(build => build.state === 'running' || build.state === 'queued');
    const protectedIds = async () => {
      history = await this.deployments();
      if (history.some(row => row.release ? !isReleaseId(row.release) : row.source === 'release'))
        throw Error('Unknown release in deployment history');
      const known = this.deploymentProtection(undefined, history, true);
      if (known.unknown || !idle()) throw Error('Incomplete release retention evidence');
      return known.protect;
    };
    // An audit row can schedule a check, never supply a Files grant.
    const binding = (id: string, digest: string, upload: string) => createHash('sha256')
      .update(JSON.stringify(['archive-retirement-v1', event.project, event.stack, id, digest, upload])).digest('hex');
    const recordResult = (id: string, digest: string, upload: string, confirmed: boolean) =>
      audit.record({ action: confirmed ? 'release.retention.recipient-archived' : 'release.retention.recipient-deferred',
        resourceType: 'release', resourceId: id, details: { manifestSha256: digest, review: event.review,
          successor: event.release, publicationSha256: binding(id, digest, upload) } }, true);
    await retainConfirmedRelease(event, root, {
      protectedIds,
      withOwnership: (candidate, action, phase) => {
        if (!idle()) return undefined;
        return projects.withUnreferencedRelease(event, candidate, upload => {
          // Re-read all in-memory registrations after the last await too.
          const current = this.deploymentProtection(undefined, history, true);
          if (!idle() || current.unknown || current.protect.includes(candidate.id)) return undefined;
          if (phase === 'retire') publication = upload;
          return action();
        });
      },
      record: async ({ id, digest }, historyDirectory) => {
        await audit.record({ action: 'release.retention.archived', resourceType: 'release', resourceId: id,
          details: { manifestSha256: digest, history: historyDirectory, review: event.review, successor: event.release,
            ...(publication && { project: event.project, stack: event.stack, publicationSha256: binding(id, digest, publication) }) } }, true);
        if (!publication) return;
        const confirmed = idle() && await projects.notifyArchiveRetirement(event, { id, digest }, publication).catch(() => false);
        await recordResult(id, digest, publication, confirmed);
      },
      revisit: async (detached, eligible) => {
        const ids = detached.map(item => item.id);
        const receipts = async (suffix: string) => new Map((await audit.latestPerResource('release.retention.' + suffix, ids))
          .filter(row => row.resourceType === 'release').map(row => [row.resourceId, row]));
        const archived = await receipts('archived'), done = await receipts('recipient-archived');
        const deferred = await receipts('recipient-deferred');
        // Give older deferrals priority. A different confirmed launch is
        // required and repeat work is bounded independently of store size.
        const last = (id: string) => deferred.get(id)?.createdAt ?? '';
        let remaining = 4;
        for (const item of detached.sort((a, b) => last(a.id).localeCompare(last(b.id)))) {
          if (!idle() || !remaining) break;
          const { id, digest } = item;
          const original = archived.get(id)?.details, recent = deferred.get(id)?.details;
          if (!original?.['publicationSha256'] || original['manifestSha256'] !== digest ||
              original['project'] !== event.project || original['stack'] !== event.stack ||
              typeof original['review'] !== 'string' || !/^[0-9a-f]{64}$/.test(original['review']) ||
              typeof original['successor'] !== 'string' || !isReleaseId(original['successor']) ||
              original['review'] === event.review || original['successor'] === event.release ||
              recent?.['review'] === event.review || recent?.['successor'] === event.release ||
              done.get(id)?.details?.['publicationSha256'] === original['publicationSha256']) continue;
          const upload = projects.withUnreferencedRelease(event, item, grant => grant);
          if (!upload || binding(id, digest, upload) !== original['publicationSha256']) continue;
          await protectedIds();
          const guard = () => {
            const current = this.deploymentProtection(undefined, history, true);
            return idle() && !current.unknown && eligible(item, current.protect);
          };
          remaining--;
          const previous = { review: original['review'], successor: original['successor'] };
          const confirmed = await projects.notifyArchiveRetirement(event, item, upload, guard, previous).catch(() => false);
          await recordResult(id, digest, upload, confirmed);
        }
      },
    });
  }

  /**
   * Whether this master can build at all, before anyone presses Build.
   *
   * A daemon started by launchd has the system PATH, and `pnpm` is not on
   * it. Answering that here turns a fifteen-minute failure into a disabled
   * button with a reason on it.
   */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async preflight(): Promise<ReleasePreflightDto> {
    // The PATH a build would actually run with, not the daemon's own: the
    // two differ, and answering from the daemon's would disable the button
    // over a tool the build would have found.
    const env = buildEnv(process.env);
    const missing = missingTools(env);
    const os = await import('node:os');
    const store = this.storeStatus?.();
    return {
      root: this.releases.root(),
      frameworkSource: 1,
      testSelection: 1,
      testPreview: 1,
      buildSlots: this.releases.buildSlots,
      ...(store && { store }),
      ...(this.releases.canPublish && (!store || store.state === 'configured') && { publish: 1 as const }),
      canBuild: missing.length === 0,
      missingTools: missing,
      path: (env['PATH'] ?? '').split(':').filter(Boolean),
      // Read BEFORE anyone presses Build. Tonight three builds of one commit
      // went red three different ways on a machine at load 38-56 on 16 cores,
      // and each cost a quarter of an hour to find out. The console shows
      // this beside the button; it refuses nothing — the operator may know
      // the load is about to drop.
      load: os.loadavg() as [number, number, number],
      cpus: os.cpus().length,
    };
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async list(): Promise<{ releases: ReleaseSummary[]; root: string }> {
    return { releases: this.releases.list(), root: this.releases.root() };
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async get(data: { id: string }): Promise<ReleaseDetail> {
    return this.releases.get(data.id);
  }

  /**
   * The tail of one of a build's logs.
   *
   * Operator, not viewer: these are the raw outputs of installs and gates,
   * and a project's test output is not something a read-only console account
   * is given by default.
   */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async getLog(data: { id: string; name: string; lines?: number }): Promise<{ name: string; bytes: number; tail: string }> {
    return this.releases.log(data.id, data.name, data.lines);
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async builds(scope?: { project: string; stack: string }): Promise<BuildRecord[]> {
    if (scope === undefined) return this.releases.builds();
    if (!scope?.project || !scope.stack || !this.projects) throw Error('Select a registered project and stack for build history');
    const target = await this.projects.resolveProjectStack(scope, { readOnly: true });
    return this.releases.builds().filter(record => record.request.project === target.project && record.request.forStack === target.stack);
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async getBuild(data: { buildId: string }): Promise<BuildRecord | null> {
    return this.releases.build(data.buildId);
  }

  private async resolveBuild<T extends PreviewRequest>(data: T) {
    let baseRelease: import('../shared/dto/project.js').SelectedRelease | undefined;
    if (!data?.project || typeof data.project !== 'string') throw new Error('A build needs a project name');
    if (data.forStack !== undefined && (typeof data.forStack !== 'string' || !data.forStack.trim()))
      throw Error('Expected a stack name');
    validateTestSelection(data);
    if (data.forStack && this.projects) {
      const target = await this.projects.resolveProjectStack({ project: data.project, stack: data.forStack }, { readOnly: true });
      data = { ...data, project: target.project, forStack: target.stack };
      if (data.tests === 'affected' && data.testBase === undefined) {
        const projects = this.projects;
        const stack = projects.getStack(target.project, target.stack);
        const selected = stack.selectedRelease;
        const root = this.projects.projectConfigurations(target.project)?.find(entry => entry.name === target.project)?.path;
        data = { ...data, testBase: await selectedTestBase(selected, id => {
          const local = this.releases.testBaseline(id);
          if (selected && stack.type === 'remote' && (!local.manifest || local.manifestSha256 !== selected.manifestSha256))
            return projects.remoteTestBaseline(target.project, target.stack, selected);
          return local;
        }, root) };
        if (selected) baseRelease = { id: selected.id, manifestSha256: selected.manifestSha256 };
      }
    }
    return { data, baseRelease };
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async previewTests(input: PreviewRequest) {
    if (!input || Object.keys(input).some(key => !['project', 'forStack', 'projectCommit', 'tests', 'testBase'].includes(key)))
      throw Error('A test preview accepts only project, stack, project revision and test selection');
    const { data, baseRelease } = await this.resolveBuild(input);
    const registration = this.projects?.projectConfigurations(data.project)?.find(entry => entry.name === data.project);
    if (!registration) throw Error('No registered checkout for the test preview');
    const preview = await previewReleaseTests(registration.path, data);
    return baseRelease ? { ...preview, baseRelease } : preview;
  }

  /**
   * Start a build. Returns as soon as it has started, with the id to watch.
   *
   * `env` carries what the gates need and the daemon does not have — sample's
   * want `TEST_DATABASE__PORT`. The names are checked and the values never
   * recorded: the audit row keeps the keys, which is what an operator needs
   * to see when a gate fails for want of one.
   */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async build(data: Parameters<IOmnitronReleaseService['build']>[0]): Promise<BuildRecord> {
    data = (await this.resolveBuild(data)).data;
    const { currentActor } = await import('./audit.service.js');
    // An operator may build registered project code. Source and environment
    // overrides can admit arbitrary code as the daemon's OS user.
    // Normalize before audit, then revalidate the administrator before any build
    // record or asynchronous execution exists. Transport role caches are not authority.
    const frameworkSource = data.frameworkSource === undefined ? undefined : parseFrameworkSource(data.frameworkSource);
    const env = data.env === undefined ? undefined : Object.freeze(checkedEnv(data.env));
    const envKeys = Object.keys(env ?? {}).sort();
    data = { ...data, ...(frameworkSource && { frameworkSource }), ...(env && { env }) };
    if (frameworkSource || envKeys.length) {
      if (!this.auth) throw Errors.forbidden('Build overrides require authenticated administrator access');
      await daemonPrincipal(this.auth, 'admin');
      if (!this.audit) throw new Error('Audit storage is unavailable; build override refused');
      await this.audit.record({
        action: 'release.build.requested',
        resourceType: 'release',
        details: { project: data.project, ...(frameworkSource && { frameworkSource }), ...(envKeys.length && { envKeys: envKeys.join(',') }) },
      }, true);
      // The required audit write can await storage; revocation while it is in
      // flight must not turn an admitted intent into executable authority.
      await daemonPrincipal(this.auth, 'admin');
    }
    if (data.publish && this.storeStatus && this.storeStatus().state !== 'configured')
      throw new Error('Publishing requires a valid releaseStore in the controller configuration');
    const actor = currentActor();
    this.projects?.projectConfigurations(data.project);
    const auth = this.auth;
    const role = frameworkSource || envKeys.length ? 'admin' : 'operator';
    if (data.publish && !auth) throw Errors.forbidden('Artifact publication requires authenticated operator access');
    if (data.publish && auth) await daemonPrincipal(auth, role);
    const record = this.releases.start(data, actor.actorId, auth ? () => daemonPrincipal(auth, role) : undefined);
    await this.audit?.record({
      action: 'release.build',
      resourceType: 'release',
      resourceId: record.buildId,
      details: {
        project: data.project,
        ...(data.projectCommit ? { projectCommit: data.projectCommit } : {}),
        ...(data.omniCommit ? { omniCommit: data.omniCommit } : {}),
        ...(record.request.frameworkSource ? { frameworkSource: record.request.frameworkSource } : {}),
        ...(data.forStack ? { forStack: data.forStack } : {}),
        ...(record.request.tests && { tests: record.request.tests }),
        ...(data.testBase && { testBase: data.testBase }),
        ...(data.skipGates ? { skipGates: true } : {}),
        ...(data.publish && { publish: true }),
        envKeys: Object.keys(data.env ?? {}).sort().join(',') || '(none)',
      },
    });
    return record;
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async stopBuild(data: { buildId: string }): Promise<BuildRecord> {
    const record = this.releases.stop(data.buildId);
    await this.audit?.record({
      action: 'release.stop',
      resourceType: 'release',
      resourceId: data.buildId,
      details: { project: record.request.project, release: record.releaseId ?? '(not yet named)', percent: record.percent },
    });
    return record;
  }

  /**
   * Old clients can preview but cannot delete. A new client submits only the
   * reviewed digest, so even a controller downgrade can only return a preview.
   */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async prune(data: Parameters<IOmnitronReleaseService['prune']>[0]): Promise<ReleasePruneAnswer> {
    if (data && 'apply' in data && (data.apply !== false || data.review !== undefined))
      throw Error('Release pruning requires a reviewed plan. Refresh the preview in an updated Console.');
    const { project, keep = 5, review, protect = [], allowUnprotected = false } = data ?? {};
    if (project !== undefined && !isReleaseId(project)) throw Error('Invalid release project');
    if (!Number.isSafeInteger(keep) || keep < 0) throw Error('Invalid release retention count');
    const applied = review !== undefined;
    if (applied && (typeof review !== 'string' || !/^[0-9a-f]{64}$/.test(review))) throw Error('Invalid release prune review');
    if (!Array.isArray(protect) || protect.some(id => !releaseInScope(id, project)) ||
        typeof allowUnprotected !== 'boolean') throw Error('Invalid release protection');
    const history = this.audit?.available ? await this.deployments() : null;
    // No await between reading current placement and the synchronous store decision.
    const known = this.deploymentProtection(project, history);
    if (applied && known.unknown && !allowUnprotected) {
      throw Error(`Refusing to remove releases: ${known.unknown}. Pass allowUnprotected to remove them without knowing which a stack runs.`);
    }
    const result = this.releases.prune({
      keep, ...(project !== undefined && { project }), ...(review !== undefined && { review }),
      protect: [...new Set([...known.protect, ...protect])],
      protectionEvidence: [JSON.stringify([known.unknown, allowUnprotected]), ...known.evidence],
    });
    if (applied && result.removed.length > 0) {
      await this.audit?.record({
        action: 'release.prune',
        resourceType: 'release',
        resourceId: project ?? null,
        details: { review, removed: result.removed.join(','), kept: result.kept, megabytes: Math.round(result.freedBytes / 1024 / 1024) },
      });
    }
    return { ...result, project: project ?? null, keep, applied, protectedByDeployment: known.protect, unknown: known.unknown };
  }

  private deploymentProtection(project: string | undefined, history: ReleaseDeploymentDto[] | null, automatic = false) {
    const protect = new Set<string>();
    const evidence: string[] = [];
    const retain = (id: string | undefined, ...binding: (string | undefined)[]) => {
      if (!id || !releaseInScope(id, project)) return;
      protect.add(id);
      // Swapping the selection and its fallback must invalidate the old plan
      // even though the same two IDs are still protected.
      evidence.push(JSON.stringify([id, ...binding]));
    };
    const unnamed: string[] = [];
    for (const d of history ?? []) {
      if (d.release) retain(d.release, 'history', d.project, d.stack);
      else if (d.releaseUnnamed) unnamed.push(`${d.project}/${d.stack}`);
    }
    if (!this.projects) throw Error('Cannot verify release selections without the project inventory');
    // A public registration may refer to releases built by another project.
    // Filter the native release ID, never the public registration name.
    for (const { name } of this.projects.listProjectRegistrations()) {
      if (!this.projects.getLoadedConfig(name)) throw Error('Cannot verify release selections for ' + name);
      for (const stack of this.projects.listStacks(name)) {
        const scope = [name, stack.name];
        if (automatic && (stack.status !== 'running' && stack.status !== 'stopped' ||
            stack.stopOperation && !stack.stopOperation.supersededAt &&
              (stack.stopOperation.phase !== 'stopped' || !stack.stopOperation.completedAt) ||
            stack.deploymentOperation && (stack.deploymentOperation.phase !== 'confirmed' ||
              !stack.deploymentOperation.rollbackRelease || stack.deploymentOperation.error || stack.deploymentOperation.startRefusal) ||
            stack.type !== 'local' && stack.selectedRelease && (stack.selectedRelease.id !== stack.launchConfirmation?.id ||
              stack.selectedRelease.manifestSha256 !== stack.launchConfirmation.manifestSha256)))
          throw Error('A stack has unfinished release ownership');
        retain(stack.selectedRelease?.id, 'selection', ...scope, stack.selectedRelease?.manifestSha256);
        retain(stack.launchConfirmation?.id, 'launch', ...scope, stack.launchConfirmation?.manifestSha256);
        const op = stack.deploymentOperation;
        if (op) {
          retain(op.release, 'target', ...scope, op.review);
          retain(op.rollbackRelease, 'rollback', ...scope, op.review);
        }
        if (automatic && stack.placements?.some(node => !node.appsObserved || node.errors.length))
          throw Error('Incomplete deployment placement evidence');
        const applications = automatic ? [...stack.apps, ...(stack.placements ?? []).flatMap(node =>
          node.apps.map(app => ({ name: app.name, release: app.process?.release })))] : stack.apps;
        for (const { name: app, release } of applications) {
          if (automatic && release && release.state !== 'confirmed') throw Error('Unconfirmed application release');
          retain(release?.releaseId, 'worker', ...scope, app);
          if (release?.state === 'confirmed') retain(release.consumer?.releaseId, 'consumer', ...scope, app);
        }
      }
    }
    return {
      protect: [...protect].sort(), evidence: evidence.sort(),
      unknown: !history ? 'this daemon has no audit trail, so it cannot say which releases the stacks run' :
        unnamed.length > 0 ? `${unnamed.sort().join(', ')} took a release whose name was not recorded` : null,
    };
  }

  /**
   * Take an attestation a stack produced about this release.
   *
   * The caller hands over what the producer printed, whole; this side
   * decides whether to keep it (`release/attest.ts`), and refuses in four
   * named ways. The one refusal that needs this layer is freshness: «older
   * than the deployment it claims to be about» can only be checked against
   * the audit trail, which is here and not in the file that does the rest.
   */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async attest(data: { release: string; stack: string; stdout: string }): Promise<import('../shared/dto/services.js').AttestStored> {
    if (!data?.release || !data?.stack || typeof data.stdout !== 'string') {
      throw new Error('An attestation needs a release, a stack, and what the producer printed');
    }
    const { storeAttestation } = await import('../release/attest.js');
    const deployedAt = await this.lastDeployedAt(data.release, data.stack);
    const stored = await storeAttestation(data.release, data.stack, data.stdout, {
      ...(deployedAt ? { deployedAt } : {}),
    });
    const passed = stored.attestation.gates.filter((g) => g.status === 'passed').length;
    await this.audit?.record({
      action: 'release.attest',
      resourceType: 'release',
      resourceId: data.release,
      details: {
        stack: data.stack,
        probes: stored.attestation.gates.length,
        passed,
        at: stored.attestation.at,
        onNode: stored.attestation.onNode.matched === null ? 'unconfirmed' : String(stored.attestation.onNode.matched),
      },
    });
    return {
      path: stored.path,
      gates: stored.attestation.gates.length,
      passed,
      ...(stored.attestation.cleanup ? { cleanup: stored.attestation.cleanup } : {}),
      ...(stored.attestation.legalTextsUnread ? { legalTextsUnread: stored.attestation.legalTextsUnread } : {}),
    };
  }

  /**
   * Run this release's probes on the node of the stack carrying it, and keep
   * the result if it is one to keep.
   *
   * Exit 0 and exit 1 are both stored — a probe that refused is a fact about
   * the release on that stack, and dropping it would let the next run look
   * like the first. Exit 2 is the producer failing to measure anything, and
   * its own words are the refusal. The four refusals of the door itself
   * (`release/attest.ts`) apply on top, freshness included.
   *
   * Long by nature — an upload and a probe suite over SSH — and the console
   * reaches the daemon through a gateway that cuts a request at 120 s, so the
   * console calls this with a deadline and says so while it waits.
   */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async attestOnNode(data: { release: string; stack: string }): Promise<import('../shared/dto/services.js').AttestStored & {
    node: string;
    scriptsFrom: 'release' | 'history';
    sourceFiles: number;
    accounts: 'provisioned' | 'not-declared' | 'producer-cannot';
  }> {
    if (!data?.release || !data?.stack) throw new Error('An attestation needs a release and a stack');
    if (!this.projects) throw new Error('This daemon has no project service to reach a node with');
    const { projectOfId } = await import('../release/store.js');
    const { interpretRun } = await import('../release/attest-on-node.js');
    const run = await this.projects.attestOnNode(projectOfId(data.release), data.stack, data.release);
    const verdict = interpretRun(run);
    if (!verdict.keep) throw new Error(`Nothing stored for ${data.release} on ${data.stack} (${run.node}): ${verdict.because}`);
    const stored = await this.attest({ release: data.release, stack: data.stack, stdout: verdict.stdout });
    return { ...stored, node: run.node, scriptsFrom: run.scriptsFrom, sourceFiles: run.sourceFiles, accounts: run.accounts };
  }

  /** When this stack last took this exact release, from the trail. */
  private async lastDeployedAt(release: string, stack: string): Promise<string | null> {
    if (!this.audit) return null;
    const rows = await this.audit.list({ action: 'stack.start', limit: MAX_DEPLOYMENTS });
    for (const row of rows) {
      if (!row.resourceId?.endsWith(`/${stack}`)) continue;
      if ((row.details ?? {})['release'] !== release) continue;
      return row.createdAt;
    }
    return null;
  }

  /** Latest recorded start per stack. This history does not attest current process identity. */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async deployments(_data?: { limit?: number }): Promise<ReleaseDeploymentDto[]> {
    if (!this.audit) return [];
    // The newest `stack.start` of EVERY stack, however long ago — not the
    // newest 200 rows (see `AuditService.latestPerResource`). `limit` is
    // kept for callers that still send it; one row per stack needs none.
    const rows = await this.audit.latestPerResource('stack.start');
    const latest = new Map<string, ReleaseDeploymentDto>();
    for (const row of rows) {
      const details = row.details ?? {};
      // `project` and `stack` are NOT in `details` — measured on the live
      // trail, where every `stack.start` row carries them only in
      // `resourceId`, as `<project>/<stack>`. Reading a key the writer never
      // writes made this method answer «nothing has ever been deployed» for
      // a stack that had been deployed forty minutes earlier.
      const slash = (row.resourceId ?? '').indexOf('/');
      const project = slash > 0 ? row.resourceId!.slice(0, slash) : null;
      const stack = slash > 0 ? row.resourceId!.slice(slash + 1) : null;
      if (!project || !stack) continue;
      const key = `${project}/${stack}`;
      // Rows are newest first: the first one seen for a stack is its latest.
      if (latest.has(key)) continue;
      latest.set(key, {
        project,
        stack,
        at: row.createdAt,
        actorId: row.actorId,
        source: typeof details['source'] === 'string' ? details['source'] : null,
        // Rows written before the audit trail learned to flatten this field
        // hold the literal `[object]` — `scrubDetails` replaces a nested
        // object with that word. It is not an id, and showing it as one
        // would put a release on the screen that does not exist.
        release: typeof details['release'] === 'string' && details['release'] !== '[object]' ? details['release'] : null,
        releaseUnnamed: details['release'] === '[object]',
        projectCommit: typeof details['releaseProjectCommit'] === 'string' ? details['releaseProjectCommit'] : null,
        omniCommit: typeof details['releaseOmniCommit'] === 'string' ? details['releaseOmniCommit'] : null,
      });
    }
    return [...latest.values()];
  }
}
