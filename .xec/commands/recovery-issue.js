import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadAutomation } from '../release/stack-auto.js';
import { issueRecovery } from '../release/recovery-issuer.js';

export function command(program) {
  program.command('recovery-issue <policy> <snapshot> <staged>')
    .description('Review or issue one isolated return release without delivery or activation')
    .requiredOption('--template <file>', 'Private return issuer workflow for the reviewed SDK')
    .option('--dry-run', 'Verify the staged source, candidate and return graph without contacting the controller')
    .option('--review <sha256>', 'Start or rejoin the reviewed return run')
    .option('--retry-capacity <runId/digest>', 'Replace a reviewed pre-build source-space refusal once')
    .allowExcessArguments(false)
    .action(async (file, snapshot, staged, values) => {
      const policy = await loadAutomation(resolve(file));
      const result = await issueRecovery(policy, await readFile(snapshot), JSON.parse(await readFile(staged, 'utf8')),
        resolve(values.template), { ...values, progress: event => console.error(JSON.stringify(event)) });
      console.log(JSON.stringify(result));
    });
}
