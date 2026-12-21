import { prepareReceiver } from '../host-update/receiver.js';

export function command(program, options = {}) {
  program.command('host-receiver <home>')
    .description('Prepare a passive Linux receiver inventory from a reviewed local controller catalog')
    .allowExcessArguments(false)
    .requiredOption('--reader-artifact <digest>', 'Independently trusted installed native controller SDK')
    .requiredOption('--receiver-artifact <digest>', 'Qualified Linux build digest, distinct from the reader')
    .requiredOption('--catalog-entry <file>', 'Physical path to the matching controller build.json')
    .requiredOption('--catalog-review <digest>', 'Independent SHA-256 of the original catalog receipt')
    .requiredOption('--linux-fs <archive>', 'Exact released Xec Linux filesystem package')
    .requiredOption('--output <directory>', 'New private directory for the verifier and inventory')
    .action(async (home, values) => {
      const result = await prepareReceiver(home, values);
      (options.progress ?? console.log)(JSON.stringify(result, null, 2));
    });
}
