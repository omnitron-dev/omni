import { stackHealthReading, healthLabel } from '../shared/stack-reading.js';
import { preservedHealthReader, readinessTimeout, waitForStackHealth } from './stack-readiness.js';
import { assertPreparationReceipt, migrationHistoryAdvice, observeStackStart, preparationFromRun, readPreservationReview, reviewedDeploymentRecovery } from '../shared/release-reading.js';
/**
 * Stack CLI Commands — manage stacks on the running daemon
 *
 * Uses typed Netron service proxies and @xec-sh/kit for TUI output.
 */

import { log, table, note, prism } from '@xec-sh/kit';
import { createDaemonClient, LONG_REQUEST_TIMEOUT, isRequestTimeout } from '../daemon/daemon-client.js';
import { MAX_STARTUP_MS } from '../infrastructure/container-lifecycle.js';
import { gatewayLuaModule } from '../infrastructure/gateway-lua-pair.js';
import { FIRST_WRITE_PHYSICAL_TIMEOUT_MS, isLostRpcAcknowledgement, type IProjectRpcService, type IOmnitronNodesService } from '../shared/dto/services.js';
import { isApplicationChange, isCheckoutGatewayRequest, matchesCheckoutGatewayReport, stackStartRefusals,
  type ApplicationChange, type DeploymentRecoveryInput, type ReleaseAdmission } from '../shared/dto/project.js';
import { isDeepStrictEqual } from 'node:util';
import { Errors } from '@omnitron-dev/titan/errors';
import { emitJson, emitError, emitStep, emitSuccess, emitInfo, isJsonMode } from './output.js';
import { shellEscape } from '../shared/shell-escape.js';
import { syncFinding, syncWords, syncSeverity } from '../shared/sync-reading.js';
import { readDeploymentProgress, readStackStart } from '../shared/release-reading.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { OMNITRON_HOME } from '../config/defaults.js';
import { readFile } from 'node:fs/promises';
import type { BackendControlService } from '../daemon/backend-control.js';
import type { BackendRpcService } from '../daemon/backend.rpc-service.js';
import { privateControlClient } from '../daemon/private-control-client.js';

// =============================================================================
// Helpers
// =============================================================================

function statusIcon(status: string): string {
  switch (status) {
    case 'running': return prism.green('●');
    case 'starting': case 'stopping': case 'restarting': case 'paused': return prism.yellow('◐');
    case 'degraded': return prism.yellow('●');
    case 'error': case 'dead': case 'unhealthy': return prism.red('●');
    default: return prism.gray('○');
  }
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  return h > 0 ? `${d}d ${h}h` : `${d}d`;
}

// =============================================================================
// Commands
// =============================================================================

export async function stackInstallHostConfigsCommand(request: import('../shared/dto/host-bindings.js').HostConfigInstallRequest) {
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    const receipt = await service.installReviewedHostConfigs(request);
    if (!emitJson(receipt)) emitSuccess('Accepted the three reviewed host configurations for ' + receipt.ticket);
  } catch (error) {
    const { hostConfigCommandFailure } = await import('../infrastructure/host-config-transfer.js');
    emitError(hostConfigCommandFailure(error)); process.exitCode = 1;
  }
  finally { await client.disconnect(); }
}

export async function stackSelectPlacementCommand(project: string, stack: string, options: {
  fromNode: string; release?: string; prepared?: string; restoreRegistration?: boolean; preflight?: boolean; review?: string; previousDeclarationCommit?: string;
}) {
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    if (options.preflight && options.review !== undefined)
      throw Error('Choose either preflight or confirmation of a post-stop review');
    if (options.restoreRegistration ? options.release || options.prepared : !options.release || !options.prepared)
      throw Error('Choose --release with --prepared or --restore-registration');
    const destination = options.restoreRegistration ? { registered: true as const } : { release: options.release!, prepared: options.prepared! };
    const request = { project, stack, fromNodeId: options.fromNode, destination,
      ...(options.previousDeclarationCommit !== undefined && { previousDeclarationCommit: options.previousDeclarationCommit }) };
    const svc = await client.service<IProjectRpcService>('OmnitronProject');
    if (options.preflight) {
      const proof = await svc.preflightRemotePlacement(request);
      if (!emitJson(proof)) note([proof.fromNodeId + ' → ' + proof.toNodeId, 'Registration ' + proof.registration,
        'Source execution revision ' + proof.source.revision, 'Selection requires a reviewed full stop.'].join('\n'), 'Remote placement preflight');
      return;
    }
    const result = options.review === undefined ? await svc.reviewRemotePlacement(request) : await svc.selectRemotePlacement({ ...request, review: options.review });
    if (!emitJson(result)) {
      note([result.fromNodeId + ' → ' + result.toNodeId, 'Stop ' + result.stopId, 'Generation ' + result.generation, result.digest].join('\n'),
        options.review === undefined ? 'Remote placement review' : 'Selected remote placement');
    }
  } catch (error) {
    emitError((error as Error).message); process.exitCode = 1;
  } finally { await client.disconnect(); }
}

export async function stackHostBindingReviewCommand(project: string, stack: string, release: string, nodeId: string, prepared?: string) {
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    const report = prepared !== undefined
      ? await service.reviewPreparedHostBindings({ project, stack, release, nodeId, digest: prepared })
      : await service.reviewStackHostBindings({ project, stack, release, nodeId });
    if (!emitJson(report)) {
      note(report.bindings.map(binding => binding.unit + '  ' + binding.user + '  ' + binding.config).join('\n'), 'Passive host binding review');
      emitSuccess(report.digest);
    }
  } catch {
    emitError('The registered release and recipient could not be reviewed for passive host preparation');
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}

