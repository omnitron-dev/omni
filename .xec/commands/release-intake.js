import { collectCommand } from '../release/intake.js';

export function command(program) {
  program.command('release-intake <profile> <request>')
    .description('Verify the reviewed issuer run and import the same release, declarations and logs')
    .allowExcessArguments(false)
    .requiredOption('--out <file>', 'Immutable issuer receipt for Files and recovery planning')
    .option('--destination <path>', 'Stage through Files in the serving node’s root-relative .omnitron/releases directory')
    .action((profile, request, values) => collectCommand(profile, request, values.out, values.destination));
}
