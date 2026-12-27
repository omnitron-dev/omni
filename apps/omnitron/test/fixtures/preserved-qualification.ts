import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { digest } from '../../data/operations/recovery-observations.js';
import type { PreservedQualificationInput } from '../../src/project/preserved-qualification.js';
import { loadIssuedRecoverySources, recoveryQualificationInputs } from '../../src/project/recovery-sources.js';
import { prepareHandlerRecovery, type HandlerRecoveryRequest } from '../../src/recovery-review.js';
import type { RecoveryQualificationExpected } from '../../src/services/recovery-qualification.js';

// Both tests exercise the real admission path with isolated Git and archive readers.
vi.mock('../../src/project/recovery-sources.js', () => ({
  loadIssuedRecoverySources: vi.fn(), recoveryQualificationInputs: vi.fn(),
}));
vi.mock('../../src/recovery-review.js', () => ({ prepareHandlerRecovery: vi.fn() }));

export const scope = { project: 'example', stack: 'stage', nodeId: 'recipient' };
const sshFingerprint = 'SHA256:' + 'A'.repeat(43);
const probeCommit = digest('probe').slice(0, 40);
export function qualificationFixture() {
  const release = (id: string) => ({ id, manifestSha256: digest(id), commit: digest('commit-' + id).slice(0, 40),
    tree: digest('tree-' + id).slice(0, 40), artifacts: { worker: digest('archive-' + id) }, staticsIndexSha256: digest('site') });
  const expected: RecoveryQualificationExpected = {
    ...scope, incumbent: release('before'), candidate: release('next'), recovery: release('back'),
    addedMigrations: ['worker/migrations/002.ts', 'worker/migrations/003.ts'],
    probe: { runner: 'xec', commit: probeCommit, sha256: digest('probe'), image: 'sha256:' + digest('image'),
      recordSets: ['items', 'receipts'], replayRecordSet: 'receipts' },
  };
  function source({ id, commit, manifestSha256, artifacts }: RecoveryQualificationExpected['candidate']): PreservedQualificationInput['candidate'] {
    const file = { app: 'worker', version: '1.0.0', sha256: artifacts['worker']!, bytes: 1 };
    return {
      receipt: { ...scope, protocol: 1, sshFingerprint, release: id, manifestSha256, commit,
        declarationsSha256: digest('declared-' + id), digest: digest('prepared-' + id) },
      opened: { sourceRoot: '/checkouts/' + id },
      admitted: { id, manifestSha256, staticsDir: '/store/' + id + '/statics', root: '/store/' + id,
        files: [{ ...file, inputs: digest(id), path: '/store/' + id + '/app.tar.gz' }],
        manifest: { id, project: { repo: 'project', commit }, omni: { repo: 'framework', commit },
          builtBy: 'test', builtAt: new Date(0).toISOString(), builtWith: { omnitron: 'test', packages: [] },
          artifacts: [file], gates: [{ name: 'build', status: 'passed' }] } },
    };
  }
  const verify = vi.fn<PreservedQualificationInput['pipelines']['inspectRecoveryQualification']>().mockResolvedValue(digest('proof'));
  const input: PreservedQualificationInput = {
    ...scope, sshFingerprint, registeredRoot: '/registered', probeCommit, selection: digest('placement'),
    revision: 2, generations: { worker: 'worker-incumbent' },
    incumbent: source(expected.incumbent), candidate: source(expected.candidate), recovery: source(expected.recovery),
    runId: randomUUID(), pipelines: { inspectRecoveryQualification: verify },
  };
  const issued = (s: typeof input.candidate) => ({ root: s.opened.sourceRoot, release: s.admitted });
  vi.mocked(loadIssuedRecoverySources).mockResolvedValue([issued(input.incumbent), issued(input.candidate), issued(input.recovery)]);
  vi.mocked(recoveryQualificationInputs).mockResolvedValue(expected);
  const store = ({ id, manifestSha256 }: typeof expected.candidate) =>
    ({ release: id, storeRoot: '/store', sourceRoot: '/checkouts/' + id, manifestSha256 });
  const approval = Buffer.from('reviewed');
  const handler: HandlerRecoveryRequest = { registeredRoot: input.registeredRoot, apps: ['worker'], approval,
    approvalSha256: digest(approval), incumbent: store(expected.incumbent), candidate: store(expected.candidate),
    recovery: store(expected.recovery) };
  vi.mocked(prepareHandlerRecovery).mockResolvedValue({ kind: 'handler-rehearsal-input', deploymentAuthorized: false,
    approvalSha256: handler.approvalSha256, expected, verifier: digest('verifier'), input: 'encoded' });
  return { input, expected, handler, verify };
}
