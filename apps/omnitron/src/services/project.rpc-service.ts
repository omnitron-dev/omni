import { assertOperationId } from '@xec-sh/core';
import { isDeepStrictEqual } from 'node:util';
import { publicStack } from '../project/public-stack.js';
import type { TopologyScope, TopologySpec } from '../shared/dto/topology.js';
import { publicStackName, type ConfigurationImport } from '../project/configuration-catalog.js';
/**
 * ProjectRpcService — OmnitronProject Netron RPC endpoints
 *
 * Exposes project and stack management over Netron RPC
 * with role-based access control.
 *
 * RBAC:
 * - Viewer: listProjects, getProject, listStacks, getStack, scanRequirements, getStackStatus
 * - Operator: startStack, stopStack, resumeInstalledStack
 * - Admin: reviewProjectCreation, createProject, addProject, removeProject
 */

import { Service, Public } from '@omnitron-dev/titan/decorators';
import { Errors } from '@omnitron-dev/titan/errors';
import { VIEWER_ROLES, OPERATOR_ROLES, ADMIN_ROLES } from '../shared/roles.js';
import { isApplicationChange, isCheckoutGatewayRequest, isDeploymentRecoveryInput, matchesCheckoutGatewayReport } from '../shared/dto/project.js';
import { gatewayLuaModule } from '../infrastructure/gateway-lua-pair.js';
import { isReleaseId } from '../shared/release-reading.js';
import { validateReleaseLedgers } from '../project/release-ledger.js';
import type { ProjectService } from './project.service.js';
import type { IProjectRpcService, ReleaseMigrationSelection } from '../shared/dto/services.js';
import type { DeployProgressRecord } from './remote-deployer.service.js';
import type {
  CheckReleaseRequest,
  CheckoutGatewayRequest,
  CheckoutGatewayReport,
  PlanRecoveryQualificationRequest,
  ReviewedReleaseRequest,
  RuntimeStackScope,
  StackMigrationRequest,
  IProjectInfo,
  ProjectStarterNeeds,
  IStackInfo,
  IProjectAppStatus,
  StackRuntime,
  IProjectRequirements,
  IStackAccount,
  IStackAccountLookup,
  IStackAccountRemoved,
  IStackAccountCensus,
  IStackLeftoversCensus,
  IStackMaintenance,
} from '../shared/dto/project.js';

function deploymentOptions(data: CheckReleaseRequest | ReviewedReleaseRequest):
  [recovery?: CheckReleaseRequest['recovery'], infrastructure?: CheckReleaseRequest['infrastructure']] {
  if (data.infrastructure !== undefined) return [undefined, data.infrastructure];
  return data.recovery === undefined ? [] : [data.recovery];
}

function checkPreservation(data: CheckReleaseRequest | ReviewedReleaseRequest) {
  if (data.applicationChange !== undefined && (!isApplicationChange(data.applicationChange) ||
      data.infrastructure !== 'preserve' || 'dispatch' in data))
    throw Errors.badRequest('Review a named application expansion or an exact return with preserved infrastructure');
  if (data.infrastructure === undefined) return;
  if ((data.infrastructure !== 'preserve' && data.infrastructure !== 'seamless') ||
      data.recovery !== undefined || ('prepare' in data && data.prepare !== undefined && data.prepare !== false))
    throw Errors.badRequest('Preservation requires an immutable replacement without preparation or post-write recovery');
}

function checkRecoveryOptions(data: RuntimeStackScope & { recovery?: unknown; prepare?: boolean }, allowed?: string[]) {
  if (data.recovery === undefined) return;
  if (!allowed) throw Errors.badRequest('Use recovery only for a reviewed remote release deployment');
  if (!isDeploymentRecoveryInput(data.recovery))
    throw Errors.badRequest('A qualified recovery requires a release, runId and full probe commit');
  if (Object.keys(data).some(key => !['project', 'stack', 'release', 'recovery', ...allowed].includes(key)) ||
      (data.prepare !== false && data.prepare !== undefined))
    throw Errors.badRequest('Recovery selection belongs to the reviewed deployment of an immutable release');
}

function migrationLedgers(data: ReleaseMigrationSelection) {
  if (!isReleaseId(data?.release)) throw Errors.badRequest('A valid prepared release ID is required');
  if ('ledger' in data) throw Errors.badRequest('Send the reviewed migration ledgers without a local file path');
  let ledgers: ReleaseMigrationSelection['ledgers'];
  try { ledgers = validateReleaseLedgers(data.ledgers); }
  catch { throw Errors.badRequest('Invalid or incomplete release migration ledgers'); }
  if (data.app !== undefined && ledgers.some(entry => entry.app !== data.app))
    throw Errors.badRequest('Migration ledgers must match the selected application');
  return ledgers;
}

@Service({ name: 'OmnitronProject' })
export class ProjectRpcService {
  constructor(
    private readonly projectService: ProjectService,
    /**
     * The audit trail, when this daemon has one.
     *
     * Optional so a daemon without the omnitron database still serves these
     * methods — a stack start that cannot be recorded is still a stack
     * start, and refusing it would make the audit trail an availability
     * dependency of the control plane.
     */
    private readonly audit?: import('./audit.service.js').AuditService | undefined,
    private readonly backupWindow?: Pick<import('../daemon/runtime-backup-window.js').RuntimeBackupWindow, 'admitStop'>,
  ) {}

  // ===========================================================================
  // Projects — Viewer
  // ===========================================================================

