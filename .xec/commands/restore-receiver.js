import { restoreQualifiedReceiver } from '../native-baseline.js';

export function command(program) {
  program.command('restore-receiver').description('Verify the selected Linux receiver for a managed handoff rehearsal')
    .allowExcessArguments(false).action(restoreQualifiedReceiver);
}
