import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { privateDirectory, readApprovalFile, userOperatorRoot, userPairInbox } from '../services/user-pair-files.js';
import { recordDelivery } from '../services/fleet-delivery-inputs.js';
import { operatorMetadata, placementFiles, placementInbox, placementPurpose, placementReply,
  placementSelector, readPlacement } from '../services/user-operator-placement.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { adminDirectory } from './system-delivery-site.js';
import { publishOperatorDirectory } from './system-delivery.js';
import { installOperatorRuntime, verifyOperatorRuntime } from './system-delivery-runtime.js';
import { guarded, verifyUserEnrollment } from './user-pair-operator.js';

export function passiveReceiver() {
  const base = '/root/.omnitron-maintenance/runtime/releases';
  const dir = path.dirname(process.execPath);
  const id = path.basename(dir);
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 ||
      !/^[a-f0-9]{64}$/.test(id) || path.dirname(dir) !== base || process.execPath !== path.join(dir, 'node') ||
      process.argv[1] !== path.join(dir, 'packages/0/dist/cli/omnitron.js') ||
      fs.realpathSync(process.argv[1]) !== process.argv[1] || fs.realpathSync(process.execPath) !== process.execPath)
    throw Error('Use the independently installed administrative receiver');
  adminDirectory(base);
  adminDirectory(dir);
  return id;
}

function capacity(dir: string, extra: bigint) {
  const s = fs.statfsSync(dir, { bigint: true });
  if (s.bsize <= 0n || s.bavail * s.bsize < extra + 1024n ** 3n)
    throw Error('Insufficient operator staging or return capacity');
}

/** Exclusive, passive publication only. The service user sees the public
 * runtime tree. The administrator retains all registration receipts privately. */
export async function receiveUserOperator(mode: string, id: string) {
  if (!['inbox', 'place', 'inspect'].includes(mode)) throw Error('Unknown operator placement operation');
  const q = placementSelector.parse({ commandId: id, operation: mode === 'inspect' ? 'inspect-placement' : 'place' });
  const receiver = passiveReceiver();
  return guarded(placementPurpose(q), fleetTransitionTiming.inspection, async check => {
    adminDirectory('/var/lib');
    privateDirectory(userPairInbox, mode === 'inbox');
    const inbox = placementInbox(id);
    if (mode === 'inbox') {
      // Bound both the upload and the extracted tree even before receiving
      // the metadata. No request may ask for an unbounded transfer.
      capacity(userPairInbox, 2n ** 32n + 2n ** 28n);
      check();
      fs.mkdirSync(inbox, { mode: 0o700 });
      recordDelivery(inbox, 'receiver.json', Buffer.from(JSON.stringify({ id, receiver })));
      return placementReply(id, false);
    }
    privateDirectory(inbox);
    if (!readApprovalFile(path.join(inbox, 'receiver.json')).equals(Buffer.from(JSON.stringify({ id, receiver }))))
      throw Error('Different administrative inbox');
    const request = path.join(inbox, 'placement.json');
    const p = readPlacement(request, id);
    if (p.receiverArtifact === receiver) throw Error('Operator must be independent of receiver');
    const dir = userOperatorRoot(p.qualification);
    const refresh = () => {
      check();
      if (!same(readPlacement(request, id), p)) throw Error('Changed operator placement');
      verifyUserEnrollment(p);
    };
    refresh();
    const archive = path.join(inbox, 'runtime.tgz');
    if (mode === 'place') {
      const { op, recipient } = operatorMetadata(inbox, p, 'incoming');
      await publishOperatorDirectory(dir, 0o755, async stage => {
        capacity(stage, (2n ** 31n) + (2n ** 28n));
        const receipts = privateDirectory(path.join(stage, 'receipts'), true);
        for (const name of placementFiles)
          recordDelivery(receipts, name, readApprovalFile(path.join(inbox, name), 1024 ** 2));
        recordDelivery(receipts, 'recipient.json', Buffer.from(JSON.stringify(recipient)));
        if (!same(operatorMetadata(receipts, p, 'installed').op, op)) throw Error('Operator metadata changed');
        refresh();
        await installOperatorRuntime(stage, archive, op);
        refresh();
      });
    }
    adminDirectory(dir, 0o755);
    const metadata = path.join(dir, 'receipts');
    const { op } = operatorMetadata(metadata, p, 'installed');
    await verifyOperatorRuntime(dir, op);
    refresh();
    if (!same(operatorMetadata(metadata, p, 'installed').op, op)) throw Error('Operator changed during verification');
    // An inspection after a lost response has no cleanup or publication effects.
    if (mode === 'place') fs.unlinkSync(archive);
    return placementReply(id, true);
  });
}
