import { verifyXecArchives } from '../release/verify-xec-archives.js';

export function command(program) {
  program.command('verify-xec-archives')
    .description('Check retained registry archives for the complete locked Xec dependency graph offline')
    .requiredOption('--lockfile <file>', 'Reviewed pnpm-lock.yaml')
    .requiredOption('--importer <directory>', 'Workspace-relative pnpm importer, or . for the root')
    .requiredOption('--receipt <file>', 'Sanitized registry JSON with registry, importer, lockSha256 and archives')
    .requiredOption('--receipt-sha256 <digest>', 'Independently trusted SHA-256 of the receipt bytes')
    .requiredOption('--archives <directory>', 'Original compressed files named <SHA-512 hex>.tgz')
    .allowExcessArguments(false)
    .action(async options => console.log(JSON.stringify(await verifyXecArchives(options))));
}
