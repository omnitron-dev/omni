import { prepareQualifiedReceiver } from '../host-update/qualified-receiver.js';

export function command(program, options = {}) {
  program.command('host-receiver <home>')
    .description('Bind the CI-qualified Linux inventory to the installed controller without unpacking the runtime')
    .allowExcessArguments(false)
    .requiredOption('--reader-artifact <digest>', 'Independently trusted installed native controller SDK')
    .requiredOption('--receiver-artifact <digest>', 'Qualified Linux build digest, distinct from the reader')
    .requiredOption('--catalog-entry <file>', 'Physical path to the matching controller build.json')
    .requiredOption('--catalog-review <digest>', 'Independent SHA-256 of the original catalog receipt')
    .requiredOption('--operator-directory <directory>', 'Qualified receiver inputs from host-operator')
    .requiredOption('--operator-review <digest>', 'Independent SHA-256 of the receiver operator descriptor')
    .requiredOption('--qualification <file>', 'CI receiver-proof.json for this delivery')
    .requiredOption('--qualification-sha256 <digest>', 'Independent SHA-256 of the CI qualification')
    .requiredOption('--linux-fs <archive>', 'Exact released Xec Linux filesystem package')
    .requiredOption('--output <directory>', 'New private directory for the verifier and inventory')
    .action(async (home, values) => {
      const result = await prepareQualifiedReceiver(home, values);
      (options.progress ?? console.log)(JSON.stringify(result, null, 2));
    });
}