export async function stackListCommand(options?: { project?: string }): Promise<void> {
  const client = createDaemonClient();
  try {
    const svc = await client.service<IProjectRpcService>('OmnitronProject');
    const projects = await svc.listProjects();

    const filtered = options?.project === undefined
      ? projects
      : projects.filter((p) => p.name === options.project);

    if (options?.project !== undefined && filtered.length === 0) {
      emitError(`Project '${options.project}' not found`, { code: 'PROJECT_NOT_FOUND', project: options.project });
      process.exitCode = 1;
      return;
    }

    if (isJsonMode()) {
      const data = [];
      for (const project of filtered) {
        data.push({
          project: project.name,
          path: project.path,
          stacks: await svc.listStacks({ project: project.name }),
        });
      }
      emitJson(data);
      return;
    }

    if (projects.length === 0) {
      log.info('No projects registered.');
      log.info('Register one: omnitron project add <name> <path>');
      return;
    }

    for (const project of filtered) {
      const stacks = await svc.listStacks({ project: project.name });

      note(`${prism.bold(project.name)}  ${prism.dim(project.path)}`);

      if (stacks.length === 0) {
        log.info(prism.dim('No stacks configured'));
        continue;
      }

      table({
        width: 'auto',
        data: stacks.map((s) => ({
          status: `${statusIcon(s.status)} ${s.status}`,
          health: stackHealthReading(s.health).label,
          name: s.name,
          type: s.type === 'local' ? 'local' : s.type === 'remote' ? 'remote(ssh)' : 'cluster',
          apps: `${s.apps.filter((a) => a.status === 'online').length}/${s.apps.length}`,
          nodes: `${s.nodes.filter((n) => n.connected).length}/${s.nodes.length}`,
          uptime: s.uptime > 0 ? formatDuration(s.uptime) : prism.dim('--'),
        })),
        columns: [
          { key: 'status', header: 'Status', width: 14 },
          { key: 'health', header: 'Health', width: 16 },
          { key: 'name', header: 'Stack', width: 12 },
          { key: 'type', header: 'Type', width: 14 },
          { key: 'apps', header: 'Apps', width: 8 },
          { key: 'nodes', header: 'Nodes', width: 8 },
          { key: 'uptime', header: 'Uptime', width: 10 },
        ],
      });
    }
  } catch (err) {
    emitError(err);
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}

export async function stackProgressCommand(project: string, stack?: string): Promise<void> {
  const client = createDaemonClient();
  try {
    const svc = await client.service<IProjectRpcService>('OmnitronProject');
    const records = await svc.getDeployProgress({ project, ...(stack && { stack }) });
    const { transfers, unscoped } = readDeploymentProgress(records, { name: project }, stack);
    if (isJsonMode()) { emitJson({ project, stack: stack ?? null, transfers, unscopedCount: unscoped.length }); return; }
    if (unscoped.length) log.warn(`${unscoped.length} controller observations have no recorded workspace.`);
    if (!transfers.length) log.info('No attributed transfer observations for this workspace.');
    for (const row of transfers) {
      log.info(`${row.at}  ${row.project}/${row.stack}  ${row.node}  ${row.app}  ${row.status}  ${row.message}`);
      if (row.operationId) log.info(`  Operation ${row.operationId}${row.releaseId ? ' · Release ' + row.releaseId : ''}`);
    }
  } catch (error) { emitError((error as Error).message); process.exitCode = 1; }
  finally { await client.disconnect(); }
}

export async function stackRevalidateCommand(project: string, stack: string, options: { review?: string; checkoutRestart?: boolean }): Promise<void> {
  const socket = options.checkoutRestart ? (await import('../config/defaults.js')).instanceLifecycleSocket() : undefined;
  const client = createDaemonClient(socket, LONG_REQUEST_TIMEOUT);
  try {
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    if (options.checkoutRestart) {
      const { revalidateCheckoutRestart } = await import('./checkout-restart.js');
      const address = await (await client.service<BackendRpcService>('OmnitronBackend')).controlAddress();
      const control = await privateControlClient<BackendControlService>(address.socket, 'OmnitronBackendControl', LONG_REQUEST_TIMEOUT);
      try {
        const report = await revalidateCheckoutRestart(service, control.service, { project, stack }, options.review);
        if (!emitJson(report)) emitInfo(JSON.stringify(report, null, 2));
        return;
      } finally { await control.close(); }
    }
    const report = await service.revalidateStack({ project, stack, ...(options.review !== undefined && { review: options.review }) });
    if (emitJson(report)) return;
    emitInfo('Preserved infrastructure for ' + report.runtime.project + '/' + report.runtime.stack);
    for (const item of report.containers) emitInfo(item.name + '  ' + item.id + (item.changed ? '  observation changed' : '  unchanged'));
    if (report.launch === 'separate-review-required') emitInfo('Application startup needs a separate review. Its saved approval stays unchanged.');
    else if (report.launch === 'renew') emitInfo('The reviewed launch matches with only the container observation replaced.');
    else emitInfo('Application startup approval is current.');
    if (report.applied) emitSuccess('Revalidated preserved infrastructure. No applications or containers were started.');
    else emitInfo('Preview only. Run the same command with --review ' + report.digest + ' to confirm.');
  } catch (error) {
    if (/Unknown member: ['"]revalidateStack['"]/.test((error as Error)?.message ?? ''))
      emitError('The connected backend does not support stack revalidation. Check omnitron status and update the backend before retrying. No containers were changed.');
    else emitError(error);
    process.exitCode = 1;
  } finally { await client.disconnect(); }
}

export async function stackReloadGatewayCommand(project: string, stack: string, options: {
  from: string; to: string; review?: string; revalidate?: true; retainedStop?: string;
}): Promise<void> {
  const { from: sourceCommit, to: targetCommit, review, revalidate } = options;
  const request = { project, stack, sourceCommit, targetCommit, ...('revalidate' in options && { revalidate }),
    ...('retainedStop' in options && { retainedStop: options.retainedStop }), ...(review !== undefined && { review }) };
  if (!isCheckoutGatewayRequest(request)) {
    emitError('Supply a project, stack and distinct full lowercase commit IDs for --from and --to. Use at most one of --revalidate or --retained-stop <uuid> and supply a lowercase SHA-256 for --review.');
    process.exitCode = 1;
    return;
  }
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    const report = await service.reloadCheckoutGateway(request);
    if (!matchesCheckoutGatewayReport(request, report) || !gatewayLuaModule.test(report.file)) {
      emitError('The backend did not confirm the requested gateway operation. Inspect the gateway before continuing.', { outcome: 'unknown' });
      process.exitCode = 1;
      return;
    }
    if (emitJson(report)) return;
    emitInfo(`Gateway ${report.operation} · ${report.file} · container ${report.container}`);
    emitInfo(`${sourceCommit} → ${targetCommit} · generation ${report.generation}`);
    if (report.retainedStop) emitInfo(`Retained stop ${report.retainedStop} · applications remain stopped · infrastructure ${report.current}`);
    else if (report.revalidation) emitInfo(`Infrastructure ${report.previous} → ${report.current} · launch ${report.launch}`);
    for (const item of report.revalidation ?? [])
      emitInfo(`Container ${item.name} · ${item.id} · started ${item.startedAt}`);
    if (report.launch === 'separate-review-required') emitInfo('Application startup needs a separate review.');
    if (report.applied) emitSuccess('Gateway operation confirmed · ' + report.digest);
    else if (report.retainedStop) emitInfo('Preview only. Confirm with the same commits, --retained-stop ' + report.retainedStop + ' and --review ' + report.digest + '.');
    else if (revalidate) emitInfo('Preview only. Keep the same commits and confirm with --revalidate --review ' + report.digest + '.');
    else emitInfo('Preview only. Run the same command with --review ' + report.digest + ' to confirm.');
  } catch (error) {
    const message = (error as Error)?.message;
    if (/Unknown member: ['"]reloadCheckoutGateway['"]/.test(message ?? ''))
      emitError('The connected backend does not support checkout gateway reloads.');
    else if (review !== undefined && (isRequestTimeout(error) || isLostRpcAcknowledgement(error)))
      emitError('Gateway confirmation was lost. Inspect the gateway and request a fresh preview ' +
        (revalidate ? 'with --revalidate and ' : options.retainedStop ? 'with the same --retained-stop and ' : '') + 'without --review.', { outcome: 'unknown' });
    else emitError(message || 'Gateway operation unavailable.');
    process.exitCode = 1;
  } finally { await client.disconnect(); }
}

export async function stackConfirmStartCommand(project: string, stack: string, options: { release: string; manifest: string; nodeId: string; journalRun?: string[] }): Promise<void> {
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    const result = await service.confirmServingRelease({ project, stack, release: options.release, manifestSha256: options.manifest, nodeId: options.nodeId,
      ...(options.journalRun?.length && { journalRuns: options.journalRun }) });
    if (!emitJson(result)) emitSuccess(`Confirmed ${options.release} on ${options.nodeId} for ${project}/${stack}`);
  } catch (error) { reportLifecycleError(error, 'confirming the serving release', { project, stack, release: options.release }); }
  finally { await client.disconnect(); }
}

export async function stackConfirmStopCommand(project: string, stack: string, options: {
  operation: string; sourceNode: string; sourceHost: string;
}): Promise<void> {
  const client = createDaemonClient(undefined, 40_000);
  try {
    const { operation, sourceNode, sourceHost } = options;
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(operation) || !sourceNode || !sourceHost)
      throw Error('A full stop operation ID and the registered source are required');
    const registry = await client.service<IOmnitronNodesService>('OmnitronNodes');
    const projects = await client.service<IProjectRpcService>('OmnitronProject');
    const [nodes, state] = await Promise.all([registry.listNodes(), projects.getStack({ project, stack })]);
    const stop = state.stopOperation;
    const [node, ...duplicates] = nodes.filter(n => n.id === sourceNode);
    if (state.name !== stack || state.status !== 'stopped' || !stop || stop.id !== operation || stop.phase !== 'stopped' ||
        stop.supersededAt || stop.keepInfrastructure || !stop.nodes.length || stop.nodes.some(n => n.outcome !== 'stopped') ||
        !node || node.isLocal || duplicates.length || node.host !== sourceHost || !Number.isInteger(node.daemonPort) ||
        node.daemonPort < 1 || node.daemonPort > 65535 || nodes.filter(n => n.host === node.host && n.daemonPort === node.daemonPort).length !== 1)
      throw Error('The approved full stack stop and registered source could not be confirmed');
    const address = sourceHost + ':' + node.daemonPort;
    const matches = stop.nodes.filter(n => n.nodeId === sourceNode || n.authority?.nodeId === sourceNode || n.node === sourceNode || n.node === address);
    const [ack] = matches;
    if (matches.length !== 1 || !ack || ('nodeId' in ack && ack.nodeId !== sourceNode) ||
        ('authority' in ack && ack.authority?.nodeId !== sourceNode) || !ack.operationId || !ack.observedAt ||
        !(ack.node === sourceNode || ack.node === address || (ack.node === 'local' && ack.authority?.nodeId === sourceNode)))
      throw Error('The approved full stack stop has no unique acknowledgement from the registered source');
    if (!emitJson({ project, stack, sourceNode, sourceIp: sourceHost, operation }))
      log.success('Confirmed full stop ' + operation + ' on ' + sourceNode);
  } catch (error) {
    emitError(error);
    process.exitCode = 1;
  } finally { await client.disconnect(); }
}

export async function stackStatusCommand(projectName: string, stackName: string, waitHealthy?: string, review?: string): Promise<void> {
  if (review !== undefined && waitHealthy === undefined) throw Error('Use --deployment-review with --wait-healthy');
  const duration = waitHealthy === undefined ? 0 : readinessTimeout(waitHealthy);
  const client = createDaemonClient();
  try {
    const svc = await client.service<IProjectRpcService>('OmnitronProject');
    const read = () => svc.getStack({ project: projectName, stack: stackName });
    const stack = duration ? await waitForStackHealth(read, duration, message => {
      if (!isJsonMode()) emitInfo(message);
    }, review) : await read();
    if (isJsonMode()) { emitJson(stack); return; }

    const typeLabel = stack.type === 'local' ? 'local' : stack.type === 'remote' ? 'remote(ssh)' : 'cluster';
    note(
      [
        `${prism.bold(`${projectName}/${stack.name}`)}  ${prism.dim(typeLabel)}`,
        `Status: ${statusIcon(stack.status)} ${stack.status}`,
        ...(stack.selectedRelease ? ['Next launch: ' + stack.selectedRelease.id] : []),
        ...(stack.startedAt ? [`Started: ${stack.startedAt}`] : []),
        ...(stack.uptime > 0 ? [`Uptime: ${formatDuration(stack.uptime)}`] : []),
        // When this master took charge of it — not when it started.
        ...(stack.attachedAt ? [`Attached: ${stack.attachedAt}`] : []),
        ...(stack.portRange ? [`Ports: ${stack.portRange.start}–${stack.portRange.end}`] : []),
      ].join('\n'),
      'Stack'
    );

    const health = stackHealthReading(stack.health);
    log.info(`Health: ${health.label} — ${health.detail}`);
    for (const app of health.findings) for (const check of app.checks.filter(c => c.status !== 'pass'))
      log.warn(`${app.node}/${app.name}: ${check.message || check.name}`);

    for (const issue of stack.notUp ?? []) log.warn(`Not up: ${issue}`);

    if (stack.stopOperation) {
      const stop = stack.stopOperation;
      log.info(`Last stop: ${stop.phase}${stop.supersededAt ? ' (followed by a new start)' : ''} — ${stop.id}`);
      if (stop.error) log.warn(stop.error);
      for (const node of stop.nodes) log.info(`${node.node}: ${node.outcome}${node.authority ? ` · ${node.authority.clusterId} epoch ${node.authority.epoch} (${node.authority.nodeId})` : ''}${node.reason ? ` — ${node.reason}` : ''}`);
    }

    // Infrastructure
    const infraReady = stack.infrastructure.ready;
    log.info(`Infrastructure: ${infraReady ? prism.green('ready') : prism.yellow('not ready or incompletely observed')}`);
    for (const placement of stack.placements ?? []) {
      for (const reason of placement.errors) log.warn(`${placement.nodeKey}: ${reason}`);
    }
    for (const [name, svcInfo] of Object.entries(stack.infrastructure.services)) {
      const status = svcInfo.nativeStatus ?? svcInfo.status;
      const nativeHealth = svcInfo.health && svcInfo.health !== 'none' ? svcInfo.health : undefined;
      const verdict = svcInfo.status === 'error' ? 'error' : nativeHealth ?? status;
      const detail = [status, nativeHealth, svcInfo.provisioning && `setup ${svcInfo.provisioning}`].filter(Boolean).join(' · ');
      log.info(`  ${statusIcon(verdict)} ${name}${svcInfo.port ? ` :${svcInfo.port}` : ''} ${prism.dim(`(${svcInfo.containerName})`)} ${detail}${svcInfo.error ? ` — ${svcInfo.error}` : ''}`);
    }

    // Nodes
    if (stack.nodes.length > 0) {
      table({
        width: 'auto',
        data: stack.nodes.map((n) => ({
          status: n.connected ? prism.green('observed') : prism.yellow('unobserved'),
          host: `${n.host}:${n.port}`,
          role: n.daemonRole === 'slave' ? 'slave' : 'master',
          label: n.label ?? '',
          // Read off `pendingItems`, not `connected`. `connected` reports
          // whether the slave holds a PUSH channel to the master, and that
          // path has no production caller — replication runs the other way,
          // with the master pulling — so it is false on every healthy node
          // and this cell could never print «synced».
          // Read by the console's reading (`sync-reading.ts`): «N pending»
          // was the batch waiting for the next pull on a node keeping up —
          // nearly always non-zero — and a node falling behind (entries
          // waiting, `lastSyncAt` standing still) printed exactly the same.
          sync: n.syncStatus
            ? (() => {
                const finding = syncFinding(n.syncStatus);
                const words = syncWords(finding);
                const severity = syncSeverity(finding);
                return severity === 'success' ? prism.green(words) : severity === 'warning' ? prism.yellow(words) : prism.cyan(words);
              })()
            : '',
        })),
        columns: [
          { key: 'status', header: '', width: 3 },
          { key: 'host', header: 'Host', width: 20 },
          { key: 'role', header: 'Role', width: 8 },
          { key: 'label', header: 'Label', width: 12 },
          { key: 'sync', header: 'Sync', width: 14 },
        ],
      });
    }

    if (stack.placements?.length) {
      table({
        width: 'auto',
        data: stack.placements.flatMap(node => node.apps.map(app => ({
          node: node.nodeKey,
          app: app.name,
          state: node.appsObserved ? app.process?.status ?? 'absent' : 'unknown',
          placement: app.expected ? 'expected' : 'unexpected',
          instances: app.process ? String(app.process.instances) : '--',
          pid: app.process?.pid ? String(app.process.pid) : '--',
        }))),
        columns: [
          { key: 'node', header: 'Node', width: 24 },
          { key: 'app', header: 'App', width: 20 },
          { key: 'state', header: 'State', width: 12 },
          { key: 'placement', header: 'Placement', width: 12 },
          { key: 'instances', header: 'Instances', width: 10 },
          { key: 'pid', header: 'PID', width: 8 },
        ],
      });
    }

    // Apps
    if (stack.apps.length > 0) {
      const online = stack.apps.filter((a) => a.status === 'online').length;
      log.info(`\nApps (${online}/${stack.apps.length} online)`);
      table({
        width: 'auto',
        data: stack.apps.map((a) => ({
          status: a.status === 'online' ? prism.green('●') : a.status === 'crashed' || a.status === 'errored' ? prism.red('●') : prism.dim('○'),
          health: healthLabel(a.health),
          name: a.name,
          state: a.status,
          pid: a.pid ? String(a.pid) : '--',
          uptime: a.uptime > 0 ? formatDuration(a.uptime) : '--',
        })),
        columns: [
          { key: 'status', header: '', width: 3 },
          { key: 'health', header: 'Health', width: 16 },
          { key: 'name', header: 'App', width: 24 },
          { key: 'state', header: 'Status', width: 10 },
          { key: 'pid', header: 'PID', width: 8 },
          { key: 'uptime', header: 'Uptime', width: 10 },
        ],
      });
    }
  } catch (err) {
    emitError(err);
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}

/**
 * Report the end of a lifecycle command that did not return an answer.
 *
 * A timeout is not a failure. The daemon cancels nothing when the caller
 * stops waiting, so the stack is very likely still starting — saying
 * "Failed" here sends an operator to roll back work that is succeeding.
 * Observed exactly that: `stack start` reported failure at sixty seconds
 * and the six apps were all online twenty seconds later.
 *
 * The exit code stays non-zero, because "unknown" is not "fine", but the
 * message says which of the two it is.
 */
function reportLifecycleError(
  err: unknown,
  action: string,
  details: { project: string; stack: string; release?: string },
  inspectTransfers = false
): void {
  const scope = [details.project, details.stack].map(shellEscape).join(' ');
  const inspect = `Check \`omnitron stack ${inspectTransfers ? 'progress' : 'status'} ${scope}\` before retrying.`;
  if (isRequestTimeout(err)) {
    emitError(
      `Stopped waiting for ${action}. The daemon may still be working. ${inspect}`,
      { ...details, outcome: 'unknown', reason: 'client-timeout' }
    );
  } else if (isLostRpcAcknowledgement(err)) {
    emitError(`Acknowledgement unavailable for ${action}: ${(err as Error).message}. ${inspect}`,
      { ...details, outcome: 'unknown', reason: 'connection-lost' });
  } else {
    const reason = (err as { details?: { reason?: unknown } } | null)?.details?.reason;
    emitError(`Failed: ${(err as Error).message}`, typeof reason === 'string' && Object.hasOwn(stackStartRefusals, reason)
      ? { ...details, outcome: 'refused', reason } : details);
  }
  process.exitCode = 1;
}

function declarationRefreshCommand(project: string, stack: string, release?: string): string {
  return 'omnitron topology refresh ' + [project, stack].map(shellEscape).join(' ') +
    (release ? ' --release ' + shellEscape(release) : '');
}

export async function stackPlanRecoveryCommand(project: string, stack: string, release: string,
  options: { recoveryRelease: string; recoveryProbe: string; qaNode: string; issued?: string }): Promise<void> {
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    const issued = options.issued === undefined ? undefined : JSON.parse(await readFile(options.issued, 'utf8'));
    const definition = await service.planRecoveryQualification({ project, stack, release, recoveryRelease: options.recoveryRelease,
      probeCommit: options.recoveryProbe, qaNodeId: options.qaNode, ...(issued !== undefined && { issued }) });
    if (!emitJson(definition)) process.stdout.write(JSON.stringify(definition, null, 2) + '\n');
  } catch (error) {
    reportLifecycleError(error, 'planning recovery qualification', { project, stack, release });
  } finally { await client.disconnect(); }
}

interface RecoveryFlags {
  addApplication?: string;
  returnExpansion?: string;
  recoveryRelease?: string;
  recoveryRun?: string;
  recoveryProbe?: string;
}

function applicationSelection(options?: RecoveryFlags & { infrastructure?: string }): ApplicationChange | undefined {
  if (options?.addApplication === undefined && options?.returnExpansion === undefined) return undefined;
  const value = options.addApplication !== undefined ? { add: options.addApplication } : { returnOf: options.returnExpansion };
  if (!isApplicationChange(value) || (options.addApplication !== undefined && options.returnExpansion !== undefined) ||
      options.infrastructure !== 'preserve')
    throw Error('Use --infrastructure preserve and exactly one of --add-application or --return-expansion');
  return value;
}

export function recoverySelection(options?: RecoveryFlags): DeploymentRecoveryInput | undefined {
  if (options?.recoveryRelease === undefined && options?.recoveryRun === undefined && options?.recoveryProbe === undefined) return undefined;
  if (!options.recoveryRelease?.trim() || !options.recoveryRun?.trim() || !options.recoveryProbe || !/^[a-f0-9]{40}$/.test(options.recoveryProbe))
    throw Error('Supply --recovery-release, --recovery-run and a full Git SHA for --recovery-probe');
  return { release: options.recoveryRelease, runId: options.recoveryRun, probeCommit: options.recoveryProbe };
}

export async function prepareCapturedRelease(service: IProjectRpcService,
  pipelines: import('../shared/dto/services.js').IOmnitronPipelinesService,
  scope: { project: string; stack: string; release?: string },
  input: { buildRun: string; source: string; releaseRoot: string; fileTransfer?: string }) {
  const run = await pipelines.getRunStatus({ runId: input.buildRun });
  const build = run?.activity?.kind === 'build' ? run.activity : undefined;
  const request = preparationFromRun(run, { ...scope, runId: input.buildRun, release: scope.release ?? build?.releaseId ?? '' }, {
    sourceRoot: input.source, storeRoot: input.releaseRoot,
    ...(input.fileTransfer !== undefined && { fileTransferId: input.fileTransfer }),
  });
  const receipt = await service.prepareRemoteReleaseSource(request);
  assertPreparationReceipt(request, receipt, build?.projectCommit);
  return receipt;
}

export async function stackReleaseAdmissionCommand(project: string, stack: string, release: string, prepare: boolean,
  options: RecoveryFlags & { source?: string; releaseRoot?: string; manifest?: string; declarations?: string; nodeId?: string; prepared?: string;
    firstWrite?: boolean; verifyRun?: string; fileTransfer?: string; buildRun?: string; infrastructure?: string } = {}): Promise<void> {
  const client = createDaemonClient(undefined, options.verifyRun ? FIRST_WRITE_PHYSICAL_TIMEOUT_MS : LONG_REQUEST_TIMEOUT);
  try {
    const recovery = recoverySelection(options);
    const applicationChange = applicationSelection(options);
    const preserve = options.infrastructure === 'preserve';
    if (options.infrastructure !== undefined && (!preserve || recovery || prepare || options.prepared !== undefined ||
        options.firstWrite || options.verifyRun !== undefined || [options.source, options.releaseRoot, options.manifest, options.declarations, options.nodeId].some(value => value !== undefined)))
      throw Error('Use check-release --infrastructure preserve for a prepared replacement on the same node');
    if (options.buildRun !== undefined && (!options.buildRun || !prepare || !options.source || !options.releaseRoot ||
        [options.nodeId, options.manifest, options.declarations, options.prepared].some(v => v !== undefined)))
      throw Error('Use prepare-release --build-run with --source and --release-root. The build supplies both digests and the node ID');
    if (options.fileTransfer !== undefined && (!prepare || options.source === undefined || options.prepared !== undefined))
      throw Error('Use --file-transfer with prepare-release and a complete new remote source');
    if (recovery && (prepare || options.firstWrite || options.verifyRun !== undefined || options.prepared !== undefined ||
      [options.source, options.releaseRoot, options.manifest, options.declarations, options.nodeId].some(value => value !== undefined)))
      throw Error('Use recovery options only for a deployment admission check');
    if ((options.firstWrite || options.verifyRun !== undefined) && (!options.firstWrite || prepare || options.prepared !== undefined))
      throw Error('Use check-release --first-write with an optional --verify-run ID');
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    if (options.buildRun !== undefined) {
      const pipelines = await client.service<import('../shared/dto/services.js').IOmnitronPipelinesService>('OmnitronPipelines');
      const receipt = await prepareCapturedRelease(service, pipelines, { project, stack, release }, {
        buildRun: options.buildRun, source: options.source!, releaseRoot: options.releaseRoot!,
        ...(options.fileTransfer !== undefined && { fileTransfer: options.fileTransfer }),
      });
      if (!emitJson(receipt)) emitSuccess('Prepared remote release ' + receipt.release + ' on ' + receipt.nodeId + ' (' + receipt.digest + ')');
      return;
    }
    if (options.firstWrite) {
      const report = await service.inspectFirstWrite({ project, stack, release, ...(options.verifyRun !== undefined && { verifyRunId: options.verifyRun }) });
      process.exitCode = 1; // The read may succeed while first-write admission is still withheld.
      if (!emitJson(report)) {
        emitInfo(`Owner ${report.owner.nodeId}, ${report.owner.phase}, execution revision ${report.owner.revision}`);
        for (const app of report.owner.apps) emitInfo(app.name + ' generation ' + app.generation + ' artifact ' + app.artifactSha256);
        emitInfo(report.physical.state === 'verified-closed-copy'
          ? 'Verified closed copy ' + report.physical.evidence.proofDigest + ' at stop ' + report.physical.evidence.sourceStop : report.physical.reason);
        for (const item of report.missing) emitInfo(item.reason);
        emitError('Production write admission is withheld', { project, stack, release });
      }
      return;
    }
    if (options.prepared !== undefined || [options.source, options.releaseRoot, options.manifest, options.declarations, options.nodeId].some(value => value !== undefined)) {
      const selection = [options.source, options.releaseRoot, options.manifest, options.declarations, options.nodeId];
      if (options.prepared !== undefined && selection.some(value => value !== undefined))
        throw Error('Choose a prepared source digest or a complete new source');
      if (options.prepared === undefined && (!prepare || !selection.every(value => typeof value === 'string' && value.length > 0)))
        throw Error('New remote sources require prepare-release with --source, --release-root, --manifest, --declarations and --node-id');
      const receipt: import('../shared/dto/project.js').RemoteReleasePreparationResult = options.prepared !== undefined
        ? await service.checkRemoteReleaseSource({ project, stack, release, digest: options.prepared })
        : await service.prepareRemoteReleaseSource({ project, stack, release, ...(options.fileTransfer !== undefined && { fileTransferId: options.fileTransfer }),
          input: { sourceRoot: options.source!, storeRoot: options.releaseRoot!,
          manifestSha256: options.manifest!, declarationsSha256: options.declarations!, nodeId: options.nodeId! } });
      if (options.fileTransfer !== undefined && receipt.publication?.fileTransferId !== options.fileTransfer)
        throw Error('The controller did not confirm the requested Files publication');
      if (!emitJson(receipt)) emitSuccess('Prepared remote release ' + receipt.release + ' on ' + receipt.nodeId + ' (' + receipt.digest + ')');
      return;
    }
    const report = await service.checkRelease({ project, stack, release, prepare, ...(recovery && { recovery }),
      ...(applicationChange && { applicationChange }),
      ...(preserve && { infrastructure: 'preserve' as const }) });
    if (report.ok && preserve) requireApplicationReview(report, project, stack, release, applicationChange);
    const confirmed = reviewedDeploymentRecovery(report, recovery);
    const accepted = report.ok || (prepare && report.state === 'requires-stop');
    if (!accepted) process.exitCode = 1;
    const action = report.ok && report.deployment ? releaseDeploymentCommand(project, stack, release, report.deployment.digest, confirmed, preserve, applicationChange)
      : report.declarations === 'refresh-required' ? declarationRefreshCommand(project, stack, release) : undefined;
    if (!emitJson({ project, stack, release, ...(prepare && { prepared: accepted }), ...report, ...(action && { action }) })) {
      if (accepted) emitSuccess(report.because);
      else emitError(report.because, { project, stack, release });
      if (report.migrationHistory) emitInfo(migrationHistoryAdvice(report.migrationHistory));
      if (preserve && report.deployment) printReplacementSummary(project, stack, report.deployment);
      if (report.deployment) emitInfo(`Node ${report.deployment.nodeId}. Return release: ${report.deployment.rollback.release}. Administrator: ${action}`);
      else if (action) emitInfo(`${report.declarationReason ?? 'Candidate declarations require refresh'}. Administrator: ${action}`);
    }
  } catch (error) {
    if (options.firstWrite) {
      emitError('First-write inspection unavailable. ' + (error as Error).message,
        { project, stack, release, outcome: 'unverified', writeAdmission: 'withheld' });
      process.exitCode = 1;
    } else reportLifecycleError(error, prepare ? 'preparing the release' : 'checking release admission', { project, stack, release });
  } finally { await client.disconnect(); }
}

export async function stackPrepareRehearsalCommand(project: string, stack: string, release: string,
  options: { verifyRun: string; operation?: string; review?: string }) {
  const client = createDaemonClient(undefined, FIRST_WRITE_PHYSICAL_TIMEOUT_MS * 3);
  const operationId = options.operation ?? randomUUID();
  const scope = { project, stack, release, verifyRunId: options.verifyRun, operationId };
  try {
    if (options.review !== undefined && !options.operation) throw Error('Confirmation requires the operation ID from the review');
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    const result = await service.prepareRehearsal({ ...scope, ...(options.review !== undefined && { review: options.review }) });
    if (!emitJson(result)) {
      emitInfo('Receiver ' + result.plan.receiver.nodeId + ', ' + result.plan.logicalBytes + ' logical bytes, stop ' + result.plan.sourceStop);
      emitInfo('Candidate manifest ' + result.plan.manifestSha256 + ', operation ' + operationId);
      if (result.state === 'prepared') {
        emitSuccess('Private data pair prepared. Production writes remain withheld.');
        for (const copy of result.receipt.copies) emitInfo(copy.tag + ' ' + copy.device + '/' + copy.inode + ' ' + copy.generation);
      } else {
        emitInfo('To create this pair, run omnitron stack prepare-rehearsal ' + [project, stack, release].map(shellEscape).join(' ') +
          ' --verify-run ' + shellEscape(options.verifyRun) + ' --operation ' + shellEscape(operationId) + ' --review ' + shellEscape(result.plan.digest));
      }
    }
  } catch (error) {
    emitError('Private data preparation was not confirmed. ' + (error as Error).message,
      { ...scope, outcome: options.review === undefined ? 'unreviewed' : 'unconfirmed', writeAdmission: 'withheld' });
    process.exitCode = 1;
  } finally { await client.disconnect(); }
}

function requireApplicationReview(report: ReleaseAdmission, project: string, stack: string, release: string,
  change?: ApplicationChange, expected?: string) {
  const plan = report.deployment, proof = plan?.preservation;
  if (!isDeepStrictEqual(change, plan?.applicationPlan?.change))
    throw Error('The controller did not confirm the requested application change');
  if (!report.ok || !plan || plan.project !== project || plan.stack !== stack || plan.release !== release ||
      (expected && plan.digest !== expected) || plan.postWriteRecovery || proof?.mode !== 'applications-only' ||
      proof.continuity !== 'interrupted' || proof.forward === proof.rollback || plan.stop?.containers?.length !== 0 ||
      !plan.stop.retainedContainers?.length || !plan.stop.applications?.length ||
      ![plan.digest, plan.stop.digest, proof.sourcePlacement, proof.inventory, proof.owner, proof.infrastructure, proof.forward, proof.rollback]
        .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))
    throw Error('No matching application-only replacement review. Inspect check-release --infrastructure preserve before starting.');
}

function releaseDeploymentCommand(project: string, stack: string, release: string, digest: string, recovery?: DeploymentRecoveryInput,
  preserve = false, change?: ApplicationChange): string {
  return 'omnitron stack start ' + [project, stack].map(shellEscape).join(' ') + ' --release ' + shellEscape(release) + ' --deployment-review ' + shellEscape(digest) +
    (change ? 'add' in change ? ' --add-application ' + shellEscape(change.add) : ' --return-expansion ' + shellEscape(change.returnOf) : '') +
    (recovery ? ' --recovery-release ' + shellEscape(recovery.release) + ' --recovery-run ' + shellEscape(recovery.runId) +
      ' --recovery-probe ' + shellEscape(recovery.probeCommit) : '') + (preserve ? ' --infrastructure preserve' : '') + ' --wait-healthy 120';
}

export async function stackRehearseMigrationsCommand(project: string, stack: string, release: string,
  options: { operation: string; app: string; review?: string }) {
  const client = createDaemonClient(undefined, FIRST_WRITE_PHYSICAL_TIMEOUT_MS * 4);
  const scope = { project, stack, release, operationId: options.operation, app: options.app };
  try {
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    const result = await service.rehearseMigrations({ ...scope, ...(options.review !== undefined && { review: options.review }) });
    if (result.state === 'refused' || result.state === 'unconfirmed') process.exitCode = 1;
    if (!emitJson(result)) {
      emitInfo('Private PostgreSQL ' + result.plan.database + ', candidate archive ' + result.plan.archiveSha256);
      if (result.state === 'awaiting-confirmation') {
        emitInfo('Expected additions: ' + result.plan.added.join(', '));
        emitInfo('To execute: omnitron stack rehearse-migrations ' + [project, stack, release].map(shellEscape).join(' ') +
          ' --operation ' + shellEscape(options.operation) + ' --app ' + shellEscape(options.app) + ' --review ' + shellEscape(result.plan.digest));
      } else if (result.state === 'verified') emitSuccess('Complete private history verified: ' + result.receipt.after.length + ' migrations. Production writes remain withheld.');
      else emitError(result.reason, scope);
    }
  } catch (error) {
    emitError('Private migration trial was not confirmed. ' + (error as Error).message, { ...scope, writeAdmission: 'withheld' });
    process.exitCode = 1;
  } finally { await client.disconnect(); }
}

export function printReplacementSummary(projectName: string, stackName: string,
  { nodeId, release, stop, rollback, applicationPlan }: import('../shared/dto/project.js').RemoteReleaseDeployment) {
  emitInfo(`${projectName}/${stackName} · ${nodeId} · ${release}`);
  const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  emitInfo(`Stop · ${count(stop.applications.length, 'application')} · ${count(stop.containers.length, 'container')}`);
  if (stop.applications.length) emitInfo('Applications · ' + stop.applications.join(', '));
  if (applicationPlan) {
    emitInfo('Current · ' + applicationPlan.current.join(', '));
    emitInfo('Next · ' + applicationPlan.next.join(', '));
    emitInfo('Rollback · ' + applicationPlan.rollback.join(', '));
  }
  if (stop.containers.length) emitInfo('Containers · ' + stop.containers.join(', '));
  if (stop.retainedContainers?.length) emitInfo('Applications will be interrupted. Retained containers · ' + stop.retainedContainers.join(', '));
  emitInfo(`Return release · ${rollback.release}`);
}

export async function stackStartCommand(
  projectName: string,
  stackName: string,
  opts?: import('../shared/dto/project.js').StackStartOptions & RecoveryFlags & { dryRun?: boolean; prepared?: string; deploymentReview?: string; waitHealthy?: string },
): Promise<void> {
  const preserveWait = opts?.waitHealthy !== undefined && opts.deploymentReview === undefined;
  if (preserveWait && (!opts.workingTree || opts.infrastructure !== 'preserve' || !/^[a-f0-9]{64}$/.test(opts.review ?? '') ||
      opts.dryRun || opts.release !== undefined || opts.prepared !== undefined || opts.reinstall || opts.allowDirty))
    throw Error('Use --wait-healthy with --deployment-review or a local --working-tree --infrastructure preserve --review DIGEST after --keep-infrastructure');
  const duration = opts?.waitHealthy === undefined ? 0 : readinessTimeout(opts.waitHealthy);
  // Only an actual start can include restoration of a persistent data set.
  // The recipient and controller enforce the shorter per-service deadlines.
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT + (opts?.dryRun || opts?.infrastructure === 'preserve' ? 0 : MAX_STARTUP_MS));
  try {
    const svc = await client.service<IProjectRpcService>('OmnitronProject');
    const recovery = recoverySelection(opts);
    const applicationChange = applicationSelection(opts);
    if (applicationChange && !opts?.deploymentReview) throw Error('Use the application change with its exact --deployment-review');
    if (recovery && (!opts?.release || (!opts.dryRun && !opts.deploymentReview) || opts.prepared !== undefined ||
      opts.review !== undefined || opts.workingTree || opts.allowDirty || opts.reinstall || opts.infrastructure !== undefined))
      throw Error('Use recovery options with --release and either --dry-run or --deployment-review');
    if (opts?.deploymentReview !== undefined && (!opts.release || !/^[a-f0-9]{64}$/.test(opts.deploymentReview) || opts.dryRun ||
        opts.review || opts.prepared || opts.workingTree || opts.allowDirty || opts.reinstall || (opts.infrastructure !== undefined && opts.infrastructure !== 'preserve')))
      throw Error('Use --deployment-review only with the exact --release from check-release');
    const applicationReview = opts?.infrastructure === 'preserve' && !!opts.deploymentReview;
    if (applicationReview) {
      const plan = await svc.checkRelease({ project: projectName, stack: stackName, release: opts.release!, infrastructure: 'preserve',
        ...(applicationChange && { applicationChange }) });
      requireApplicationReview(plan, projectName, stackName, opts.release!, applicationChange, opts.deploymentReview);
    }
    let admitted: ReleaseAdmission | undefined;
    if (opts?.dryRun && opts.release && !opts.infrastructure && !opts.prepared && !opts.workingTree && !opts.allowDirty && !opts.reinstall && !opts.review) {
      admitted = await svc.checkRelease({ project: projectName, stack: stackName, release: opts.release, ...(recovery && { recovery }) });
      const confirmed = reviewedDeploymentRecovery(admitted, recovery);
      if (recovery || admitted.deployment || admitted.state === 'replacement-unavailable') {
        const action = admitted.ok && admitted.state !== 'replacement-unavailable' && admitted.deployment &&
          /^[a-f0-9]{64}$/.test(admitted.deployment.digest) &&
          releaseDeploymentCommand(projectName, stackName, opts.release, admitted.deployment.digest, confirmed);
        const refusal = !admitted.ok && admitted.because || 'The controller did not confirm a complete replacement review.';
        if (!action) process.exitCode = 1;
        if (!(action ? emitJson({ ...admitted, action }) : emitJson({ ...admitted, ok: false }, refusal))) {
          if (admitted.deployment && action) {
            printReplacementSummary(projectName, stackName, admitted.deployment);
            emitInfo(action);
          } else {
            emitError(refusal);
            if (admitted.migrationHistory) emitInfo(migrationHistoryAdvice(admitted.migrationHistory));
          }
        }
        return;
      }
    }
    if (opts?.infrastructure !== undefined && !['preserve', 'reconcile'].includes(opts.infrastructure)) throw Error('Use --infrastructure preserve or reconcile');
    if (opts?.dryRun && opts.review) throw Error('Use --review when executing a previously inspected start');
    if (opts?.dryRun && opts.infrastructure === 'reconcile') throw Error('Start --dry-run reviews preservation; reconcile requires a separately approved infrastructure change');
    if (opts?.prepared !== undefined && (!opts.dryRun || !opts.release || opts.workingTree || opts.allowDirty || opts.reinstall))
      throw Error('A prepared remote source is for --dry-run with the exact --release; activation requires a separate handoff');
    const review = opts?.prepared !== undefined
      ? await svc.reviewPreparedStackStart({ project: projectName, stack: stackName, release: opts.release!, digest: opts.prepared })
      : opts?.dryRun || (opts?.infrastructure === 'preserve' && !applicationReview)
        ? await svc.reviewStackStart({ project: projectName, stack: stackName,
          ...(preserveWait ? { workingTree: true } : opts), infrastructure: 'preserve' }) : null;
    const scope = { project: projectName, stack: stackName, ...(opts?.release && { release: opts.release }) };
    const preservation = review && readPreservationReview(review, { ...scope,
      ...(opts?.prepared !== undefined && { prepared: opts.prepared }), ...(opts?.workingTree && { workingTree: true }) }, admitted);
    if (opts?.dryRun) {
      if (!review || !preservation || !Array.isArray(review.targets)) throw Error('The controller returned no preservation review. No start was requested.');
      const refusal = preservation.status === 'verified' ? undefined : [preservation.summary, ...preservation.reasons].join('\n');
      if (refusal) process.exitCode = 1;
      const refresh = preservation.matches && review.targets.find(target => target?.refreshDeclarations)?.refreshDeclarations;
      const action = refresh && declarationRefreshCommand(projectName, stackName, refresh.release);
      if (!emitJson({ ...review, digest: refusal ? null : review.digest, preservation, ...(action && { action }) }, refusal)) {
        if (refusal) emitError(refusal);
        else emitSuccess(preservation.summary);
        for (const target of review.targets) {
          if (!target) continue;
          if (target.applicationOnly) emitInfo(`${target.node}: application launch only. Infrastructure is managed separately.`);
          for (const check of target.infrastructure?.checks ?? []) {
            if (check.state === 'pass') emitInfo(`${target.node}: ${check.resource}: ${check.state}: ${check.message}`);
          }
        }
        if (action) emitInfo('Administrator: ' + action);
        if (!refusal) emitInfo(`Review digest: ${review.digest}`);
      }
      return;
    }
    if (opts?.infrastructure === 'preserve' && !applicationReview && (preservation?.status !== 'verified' || !review?.digest || (opts.review !== undefined && opts.review !== review.digest))) {
      const reason = review?.targets.some(target => target.refreshDeclarations) ? 'declarations-refresh-required' : 'infrastructure-review-changed';
      throw Errors.conflict(['Current infrastructure or launch differs from the review; no start was requested. Inspect again, or reconcile separately.',
        ...(preservation?.reasons ?? [])].join('\n'), { reason });
    }
    const read = () => svc.getStack({ project: projectName, stack: stackName });
    const bind = preserveWait && review ? preservedHealthReader(await read(), review) : undefined;
    emitStep(`Starting stack ${projectName}/${stackName}...`);

    const start = () => opts?.deploymentReview
      ? svc.deployReviewedRelease({ project: projectName, stack: stackName, release: opts.release!, review: opts.deploymentReview, ...(recovery && { recovery }),
        ...(applicationChange && { applicationChange }),
        ...(applicationReview && { infrastructure: 'preserve' as const }) })
      : svc.startStack({
      project: projectName,
      stack: stackName,
      ...(opts?.allowDirty === true ? { allowDirty: true } : {}),
      ...(opts?.release ? { release: opts.release } : {}),
      ...(opts?.workingTree === true ? { workingTree: true } : {}),
      ...(opts?.reinstall === true ? { reinstall: true } : {}),
      ...(opts?.infrastructure && { infrastructure: opts.infrastructure }),
      ...(review?.digest ? { review: opts?.review ?? review.digest } : opts?.review ? { review: opts.review } : {}),
    });
    let observationsAvailable = true;
    const started = await observeStackStart(scope, start,
      () => svc.getDeployProgress({ project: projectName, stack: stackName }), (_all, changed, available) => {
        if (isJsonMode()) return;
        if (!available && observationsAvailable) log.warn('Transfer observations unavailable. Waiting for the stack reply.');
        observationsAvailable = available;
        for (const row of changed) emitInfo(`${row.node}  ${row.app}  ${row.status}  ${row.message}`);
      }, 3000, LONG_REQUEST_TIMEOUT);
    const stack = duration && readStackStart(started).confirmed
      ? await waitForStackHealth(bind ? bind(started, read) : read, duration, message => {
          if (!isJsonMode()) emitInfo(message);
        }, opts?.deploymentReview)
      : started;
    const { confirmed, outcome, online, total, issues } = readStackStart(stack);
    if (opts?.infrastructure === 'preserve' && stack.infrastructureMode !== 'preserve') throw Error('Daemon did not confirm preservation authority; inspect the start operation before retrying');
    if (!confirmed) process.exitCode = 1;
    if (emitJson({
      project: projectName,
      stack: stackName,
      action: 'started',
      outcome,
      status: stack.status,
      apps: stack.apps,
      online,
      total,
      infrastructure: stack.infrastructure,
      infrastructureMode: stack.infrastructureMode,
      ...(bind && confirmed && { stopOperationId: stack.stopOperation?.id, infrastructureReview: stack.infrastructureReview }),
      ...(duration && { health: stack.health, deploymentOperation: stack.deploymentOperation, launchConfirmation: stack.launchConfirmation }),
      ...(stack.notUp?.length ? { notUp: stack.notUp } : {}),
      ...(issues.length ? { issues } : {}),
    })) return;

    if (confirmed) {
      emitSuccess(`Stack ${projectName}/${stackName} started — ${online}/${total} apps online`);
      if (bind) emitInfo('Stable health confirmed after retained stop ' + stack.stopOperation?.id);
    } else {
      emitError(
        `Stack ${projectName}/${stackName}: ${online}/${total} apps online. ${issues.join('; ')}. ` +
          `Check \`omnitron stack diagnose ${projectName} ${stackName}\` for details.`,
        { project: projectName, stack: stackName, online, total, issues },
      );
    }

    if (stack.infrastructure.ready) {
      const svcNames = Object.keys(stack.infrastructure.services);
      if (svcNames.length > 0) {
        emitInfo(`Infrastructure: ${svcNames.join(', ')}`);
      }
    }
  } catch (err) {
    reportLifecycleError(err, `stack ${projectName}/${stackName} to start`, {
      project: projectName,
      stack: stackName,
    }, !preserveWait);
  } finally {
    await client.disconnect();
  }
}

