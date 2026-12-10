import { log, prism, table } from '@xec-sh/kit';
import type { BackendRuntimeStatus, runtimeRoleVersions } from '../shared/dto/backend.js';

type Roles = ReturnType<typeof runtimeRoleVersions>;

/** Source time and uncommitted changes belong to the same process as the SHA. */
export function roleCommit(role: Roles['backend']): string {
  if (!role.commit) return prism.dim(role.unstamped ? 'unstamped' : 'not reported');
  return role.commit + (role.dirty ? prism.yellow(' + uncommitted changes') : '')
    + (role.builtAt ? `\n${role.timeBasis === 'source' ? 'source' : 'built'} ${role.builtAt}` : '');
}

export function printRuntimeRoles(roles: Roles): void {
  log.step('Omnitron roles');
  table({
    width: 'full', wordWrap: 'wrap', borders: 'rounded',
    columns: [
      { key: 'name', header: 'Role', width: 'content' },
      { key: 'version', header: 'Package', width: 'content' },
      { key: 'pid', header: 'PID', width: 'content', align: 'right' },
      { key: 'commit', header: 'Git commit', priority: 1 },
    ],
    data: Object.entries(roles).flatMap(([name, role]) => role ? [{
      name, version: role.version ?? 'not reported', pid: role.pid, commit: roleCommit(role),
    }] : []),
  });
}

export function printExecutionStatus(execution: BackendRuntimeStatus | undefined): void {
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
  table({ data: facts, width: 'full', borders: 'none', wordWrap: 'wrap', showHeader: false,
    columns: [{ key: 'label', header: '', width: 'content' }, { key: 'value', header: '' }] });
}
