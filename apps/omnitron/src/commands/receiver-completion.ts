import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { RuntimeInstallation } from '../daemon/runtime-installation.js';
import { sha } from '../services/fleet-delivery-inputs.js';
import { checkNativeArchive } from '../services/fleet-receiver-inputs.js';
import { completionPurpose, completionReceipt, decodeCompletion } from '../shared/dto/receiver-completion.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { inspectRuntimeArtifact } from '../shared/runtime-artifact.js';
import { readStageMachineIdentity } from './legacy-stage-fence.js';
import { readOwnedServiceBytes } from './service-record.js';
import { adminDirectory, checkHostPin } from './system-delivery-site.js';
import { passiveReceiver } from './user-operator-delivery.js';
import { guarded } from './user-pair-operator.js';

/** Runs only from a separate, already installed administrative receiver.
 * The caller supplies commitments and UUIDs, never filesystem paths. */
export async function receiveCompletion(encoded: string) {
  try {
    const command = decodeCompletion(encoded);
    const p = command.plan;
    if (passiveReceiver() !== p.inspectorArtifact) throw Error('Different receiver');
    return await guarded(completionPurpose(command), fleetTransitionTiming.inspection, async check => {
      const home = '/root/.omnitron-maintenance';
      const stage = '/root/.omnitron-receiver-' + p.selector.inboxId;
      const source = path.join(stage, 'source'), archive = path.join(stage, 'runtime.tgz');
      const machine = readStageMachineIdentity();
      const guard = () => {
        check();
        checkHostPin(p.sshFingerprint);
        if (!same(machine, readStageMachineIdentity())) throw Error('Different machine');
        for (const dir of [home, home + '/runtime', home + '/runtime/releases', stage]) adminDirectory(dir, 0o700);
        adminDirectory(source);
        if (sha(readOwnedServiceBytes(path.join(source, 'RUNTIME.json'), 0, 16_384)) !== p.manifestSha256)
          throw Error('Different native manifest');
      };
      guard();
      const locations = [stage, source, archive, home + '/runtime', home + '/runtime/releases', home + '/runtime/state.db'];
      const identity = () => locations.map(file => {
        const { dev, ino, ctimeNs } = fs.lstatSync(file, { bigint: true });
        return [dev, ino, ...(file.startsWith(stage) ? [ctimeNs] : [])];
      });
      const original = identity();
      const confirm = () => {
        guard();
        if (!same(identity(), original)) throw Error('Receiver storage changed');
      };
      await checkNativeArchive(archive, p, false);
      const registry = await RuntimeInstallation.open(home, command.operation === 'complete' ? { existing: true } : { readOnly: true });
      if (!registry) throw Error('Missing receiver installation');
      try {
        for (const id of [p.previousArtifact, p.inspectorArtifact]) {
          const dir = registry.releasePath(id);
          adminDirectory(dir);
          await inspectRuntimeArtifact(dir, id);
        }
        confirm();
        await registry.completeReceiver(command, source, confirm);
        confirm();
        return completionReceipt(command);
      } finally { await registry.close(); }
    });
  } catch {
    throw Error('Cannot confirm the passive receiver completion');
  }
}