export async function stackResumeCommand(project: string, stack: string): Promise<void> {
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    emitStep(`Resuming the installed allocation for ${project}/${stack}…`);
    const result = await service.resumeInstalledStack({ project, stack });
    if (result.outcome !== 'running') process.exitCode = 1;
    if (emitJson(result)) return;
    emitInfo(`${project}/${stack} · ${result.outcome} · operation ${result.operationId}`);
    for (const node of result.nodes) {
      emitInfo([node.node, node.outcome, node.apps?.join(', '), node.reason].filter(Boolean).join(' · '));
    }
    if (result.outcome !== 'running') emitInfo('Inspect the node outcomes before planning another recovery.');
  } catch (error) {
    reportLifecycleError(error, `installed applications in ${project}/${stack} to resume`, { project, stack });
  } finally {
    await client.disconnect();
  }
}

export async function stackStopCommand(projectName: string, stackName: string, options: {
  dryRun?: boolean; review?: string; keepInfrastructure?: boolean; forRuntime?: string; backupWindowMinutes?: string;
} = {}): Promise<void> {
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  let control: Awaited<ReturnType<typeof privateControlClient<BackendControlService>>> | undefined;
  try {
    const svc = await client.service<IProjectRpcService>('OmnitronProject');
    const target = options.forRuntime;
    const minutes = Number(options.backupWindowMinutes ?? '15');
    if (options.backupWindowMinutes !== undefined && target === undefined) throw Error('--backup-window-minutes requires --for-runtime');
    if (target !== undefined && (!/^[a-f0-9]{64}$/.test(target) || !options.keepInfrastructure ||
        !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 60 || (!options.dryRun && !options.review)))
      throw Error('--for-runtime requires an exact artifact SHA-256, --keep-infrastructure, a reviewed stop and a 1–60 minute window');
    if (options.dryRun && options.review !== undefined) throw new Error('Use --review when executing a previously inspected stop');
    const scope = { project: projectName, stack: stackName, ...(options.keepInfrastructure && { keepInfrastructure: true }) };
    const report = options.dryRun || options.keepInfrastructure ? await svc.reviewStackStop(scope) : null;
    if (options.keepInfrastructure && report?.keepInfrastructure !== true)
      throw new Error('The controller did not confirm infrastructure preservation; no stop was requested. Update the controller before using --keep-infrastructure.');
    if (!options.dryRun && report?.targets?.some(item => item.coldGateway) && !options.review)
      throw Error('A cold gateway stop requires --dry-run, independent confirmation of the retained inventory and an explicit --review.');
    if (!options.dryRun && options.keepInfrastructure && (!report?.digest || (options.review !== undefined && options.review !== report.digest)))
      throw new Error('The current application-only stop could not be confirmed against the reviewed footprint; no stop was requested. Inspect the stack again.');
    let infrastructure;
    if (target) {
      const { socket } = await (await client.service<BackendRpcService>('OmnitronBackend')).controlAddress();
      control = await privateControlClient<BackendControlService>(socket, 'OmnitronBackendControl', (minutes + 1) * 60_000);
      const status = await control.service.status();
      if (status.applicationStopBackupWindowProtocol !== 1) throw Error('Update the serving backend to support the reviewed backup window before stopping applications');
      const { reviewStackStopRuntime } = await import('./runtime-update.js');
      infrastructure = await reviewStackStopRuntime(target, status);
    }
    if (options.dryRun && report) {
      if (!report.digest) process.exitCode = 1;
      if (emitJson(target ? { ...report, backupWindow: { target, minutes, infrastructure } } : report)) return;
      if (infrastructure) emitInfo(`Cold-start preview confirmed ${infrastructure.containers.length} retained containers for runtime ${target}`);
      if (target) emitInfo(`Host backups will be held for runtime ${target} for up to ${minutes} minutes after admission`);
      for (const item of report.targets) if (item.coldGateway)
        emitInfo('Cold gateway inventory ' + item.inventorySha256 + '. Check the full container inventory against the prior allocation before --review.');
      for (const item of report.targets) {
        emitInfo(item.reason ? `${item.node} · ${item.reason}` :
          `${item.node} · ${item.runtime ? `${item.runtime.project}/${item.runtime.stack}` : 'infrastructure only'} · applications: ${item.applications?.join(', ') || 'none'} · containers ${options.keepInfrastructure ? 'kept' : 'removed'}: ${item.containers?.join(', ') || 'none'}`);
      }
      if (report.digest) emitInfo(`Review digest: ${report.digest}`);
      return;
    }
    const review = options.review ?? report?.digest;
    emitStep(`Stopping ${options.keepInfrastructure ? 'applications in' : 'stack'} ${projectName}/${stackName}...`);
    let transferred: { id: string; target: string; digest: string } | undefined;
    const stopForRuntime = async (service: BackendControlService) => {
      const id = randomUUID();
      try {
        await service.backupWindowAcquire({ id, callerPid: process.pid, project: projectName, stack: stackName, review: options.review!, target: target!, minutes });
        const stopped = await svc.stopStackForRuntime({ project: projectName, stack: stackName, review: options.review!, backupWindowId: id });
        if (stopped.status !== 'stopped' || stopped.stopOperation?.phase !== 'stopped' || !stopped.stopOperation.keepInfrastructure ||
            stopped.stopOperation.backupWindow?.id !== id || stopped.stopOperation.backupWindow.target !== target)
          throw Error('The serving controller did not confirm the reviewed application stop');
        emitStep('Applications stopped. Keep this command running while preparing and applying the reviewed native update in another terminal.');
        const window = await service.backupWindowWait({ id });
        if (window.state !== 'transferred') throw Error(`Applications stopped. The backup window ended (${window.state}) before native admission. Inspect stack and update status.`);
        transferred = { id, target: target!, digest: window.digest };
        return stopped;
      } finally {
        if (!transferred) await service.backupWindowRelease({ id });
      }
    };
    // The foreground handoff can pin an installed target before a durable
    // update plan exists. Normal updates must still be able to take it over.
    const handoff = control?.service;
    const result = handoff
      ? await withKernelFileLock(join(OMNITRON_HOME, 'runtime', 'backup-window.lock'), () => stopForRuntime(handoff), 0)
      : await svc.stopStack({ ...scope, ...(review !== undefined && review !== null && { review }) });
    if (result.status !== 'stopped' || result.stopOperation?.phase !== 'stopped') throw new Error('Daemon did not confirm the complete stack stop');
    if (options.keepInfrastructure && result.stopOperation.keepInfrastructure !== true)
      throw new Error('Daemon did not confirm infrastructure preservation. Inspect the stop operation before retrying.');
    if (emitJson({ project: projectName, stack: stackName, action: 'stopped', operation: result.stopOperation, ...(transferred && { backupWindow: transferred }) })) return;
    for (const node of result.stopOperation.nodes) emitInfo(`${node.node}: ${node.outcome}${node.authority ? ` · ${node.authority.clusterId} epoch ${node.authority.epoch} (${node.authority.nodeId})` : ''}${node.observedAt ? ` at ${node.observedAt}` : ''}`);
    emitSuccess(options.keepInfrastructure ? `Applications in ${projectName}/${stackName} stopped; infrastructure retained` : `Stack ${projectName}/${stackName} stopped`);
  } catch (err) {
    reportLifecycleError(err, `stack ${projectName}/${stackName} to stop`, {
      project: projectName,
      stack: stackName,
    });
  } finally {
    try { await control?.close(); } finally { await client.disconnect(); }
  }
}

