import fs from 'node:fs/promises';
import { inspectRuntimeArtifact, verifyRuntimeArtifact } from '../shared/runtime-artifact.js';

/** The serving roles usually share one rollback release. Overlap only its
 * byte pass with the SDK and watch review. Keep the complete freshness walk
 * after both reads and never leave an inspector behind on refusal. */
export async function reviewRetainedRuntimes<T>(
  roles: readonly (string | null)[], candidate: string, installed: (id: string) => string,
  review: () => Promise<T>, progress: (line: string) => void,
): Promise<T> {
  const [first, ...rest] = new Set(roles.filter((id): id is string => id !== null && id !== candidate));
  if (first === undefined) return review();
  const directory = installed(first);
  const started = performance.now();
  let readMs = 0, reviewMs = 0;
  const live = review().then(value => {
    reviewMs = performance.now() - started;
    return value;
  });
  const retained = inspectRuntimeArtifact(directory, first, undefined, async root => {
    readMs = performance.now() - started;
    await live;
    // The inspector pins the physical tree. Also re-resolve the original
    // installed name after the review, in case a parent link was retargeted.
    if (await fs.realpath(directory) !== root) throw Error('Rollback runtime path changed during review');
  });
  const [observed, checked] = await Promise.allSettled([live, retained]);
  if (observed.status === 'rejected') throw observed.reason;
  if (checked.status === 'rejected') throw checked.reason;
  progress('Rollback runtime review readMs=' + Math.round(readMs) + ' overlapMs=' + Math.round(Math.min(readMs, reviewMs)));
  for (const id of rest) await verifyRuntimeArtifact(installed(id), id);
  return observed.value;
}
