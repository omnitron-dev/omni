import type { IStackInfo } from '../shared/dto/project.js';
import { matchesReviewedLaunch, readStackRelease, readStackStart } from '../shared/release-reading.js';

export function readinessTimeout(value: string): number {
  if (!/^[1-9]\d{0,3}$/.test(value) || Number(value) > 3600)
    throw Error('--wait-healthy expects 1 to 3600 seconds');
  return Number(value) * 1000;
}

/** Only observe. A lost connection or a late health report must never reissue a start. */
export async function waitForStackHealth(
  read: () => Promise<IStackInfo>,
  timeoutMs: number,
  report: (status: string) => void,
  review?: string,
): Promise<IStackInfo> {
  if (review !== undefined && !/^[a-f0-9]{64}$/.test(review)) throw Error('Expected a deployment review SHA-256');
  const deadline = performance.now() + timeoutMs;
  let previous: { identity: string; at: number } | undefined;
  let progress = 'Waiting for an owner observation';
  const timeout = () => Error('Health not confirmed within ' + timeoutMs / 1000 + 's. ' + progress +
    (/[.!?]$/.test(progress) ? '' : '.') + ' Inspect stack status before retrying a deployment.');
  while (performance.now() < deadline) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stack = await Promise.race([read(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeout()), deadline - performance.now());
    })]).finally(() => clearTimeout(timer));
    const operation = stack.deploymentOperation;
    if (review && operation && operation.review !== review) throw Error('A different deployment owns this stack');
    const selected = stack.selectedRelease;
    const { runningRelease, releaseEvidence } = readStackRelease(stack);
    const actual = releaseEvidence.releases[0];
    const matches = !selected || (runningRelease === 'confirmed' && releaseEvidence.releases.length === 1 &&
      actual?.releaseId === selected.id && actual.manifestSha256 === selected.manifestSha256);
    const stop = stack.stopOperation;
    const reviewed = !review || (operation?.phase === 'confirmed' && !!selected &&
      stop?.deploymentReview === review && !!stop.id && stop.id === operation.stopId && stop.phase === 'stopped' && stop.intentCommitted &&
      operation.release === selected.id && operation.manifestSha256 === selected.manifestSha256 &&
      matchesReviewedLaunch(stack, operation.nodeId));
    const rows = stack.type === 'local'
      ? stack.apps.map(app => ({ node: 'local', name: app.name, process: app, expected: true }))
      : (stack.placements ?? []).flatMap(node => node.apps.map(app => ({
        node: node.nodeKey, name: app.name, expected: node.appsObserved && app.expected, process: app.process,
      })));
    const checks = stack.health?.apps ?? [];
    const key = (row: { node: string; name: string }) => JSON.stringify([row.node, row.name]);
    const byApp = new Map(checks.map(check => [key(check), check]));
    const ready = rows.filter(row => {
      const health = byApp.get(key(row));
      return row.expected && row.process?.status === 'online' && row.process.generation &&
        health?.status === 'healthy' && health.checks.every(probe => probe.name && probe.status === 'pass') &&
        new Set(health.checks.map(probe => probe.name)).size === health.checks.length;
    });
    const at = Date.parse(stack.health?.observedAt ?? '');
    const complete = matches && reviewed && stack.health?.status === 'healthy' && readStackStart(stack).confirmed &&
      stack.infrastructure.ready && rows.length > 0 && ready.length === rows.length &&
      checks.length === rows.length && byApp.size === rows.length && new Set(rows.map(key)).size === rows.length &&
      stack.apps.length > 0 && stack.apps.every(app => rows.some(row => row.name === app.name)) && Number.isFinite(at);
    const identity = JSON.stringify([selected?.id, selected?.manifestSha256, operation?.nodeId, operation?.stopId,
      rows.map(row => JSON.stringify([key(row), row.process?.generation, row.process?.pid, row.process?.restarts])).sort()]);
    const stable = complete && identity === previous?.identity && at > previous.at;
    const issue = !stack.infrastructure.ready ? 'infrastructure unconfirmed' : stack.status;
    const current = ready.length + '/' + rows.length + ' healthy' +
      (!matches ? ' · release unconfirmed' : !reviewed ? ' · awaiting deployment confirmation'
        : stable ? ' · stable' : complete ? ' · checking stability' : ' · ' + issue +
          (stack.notUp?.[0] ? ' · ' + stack.notUp[0] : ''));
    if (current !== progress) report(current);
    progress = current;
    if (stable) return stack;
    if (!complete) previous = undefined;
    else if (previous?.identity !== identity) previous = { identity, at };
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(2000, deadline - performance.now()))));
  }
  throw timeout();
}
