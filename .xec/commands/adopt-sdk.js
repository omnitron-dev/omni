import { adoptSdk } from '../release/adopt-sdk.js';

export function command(program) {
  program.command('adopt-sdk').description('Update committed SDK inputs in a clean pnpm consumer without changing its running installation')
    .requiredOption('--project <directory>', 'Consumer Git root')
    .requiredOption('--qualification <directory>', 'Verified vendored SDK output')
    .requiredOption('--revision <sha>', 'Exact upstream source revision')
    .requiredOption('--manifest <sha256>', 'Inventory digest from the independent producer')
    .requiredOption('--scratch <directory>', 'External workspace for lock resolution')
    .option('--recovery-from <sha>', 'Check that only SDK bindings change from this exact consumer commit for a return build')
    .option('--recovery-snapshot <sha256>', 'Pin reviewed return inputs in a private Git ref without changing the consumer checkout')
    .option('--dry-run', 'Check all inputs and resolve the lock without writing consumer files')
    .option('--offline', 'Use only packages available in the pnpm store')
    .option('--managed-registry', 'Resolve the lock with the controller’s private registry reader')
    .allowExcessArguments(false)
    .action(async options => console.log(JSON.stringify(await adoptSdk(options))));
}
