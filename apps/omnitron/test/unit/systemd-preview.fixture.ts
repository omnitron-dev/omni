import { randomUUID } from 'node:crypto';
import { stackStopReview } from '../../src/project/stack-stop-review.js';
import { directPairFixture } from './systemd-pair-plan.fixture.js';

export function previewFixture() {
  const { raw } = directPairFixture();
  const [baseline, target] = [raw.baseline.runtime, raw.candidate.runtime] as const;
  const scope = { project: 'store', stack: 'live' };
  const request = { ...scope, account: 'worker', instance: '/srv/view', state: '/srv/state', baseline, target };
  const selection = { protocol: 1, current: baseline, previous: null as string | null, revision: 7,
    bootstrap: 'b'.repeat(64), selectedAt: '2026-02-21T12:00:00.000Z' };
  const installed = { selection, directory: '/srv/view/runtime', activation: null };
  const containers = [{ name: 'store-db', id: '9'.repeat(64) }];
  const stop = stackStopReview(scope, [{ node: 'local', inventory: { ...scope,
    protocol: 1, applications: true, keepInfrastructure: true, definition: '3'.repeat(64),
    execution: { ...scope, phase: 'running', revision: 21, apps: [{ name: 'store/live/api', generation: randomUUID() }] },
    containers } }], true);
  const reports = [baseline, target].map(runtime => ({ ...structuredClone(stop), backupWindow: {
    target: runtime, minutes: 15, infrastructure: { digest: runtime, schemaScope: 'enrolled-node',
      containers: structuredClone(containers), database: '4'.repeat(64), coldStackAdmissionProtocol: 1 },
  } }));
  const data = { revision: selection.revision, reports };
  const obs = [installed, ...reports, structuredClone(installed)];
  return { request, installed, data, scope, obs };
}
