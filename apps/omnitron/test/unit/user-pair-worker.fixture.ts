import { runUserPairWorker } from '../../src/services/user-pair-worker.js';
import type { UserPairBinding, UserPairInvocation } from '../../src/services/user-pair-binding.js';
import type { UserLifecycleResult } from '../../src/commands/user-pair-journal.js';

// Only the OS identity is synthetic. The inherited channel and its closure use a real child.
Object.defineProperty(process, 'platform', { value: 'linux' });
for (const key of ['getuid', 'geteuid', 'getgid', 'getegid']) Object.defineProperty(process, key, { value: () => 1001 });
Object.defineProperty(process, 'getgroups', { value: () => [1001] });
process.once('message', async (data: { input: UserPairInvocation; binding: UserPairBinding; result: UserLifecycleResult }) => {
  try {
    const run = async (mode: string) => {
      if (data.input.operation !== mode) throw Error('Wrong lifecycle mode');
      return data.result;
    };
    const result = await runUserPairWorker(data.input, data.binding, {
      execute: () => run('execute'), observe: () => run('observe'),
    });
    process.send!(result);
  } catch { process.exitCode = 1; }
  finally { process.disconnect!(); }
});
