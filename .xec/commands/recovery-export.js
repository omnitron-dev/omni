import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadAutomation } from '../release/stack-auto.js';
import { exportRecovery } from '../release/recovery-export.js';

export function command(program) {
  program.command('recovery-export <policy> <snapshot>')
    .description('Stage a reviewed SDK or handler return and issuer bundle without starting a build')
    .option('--dry-run', 'Review the pinned input and print its receipt digest')
    .option('--review <sha256>', 'Match the exact reviewed snapshot receipt before staging')
    .allowExcessArguments(false)
    .action(async (file, snapshot, options) => {
      const policy = await loadAutomation(resolve(file));
      console.log(JSON.stringify(await exportRecovery(policy, await readFile(snapshot), options)));
    });
}
