import { log, prism, table } from '@xec-sh/kit';
import { requestingCli, type RequestingCli } from '../cli/identity.js';
import type { AggregatedHealthDto, DaemonStatusDto } from '../config/types.js';
import { runtimeRoleVersions, type BackendRuntimeStatus } from '../shared/dto/backend.js';
import { formatBytes, formatCpu, formatPoolSuffix, formatStatus, formatUptime } from '../shared/format.js';
import { emitInfo, emitJson } from './output.js';

type Roles = ReturnType<typeof runtimeRoleVersions>;

/** Source time and uncommitted changes belong to the same process as the SHA. */
export function roleCommit(role: Roles['backend']): string {
  if (!role.commit) return prism.dim(role.unstamped ? 'unstamped' : 'not reported');
  return role.commit + (role.dirty ? prism.yellow(' + uncommitted changes') : '')
    + (role.builtAt ? `\n${role.timeBasis === 'source' ? 'source' : 'built'} ${role.builtAt}` : '');
}

function printRuntimeRoles(roles: Roles): void {
  log.step('Running Omnitron roles');
  table({
    width: 'auto', wordWrap: 'wrap', borders: 'rounded',
    columns: [
      { key: 'name', header: 'Role', width: 'content' },
      { key: 'version', header: 'Package', width: 'content' },
      { key: 'pid', header: 'PID', width: 'content', align: 'right' },
      { key: 'commit', header: 'Git commit', priority: 1 },
    ],
    data: Object.entries(roles).map(([name, role]) => ({
      name, version: role?.version ?? 'not reported', pid: role?.pid ?? '—', commit: role ? roleCommit(role) : 'not reported',
    })),
  });
}

function printExecutionStatus(execution: BackendRuntimeStatus | undefined): void {
  if (!execution) return;
  const { owner, ownerRuntime, connection, recovery, supervision, consoleStartup } = execution;
  const facts: Array<{ label: string; value: string }> = [];
  function row(label: string, ...parts: Array<string | false | null | undefined>): void {
    facts.push({ label, value: parts.filter(Boolean).join(' · ') });
  }
  row('Execution', execution.mode, execution.phase,
    execution.handoffSupported !== undefined && `backend handoff ${execution.handoffSupported ? 'supported' : 'unsupported'}`,
    execution.reason);
  if (owner) row('Owner', owner.id, execution.epoch != null && `epoch ${execution.epoch}`, owner.startedAt && `started ${owner.startedAt}`);
  if (ownerRuntime) row('Owner runtime', `Node ${ownerRuntime.node}`, `ABI ${ownerRuntime.abi}`, `${ownerRuntime.platform}/${ownerRuntime.arch}`);
  if (connection) row('Owner RPC', connection.status, connection.observedAt,
    execution.observedAgeMs != null && `${Math.round(execution.observedAgeMs)} ms ago`, connection.error);
  if (recovery) row('Recovery', recovery.status, recovery.at, recovery.reason);
  if (consoleStartup) row('Console startup', consoleStartup.state, consoleStartup.reason);
  if (supervision) row('Supervision', supervision.type, supervision.ownerUnit, supervision.backendUnit);
  if (execution.blockers) {
    const active = Object.entries(execution.blockers).filter(([, count]) => count > 0);
    row('Handoff blockers', active.map(([kind, count]) => `${kind} (${count})`).join(', ') || 'none reported');
  }
  if (execution.ownerCapabilities) row('Owner capabilities',
    Object.entries(execution.ownerCapabilities).map(([name, version]) => `${name}=${version}`).join(', ') || 'none reported');
  table({ data: facts, width: 'auto', borders: 'none', wordWrap: 'wrap', showHeader: false,
    columns: [{ key: 'label', header: '', width: 'content' }, { key: 'value', header: '' }] });
}

/** Printed before dialing so a missing daemon never hides the version that asked. */
export async function beginStatus(): Promise<RequestingCli> {
  const cli = await requestingCli();
  const revision = cli.commit
    ? `${cli.commit}${cli.dirty ? prism.yellow(' + uncommitted changes') : ''}`
    : cli.origin === 'build' ? 'unstamped' : 'unknown revision';
  emitInfo(`Requesting CLI (local)  ${cli.version} · ${cli.origin === 'source' ? 'checkout' : 'build'} ${revision}`);
  return cli;
}

interface StatusTarget {
  target: string;
  nodeId: string | null;
  via: 'unix' | 'mesh' | 'direct' | null;
  address?: string;
}

