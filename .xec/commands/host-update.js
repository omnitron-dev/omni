import { hostPlan } from '../host-update/plan.js';

export function command(program, options = {}) {
  program.command('host-update <version>')
    .description('Check a staged Linux backend, owner and guardian transition without stopping services')
    .allowExcessArguments(false)
    .requiredOption('--node <node>', 'Registered recipient name or ID')
    .requiredOption('--scope <scope>', 'Requested systemd scope: system or user')
    .requiredOption('--baseline <file>', 'NATIVE.json from the current Linux installation')
    .requiredOption('--runtime <directory>', 'Retained candidate from xec update qualify')
    .requiredOption('--rollout <id>', 'Single-recipient stage from xec update plan')
    .option('--after-backend', 'Review a completed Fleet handoff with the original system owner and guardian')
    .option('--owner-baseline <file>', 'Retained owner and guardian NATIVE.json preceding the current backend')
    .option('--backend-rollout <id>', 'Successful Fleet handoff to the current backend, before the new stage')
    .option('--handoff-intent <uuid>', 'Verify a separately dispatched stage from its exact GitHub attempt and job')
    .option('--stack-review <file>', 'Local JSON from a retained stack dry run, once per stack and runtime', (file, list) => [...list, file], [])
    .option('--project-review <file>', 'Installed project observation for a whole stack without release stamps', (file, list) => [...list, file], [])
    .option('--project-acceptance <file>', 'Original project acceptance, in observation order', (file, list) => [...list, file], [])
    .option('--project-archive <file>', 'Accepted archive with release.json, in observation order', (file, list) => [...list, file], [])
    .option('--managed-registry', 'Use the controller reader for private publication verification')
    .option('--stack <project/stack>', 'Expected receiver stack, repeat for every running stack', (value, list) => [...list, value], [])
    .addOption(program.createOption('--dry-run', 'Inspect the scope and print JSON without saving (default)').conflicts(['save', 'check']))
    .addOption(program.createOption('--save', 'Save the exact local assessment under .release-artifacts/host-update').conflicts('check'))
    .option('--check <digest>', 'Repeat all reads and compare the saved assessment, without activation')
    .addHelpText('after', '\nUse the receiver stack names from the dry run. A scope request does not prove native service ownership.\n')
    .action(async (version, values) => {
      const report = await hostPlan(version, values, options);
      (options.progress ?? console.log)(JSON.stringify(report, null, 2));
    });
}
