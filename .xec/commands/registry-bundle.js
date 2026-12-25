import { prepareRegistryBundle } from '../release/registry-bundle.js';

export function command(program) {
  program.command('registry-bundle')
    .description('Prepare verified registry inputs for a separate offline Linux x64 issuer')
    .requiredOption('--project <directory>', 'Local Git repository root')
    .requiredOption('--revision <sha>', 'Reviewed project commit')
    .requiredOption('--workspace <directory>', 'Relative pnpm workspace root')
    .requiredOption('--framework-commit <sha>', 'Published SDK commit expected by release build')
    .requiredOption('--output <directory>', 'New private output directory, outside the checkout')
    .option('--reuse-directory <directory>', 'Prior private registry bundle for an ancestor of this revision, offline only')
    .option('--reuse-sha256 <digest>', 'Independently retained SHA-256 of the prior bundle.json')
    .option('--bootstrap', 'Prepare the framework workspace itself for a native toolchain build')
    .option('--pnpm-directory <directory>', 'Trusted directory containing the exact controller pnpm binary')
    .requiredOption('--managed-registry', 'Acquire the controller reader once with a 240s RPC deadline (offline reuse skips this step)')
    .allowExcessArguments(false)
    .action(async options => console.log(JSON.stringify(await prepareRegistryBundle(options))));
}
