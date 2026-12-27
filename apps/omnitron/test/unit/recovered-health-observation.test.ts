import { expect, it } from 'vitest';
import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import type { BackendRecoveryRecord } from '../../src/daemon/backend-recovery-journal.js';
import { recoveryStateMismatch } from '../../src/daemon/reviewed-backend-recovery.js';
import type { InfrastructureHandoffState } from '../../src/infrastructure/infrastructure.service.js';

type Snapshot = BackendRecoveryRecord['state'];
const startedAt = '2026-01-01T00:00:00Z';
const first = '2026-01-01T00:00:10.123456789Z';
const later = '2026-01-01T00:00:20.987654321Z';

function snapshots(scope: 'host' | 'stack' = 'host') {
  const database = { name: 'db', image: 'postgres', ports: [], environment: {}, volumes: [], labels: {}, restart: 'unless-stopped' };
  const prior: InfrastructureHandoffState = {
    config: {}, containers: [database], normalizedServices: {}, controlPlaneContainer: { ...database, name: 'control' },
    usingGlobalOmnitronPg: false, needsControlPlaneDatabase: false, monitoring: true, janitorNetworks: [],
    nativeState: { protocol: 1 }, unhealthyTicks: [], restartBackoff: [],
    state: { ready: true, lastReconciled: '2026-01-01T00:00:10.000Z', services: { db: {
      name: 'db', image: 'postgres', containerId: 'a'.repeat(64), status: 'running', health: 'healthy',
      startedAt, healthCheck: { completedAt: first, exitCode: -1 },
    } } },
  };
  const fresh = structuredClone(prior);
  fresh.state.lastReconciled = '2026-01-01T00:00:20.000Z';
  fresh.state.preservationIssues = [];
  fresh.state.services['db']!.healthCheck = { completedAt: later, exitCode: 0 };
  const snapshot = (infra: InfrastructureHandoffState): Snapshot => ({
    protocol: 1, watchConfig: { ...DEFAULT_ECOSYSTEM, apps: [] }, executionInventory: 'b'.repeat(64),
    infrastructure: scope === 'host' ? infra : null,
    projects: { projects: [], stacks: [], reconciling: true, resumeBackoff: [],
      infrastructure: scope === 'stack' ? [{ key: 'sample/dev', infrastructure: infra,
        allocation: { servicePorts: {}, postgresPort: 5432, redisPort: 6379, redisDbStart: 0, redisDbEnd: 4,
          minioPort: 9000, minioConsolePort: 9001, containerPrefix: 'sample-dev' } }] : [] },
  });
  return { before: snapshot(prior), after: snapshot(fresh), prior, fresh,
    old: prior.state.services['db']!, current: fresh.state.services['db']! };
}

it.each(['host', 'stack'] as const)('accepts a recovered %s probe only for the prepared source', scope => {
  const { before, after } = snapshots(scope);
  const originals = structuredClone([before, after]);
  expect(recoveryStateMismatch(before, after, true)).toBeNull();
  expect(recoveryStateMismatch(before, after)).toBe('state');
  expect(recoveryStateMismatch(after, before, true)).not.toBeNull();
  expect([before, after]).toStrictEqual(originals);
});

it('keeps the existing rule for two successful observations', () => {
  const { before, after, old, fresh, prior } = snapshots();
  old.healthCheck!.exitCode = 0;
  fresh.state.lastReconciled = prior.state.lastReconciled!;
  expect(recoveryStateMismatch(before, after, true)).toBeNull();
  expect(recoveryStateMismatch(before, after)).toBe('state');
});

it.each(['equal probe', 'earlier probe', 'malformed probe', 'invalid date', 'no zone', 'before start', 'no start',
  'equal sweep', 'older sweep', 'missing sweep', 'malformed sweep', 'same instant'])
('rejects insufficient time evidence for a recovered probe: %s', change => {
  const { before, after, prior, fresh, old, current } = snapshots('stack');
  if (change === 'equal probe') current.healthCheck!.completedAt = first;
  if (change === 'earlier probe') current.healthCheck!.completedAt = startedAt;
  if (change === 'malformed probe') old.healthCheck!.completedAt = '1';
  if (change === 'invalid date') current.healthCheck!.completedAt = '2026-02-30T12:00:00Z';
  if (change === 'no zone') current.healthCheck!.completedAt = '2026-01-01T00:00:30';
  if (change === 'before start') old.healthCheck!.completedAt = '2025-12-31T23:59:59Z';
  if (change === 'no start') { delete old.startedAt; delete current.startedAt; }
  if (change === 'equal sweep') fresh.state.lastReconciled = prior.state.lastReconciled!;
  if (change === 'older sweep') fresh.state.lastReconciled = startedAt;
  if (change === 'missing sweep') delete prior.state.lastReconciled;
  if (change === 'malformed sweep') fresh.state.lastReconciled = '2027';
  if (change === 'same instant') current.healthCheck!.completedAt = '2026-01-01T01:00:10.123456789+01:00';
  expect(recoveryStateMismatch(before, after, true)).toBe('probe-time');
});

it.each(['no id', 'short id', 'replacement', 'restart', 'wrong key', 'unhealthy', 'not running', 'not ready', 'issue',
  'failed result', 'new timeout', 'different failure', 'removed probe', 'reverse', 'counter', 'definition', 'inventory', 'other service'])
('retains every other recovery fence: %s', change => {
  const { before, after, prior, fresh, old, current } = snapshots();
  if (change === 'no id') { delete old.containerId; delete current.containerId; }
  if (change === 'short id') old.containerId = current.containerId = 'a'.repeat(12);
  if (change === 'replacement') current.containerId = 'b'.repeat(64);
  if (change === 'restart') current.startedAt = first;
  if (change === 'wrong key') old.name = current.name = 'other';
  if (change === 'unhealthy') old.health = current.health = 'unhealthy';
  if (change === 'not running') old.status = current.status = 'exited';
  if (change === 'not ready') prior.state.ready = fresh.state.ready = false;
  if (change === 'issue') fresh.state.preservationIssues!.push({
    code: 'identity', state: 'blocked', resource: 'db', message: 'Unverified container',
  });
  if (change === 'failed result') current.healthCheck!.exitCode = 1;
  if (change === 'new timeout') current.healthCheck!.exitCode = -1;
  if (change === 'different failure') old.healthCheck!.exitCode = 1;
  if (change === 'removed probe') delete current.healthCheck;
  if (change === 'reverse') { old.healthCheck!.exitCode = 0; current.healthCheck!.exitCode = -1; }
  if (change === 'counter') fresh.unhealthyTicks.push(['db', 1]);
  if (change === 'definition') fresh.containers[0]!.image = 'changed';
  if (change === 'inventory') after.executionInventory = 'c'.repeat(64);
  if (change === 'other service') fresh.state.services['queue'] = { name: 'queue', image: 'queue', status: 'running' };
  expect(recoveryStateMismatch(before, after, true)).not.toBeNull();
});
