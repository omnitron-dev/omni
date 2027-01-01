import { randomUUID } from 'node:crypto';
import { stackStopReview } from '../../src/project/stack-stop-review.js';
import { pairPreviewSource } from '../../src/shared/system-preview.js';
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
  const generation = randomUUID();
  const stop = stackStopReview(scope, [{ node: 'local', inventory: { ...scope,
    protocol: 1, applications: true, keepInfrastructure: true, definition: '3'.repeat(64),
    execution: { ...scope, phase: 'running', revision: 21, apps: [{ name: 'store/live/api', generation }] },
    containers } }], true);
  const reports = [baseline, target].map(runtime => ({ ...structuredClone(stop), backupWindow: {
    target: runtime, minutes: 15, infrastructure: { digest: runtime, schemaScope: 'enrolled-node',
      containers: structuredClone(containers), database: '4'.repeat(64), coldStackAdmissionProtocol: 1, runtimeRestartProtocol: 1 },
  } }));
  const selectedRelease = { id: 'installed', manifestSha256: '7'.repeat(64) };
  const release = { state: 'confirmed', basis: 'verified-launch', launchId: generation,
    releaseId: 'producer', manifestSha256: '5'.repeat(64), artifactSha256: '1'.repeat(64), treeSha256: '2'.repeat(64),
    consumer: { app: 'api', releaseId: selectedRelease.id, manifestSha256: selectedRelease.manifestSha256 } };
  const app = { name: 'api', handleKey: 'store/live/api', status: 'online', generation, release };
  const savedStart = '8'.repeat(64);
  const stack = { runtimeScope: scope, name: scope.stack, type: 'local', config: { type: 'local' }, status: 'running', selectedRelease,
    apps: [app], infrastructureMode: 'preserve', infrastructureReview: savedStart, extra: 'private-fixture-value' };
  const start = { ...scope, protocol: 1, infrastructure: 'preserve', selection: { release: selectedRelease.id }, digest: savedStart,
    targets: [{ node: 'local', infrastructure: { protocol: 1, mode: 'preserve', containers, digest: 'a'.repeat(64) } }] };
  const { source } = pairPreviewSource(scope, [{ name: app.handleKey, generation, origin: release }]);
  const boot = { protocol: 1, mode: 'preserve', source, savedStart, currentStart: savedStart };
  const data = { revision: selection.revision, reports, boot };
  const obs: unknown[] = [installed, ...reports, stack, start, structuredClone(stack), structuredClone(installed)];
  return { request, installed, data, scope, obs, stack, start };
}
