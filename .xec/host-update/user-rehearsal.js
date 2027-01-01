import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { reviewColdOwnerUpdate } from './cold-owner-update.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const userStep = 'Rehearse the selected backend under the native user manager';

// The disposable user-manager fixture independently replaces the native
// pair, injects a failed check and loses the restore acknowledgement. Keep
// only the evidence digest in the public proof, never fixture-local paths.
export function userEvidence(bytes, builds, operator) {
  const report = JSON.parse(bytes.toString('utf8'));
  const [a, c] = builds;
  const { baseline, rounds, selection, automaticRollback: result } = report;
  const fail = () => { throw Error('Missing matching native user-manager return'); };
  if (builds.length !== 2 || !/^[0-9a-f]{64}$/.test(operator) ||
      new Set([operator, a.runtime, c.runtime]).size !== 3 ||
      !bytes.equals(Buffer.from(JSON.stringify(report, null, 2) + '\n')) ||
      report.test !== 'systemd-user-owner-roundtrip' || report.platform !== 'linux' ||
      report.liveMutation !== false || report.success !== true || report.restoredUnitBytes !== true ||
      report.candidate?.commit !== c.commit || report.candidate.dirty !== false ||
      !same(report.previous, { owner: a.runtime, guardian: a.runtime, backend: c.runtime, commit: c.commit }) ||
      selection?.current !== c.runtime || !Array.isArray(rounds) || rounds.length !== 2 ||
      result?.status !== 'rolled-back' || result.reason !== 'verification-failed' ||
      !same(result.reconciled, ['rollback:restore'])) fail();

  const ids = new Set(), pids = new Set(), generations = new Set();
  const scope = result.forward?.scope;
  const state = (s, pair) => {
    const processes = [s?.ownerPid, s?.guardianPid, s?.backendPid, s?.applicationPid];
    if (!s || !processes.every(n => Number.isSafeInteger(n) && n > 1) ||
        typeof s.applicationGeneration !== 'string' || !s.applicationGeneration ||
        typeof s.ownerId !== 'string' || !s.ownerId || s.ownerCommit !== pair.commit ||
        s.guardianCommit !== pair.commit || s.backendCommit !== c.commit ||
        s.selectionRevision !== selection.revision) fail();
    ids.add(s.ownerId);
    generations.add(s.applicationGeneration);
    for (const pid of processes) pids.add(pid);
    return { scope, owner: pair.runtime, guardian: pair.runtime, backend: c.runtime,
      revision: selection.revision, ownerId: s.ownerId, ownerPid: s.ownerPid,
      guardianPid: s.guardianPid, backendPid: s.backendPid,
      applications: sha(JSON.stringify(['probe/local/counter', s.applicationGeneration, s.applicationPid])) };
  };
  const before = state(baseline, a);
  if (reviewColdOwnerUpdate({ scope, before, target: c.runtime }) !== result.review) fail();
  for (const [i, pair] of [c, a].entries()) {
    const round = rounds[i], observed = round?.observed;
    if (!round || round.phase !== (i ? 'owner-rollback' : 'owner-forward') ||
        round.previousOwnerCleanExit !== true || round.stoppedIntentPreserved !== true ||
        round.reviewedInfrastructureEmpty !== true || round.owner !== pair.runtime ||
        round.guardian !== pair.runtime || round.backend !== c.runtime ||
        round.commit !== c.commit || !same(state(observed, pair), i ? result.restored : result.forward) ||
        ['ownerPid', 'guardianPid', 'backendPid', 'applicationPid'].some(k => round[k] !== observed[k])) fail();
  }
  if (ids.size !== 3 || generations.size !== 3 || pids.size !== 12) fail();
  return { schema: 1, scope: 'user', owner: a.runtime, backend: c.runtime,
    operator, applied: true, restored: true, resultSha256: sha(bytes) };
}
