import { hostPlan } from '../host-update/plan.js';

export function command(program, options = {}) {
  program.command('host-update <version>')
    .description('Check a staged Linux backend, owner and guardian transition without stopping services')
    .allowExcessArguments(false)
    .requiredOption('--node <node>', 'Registered recipient name or ID')
    .requiredOption('--scope <scope>', 'Requested systemd scope: system or user')
    .requiredOption('--baseline <file>', 'NATIVE.json for the immediate predecessor of the candidate')
    .requiredOption('--runtime <directory>', 'Retained candidate from xec update qualify')
    .requiredOption('--rollout <id>', 'Single-recipient Fleet stage or completed handoff to the candidate')
    .option('--direct', 'Review a single passive stage for a cold replacement of all three roles and a return to the same baseline')
    .option('--after-backend', 'Require the last Fleet handoff to have completed with the original owner and guardian')
    .option('--owner-baseline <file>', 'Retained owner and guardian NATIVE.json preceding the backend baseline')
    .option('--backend-rollout <id>', 'Successful Fleet handoff to the intermediate backend before the last rollout')
    .option('--handoff-intent <uuid>', 'Verify a separately dispatched stage from its exact GitHub attempt and job')
    .option('--stack-review <file>', 'Local JSON from a retained stack dry run, once per stack and runtime', (file, list) => [...list, file], [])
    .option('--project-review <file>', 'Installed project observation for a whole stack without release stamps', (file, list) => [...list, file], [])
    .option('--project-acceptance <file>', 'Original project acceptance, in observation order', (file, list) => [...list, file], [])
    .option('--project-archive <file>', 'Accepted archive with release.json, in observation order', (file, list) => [...list, file], [])
    .option('--managed-registry', 'Use the controller reader for private publication verification')
    .option('--operator-directory <directory>', 'Private directory returned by host-operator, only with --check and either --direct or --after-backend')
    .option('--operator-review <digest>', 'SHA-256 of the independently reviewed operator.json')
    .option('--stack <project/stack>', 'Expected receiver stack, repeat for every running stack', (value, list) => [...list, value], [])
    .addOption(program.createOption('--dry-run', 'Inspect the scope and print JSON without saving (default)').conflicts(['save', 'check']))
    .addOption(program.createOption('--save', 'Save the exact local assessment under .release-artifacts/host-update').conflicts('check'))
    .option('--check <digest>', 'Repeat all reads and compare the saved assessment, without activation')
    .addHelpText('after', [
      '',
      'For A to B to C, give --owner-baseline A, --baseline B, --runtime C, --backend-rollout AB and --rollout BC.',
      'Add --after-backend only once both Fleet operations have succeeded. Review A, B and C again for every stack.',
      'The resulting schema 4 plan restores A/A/C. Returning the backend to B needs its own reviewed handoff.',
      'Use the receiver stack names from the dry run. A scope request does not prove native service ownership.',
      '',
    ].join('\n'))
    .action(async (version, values) => {
      const report = await hostPlan(version, values, options);
      (options.progress ?? console.log)(JSON.stringify(report, null, 2));
    });
}
