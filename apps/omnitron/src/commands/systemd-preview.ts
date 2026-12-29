import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { z } from 'zod';
import { checkedPairPreview, previewComponent } from '../shared/system-preview.js';
import { systemPairHost } from './systemd-pair.js';
import { trustedTool, workerProperties } from './systemd-pair-transition.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const input = z.strictObject({
  account: z.string().regex(/^[a-z_][a-z0-9_.-]*\$?$/), instance: z.string(), state: z.string(),
  project: previewComponent, stack: previewComponent, baseline: digest, target: digest,
});
const selection = z.object({ activation: z.null(), selection: z.strictObject({
  protocol: z.literal(1), current: digest, revision: z.int().positive().max(Number.MAX_SAFE_INTEGER - 2),
  previous: digest.nullable(), bootstrap: digest, selectedAt: z.iso.datetime(),
}) });
const run = promisify(execFile);

// Both previews use the service account and the identical private mount view.
// The unprivileged CLI never receives a review, an executable or a path from the caller.
export async function readPairPreviews(request: unknown, read: (args: string[]) => Promise<unknown>) {
  const { project, stack, baseline, target } = input.parse(request);
  if (target === baseline) throw Error('The target must differ from the current runtime');
  const selected = async () => {
    const { selection: current } = selection.parse(await read(['backend', 'installation']));
    if (current.current !== baseline) throw Error('The baseline is no longer selected');
    return current;
  };
  const first = await selected();
  const reports: unknown[] = [];
  for (const artifact of [baseline, target]) {
    const report = await read(['stack', 'stop', project, stack, '--keep-infrastructure', '--for-runtime', artifact, '--dry-run']);
    reports.push(report);
  }
  if (!isDeepStrictEqual(await selected(), first)) throw Error('The native selection changed during preview');
  return checkedPairPreview({ revision: first.revision, reports }, { project, stack }, [baseline, target]);
}

export async function systemPreview(options: unknown) {
  const request = input.parse(options);
  const { account, instance, state, baseline, target } = request;
  const { uid, gid, group } = systemPairHost.identity(account);
  // A timed-out systemd-run client can leave a transient unit behind. Bound
  // that unit independently, including its children, inside the CLI timeout.
  const properties = workerProperties({ account, home: instance, state }, { owner: baseline, guardian: baseline, target }, group)
    .filter(property => !property.startsWith('--property=RuntimeMaxSec='));
  properties.push('--property=RuntimeMaxSec=85s', '--property=TimeoutStopSec=3s', '--property=KillMode=control-group');
  const node = trustedTool(process.execPath);
  const cli = trustedTool(fileURLToPath(new URL('../cli/omnitron.js', import.meta.url)));
  return readPairPreviews(request, async args => {
    const { stdout } = await run('/usr/bin/systemd-run', ['--system', '--no-ask-password', '--quiet', '--pipe',
      '--wait', '--collect', '--uid=' + uid, '--gid=' + gid, ...properties, '--', node, cli, '--json', ...args],
    { timeout: 90_000, maxBuffer: 1024 * 1024, env: { LANG: 'C', LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } })
      .catch(() => { throw Error('Dedicated account preview failed'); });
    const result = JSON.parse(stdout);
    if (result?.ok !== true) throw Error('Unconfirmed read-only preview');
    return result.data;
  });
}