  @Public({ auth: { roles: VIEWER_ROLES } })
  async listProjects(): Promise<IProjectInfo[]> {
    return this.projectService.listProjects();
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async getProject(data: { name: string }): Promise<IProjectInfo> {
    return this.projectService.getProject(data.name);
  }

  /**
   * Live per-app deployment progress, newest first.
   *
   * Viewer, because it says what the daemon is doing and nothing about how
   * to reach anything — the same tier as `getStackStatus`.
   */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getDeployProgress(scope?: { project: string; stack?: string }): Promise<DeployProgressRecord[]> {
    return this.projectService.getDeployProgress(scope);
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async getReleaseLaunchAttempts(data: import('../shared/dto/project.js').ReleaseLaunchAttempts) {
    const scope = await this.projectService.resolveProjectStack({ project: data.project, stack: data.stack }, { readOnly: true });
    return this.projectService.getReleaseLaunchAttempts({ ...data, ...scope });
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async getReleaseStartupLogs(data: Parameters<IProjectRpcService['getReleaseStartupLogs']>[0]) {
    const scope = await this.projectService.resolveProjectStack({ project: data.project, stack: data.stack }, { readOnly: true });
    return this.projectService.getReleaseStartupLogs({ ...data, ...scope });
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async scanRequirements(data: { project: string }): Promise<IProjectRequirements> {
    return this.projectService.scanRequirements(data.project);
  }

  // ===========================================================================
  // Projects — Admin
  // ===========================================================================

  @Public({ auth: { roles: VIEWER_ROLES } })
  async getTopologyInventory() {
    return this.projectService.getTopologyInventory();
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async getTopologyWorkspace(data: TopologyScope) {
    const scope = await this.projectService.resolveProjectStack(data);
    const workspace = await this.projectService.getTopologyWorkspace(scope);
    return { ...workspace, ...data,
      plans: workspace.plans.map(plan => ({ ...plan, ...data })),
      observed: { ...workspace.observed, name: data.stack, runtimeScope: scope },
      dependencies: workspace.dependencies.map(edge => ({ ...edge, ...data })),
      coverage: workspace.coverage?.map(item => ({ ...item, ...data })),
    };
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async saveTopologyDraft(data: TopologyScope & { baseRevision: string; expectedDraft: number | null; spec: TopologySpec }) {
    return this.projectService.saveTopologyDraft(await this.projectService.resolveProjectStack(data));
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async planTopology(data: TopologyScope & { draftRevision: number }) {
    const plan = await this.projectService.planTopology(await this.projectService.resolveProjectStack(data));
    return { ...plan, project: data.project, stack: data.stack };
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async applyTopologyPlan(data: TopologyScope & { plan: string }) {
    const plan = await this.projectService.applyTopologyPlan(await this.projectService.resolveProjectStack(data));
    return { ...plan, project: data.project, stack: data.stack };
  }

  /** Explicit administrative imports; all configurations share one bounded read window. */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async refreshTopologyMetadata(data: { project: string; stack?: string; release?: string }): Promise<import('../shared/dto/project.js').TopologyMetadataRefresh> {
    const result: import('../shared/dto/project.js').TopologyMetadataRefresh = { refreshed: 0, failures: [] };
    const { TOPOLOGY_REFRESH_TIMEOUT_MS } = await import('../project/bootstrap-metadata.js');
    const deadline = Date.now() + TOPOLOGY_REFRESH_TIMEOUT_MS;
    if (data.release !== undefined && !data.stack) throw Errors.badRequest('A candidate release requires an exact stack');
    const selected = data.stack ? await this.projectService.resolveProjectStack({ project: data.project, stack: data.stack }) : null;
    const projects = selected ? [selected.project] : this.projectService.projectConfigurations(data.project).map(record => record.name);
    for (const project of projects) {
      const refresh = await this.projectService.refreshTopologyMetadata({ project,
        ...(selected ? { stack: selected.stack } : {}), ...(data.release !== undefined && { release: data.release }) }, deadline);
      result.refreshed += refresh.refreshed;
      result.failures.push(...refresh.failures.map(failure => ({ ...failure, project: data.project })));
    }
    return result;
  }

  /** Sanitized configuration graph; reading it never imports bootstrap code. */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getTopology(data: { project?: string; stack?: string }): Promise<import('../shared/dto/project.js').ProjectTopology> {
    const result: import('../shared/dto/project.js').ProjectTopology = {
      version: 1, generatedAt: new Date().toISOString(), dependencies: [], warnings: [], scopes: [], coverage: [],
    };
    const projects = data.project ? [data.project] : this.projectService.listWorkspaceNames();
    for (const project of projects) {
      const selected = data.stack ? await this.projectService.resolveProjectStack({ project, stack: data.stack }) : null;
      for (const record of this.projectService.projectConfigurations(project)) {
        if (selected && selected.project !== record.name) continue;
        const graph = await this.projectService.getTopology({ project: record.name, ...(selected ? { stack: selected.stack } : {}) });
        const stackName = (stack: string) => record.name === project ? stack : publicStackName(record, stack);
        for (const stack of this.projectService.listStacks(record.name))
          result.scopes!.push({ project, stack: stackName(stack.name), runtimeProject: record.name, runtimeStack: stack.name });
        result.dependencies.push(...graph.dependencies.map(edge => ({ ...edge, project, stack: stackName(edge.stack) })));
        result.coverage!.push(...(graph.coverage ?? []).map(item => ({ ...item, project, stack: stackName(item.stack) })));
        result.warnings.push(...graph.warnings.map(warning => ({ ...warning, project, ...(warning.stack ? { stack: stackName(warning.stack) } : {}) })));
      }
    }
    return result;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async importConfiguration(data: ConfigurationImport): Promise<IProjectInfo> {
    return this.projectService.importProjectConfiguration(data);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async detachConfiguration(data: { project: string; name: string; expectedRevision: string }): Promise<{ success: true }> {
    await this.projectService.detachProjectConfiguration(data);
    return { success: true };
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async reviewProjectCreation(data: { name: string; needs: ProjectStarterNeeds }) {
    if (!data || typeof data.name !== 'string' || Object.keys(data).some(key => key !== 'name' && key !== 'needs'))
      throw Errors.badRequest('Review takes a project name and its needs');
    return this.projectService.reviewProjectCreation(data.name, data.needs);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async createProject(data: { name: string; needs: ProjectStarterNeeds; digest: string }): Promise<IProjectInfo> {
    if (!data || typeof data.name !== 'string' || typeof data.digest !== 'string' || !/^[a-f0-9]{64}$/.test(data.digest) ||
        Object.keys(data).some(key => key !== 'name' && key !== 'needs' && key !== 'digest'))
      throw Errors.badRequest('Create requires the project name and its reviewed digest');
    const event = { action: 'project.create', resourceType: 'project', resourceId: data.name };
    let project: IProjectInfo;
    try { project = await this.projectService.createProject(data.name, data.needs, data.digest); }
    catch (error) {
      await this.audit?.record({ ...event, outcome: 'failed', error });
      throw error;
    }
    await this.audit?.record({ ...event, details: { path: project.path, digest: data.digest }, outcome: 'ok' });
    return project;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async addProject(data: { name: string; path: string }): Promise<IProjectInfo> {
    const project = await this.projectService.addProject(data.name, data.path);
    await this.audit?.record({
      action: 'project.add',
      resourceType: 'project',
      resourceId: data.name,
      // Said, because a re-read changes what the next restart runs.
      details: { path: data.path, ...(project.reread ? { reread: true, redefined: project.reread.redefined } : {}) },
    });
    return project;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async updateProject(data: { name: string; path?: string; expectedRevision?: string }): Promise<IProjectInfo> {
    return this.projectService.updateProject(data.name, {
      ...(data.path && { path: data.path }),
      ...(data.expectedRevision !== undefined && { expectedRevision: data.expectedRevision }),
    });
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async refreshInfrastructureOwnership(data: { project: string; stack: string }): Promise<{ released: string[]; adopted: string[] }> {
    data = await this.projectService.resolveProjectStack(data);
    const result = await this.projectService.refreshInfrastructureOwnership(data.project, data.stack);
    await this.audit?.record({ action: 'project.infrastructure.ownership', resourceType: 'project', resourceId: data.project, details: { stack: data.stack, ...result } });
    return result;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async revalidateStack(data: { project: string; stack: string; review?: string }): Promise<import('../shared/dto/project.js').StackRevalidation> {
    if (!data || Object.keys(data).some(key => !['project', 'stack', 'review'].includes(key)) ||
        typeof data.project !== 'string' || !data.project.trim() || typeof data.stack !== 'string' || !data.stack.trim() ||
        (data.review !== undefined && (typeof data.review !== 'string' || !/^[a-f0-9]{64}$/.test(data.review))))
      throw Error('Supply a project, stack and optionally the exact revalidation digest');
    const result = await this.projectService.revalidateStack({ project: data.project, stack: data.stack }, data.review);
    if (result.applied) await this.audit?.record({
      action: 'project.infrastructure.revalidate', resourceType: 'project', resourceId: result.runtime.project,
      details: { stack: result.runtime.stack, review: result.digest, previous: result.previous, current: result.current, launch: result.launch },
    });
    return result;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async reloadCheckoutGateway(data: CheckoutGatewayRequest): Promise<CheckoutGatewayReport> {
    if (!isCheckoutGatewayRequest(data))
      throw Errors.badRequest('Supply a project, stack, two distinct full commit IDs, at most one of revalidate=true or retainedStop, and optionally the exact gateway review digest');
    const { protocol, scope, runtime, applied, digest, operation, sourceCommit, targetCommit, file, container, generation,
      previous, current, launch, savedStart, currentStart, containers, revalidation, retainedStop } = await this.projectService.reloadCheckoutGateway(data);
    // Keep local Git paths, file contents and worker observations off the wire and out of the audit trail.
    const evidence = { operation, sourceCommit, targetCommit, file, container, generation, previous, current, launch,
      ...(retainedStop !== undefined && { retainedStop }),
      ...(revalidation !== undefined && { revalidation: revalidation.map(({ name, id, startedAt }) => ({ name, id, startedAt })) }) };
    const report = {
      protocol, applied, digest, ...evidence, savedStart, currentStart,
      scope: { project: scope.project, stack: scope.stack }, runtime: { project: runtime.project, stack: runtime.stack },
      containers: containers.map(({ name, id, changed }) => ({ name, id, changed })),
    };
    if (!matchesCheckoutGatewayReport(data, report) || !gatewayLuaModule.test(file))
      throw Error('The gateway receipt does not match the requested operation. Inspect the gateway before continuing.');
    if (applied) await this.audit?.record({
      action: 'project.infrastructure.reload-gateway', resourceType: 'project', resourceId: runtime.project,
      details: { stack: runtime.stack, review: digest, ...evidence },
    });
    return report;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async removeProject(data: { name: string; expectedRevision?: string }): Promise<{ success: boolean }> {
    this.projectService.removeProject(data.name, data.expectedRevision);
    await this.audit?.record({
      action: 'project.remove',
      resourceType: 'project',
      resourceId: data.name,
    });
    return { success: true };
  }

  // ===========================================================================
  // Stacks — Viewer
  // ===========================================================================

  @Public({ auth: { roles: VIEWER_ROLES } })
  async listStacks(data: { project: string }): Promise<IStackInfo[]> {
    // A remote stack's apps run on its nodes, and `listStacks` reads this
    // daemon's own handles — so every one of them came back `stopped`. The
    // nodes are asked here, where the call can be awaited. And the config is
    // loaded if the daemon has not got to it yet: `listStacks` answers [] for
    // a project not loaded, which read as «this project has no stacks».
    const observations: Array<() => Promise<IStackInfo>> = [];
    for (const source of this.projectService.projectConfigurations(data.project)) {
      await this.projectService.ensureConfig(source.name);
      for (const info of this.projectService.listStacks(source.name)) {
        observations.push(async () => this.projectService.publicStackInfo(data.project, source,
          await this.projectService.withRemoteAppStatuses(source.name, info)));
      }
    }
    const result: IStackInfo[] = [];
    // Bound peer reads while allowing local stacks to share the same owner health observation.
    for (let offset = 0; offset < observations.length; offset += 4)
      result.push(...await Promise.all(observations.slice(offset, offset + 4).map(read => read())));
    if (new Set(result.map(stack => stack.name)).size !== result.length) throw new Error('Conflicting stack names in project configurations');
    return result;
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async getStack(data: { project: string; stack: string }): Promise<IStackInfo> {
    // Loaded on demand in the first seconds after a daemon start rather than
    // refused (`ensureConfig`).
    const logicalName = data.stack;
    data = await this.projectService.resolveProjectStack(data);
    await this.projectService.ensureConfig(data.project);
    const info = publicStack(await this.projectService.withRemoteAppStatuses(
      data.project,
      this.projectService.getStack(data.project, data.stack),
    ));
    return { ...info, name: logicalName, runtimeScope: { project: data.project, stack: data.stack } };
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async inspectInstalledArtifacts(data: { project: string; stack: string }) {
    const scope = await this.projectService.resolveProjectStack(data);
    const report = await this.projectService.inspectInstalledArtifacts(scope.project, scope.stack, data.project);
    return { ...report, stack: data.stack };
  }

  /**
   * What each node of a stack would find and do on its host — read, never
   * changed. Admin: it answers about a machine's units, paths and addresses.
   */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async inspectStackHost(
    data: { project: string; stack: string } & Omit<
      import('../shared/dto/host-inspection.js').HostInspectionRequest,
      'services' | 'overrides'
    >,
  ): Promise<Array<{ node: string; inspection?: import('../shared/dto/host-inspection.js').HostInspection; error?: string }>> {
    return this.projectService.inspectStackHost(await this.projectService.resolveProjectStack(data));
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async getStackStatus(data: { project: string; stack: string }): Promise<StackRuntime> {
    const scope = await this.projectService.resolveProjectStack(data);
    await this.projectService.ensureConfig(scope.project);
    return { ...await this.projectService.getStackStatus(scope.project, scope.stack), name: data.stack };
  }

  /**
   * Every deployment of every app of a project, each with its stack — apps
   * that are not running included (`stopped`).
   *
   * This flattened the stacks and kept the FIRST app of each name. A project
   * whose local `dev` and remote `test` stacks both run the same six apps
   * answered with dev's six: the console's /apps listed six rows for twelve
   * deployments, and never one on the node. It also read the stacks without
   * asking the nodes, so had test's apps survived they would have read
   * `stopped`. It is `listStacks` now — the nodes asked — with nothing
   * dropped.
   */
  @Public({ auth: { roles: VIEWER_ROLES } })
  async getProjectApps(data: { project: string }): Promise<IProjectAppStatus[]> {
    const stacks = await this.listStacks(data);
    return stacks.flatMap((stack) => stack.apps.map((app) => ({ ...app, stack: stack.name, stackType: stack.type })));
  }

  // ===========================================================================
  // Stacks — Operator
  // ===========================================================================

  @Public({ auth: { roles: ADMIN_ROLES } })
  assertSdkMutable(): void { this.projectService.assertSdkMutable(); }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async inspectMoneroWallet(request: import('../shared/dto/host-bindings.js').WalletMembershipRequest) {
    const { checkWalletMembership } = await import('../infrastructure/monero-wallet-inspection.js');
    checkWalletMembership(request);
    const scope = await this.projectService.resolveProjectStack({ project: request.project, stack: request.stack }, { readOnly: true });
    if (scope.project !== request.project || scope.stack !== request.stack) throw Errors.badRequest('An exact registered project and stack are required');
    return this.projectService.inspectMoneroWallet(request);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async installReviewedHostConfigs(data: import('../shared/dto/host-bindings.js').HostConfigInstallRequest) {
    const { checkRequest } = await import('../infrastructure/host-config-transfer.js');
    checkRequest(data);
    const scope = await this.projectService.resolveProjectStack({ project: data.project, stack: data.stack }, { readOnly: true });
    if (scope.project !== data.project || scope.stack !== data.stack) throw Errors.badRequest('An exact registered project and stack are required');
    return this.projectService.installReviewedHostConfigs(data);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async reviewStackHostBindings(data: import('../shared/dto/host-bindings.js').HostBindingSelection) {
    if (!data || Object.keys(data).sort().join(',') !== 'nodeId,project,release,stack' ||
        !Object.values(data).every(value => typeof value === 'string' && value.length > 0 && value.length <= 128))
      throw Errors.badRequest('Select the registered project, stack, exact release and nodeId');
    const scope = await this.projectService.resolveProjectStack({ project: data.project, stack: data.stack }, { readOnly: true });
    return this.projectService.reviewStackHostBindings({ ...scope, release: data.release, nodeId: data.nodeId });
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async reviewStackMigrations(data: { project: string; stack: string; app?: string }) {
    if ('release' in data || 'ledgers' in data || 'ledger' in data) throw Errors.badRequest('Use reviewReleaseMigrations for a prepared release');
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    const report = await this.projectService.reviewStackMigrations(scope);
    return { ...report, project: data.project, stack: data.stack };
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async migrateStack(data: Omit<StackMigrationRequest, 'release' | 'ledgers'>) {
    if ('release' in data || 'ledgers' in data || 'ledger' in data) throw Errors.badRequest('Use migrateRelease for a prepared release');
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.migrateStack(scope);
  }

  // Distinct methods prevent an older controller silently ignoring the candidate
  // and executing the selected release's migrations instead.
  @Public({ auth: { roles: ADMIN_ROLES } })
  async reviewReleaseMigrations(data: ReleaseMigrationSelection) {
    const ledgers = migrationLedgers(data);
    const scope = await this.projectService.resolveProjectStack({ project: data.project, stack: data.stack }, { readOnly: true });
    const report = await this.projectService.reviewStackMigrations({ ...data, ...scope, ledgers });
    if (report.project !== scope.project || report.stack !== scope.stack || report.app !== data.app ||
        report.release?.id !== data.release || !isDeepStrictEqual(report.release.ledgers, ledgers))
      throw Error('The migration owner did not confirm the requested release, scope and ledgers');
    return { ...report, project: data.project, stack: data.stack };
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async migrateRelease(data: StackMigrationRequest & ReleaseMigrationSelection) {
    const ledgers = migrationLedgers(data);
    const scope = await this.projectService.resolveProjectStack({ project: data.project, stack: data.stack }, { readOnly: true });
    return this.projectService.migrateStack({ ...data, ...scope, ledgers });
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async getStackMigration(data: { project: string; stack: string; operationId: string }) {
    if ('release' in data || 'ledgers' in data || 'ledger' in data) throw Errors.badRequest('Migration status requires only the stack and operation ID');
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.getStackMigration(scope);
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async diagnoseStack(data: { project: string; stack: string }): Promise<import('../shared/dto/stack-diagnosis.js').StackDiagnosis> {
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    const report = await this.projectService.diagnoseStack(scope.project, scope.stack);
    return { ...report, project: data.project, stack: data.stack };
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async startStack(data: { project: string; stack: string } & import('../shared/dto/project.js').StackStartOptions): Promise<IStackInfo> {
    if (Object.hasOwn(data, 'deploymentReview') || Object.hasOwn(data, 'recovery') || Object.hasOwn(data, 'applicationChange'))
      throw Errors.badRequest('Use the administrator-reviewed release deployment');
    if (Object.hasOwn(data, 'prepared') || Object.hasOwn(data, 'preparedSource'))
      throw Errors.badRequest('A prepared remote source is for inspection; it cannot activate a replacement');
    const logicalName = data.stack;
    data = await this.projectService.resolveProjectStack(data);
    // The report an operator acts on, and a script exits on: `only 0/6 apps
    // came online` about six that were running.
    //
    // The `stack.start` audit row is written by `ProjectService`, not here:
    // this is one of three callers, and the other two — the boot resume and
    // the reconciler — never reached this method. Recording at this layer
    // meant the trail held the deployments a human typed and none of the
    // ones the daemon decided on. All it needs from us is which we are.
    const info = await this.projectService.withRemoteAppStatuses(
      data.project,
      await this.projectService.startStack(data.project, data.stack, {
        source: 'operator',
        ...(data.allowDirty === true ? { allowDirty: true } : {}),
        ...(typeof data.release === 'string' && data.release ? { release: data.release } : {}),
        ...(data.workingTree === true ? { workingTree: true } : {}),
        ...(data.reinstall === true ? { reinstall: true } : {}),
        ...(data.infrastructure !== undefined ? { infrastructure: data.infrastructure } : {}),
        ...(data.review !== undefined ? { review: data.review } : {}),
      }),
    );
    return { ...publicStack(info), name: logicalName, runtimeScope: { project: data.project, stack: data.stack } };
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async reviewStackStart(data: { project: string; stack: string } & import('../shared/dto/project.js').StackStartOptions): Promise<import('../shared/dto/project.js').StackStartReview> {
    checkRecoveryOptions(data);
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    const report = await this.projectService.reviewStackStart(scope.project, scope.stack, data);
    return { ...report, project: data.project, stack: data.stack };
  }

  /** Inspect placement evidence while the current recipient still serves the stack. */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async preflightRemotePlacement(data: import('../shared/dto/project.js').PlacementRequest) {
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.preflightRemotePlacement({ ...data, ...scope });
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async reviewRemotePlacement(data: import('../shared/dto/project.js').PlacementRequest) {
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.reviewRemotePlacement({ ...data, ...scope });
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async selectRemotePlacement(data: import('../shared/dto/project.js').PlacementRequest & { review: string }) {
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.selectRemotePlacement({ ...data, ...scope });
  }

  /** Local paths can load project code. Only an administrator may introduce a new source. */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async prepareRemoteReleaseSource(data: { project: string; stack: string; release: string; input: import('../shared/dto/project.js').RemoteReleaseSourceInput; fileTransferId?: string }) {
    checkRecoveryOptions(data);
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.prepareRemoteReleaseSource(scope.project, scope.stack, data.release, data.input, data.fileTransferId);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async reviewGatewayPreparation(data: import('../shared/dto/project.js').GatewayPreparationReviewRequest) {
    checkRecoveryOptions(data);
    if (Object.keys(data).some(key => !['project', 'stack', 'release', 'input', 'fileTransferId', 'predecessorAttemptId', 'commit'].includes(key)))
      throw Error('Unexpected gateway review option');
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.reviewGatewayPreparation({ ...data, ...scope });
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async retryPublishedApplications(data: import('../shared/dto/project.js').RetryPublishedApplicationsRequest) {
    checkRecoveryOptions(data);
    if (Object.keys(data).some(key => !['project', 'stack', 'release', 'input', 'fileTransferId', 'predecessorAttemptId', 'commit', 'review', 'gatewayReview'].includes(key)))
      throw Error('Unexpected installation retry option');
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.retryPublishedApplications({ ...data, ...scope });
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async listRemoteReleasePreparations(data: import('../shared/dto/project.js').RuntimeStackScope) {
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.listRemoteReleasePreparations(scope);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async readRemoteReleasePreparationLog(data: Parameters<IProjectRpcService['readRemoteReleasePreparationLog']>[0]) {
    if (Object.keys(data).some(key => !['project', 'stack', 'attemptId', 'name', 'lines', 'page'].includes(key)))
      throw Error('Select a log from this release preparation');
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.readRemoteReleasePreparationLog(scope, data.attemptId, data.name, data.lines, data.page);
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async checkRemoteReleaseSource(data: { project: string; stack: string; release: string; digest: string }) {
    checkRecoveryOptions(data);
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.checkRemoteReleaseSource(scope.project, scope.stack, data.release, data.digest);
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async reviewPreparedStackStart(data: { project: string; stack: string; release: string; digest: string }) {
    checkRecoveryOptions(data);
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.reviewPreparedStackStart(scope.project, scope.stack, data.release, data.digest);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async reviewPreparedHostBindings(data: { project: string; stack: string; release: string; digest: string; nodeId: string }) {
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.reviewPreparedHostBindings(scope.project, scope.stack, data.release, data.digest, data.nodeId);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async planRecoveryQualification(data: PlanRecoveryQualificationRequest) {
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    return this.projectService.planRecoveryQualification(scope.project, scope.stack, data.release, data.recoveryRelease, data.probeCommit, data.qaNodeId, data.issued);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async planPreservedMigration(data: import('../shared/dto/preserved-migration.js').PlanPreservedMigration) {
    return this.projectService.planPreservedMigration(await this.projectService.resolveProjectStack(data, { readOnly: true }));
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async preservedMigrationEnrollment(data: import('../shared/dto/preserved-migration.js').ReviewPreservedMigration) {
    return this.projectService.preservedMigrationEnrollment(await this.projectService.resolveProjectStack(data, { readOnly: true }));
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async reviewPreservedMigration(data: import('../shared/dto/preserved-migration.js').ReviewPreservedMigration) {
    return this.projectService.reviewPreservedMigration(await this.projectService.resolveProjectStack(data, { readOnly: true }));
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async applyPreservedMigration(data: import('../shared/dto/preserved-migration.js').ApplyPreservedMigration) {
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    if (!this.audit) throw Error('Audit storage is required for a preserved migration');
    const { project, stack, operationId, review } = scope;
    assertOperationId(operationId);
    if (operationId !== operationId.toLowerCase() || typeof review !== 'string' || !/^[a-f0-9]{64}$/.test(review))
      throw Errors.badRequest('Expected an operation ID and the exact migration review');
    const resource = { resourceType: 'stack', resourceId: project + '/' + stack };
    await this.audit.record({ ...resource, action: 'migration.preserve.requested', details: { operationId, review } }, true);
    const result = await this.projectService.applyPreservedMigration(scope);
    await this.audit.record({ ...resource, action: 'migration.preserve.observed', details: { ...result } }, true);
    return result;
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async preservedMigrationStatus(data: import('../shared/dto/preserved-migration.js').PreservedMigrationStatus) {
    return this.projectService.preservedMigrationStatus(await this.projectService.resolveProjectStack(data, { readOnly: true }));
  }

  @Public({ auth: { roles: ['service_role'] } })
  async receivePreservedMigration(call: import('../project/preserved-owner.js').OwnerCall) {
    return this.projectService.receivePreservedMigration(call);
  }

  /** Operators can verify a release against the same artifact checks used by deployment. */
  @Public({ auth: { roles: OPERATOR_ROLES } })
  async checkRelease(data: CheckReleaseRequest): Promise<import('../shared/dto/project.js').ReleaseAdmission> {
    checkPreservation(data);
    checkRecoveryOptions(data, ['prepare']);
    data = await this.projectService.resolveProjectStack(data, { readOnly: data.prepare !== true });
    if (data.applicationChange) return this.projectService.checkRelease(data.project, data.stack, data.release, false,
      undefined, data.infrastructure, data.applicationChange);
    return this.projectService.checkRelease(data.project, data.stack, data.release, data.prepare === true,
      ...deploymentOptions(data));
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async inspectFirstWrite(data: import('../shared/dto/first-write.js').InspectFirstWrite) {
    checkRecoveryOptions(data);
    return this.projectService.inspectFirstWrite(await this.projectService.resolveProjectStack(data, { readOnly: true }));
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async prepareRehearsal(data: import('../shared/dto/first-write.js').PrepareRehearsalRequest) {
    return this.projectService.prepareRehearsal(await this.projectService.resolveProjectStack(data, { readOnly: true }));
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async rehearseMigrations(data: import('../shared/dto/first-write.js').RehearseMigrationsRequest) {
    return this.projectService.rehearseMigrations(await this.projectService.resolveProjectStack(data, { readOnly: true }));
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async confirmServingRelease(data: import('../shared/dto/project.js').ConfirmServingRelease): Promise<IStackInfo> {
    const resolved = await this.projectService.resolveProjectStack(data, { readOnly: true });
    const info = await this.projectService.confirmServingRelease(resolved);
    return { ...publicStack(info), name: data.stack, runtimeScope: { project: resolved.project, stack: resolved.stack } };
  }

  // Use a separate RPC so an older controller cannot ignore the dispatch fence.
  @Public({ auth: { roles: ADMIN_ROLES } })
  async dispatchReviewedRelease(data: ReviewedReleaseRequest & { dispatch: import('../shared/dto/project.js').DeploymentDispatch }): Promise<IStackInfo> {
    checkPreservation(data);
    checkRecoveryOptions(data, ['review', 'observeRefusal', 'dispatch']);
    if (!data.dispatch || data.dispatch.protocol !== 1 || data.dispatch.review !== data.review ||
        !Number.isSafeInteger(data.dispatch.attempt) || data.dispatch.attempt < 0 ||
        (data.infrastructure ? data.observeRefusal !== undefined : data.observeRefusal !== true))
      throw Errors.badRequest('A single-use dispatch for this reviewed release is required');
    const scope = await this.projectService.resolveProjectStack(data);
    const info = await this.projectService.deployReviewedRelease(scope.project, scope.stack, data.release, data.review,
      data.recovery, data.infrastructure, data.observeRefusal, data.dispatch);
    return { ...publicStack(info), name: data.stack, runtimeScope: { project: scope.project, stack: scope.stack } };
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async deployReviewedRelease(data: ReviewedReleaseRequest): Promise<IStackInfo> {
    checkPreservation(data);
    checkRecoveryOptions(data, ['review', 'observeRefusal']);
    if (data.observeRefusal !== undefined && (data.observeRefusal !== true || data.infrastructure !== undefined))
      throw Errors.badRequest('Refusal observation requires a full-stop deployment');
    const scope = await this.projectService.resolveProjectStack(data);
    const args: [recovery?: ReviewedReleaseRequest['recovery'], infrastructure?: ReviewedReleaseRequest['infrastructure'], observeRefusal?: true] =
      data.observeRefusal ? [data.recovery, undefined, true] : deploymentOptions(data);
    const info = data.applicationChange
      ? await this.projectService.deployReviewedRelease(scope.project, scope.stack, data.release, data.review,
        undefined, data.infrastructure, undefined, undefined, data.applicationChange)
      : await this.projectService.deployReviewedRelease(scope.project, scope.stack, data.release, data.review, ...args);
    return { ...publicStack(info), name: data.stack, runtimeScope: { project: scope.project, stack: scope.stack } };
  }

  @Public({ auth: { roles: VIEWER_ROLES } })
  async reviewStackStop(data: { project: string; stack: string; keepInfrastructure?: boolean }) {
    if (data.keepInfrastructure !== undefined && typeof data.keepInfrastructure !== 'boolean')
      throw Errors.badRequest('keepInfrastructure must be a boolean');
    const scope = await this.projectService.resolveProjectStack(data, { readOnly: true });
    const report = await this.projectService.reviewStackStop(scope.project, scope.stack, data.keepInfrastructure === true);
    return { ...report, project: data.project, stack: data.stack };
  }

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async stopStack(data: { project: string; stack: string; review?: string; keepInfrastructure?: boolean }): Promise<IStackInfo> {
    return this.stopReviewedStack(data);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async stopStackForRuntime(data: { project: string; stack: string; review: string; backupWindowId: string }): Promise<IStackInfo> {
    if (typeof data.backupWindowId !== 'string' || !data.backupWindowId || !data.review) throw Errors.badRequest('A reviewed local backup window is required');
    return this.stopReviewedStack({ ...data, keepInfrastructure: true }, data.backupWindowId);
  }

  private async stopReviewedStack(data: { project: string; stack: string; review?: string; keepInfrastructure?: boolean }, backupWindowId?: string): Promise<IStackInfo> {
    if (data.keepInfrastructure !== undefined && typeof data.keepInfrastructure !== 'boolean')
      throw Errors.badRequest('keepInfrastructure must be a boolean');
    const logicalName = data.stack;
    const logicalProject = data.project;
    data = await this.projectService.resolveProjectStack(data);
    try {
      const admit = backupWindowId === undefined ? undefined : () => {
        if (!this.backupWindow) throw Error('The controller cannot confirm the application stop backup window');
        return this.backupWindow.admitStop(backupWindowId, logicalProject, logicalName, data.review);
      };
      const info = await this.projectService.stopStack(data.project, data.stack, data.review, data.keepInfrastructure === true, admit);
      await this.audit?.record({
        action: 'stack.stop', resourceType: 'stack', resourceId: `${data.project}/${data.stack}`, outcome: 'ok',
        details: { type: info.type, operationId: info.stopOperation?.id, nodes: info.stopOperation?.nodes,
          keepInfrastructure: data.keepInfrastructure === true },
      });
      return { ...publicStack(info), name: logicalName, runtimeScope: { project: data.project, stack: data.stack } };
    } catch (error) {
      await this.audit?.record({
        action: 'stack.stop.failed', resourceType: 'stack', resourceId: `${data.project}/${data.stack}`,
        outcome: 'failed', error, details: { keepInfrastructure: data.keepInfrastructure === true },
      });
      throw error;
    }
  }

  // ===========================================================================
  // Recovery — operator coordination and machine-only recipient methods
  // ===========================================================================

  @Public({ auth: { roles: OPERATOR_ROLES } })
  async resumeInstalledStack(data: { project: string; stack: string }) {
    const scope = await this.projectService.resolveProjectStack(data);
    const audit = { action: 'stack.resume', resourceType: 'stack', resourceId: `${scope.project}/${scope.stack}` };
    try {
      const result = await this.projectService.resumeInstalledStack(scope.project, scope.stack);
      await this.audit?.record({ ...audit, outcome: result.outcome === 'running' ? 'ok' : 'failed', details: { ...result } });
      return { ...result, project: data.project, stack: data.stack };
    } catch (error) {
      await this.audit?.record({ ...audit, outcome: 'failed', error });
      throw error;
    }
  }

  @Public({ auth: { roles: ['service_role'] } })
  async prepareNodeInstalledResume(data: import('../project/installed-stack-resume.js').InstalledResumeRequest) {
    return this.projectService.prepareNodeInstalledResume(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async executeNodeInstalledResume(data: import('../project/installed-stack-resume.js').InstalledResumeExecution) {
    return this.projectService.executeNodeInstalledResume(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async getNodeInstalledResumeReceipt(data: import('../project/installed-stack-resume.js').InstalledResumeRequest) {
    return this.projectService.getNodeInstalledResumeReceipt(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async inspectNodeStackStop(data: import('../project/node-stack-stop.js').NodeStackStopRequest & { stoppedReleaseFor?: string }) {
    return this.projectService.inspectNodeStackStop(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async inspectNodeStartPolicy(data: import('../shared/dto/project.js').NodeStartPolicyRequest) {
    return this.projectService.inspectNodeStartPolicy(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async reviewNodeInitialRoute(data: import('../shared/dto/stack-execution.js').StackExecutionScope) {
    return this.projectService.reviewNodeInitialRoute(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async adoptNodeInitialRoute(data: import('../shared/dto/stack-execution.js').StackExecutionScope & { digest: string }) {
    return this.projectService.adoptNodeInitialRoute(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async inspectNodeHandoff(data: import('../shared/dto/stack-execution.js').StackExecutionScope) {
    return this.projectService.inspectNodeHandoff(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async prepareNodeInitialListeners(data: import('../project/release-handoff.js').HandoffRequest) {
    return this.projectService.prepareNodeInitialListeners(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async reviewNodeHandoff(data: import('../project/release-handoff.js').HandoffRequest) {
    return this.projectService.reviewNodeHandoff(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async executeNodeHandoff(data: import('../project/release-handoff.js').HandoffExecution) {
    return this.projectService.executeNodeHandoff(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async prepareNodeStackStop(data: import('../project/node-stack-stop.js').NodeStackStopRequest) {
    return this.projectService.prepareNodeStackStop(data);
  }

  @Public({ auth: { roles: ['service_role'] } })
  async executeNodeStackStop(data: import('../project/node-stack-stop.js').NodeStackStopExecution) {
    return this.projectService.executeNodeStackStop(data);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async createStack(data: {
    project: string;
    name: string;
    type: 'local' | 'remote' | 'cluster';
    apps: string[] | 'all';
    nodeIds?: string[];
  }): Promise<IStackInfo> {
    return this.projectService.createStack(data.project, data);
  }

  @Public({ auth: { roles: ADMIN_ROLES } })
  async deleteStack(data: { project: string; stack: string }): Promise<{ success: boolean }> {
    data = await this.projectService.resolveProjectStack(data);
    await this.projectService.deleteStack(data.project, data.stack);
    return { success: true };
  }

  /**
   * A named account with a platform role on a remote stack; its password goes
   * to the vault and never into the answer. Admin: it can hand out a stand's
   * highest role. Recorded both ways — who was made, where, by which commit's
   * tool, and where the password is kept; a refusal with its words.
   */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async createStackAccount(data: {
    project: string;
    stack: string;
    username: string;
    role?: string;
    displayName?: string;
    vaultKey?: string;
  }): Promise<IStackAccount> {
    data = await this.projectService.resolveProjectStack(data);
    const row = { action: 'stack.account.create', resourceType: 'stack', resourceId: `${data.project}/${data.stack}` };
    try {
      const made = await this.projectService.createOperatorAccount(data.project, data.stack, {
        username: data.username,
        role: data.role,
        displayName: data.displayName,
        vaultKey: data.vaultKey,
      });
      await this.audit?.record({
        ...row,
        // `vault`, not `vaultKey`: the value is a key's NAME, and the row's
        // scrub would take anything called a key for the secret itself.
        details: { username: made.username, role: made.role, id: made.id, node: made.node, vault: made.vaultKey, commit: made.commit },
        outcome: 'ok',
      });
      return made;
    } catch (err) {
      await this.audit?.record({
        ...row,
        details: { username: data.username, ...(data.role !== undefined ? { role: data.role } : {}) },
        outcome: 'failed',
        error: err,
      });
      throw err;
    }
  }

  /**
   * The stand's accounts counted — no value in the answer. Admin: it runs the
   * project's code on the node.
   */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async censusStackAccounts(data: { project: string; stack: string }): Promise<IStackAccountCensus> {
    data = await this.projectService.resolveProjectStack(data);
    return this.projectService.censusOperatorAccounts(data.project, data.stack);
  }

  /**
   * What the probes left on a remote stack's stand — the project tool's
   * census, a rehearsal of the removal rolled back, or the removal itself,
   * which never accepts a loss of somebody who stays. Admin: it runs the
   * project's code on the node.
   */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async probeLeftovers(data: {
    project: string;
    stack: string;
    mode: 'census' | 'rehearse' | 'apply';
    also?: string[];
  }): Promise<IStackLeftoversCensus> {
    data = await this.projectService.resolveProjectStack(data);
    return this.projectService.probeLeftovers(data.project, data.stack, { mode: data.mode, also: data.also });
  }

  /**
   * The stack's maintenance lock: the gateway's answer, or held/released by
   * hand. Admin: it holds the whole platform.
   */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async stackMaintenance(data: import('../shared/dto/project.js').StackMaintenanceRequest & {
    project: string;
    stack: string;
  }): Promise<IStackMaintenance> {
    data = await this.projectService.resolveProjectStack(data);
    return this.projectService.stackMaintenance(data.project, data.stack, {
      action: data.action, minutes: data.minutes, userHold: data.userHold });
  }

  /**
   * What a remote stack's stand holds under a name — never a secret. Admin:
   * it runs the project's code on the node.
   */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async showStackAccount(data: { project: string; stack: string; username: string }): Promise<IStackAccountLookup> {
    data = await this.projectService.resolveProjectStack(data);
    return this.projectService.showOperatorAccount(data.project, data.stack, data.username);
  }

  /**
   * Take an account away from a remote stack's stand — by name AND id — with
   * the password the vault keeps for it. Recorded both ways.
   */
  @Public({ auth: { roles: ADMIN_ROLES } })
  async removeStackAccount(data: {
    project: string;
    stack: string;
    username: string;
    id: string;
    vaultKey?: string;
  }): Promise<IStackAccountRemoved> {
    data = await this.projectService.resolveProjectStack(data);
    const row = { action: 'stack.account.remove', resourceType: 'stack', resourceId: `${data.project}/${data.stack}` };
    try {
      const removed = await this.projectService.removeOperatorAccount(data.project, data.stack, {
        username: data.username,
        id: data.id,
        vaultKey: data.vaultKey,
      });
      await this.audit?.record({
        ...row,
        details: {
          username: removed.username,
          id: removed.id,
          node: removed.node,
          commit: removed.commit,
          vault: removed.vaultKeyRemoved,
        },
        outcome: 'ok',
      });
      return removed;
    } catch (err) {
      await this.audit?.record({ ...row, details: { username: data.username, id: data.id }, outcome: 'failed', error: err });
      throw err;
    }
  }
}
