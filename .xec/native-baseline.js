// Restore an explicitly selected, qualified receiver for a native upgrade rehearsal.
// The rollout still runs all upgrade and rollback checks on the real Linux owners.
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { releaseCommand } from '@xec-sh/ops/release';
import { githubQualification } from './github-qualification.mjs';
import { retainNativeRuntime } from './native-delivery.mjs';
import policy from './release-policy.mjs';
import { verifyRuntimeArtifact } from '../apps/omnitron/src/shared/runtime-artifact.ts';

export function baselineInput(env) {
  const match = /^([1-9]\d*):([a-f0-9]{40}):([a-f0-9]{64})$/.exec(env.PREVIOUS_QUALIFICATION);
  if (!match || !Number.isSafeInteger(Number(match[1])) ||
      ![env.PREVIOUS, env.CANDIDATE].every(value => /^[a-f0-9]{40}$/.test(value)) ||
      env.PREVIOUS === env.CANDIDATE || env.PREVIOUS === match[2] ||
      !policy.qualification.nodes.includes(env.TARGET_NODE))
    throw Error('Expected the previous qualification run, its predecessor commit and the installed runtime digest');
  const runId = Number(match[1]), digest = match[3];
  return { runId, digest,
    context: { name: 'Installed receiver', previous: match[2], commit: env.PREVIOUS, node: env.TARGET_NODE,
      observeOnly: true, receiver: { runId, digest, candidate: env.CANDIDATE } } };
}

export async function restoreBaseline(env, provider, retain = retainNativeRuntime, verify = verifyRuntimeArtifact) {
  const { runId, digest, context } = baselineInput(env);
  const target = join(env.RUNNER_TEMP, 'omnitron-handoff-' + context.commit);
  const localRuntime = join(env.RUNNER_TEMP, 'omnitron-handoff-' + env.CANDIDATE);
  await provider.ci(context);
  const evidence = await provider.native(context, { runId });
  if (evidence.id !== runId || evidence.commit !== context.commit || !Number.isSafeInteger(evidence.attempt) ||
      evidence.attempt < 1 || !/^[a-f0-9]{40}$/.test(evidence.workflowCommit))
    throw Error('Unexpected installed receiver qualification');
  const result = await retain({
    directory: join(env.RUNNER_TEMP, 'baseline-' + runId), localRuntime, readerCommit: env.CANDIDATE, context, evidence,
    download: destination => provider.downloadNative(context, evidence, destination),
  });
  const manifest = await verify(result);
  if (manifest.sha256 !== digest || manifest.arch !== process.arch ||
      manifest.platform !== 'linux' || manifest.nodeVersion !== 'v' + context.node)
    throw Error('Qualified receiver differs from the installed runtime');
  await rename(result, target);
  console.log('Verified receiver', context.commit, digest, evidence.url);
}

export function restoreQualifiedReceiver() {
  const provider = githubQualification({ root: process.cwd(), policy, run: releaseCommand, nativeFullGet: true, progress: console.log });
  return restoreBaseline(process.env, provider);
}
