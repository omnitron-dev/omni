import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { ExecutionEngine } from '@xec-sh/core';
import type { FleetStaticAssetReceipt, LocalStaticAssetRequest } from '../shared/dto/static-assets.js';
import { assetRequest, publishVerifiedAssets } from './fleet-static-assets.js';
import { hostOperationBarrierCommand } from './host-operation-barrier.js';
import { pendingReceiptsCommand } from './host-upgrade.js';
import { managedHostCommand, type ManagedHostEvidence } from './managed-rollout.js';
import { withNodeLeases } from './node-deploy-lease.js';
import { immutableAssetsScript, verifiedAssetReceipt } from './static-carry-forward.js';

const node = 'local';

/** Run the Fleet receiver on its own Linux host. Never resolve an SSH registration or an operator-supplied target. */
export async function publishLocalAssets(input: LocalStaticAssetRequest): Promise<FleetStaticAssetReceipt> {
  if (!input || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'owner') || !Object.hasOwn(input, 'sources'))
    throw Error('Local publication accepts only an owner and release sources');
  const request = assetRequest({ nodeId: node, owner: input.owner, sources: input.sources });
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0)
    throw Error('Local asset publication requires the enrolled Linux host administrator');
  const home = userInfo().homedir;
  if (process.env['OMNITRON_HOME'] && process.env['OMNITRON_HOME'] !== join(home, '.omnitron'))
    throw Error('Local asset publication requires the enrolled default instance');

  // Use the existing Fleet lease, execution guard and installed operations unchanged.
  // Only platform-generated commands enter Xec. Inventories travel as private files.
  const engine = new ExecutionEngine({ defaultTimeout: 0 });
  const execute = async (operation: string, timeout: number) => {
    const result = await engine.execute({
      adapter: 'local', command: '/bin/sh', args: ['-s'], shell: false, stdin: operation + '\n',
      cwd: '/', envMode: 'replace', env: { HOME: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin', LC_ALL: 'C' },
      nothrow: true, timeout, maxBuffer: 8 * 1024 * 1024,
    });
    return { code: result.exitCode, stdout: result.stdout };
  };
  const leaseRunner = async (command: string) => {
    const result = await execute(command, 30_000);
    if (result.code !== 0) throw Error('Machine lease operation failed');
    return result.stdout.trim();
  };
  try {
    return await publishVerifiedAssets(request, run => withNodeLeases(
      [{ node, run: leaseRunner }], 'publish verified immutable assets', createNullLogger(), async leases => {
        if (!leases.has(node)) throw Error('Local machine deployment lease is unavailable');
        const read = async (command: string, timeout: number) => {
          await leases.confirm(node, 'local asset operation');
          return execute(leases.guard(node, command, timeout), timeout + 45_000);
        };
        const checked = async (command: string, timeout: number) => {
          const result = await read(command, timeout);
          if (result.code !== 0) throw Error('Guarded asset operation failed');
          return result.stdout;
        };
        const settled = async () => {
          const barrier = JSON.parse(await checked(hostOperationBarrierCommand(), 30_000));
          if (barrier?.clear !== true || barrier.scoped !== false) throw Error('Host operation is pending');
          const pending = JSON.parse(await checked(pendingReceiptsCommand('/opt/omnitron'), 30_000));
          if (!Array.isArray(pending) || pending.length) throw Error('Host upgrade is pending');
        };
        return run({
          read,
          inspect: async () => {
            await settled();
            const evidence: Pick<ManagedHostEvidence, 'bundle'> | null =
              JSON.parse(await checked(managedHostCommand({ operation: 'inspect' }), 480_000));
            if (!evidence?.bundle?.managed) throw Error('A managed Linux installation is required');
            return evidence.bundle;
          },
          publish: async publication => {
            const directory = await mkdtemp('/tmp/omnitron-local-assets-');
            try {
              const file = join(directory, 'request.json');
              await writeFile(file, JSON.stringify(publication), { mode: 0o600, flag: 'wx' });
              await settled();
              return verifiedAssetReceipt(publication, await checked(immutableAssetsScript(file), 300_000));
            } finally { await rm(directory, { recursive: true, force: true }); }
          },
        });
      },
    ));
  } finally { await engine.dispose(); }
}