// Keep diagnostic events and free-form messages out of deployment reports.
function healthReport({ timestamp, overall, daemon, apps }: AggregatedHealthDto) {
  const verdict = ({ name, status }: { name: string; status: string }) => ({ name, status });
  const indicators = daemon?.indicators.map(indicator => {
    const result = verdict(indicator);
    if (indicator.name !== 'event-loop-stalls' || indicator.status !== 'warn' || typeof indicator.message !== 'string') return result;
    // Older daemons only transmit the indicator message, including free-form phase names.
    const match = /^The event loop stood still for ([1-9]\d{0,12}) ms at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)(?=,)/.exec(indicator.message);
    if (!match) return result;
    const at = Date.parse(match[2]!);
    if (!Number.isFinite(at) || new Date(at).toISOString() !== match[2] || at > timestamp) return result;
    const cpu = /, (?:off the CPU for most of it|on the CPU for most of it|more CPU than wall time) \((\d{1,13}) ms(?: of CPU)?\):/.exec(indicator.message);
    return { ...result, stalledMs: Number(match[1]), endedAt: at, ...(cpu && { cpuMs: Number(cpu[1]) }) };
  });
  return { timestamp, overall,
    ...(daemon && { daemon: { status: daemon.status, indicators } }),
    apps: Object.fromEntries(Object.entries(apps).map(([key, app]) => [key,
      { generation: app.generation, status: app.status, checks: app.checks.map(verdict) }])),
  };
}

export function printDaemonStatus(cli: RequestingCli, target: StatusTarget, status: DaemonStatusDto, health?: AggregatedHealthDto): void {
  const roles = runtimeRoleVersions(status);
  const appsOnline = status.apps.filter(app => app.status === 'online').length;
  const errors = status.apps.filter(app => app.status === 'errored' || app.status === 'crashed').map(app => app.name);
  if (emitJson({
    ...target, cli, roles, version: status.version, pid: status.pid, build: status.build, execution: status.execution,
    uptime: status.uptime, totalCpu: status.totalCpu, memoryBytes: status.totalMemory,
    daemonMemoryBytes: status.daemonMemory, appsMemoryBytes: status.appsMemory,
    appsTotal: status.apps.length, appsOnline, errors, apps: status.apps,
    ...(health && { health: healthReport(health) }),
  })) return;

  const where = target.address ? `${target.target} (${target.address})` : target.target;
  const via = target.via === 'unix' ? 'local socket' : target.via;
  log.success(`${where} — online · ${via} · uptime ${formatUptime(status.uptime)}`);
  if (target.nodeId && target.nodeId !== 'local') log.info(`Node ID  ${target.nodeId}`);
  if (health) log.info('Health  ' + health.overall);
  printRuntimeRoles(roles);
  const resources = [];
  if (status.daemonMemory !== undefined) resources.push(`Daemon RSS ${formatBytes(status.daemonMemory)}`);
  if (status.appsMemory !== undefined) resources.push(`App memory ${formatBytes(status.appsMemory)}`);
  if ((status.appsMemory === undefined || status.daemonMemory === undefined) && status.totalMemory !== undefined) {
    resources.push(`Combined daemon and app memory ${formatBytes(status.totalMemory)}`);
  }
  if (status.totalCpu !== undefined) resources.push(`App CPU ${formatCpu(status.totalCpu)}`);
  if (resources.length) log.info(resources.join(' · '));
  printExecutionStatus(status.execution);

  log.step(`Applications · ${appsOnline}/${status.apps.length} online`);
  if (errors.length) log.warn(`Failed applications  ${errors.join(', ')}`);
  if (!status.apps.length) return;
  table({
    width: 'auto', wordWrap: 'wrap', borders: 'rounded',
    columns: [
      { key: 'name', header: 'Application / process', priority: 1 },
      { key: 'status', header: 'Status', width: 'content' },
      { key: 'pid', header: 'PID', width: 'content', align: 'right' },
      { key: 'runtime', header: 'Generation / activity', width: 'content' },
    ],
    data: status.apps.flatMap(app => {
      const usage = [
        app.cpu !== undefined && `${formatCpu(app.cpu)} CPU`,
        app.memory !== undefined && formatBytes(app.memory),
      ].filter(Boolean);
      const lifetime = [
        app.uptime !== undefined && `up ${formatUptime(app.uptime)}`,
        app.restarts !== undefined && `restarts ${app.restarts}`,
      ].filter(Boolean);
      const application = {
        name: app.name, status: formatStatus(app.status), pid: app.pid ?? '—',
        runtime: [app.generation ?? 'not reported', usage.join(' · '), lifetime.join(' · ')].filter(Boolean).join('\n'),
      };
      const children = app.processes ?? [];
      return [application, ...children.map((child, index) => ({
        name: `${prism.dim(index + 1 === children.length ? '└─' : '├─')} ${child.name}`,
        status: formatStatus(child.status), pid: child.pid ?? '—',
        runtime: `${child.type}${formatPoolSuffix(child)}`,
      }))];
    }),
  });
}
