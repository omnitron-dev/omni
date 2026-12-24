import { checkUiVersions } from '../release/check-ui-versions.js';

export function command(program) {
  program.command('check-ui-versions')
    .description('Check Omnitron releases, Lumen and Prism dependencies and Xec against the managed registry without installing packages')
    .addOption(program.createOption('--managed-registry', 'Read metadata with the controller reader').conflicts('offline'))
    .option('--offline', 'Inventory local manifests and the pnpm lock only')
    .allowExcessArguments(false)
    .action(async values => {
      const report = await checkUiVersions(values);
      console.log(JSON.stringify(report));
      if (!report.complete) throw Error('Incomplete UI version check. See the reported statuses.');
    });
}
