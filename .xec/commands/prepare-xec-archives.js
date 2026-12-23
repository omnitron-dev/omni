import { prepareXecArchives } from '../release/prepare-xec-archives.js';

export function command(program) {
  program.command('prepare-xec-archives')
    .description('Collect original Xec archives with the controller reader for offline verification')
    .requiredOption('--managed-registry', 'Use only the controller’s managed private registry reader')
    .requiredOption('--lockfile <file>', 'Reviewed pnpm-lock.yaml')
    .requiredOption('--lock-sha256 <digest>', 'Independent SHA-256 of the reviewed lockfile')
    .requiredOption('--importer <directory>', 'Workspace-relative pnpm importer, or . for the root')
    .requiredOption('--output <directory>', 'Absolute path to an existing private directory owned by the operator')
    .option('--reuse-sha256 <digest>', 'Trust matching archives from this prior receipt in the output directory (repeatable)',
      (digest, previous) => [...previous, digest], [])
    .allowExcessArguments(false)
    .action(async options => console.log(JSON.stringify(await prepareXecArchives(options))));
}
