import { getExecutionSignal } from '@xec-sh/core';
import { handlerInputs } from '../release/handler-inputs.js';

const pipeline = ['definition', 'store', 'source'];
const handler = ['handlerRequest', 'approval', 'approvalSha256', 'handlerPlan', 'planSha256', 'qaHome'];

function once(value, previous) {
  if (previous !== undefined || !value) throw Error('Supply each recovery input exactly once');
  return value;
}

async function loadStager(mode) {
  if (process.platform !== 'linux') throw Error('Run input staging on the enrolled Linux qualification node');
  if (mode === 'handler') return (await import('../../apps/omnitron/dist/recovery-review.js')).stageHandlerRecoveryInputs;
  return (await import('../../apps/omnitron/dist/services/recovery-inputs.js')).stageRecoveryInputs;
}

export function command(program, options = {}) {
  program.command('recovery-inputs').description('Stage checked release bytes and Git probe on the Linux qualification node')
    .option('--definition <file>', 'Native qualification Pipeline JSON', once)
    .option('--store <dir>', 'QA release store holding all three issued releases', once)
    .option('--source <dir>', 'QA project Git repository containing the exact reviewed probe commit', once)
    .option('--handler-request <file>', 'Local registration, apps and three pinned release inputs in JSON', once)
    .option('--approval <file>', 'Original handler approval bytes', once)
    .option('--approval-sha256 <sha>', 'Independent SHA-256 of the approval', once)
    .option('--handler-plan <file>', 'Original prepareHandlerRecovery result in JSON', once)
    .option('--plan-sha256 <sha>', 'Independent SHA-256 of the handler plan bytes', once)
    .option('--qa-home <dir>', 'Absolute private home of the isolated QA user', once)
    .addHelpText('after', '\nSupply all three Pipeline options or all six handler options. Neither mode runs a probe.')
    .allowExcessArguments(false)
    .action(async values => {
      const supplied = key => values[key] !== undefined;
      const useHandler = handler.some(supplied);
      if (useHandler ? pipeline.some(supplied) || !handler.every(supplied) : !pipeline.every(supplied))
        throw Error('Choose exactly one complete input set for Pipeline or handler staging');
      const signal = getExecutionSignal();
      signal?.throwIfAborted();
      const stage = await (options.loadStager ?? loadStager)(useHandler ? 'handler' : 'pipeline');
      if (typeof stage !== 'function') throw Error('The built Omnitron SDK lacks the selected recovery staging API');
      const args = useHandler ? await handlerInputs(values, signal) : [values.definition, values.store, values.source];
      signal?.throwIfAborted();
      const result = await stage(...args);
      if (useHandler && result?.deploymentAuthorized !== false) throw Error('Invalid handler staging receipt');
      (options.progress ?? console.log)(JSON.stringify(result));
    });
}
