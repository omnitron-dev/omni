import { checkUiVersions } from '../release/check-ui-versions.js';

export async function writeUiVersionReport(report, output = process.stdout) {
  // Xec can exit immediately after a failed action. Wait for the entire
  // inventory to reach the pipe before reporting an incomplete check.
  await new Promise((resolve, reject) => {
    output.write(JSON.stringify(report) + '\n', error => error ? reject(error) : resolve());
  });
  if (!report.complete) throw Error('Incomplete UI version check. See the reported statuses.');
}

export function command(program) {
  program.command('check-ui-versions')
    .description('Check Omnitron releases, Lumen and Prism dependencies, Xec and Kysera without installing packages')
    .addOption(program.createOption('--managed-registry', 'Read metadata with the controller reader').conflicts('offline'))
    .option('--offline', 'Inventory local manifests and the pnpm lock only')
    .allowExcessArguments(false)
    .action(async values => writeUiVersionReport(await checkUiVersions(values)));
}
