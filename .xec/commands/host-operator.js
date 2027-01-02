import { prepareOperator } from '../host-update/operator.js';

export function command(program, options = {}) {
  program.command('host-operator <commit>')
    .description('Prepare the verified Linux administrator archive and isolated transition evidence locally')
    .allowExcessArguments(false)
    .requiredOption('--native-run <id>', 'Successful native handoff for the operator commit')
    .option('--native-archive <file>', 'Verify a private GitHub Actions ZIP against that exact native run instead of downloading it again')
    .requiredOption('--proof-run <id>', 'Successful system transition at the same commit')
    .option('--direct-builds <file>', 'Physical JSON file with the two exact rehearsed native receipts in A,C order')
    .option('--require-forward', 'Also require a new-generation recovery on a separate isolated host in this run')
    .option('--receiver-operator', 'Require the independent operator rehearsal on the pinned receiver chain')
    .option('--user-pair', 'Verify the user-manager rehearsal and register its native archive and receipts on the controller')
    .requiredOption('--output <directory>', 'New private absolute directory on the controller')
    .action(async (commit, values) => {
      const result = await prepareOperator(commit, values, options);
      (options.progress ?? console.log)(JSON.stringify(result, null, 2));
    });
}
