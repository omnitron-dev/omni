import { snapshotRecoveryHandlers } from '../release/recovery-handlers.js';

export function command(program) {
  program.command('recovery-handlers')
    .description('Pin a separate same-SDK return without changing the candidate branch')
    .requiredOption('--project <root>', 'Primary application Git checkout')
    .requiredOption('--candidate <sha>', 'Exact clean main commit')
    .requiredOption('--sdk <sha>', 'Exact registered SDK commit shared by both releases')
    .requiredOption('--scratch <directory>', 'Private external directory for inputs and temporary Git index')
    .requiredOption('--changes <file>', 'Private JSON list of existing handlers and replacement filenames')
    .option('--dry-run', 'Inspect both sets of inputs without writing Git objects')
    .option('--review <sha256>', 'Pin only the reviewed handler changes under a private return ref')
    .allowExcessArguments(false)
    .action(async options => console.log(JSON.stringify(await snapshotRecoveryHandlers(options))));
}
