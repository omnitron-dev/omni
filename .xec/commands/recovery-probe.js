import { snapshotRecoveryProbe } from '../release/recovery-probe.js';

export function command(program) {
  program.command('recovery-probe')
    .description('Review or pin a protocol 3 QA probe without changing the candidate branch')
    .requiredOption('--project <root>', 'Primary application Git checkout')
    .requiredOption('--candidate <sha>', 'Exact clean main commit')
    .requiredOption('--policy <file>', 'Private protocol 3 policy inside scratch')
    .requiredOption('--source <file>', 'Private Xec TypeScript source inside scratch')
    .requiredOption('--scratch <directory>', 'Private external directory for inputs and temporary Git index')
    .option('--dry-run', 'Review the candidate and both inputs without writing Git objects')
    .option('--review <sha256>', 'Pin exactly the reviewed bytes under a private qualification ref')
    .allowExcessArguments(false)
    .action(async options => console.log(JSON.stringify(await snapshotRecoveryProbe(options))));
}