/** Why these `stack account` options say no one thing to do — or `null`. */
export function accountOptionsRefusal(options: {
  username?: string;
  show?: string;
  remove?: string;
  census?: boolean;
  leftovers?: boolean | string;
  also?: string;
  id?: string;
  role?: string;
  displayName?: string;
  vaultKey?: string;
}): string | null {
  const modes = [
    ...(['username', 'show', 'remove'] as const).filter((m) => options[m] !== undefined),
    ...(options.census ? ['census'] : []),
    ...(options.leftovers !== undefined && options.leftovers !== false ? ['leftovers'] : []),
  ];
  if (modes.length !== 1) {
    return 'Say exactly one of --username <name> (make), --show <name>, --remove <name> --id <uuid>, --census, --leftovers';
  }
  const extras = options.id !== undefined || options.role !== undefined || options.displayName !== undefined || options.vaultKey !== undefined;
  if (options.census && extras) return '--census takes nothing else';
  if (options.leftovers && extras) return '--leftovers takes nothing but its mode and --also';
  if (
    options.leftovers !== undefined &&
    options.leftovers !== true &&
    options.leftovers !== 'census' &&
    options.leftovers !== 'rehearse' &&
    options.leftovers !== 'apply'
  ) {
    return `--leftovers takes census, rehearse or apply — '${String(options.leftovers)}' is not asked for from here`;
  }
  if (options.also !== undefined && !options.leftovers) return '--also goes with --leftovers';
  if (options.remove !== undefined && !options.id) return '--remove needs --id <uuid> — the id --show prints';
  if (options.remove === undefined && options.id !== undefined) return '--id goes with --remove';
  if (options.username === undefined && (options.role !== undefined || options.displayName !== undefined)) {
    return '--role and --display-name go with --username';
  }
  if (options.show !== undefined && options.vaultKey !== undefined) return '--vault-key goes with --username or --remove';
  return null;
}

