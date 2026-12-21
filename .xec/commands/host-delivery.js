import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { releaseCommand } from '@xec-sh/ops/release';
import { readCommandResult } from '../../apps/omnitron/src/shared/command-result.ts';
import { isSshHostFingerprint } from '../../apps/omnitron/src/services/node-host-key.ts';
import { controllerEnvironment } from '../controller-cli.js';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const identifier = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);

// This command has no remote operation. Read the controller registration
// twice, bracketing the local import. The operator approves the site separately.
export async function prepareDelivery(nodeId, values, options = {}) {
  const { inboxId, receiverArtifact, operatorReview, operatorDirectory, account, instance, state, planReview, hostReview } = values;
  const root = options.root ?? process.cwd(), run = options.run ?? releaseCommand, signal = getExecutionSignal();
  const planned = planReview !== undefined || hostReview !== undefined;
  if (!identifier(nodeId) || !identifier(inboxId) || inboxId[14] !== '4' || !/[89ab]/.test(inboxId[19]) ||
      !digest(operatorReview) || !digest(receiverArtifact) || !path.isAbsolute(operatorDirectory) ||
      !path.isAbsolute(instance) || !path.isAbsolute(state) || !/^[a-z_][a-z0-9_.-]*\$?$/.test(account) ||
      (planned && !(digest(planReview) && digest(hostReview)))) throw Error('Use exact passive delivery inputs and paired plan digests');
  const call = async args => {
    signal?.throwIfAborted();
    return readCommandResult(await run(root, 'omnitron', ['--json', 'fleet', 'rollout', ...args],
      { signal, timeoutMs: 300_000, env: controllerEnvironment() }), args[0]);
  };
  const registration = async () => {
    const pin = await call(['delivery-recipient', nodeId]);
    if (pin?.nodeId !== nodeId || !isSshHostFingerprint(pin.sshFingerprint) || !digest(pin.endpointSha256) ||
        Object.keys(pin).length !== 3) throw Error('Unconfirmed administrative registration');
    return pin;
  };
  const before = await registration();
  const binding = { schema: 1, inboxId, receiverArtifact, operatorReview, ...before, account, instance, state,
    ...(planned && { planReview }) };
  const directory = path.join(root, '.release-artifacts', 'host-delivery');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (await fs.realpath(directory) !== directory || !stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw Error('Expected a private local delivery directory');
  const file = path.join(directory, inboxId + '.json');
  const bytes = JSON.stringify(binding, null, 2) + '\n';
  await fs.writeFile(file, bytes, { mode: 0o600, flag: 'wx', flush: true });
  const manifest = createHash('sha256').update(bytes).digest('hex');
  const evidence = path.join(root, '.release-artifacts', 'host-update');
  const result = await call(['delivery-import', file, '--operator-directory', operatorDirectory,
    ...(planned ? ['--plan-descriptor', path.join(evidence, planReview + '.plan.json'),
      '--host-plan', path.join(evidence, hostReview + '.json')] : [])]);
  if (!isDeepStrictEqual(result, { inboxId, manifest, activationAuthorized: false }) ||
      !isDeepStrictEqual(before, await registration())) throw Error('Local import unconfirmed. Keep the original ID for inspection.');
  return { ...result, binding: file, nodeId, phase: 'imported-locally' };
}

export function command(program, options = {}) {
  program.command('host-delivery <nodeId>').allowExcessArguments(false)
    .description('Import reviewed operator or plan files on the controller without contacting the recipient')
    .requiredOption('--inbox-id <uuid>', 'Fresh lowercase UUIDv4 for this delivery')
    .requiredOption('--receiver-artifact <digest>', 'Independent administrator build already installed at the recipient')
    .requiredOption('--operator-review <digest>', 'Exact Xec operator review')
    .requiredOption('--operator-directory <directory>', 'Original private operator inputs')
    .requiredOption('--account <account>', 'Dedicated service account')
    .requiredOption('--instance <path>', 'Service view of the instance')
    .requiredOption('--state <path>', 'Physical instance directory')
    .option('--plan-review <digest>', 'Second delivery only, approved plan descriptor')
    .option('--host-review <digest>', 'Second delivery only, rechecked host review')
    .action(async (node, values) => {
      const receipt = await prepareDelivery(node, values, options);
      (options.progress ?? console.log)(JSON.stringify(receipt, null, 2));
    });
}
