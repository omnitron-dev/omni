import { inSync, syncFinding, syncSeverity } from '@omnitron-dev/omnitron/sync-reading';
import type { IStackInfo } from '@omnitron-dev/omnitron/dto/services';
import { stackHealthReading } from '@omnitron-dev/omnitron/stack-reading';

export function incompleteAppInventory(stack: IStackInfo) {
  if (stack.type === 'local') return null;
  if (!stack.placements?.length && !Array.isArray(stack.nodes)) return 'Node inventory unavailable';
  const coverage = stack.placements?.length
    ? stack.placements.map(node => node.appsObserved)
    : stack.nodes.map(node => node.connected);
  const observed = coverage.filter(Boolean).length;
  return observed < coverage.length ? `${observed}/${coverage.length} nodes observed` : null;
}

/** A partial remote read retains the verdicts of the nodes that actually answered. */
export function infrastructureSummary(stack: IStackInfo) {
  const nodes = stack.type === 'local' ? undefined : stack.placements;
  const inventories = nodes?.length
    ? nodes.flatMap(node => node.infrastructureObserved && node.infrastructure ? [{ node: node.nodeKey, inventory: node.infrastructure }] : [])
    : stack.infrastructure ? [{ node: '', inventory: stack.infrastructure }] : [];
  const rows = inventories.flatMap(({ node, inventory }) => Object.entries(inventory.services).map(([key, service]) => ({
    key: JSON.stringify([node, key]), name: [node || service.nodeKey, service.app, service.service || key].filter(Boolean).join(' / '), service,
  })));
  const findings = rows.flatMap(({ key, name, service }) => {
    const reason = service.error || (service.provisioning === 'failed' && 'Setup failed') ||
      (service.health === 'unhealthy' && 'Unhealthy') || (service.status === 'error' && 'Service error');
    return reason ? [{ key, message: `${name} · ${reason}` }] : [];
  });
  const coverage = nodes?.length && inventories.length < nodes.length ? `${inventories.length}/${nodes.length} node inventories` : '';
  // Placement errors may be the only evidence that preserving a running service is unsafe.
  const drift = inventories.flatMap(({ node, inventory }) => (inventory.preservationIssues ?? []).map(issue => {
    const message = `${issue.resource}: ${issue.message}`;
    return { key: JSON.stringify([node, issue.resource, issue.code, issue.message]), message: node ? `${node} / ${message}` : message };
  }));
  const notReady = drift.length > 0 || findings.length > 0 ||
    inventories.some(({ inventory }) => !inventory.ready && Object.keys(inventory.services).length > 0);
  findings.push(...drift.filter(issue => !stack.notUp?.includes(issue.message)));
  const ready = rows.length > 0 && inventories.every(({ inventory }) => inventory.ready);
  const state = notReady ? 'Not ready' : coverage ? 'Inventory incomplete' : ready ? 'Ready' : rows.length ? 'Not ready' : 'No services observed';
  const count = rows.length ? `${rows.length} observed ${rows.length === 1 ? 'service' : 'services'}` : '';
  return { state, detail: [count, coverage].filter(Boolean).join(' · '), findings };
}

export function replicationSummary(nodes: IStackInfo['nodes']) {
  const findings = nodes.map(node => node.syncStatus && syncFinding(node.syncStatus));
  const behind = findings.filter(finding => finding?.state === 'behind' || finding?.state === 'backlogged').length;
  const catchingUp = findings.filter(finding => finding?.state === 'catching-up').length;
  const unknown = findings.filter(finding => finding?.state === 'unknown').length;
  const silent = findings.filter(finding => !finding).length;
  // Even a current queue may have rejected rows or missing reconciliation evidence.
  const issues = findings.filter((finding, index) => finding && inSync(finding) &&
    (syncSeverity(finding) !== 'success' || nodes[index]?.syncStatus?.lastError)).length;
  const issuesText = [behind > 0 && `${behind} of ${nodes.length} behind`, catchingUp > 0 && `${catchingUp} catching up`,
    unknown > 0 && `${unknown} queue age unavailable`, silent > 0 && `${silent} not reporting`,
    issues > 0 && `Check replication on ${issues} ${issues === 1 ? 'node' : 'nodes'}`].filter(Boolean).join(', ');
  return { issuesText, synced: findings.filter(finding => finding && inSync(finding)).length };
}

/** One reason to inspect a stack. Keep stopped stacks quiet unless a real observation needs attention. */
export function inventoryReading(stack: IStackInfo) {
  const health = stackHealthReading(stack.health);
  const infra = infrastructureSummary(stack);
  const missing = incompleteAppInventory(stack);
  const replication = stack.type !== 'local' && stack.nodes?.length ? replicationSummary(stack.nodes) : null;
  const stop = stack.stopOperation;
  const resume = stack.resumeOperation;
  const failedStop = stop && !stop.supersededAt && stop.phase === 'failed';
  const failedResume = resume && !stop?.supersededAt && stop?.id === resume.stopOperationId && resume.outcome !== 'running';
  const sample = health.findings.find(app => app.status === health.status) ?? health.findings[0];
  const check = sample?.checks.find(item => item.status !== 'pass');
  const appIssue = sample && [sample.node !== 'local' && sample.node, sample.name, check?.message || check?.name || sample.status]
    .filter(Boolean).join(' · ');
  const issue = (failedStop && (stop.error || 'Stop failed')) ||
    (failedResume && `Installed recovery ${resume.outcome}`) ||
    stack.notUp?.[0] || infra.findings[0]?.message || appIssue ||
    (stack.status !== 'stopped' && infra.state === 'Not ready' && 'Infrastructure not ready') ||
    (infra.state === 'Inventory incomplete' && `Infrastructure incomplete · ${infra.detail}`) ||
    replication?.issuesText || null;
  const attention = !!(issue || missing || ['degraded', 'error', 'unknown'].includes(stack.status) ||
    (stack.status === 'running' && ((stack.apps.length && health.status !== 'healthy') ||
      stack.apps.some(app => app.status !== 'online'))));
  return { health, missing, replication, issue, attention };
}