/**
 * `omnitron stack maintenance <project> <stack> [status|on|off]` — the stack's
 * maintenance lock at its gateway, as the gateway enforces it. `on` holds the
 * platform for `--minutes` (default 15, at most 60) and lets go by itself;
 * `off` lets go now — also a lock a failed deployment left behind.
 */
export async function stackMaintenanceCommand(
  projectName: string,
  stackName: string,
  action: string | undefined,
  options: { minutes?: string; userHold?: string },
): Promise<void> {
  const verb = (action ?? 'status') as import('../shared/dto/project.js').StackMaintenanceRequest['action'];
  const reviewed = ['review', 'hold', 'verify', 'release'].includes(verb);
  if (reviewed && (!options.userHold || !isJsonMode() || options.minutes !== undefined))
    throw Error('Use --json with the reviewed --user-hold selector only');
  if (!reviewed && (options.userHold !== undefined || !['status', 'on', 'off'].includes(verb))) {
    emitError(`'${action}' is not a maintenance action — status, on or off`, { project: projectName, stack: stackName });
    process.exitCode = 1;
    return;
  }
  const minutes = options.minutes === undefined ? undefined : Number(options.minutes);
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const svc = await client.service<IProjectRpcService>('OmnitronProject');
    if (!reviewed && verb !== 'status') {
      emitStep(verb === 'on' ? `Holding ${projectName}/${stackName} for ${minutes ?? 15} min…` : `Letting ${projectName}/${stackName} go…`);
    }
    const state = await svc.stackMaintenance({
      project: projectName,
      stack: stackName,
      action: verb,
      ...(options.userHold && { userHold: options.userHold }),
      ...(minutes !== undefined ? { minutes } : {}),
    });
    if (emitJson(state)) return;
    if (state.active) {
      log.warn(
        `${state.where}: HELD (${state.reason ?? 'unknown'})` +
          (state.retryAfter !== null ? ` — callers are told to retry in ${state.retryAfter} s` : '') +
          (state.message ? ` — «${state.message}»` : ''),
      );
      if (state.reason === 'admin') emitInfo('The administrators\' mode is switched in /admin, not from here.');
    } else if (state.notice) {
      emitInfo(`${state.where}: open; maintenance (${state.notice.reason}) announced in ${state.notice.startsIn} s`);
    } else {
      emitSuccess(`${state.where}: open`);
    }
  } catch (err) {
    emitError(err instanceof Error ? err.message : String(err), { project: projectName, stack: stackName });
    process.exitCode = 1;
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}

/**
 * `omnitron stack account` — accounts on a remote stack's stand, by the
 * project's own tool on the node:
 *
 *   --username <name>          make one; its password goes to the daemon's
 *                              vault, and the command that reads it is
 *                              printed — never the password
 *   --show <name>              what the stand holds under a name
 *   --remove <name> --id <id>  take one away, with its password in the vault
 */
export async function stackAccountCommand(
  projectName: string,
  stackName: string,
  options: {
    username?: string;
    show?: string;
    remove?: string;
    census?: boolean;
    leftovers?: boolean | string;
    also?: string;
    id?: string;
    role?: string;
    displayName?: string;
    vaultKey?: string;
  },
): Promise<void> {
  const refusal = accountOptionsRefusal(options);
  if (refusal) {
    emitError(refusal, { project: projectName, stack: stackName });
    process.exitCode = 1;
    return;
  }

  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  const name = options.username ?? options.show ?? options.remove ?? 'accounts';
  try {
    const svc = await client.service<IProjectRpcService>('OmnitronProject');
    if (options.leftovers) {
      const mode = options.leftovers === 'rehearse' || options.leftovers === 'apply' ? options.leftovers : 'census';
      const also = (options.also ?? '').split(',').map((u) => u.trim()).filter(Boolean);
      const what =
        mode === 'census'
          ? 'census of what the probes left'
          : mode === 'rehearse'
            ? 'rehearsal of removing what the probes left'
            : 'removal of what the probes left';
      emitStep(
        `Taking the ${what} on ${projectName}/${stackName} — the project's tool, on the node; ` +
          `${mode === 'apply' ? 'committed only where nothing of somebody who stays would go' : 'nothing is removed'}…`,
      );
      const found = await svc.probeLeftovers({ project: projectName, stack: stackName, mode, ...(also.length > 0 ? { also } : {}) });
      if (emitJson(found)) return;
      // The tool's own words: it names what it would take and what holds each
      // back, and omnitron knows none of its questions.
      for (const line of found.lines) emitInfo(line);
      emitSuccess(
        `${what} on ${projectName}/${stackName} at ${found.node} — the tool at ${found.commit.slice(0, 8)}` +
          `${also.length > 0 ? `, named: ${also.join(', ')}` : ''}` +
          `${mode === 'apply' ? '; committed where its invariants held — the tool\'s lines above say what went' : '; nothing was removed'}`,
      );
      return;
    }
    if (options.census) {
      emitStep(`Counting the accounts on ${projectName}/${stackName} — the project's tool, on the node…`);
      const counted = await svc.censusStackAccounts({ project: projectName, stack: stackName });
      if (emitJson(counted)) return;
      const c = counted.census;
      const list = (counts: Readonly<Record<string, number>>) =>
        Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
      emitSuccess(`${projectName}/${stackName} at ${counted.node}: ${c.users} account(s)`);
      emitInfo(`  roles: ${list(c.byRole)}`);
      emitInfo(`  status: ${list(c.byStatus)}`);
      emitInfo(
        `  MFA: ${c.mfa.totpEnabled} enabled · ${c.mfa.totpSecretEncrypted} secret(s) sealed · ` +
          `${c.mfa.totpSecretPlain} plain · ${c.mfa.backupCodes} with backup codes`,
      );
      const a = c.seededAdmin;
      emitInfo(
        `  seeded admin: ${
          !a.present
            ? 'absent'
            : `${a.status ?? '?'}, ${a.role ?? '?'}, ${
                a.publishedPassword === null
                  ? 'password not checkable here'
                  : a.publishedPassword
                    ? 'opens with the PUBLISHED password'
                    : 'password changed'
              }`
        }`,
      );
      const p = c.privileged;
      emitInfo(
        p
          ? `  privileged: ${p.accounts} (made: ${Object.entries(p.byCreatedDay).map(([d, n]) => `${d} ${n}`).join(', ') || 'none'}) · ` +
              `${p.openWithPublishedPassword ?? '?'} open with a password the repository publishes · ${p.signedIn} ever signed in`
          : '  privileged: not counted by the tool at this commit',
      );
      const k = c.keyedOnJwtSecret;
      const live = k ? Object.values(k.pickupCodesLive).reduce((sum, n) => sum + n, 0) : 0;
      emitInfo(
        k
          ? `  keyed on JWT_SECRET: ${live} live pickup code(s)${live ? ` (${list(k.pickupCodesLive)})` : ''} a new key could not find`
          : '  keyed on JWT_SECRET: not counted by the tool at this commit',
      );
      for (const [question, n] of Object.entries(c.counts ?? {})) emitInfo(`  ${question}: ${n}`);
      return;
    }
    if (options.show !== undefined) {
      emitStep(`Reading ${name} on ${projectName}/${stackName} — the project's tool, on the node…`);
      const found = await svc.showStackAccount({ project: projectName, stack: stackName, username: name });
      if (emitJson(found)) return;
      const a = found.account;
      if (!a) {
        emitInfo(`${projectName}/${stackName} (${found.node}) holds no ${name}`);
        return;
      }
      emitSuccess(`${a.username} on ${projectName}/${stackName} at ${found.node}: ${a.role}, ${a.status ?? 'no status'}`);
      emitInfo(`  id ${a.id}`);
      emitInfo(`  made ${a.createdAt ?? '(unknown)'}; ${a.lastActiveAt ? `last active ${a.lastActiveAt}` : 'never signed in'}`);
      return;
    }
    if (options.remove !== undefined) {
      emitStep(`Taking ${name} (id ${options.id}) away from ${projectName}/${stackName}…`);
      const removed = await svc.removeStackAccount({
        project: projectName,
        stack: stackName,
        username: name,
        id: options.id!,
        ...(options.vaultKey !== undefined ? { vaultKey: options.vaultKey } : {}),
      });
      if (emitJson(removed)) return;
      emitSuccess(`Removed ${removed.username} (id ${removed.id}) from ${projectName}/${stackName} at ${removed.node}`);
      emitInfo(
        removed.vaultKeyRemoved
          ? `  and its password from the vault (${removed.vaultKeyRemoved})`
          : '  the vault kept no password for it',
      );
      return;
    }
    emitStep(`Making ${name} on ${projectName}/${stackName} — the project's tool, on the node, under its deploy lease…`);
    const made = await svc.createStackAccount({
      project: projectName,
      stack: stackName,
      username: name,
      ...(options.role !== undefined ? { role: options.role } : {}),
      ...(options.displayName !== undefined ? { displayName: options.displayName } : {}),
      ...(options.vaultKey !== undefined ? { vaultKey: options.vaultKey } : {}),
    });
    if (emitJson(made)) return;
    emitSuccess(`Made ${made.username} (${made.role}) on ${projectName}/${stackName} at ${made.node}`);
    emitInfo(`  its password is in this daemon's vault, and only there — read it with:`);
    emitInfo(`omnitron secret get ${made.vaultKey}`);
    emitInfo(`  id ${made.id}; made by the project's tool at ${made.commit.slice(0, 8)}`);
  } catch (err) {
    const verb = options.census || options.leftovers ? 'count' : options.show !== undefined ? 'read' : options.remove !== undefined ? 'remove' : 'make';
    emitError(`Could not ${verb} ${name} on ${projectName}/${stackName}: ${(err as Error).message}`, {
      project: projectName,
      stack: stackName,
      username: name,
    });
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}

export async function stackCreateCommand(
  projectName: string,
  stackName: string,
  options: { type?: string; apps?: string },
): Promise<void> {
  const client = createDaemonClient();
  try {
    const svc = await client.service<IProjectRpcService>('OmnitronProject');
    const type = (options.type ?? 'local') as 'local' | 'remote' | 'cluster';
    const apps: string[] | 'all' = options.apps === 'all' || !options.apps ? 'all' : options.apps.split(',');

    log.step(`Creating stack ${projectName}/${stackName}...`);
    const stack = await svc.createStack({ project: projectName, name: stackName, type, apps });
    log.success(`Stack ${projectName}/${stackName} created (${stack.type})`);

    const infraConfig = stack.config?.infrastructure as any;
    if (infraConfig?.postgres) {
      const dbs = Object.keys(infraConfig.postgres.databases ?? {});
      log.info(`PostgreSQL: ${dbs.length} databases (${dbs.join(', ')})`);
    }
    if (infraConfig?.redis) {
      const allocations = Object.keys(infraConfig.redis.databases ?? {});
      log.info(`Redis: ${allocations.length} DB allocations`);
    }
  } catch (err) {
    log.error(`Failed: ${(err as Error).message}`);
  } finally {
    await client.disconnect();
  }
}

export async function stackDeleteCommand(projectName: string, stackName: string): Promise<void> {
  const client = createDaemonClient();
  try {
    const svc = await client.service<IProjectRpcService>('OmnitronProject');
    log.step(`Deleting stack ${projectName}/${stackName}...`);
    await svc.deleteStack({ project: projectName, stack: stackName });
    log.success(`Stack ${projectName}/${stackName} deleted`);
  } catch (err) {
    log.error(`Failed: ${(err as Error).message}`);
  } finally {
    await client.disconnect();
  }
}

export async function stackRuntimeCommand(projectName: string, stackName: string): Promise<void> {
  const client = createDaemonClient();
  try {
    const svc = await client.service<IProjectRpcService>('OmnitronProject');
    const runtime = await svc.getStackStatus({ project: projectName, stack: stackName });
    if (!emitJson(runtime)) console.log(JSON.stringify(runtime, null, 2));
  } catch (err) {
    emitError((err as Error).message);
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}

/** Exit 1 for blockers, 2 for incomplete evidence; a planned create/pull is not a failure. */
export async function stackDiagnoseCommand(project: string, stack: string): Promise<void> {
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const service = await client.service<IProjectRpcService>('OmnitronProject');
    const report = await service.diagnoseStack({ project, stack });
    if (isJsonMode()) emitJson(report);
    else {
      log.info(`${project}/${stack}: ${report.status} — checked ${report.checkedAt}`);
      for (const check of report.checks) {
        log.info(`[${check.state}] ${check.resource}: ${check.message}`);
        if (check.action) log.info(`  ${check.action}`);
      }
      log.info(`Not verified: ${report.deferred.join('; ')}.`);
    }
    process.exitCode = report.status === 'blocked' ? 1 : report.status === 'unknown' ? 2 : 0;
  } catch (error) { emitError((error as Error).message); process.exitCode = 2; }
  finally { await client.disconnect(); }
}
