import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { RuntimeInstallation } from '../daemon/runtime-installation.js';
import { checkNativeArchive } from '../services/fleet-receiver-inputs.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { receiverRetention, retentionPurpose } from '../shared/receiver-retention.js';
import { inspectRuntimeArtifact } from '../shared/runtime-artifact.js';
import { readOwnedServiceBytes, serviceReadFlags } from './service-record.js';
import { adminDirectory, checkHostPin, sha256 } from './system-delivery-site.js';
import { passiveReceiver } from './user-operator-delivery.js';
import { guarded } from './user-pair-operator.js';

// The immutable installation can be on another filesystem. Refuse a mount
// inside the upload even for a bind of another directory on the same device.
function noMounts(stage: string) {
  const lines = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
  if (lines.pop() !== '' || !lines.length) throw Error('Incomplete mount inventory');
  for (const line of lines) {
    const fields = line.split(' ');
    for (const file of [fields[3], fields[4]]) {
      if (!file?.startsWith('/') || file === stage || file.startsWith(stage + '/'))
        throw Error('Mounted or unverifiable receiver input');
    }
  }
}

// Only remove names known to both audited copies, including empty directories
// (not part of protocol 1). A later addition cannot be swept up recursively.
function duplicates(source: string, installed: string) {
  const device = fs.lstatSync(source, { bigint: true }).dev;
  const names = [''];
  const cleanup: (() => void)[] = [];
  for (const name of names) {
    const file = path.join(source, name), copy = path.join(installed, name);
    const a = fs.lstatSync(file, { bigint: true }), b = fs.lstatSync(copy, { bigint: true });
    if (names.length > 1_000_000 || a.dev !== device || a.mode !== b.mode || a.uid !== b.uid ||
        (a.dev === b.dev && a.ino === b.ino)) throw Error('Unconfirmed receiver duplicate');
    if (a.isDirectory()) {
      const list = fs.readdirSync(file).sort();
      if (!same(list, fs.readdirSync(copy).sort())) throw Error('Different installed inventory');
      for (const child of list) names.push(path.join(name, child));
    } else if (a.nlink !== 1n || b.nlink !== 1n || a.size !== b.size) throw Error('Shared receiver entry');
    cleanup.push(() => {
      const now = fs.lstatSync(file, { bigint: true });
      if (now.ino !== a.ino || now.dev !== a.dev || now.mode !== a.mode ||
          (!a.isDirectory() && now.ctimeNs !== a.ctimeNs)) throw Error('Receiver input changed');
      if (a.isDirectory()) fs.rmdirSync(file);
      else fs.unlinkSync(file);
    });
  }
  return cleanup.reverse();
}

/** Only the verified successor can discard duplicate transfer bytes. The
 * prior installed receiver, slot directory and verifier remain inspectable. */
export async function retireReceiverUpload(encoded: string) {
  try {
    if (encoded.length > 4096) throw Error('Oversized retention request');
    const q = receiverRetention.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')));
    if (Buffer.from(JSON.stringify(q)).toString('base64url') !== encoded || passiveReceiver() !== q.artifact)
      throw Error('Unexpected successor');
    return await guarded(retentionPurpose(q), fleetTransitionTiming.inspection, async check => {
      const registry = await RuntimeInstallation.openReadOnly('/root/.omnitron-maintenance');
      if (!registry) throw Error('No installation');
      try {
        const p = q.prior;
        const stage = path.join(path.dirname(registry.home), '.omnitron-receiver-' + p.inboxId);
        const source = path.join(stage, 'source'), archive = path.join(stage, 'runtime.tgz');
        const installed = registry.releasePath(p.artifact), current = registry.releasePath(q.artifact);
        const identity = () => {
          check();
          checkHostPin(q.sshFingerprint);
          registry.assertOrdinaryReceiver(p.inboxId);
          registry.assertOrdinaryReceiver(q.inboxId);
          for (const dir of [registry.home, registry.directory, registry.releases, stage]) adminDirectory(dir, 0o700);
          for (const dir of [source, installed, current]) adminDirectory(dir);
          noMounts(stage);
          const digest = (file: string, limit: number) => sha256(readOwnedServiceBytes(file, process.getuid!(), limit));
          if (!same(fs.readdirSync(stage).sort(), ['runtime.tgz', 'source', 'verify-tree']) ||
              digest(path.join(stage, 'verify-tree'), 1024 * 1024) !== p.verifier ||
              [source, installed].some(dir => digest(path.join(dir, 'RUNTIME.json'), 16_384) !== p.manifest))
            throw Error('Unexpected receiver stage');
          return [stage, source, installed, current, archive, path.join(registry.directory, 'state.db')].map(file => {
            const st = fs.lstatSync(file, { bigint: true });
            return [st.dev, st.ino, st.ctimeNs];
          });
        };
        const original = identity();
        await checkNativeArchive(archive, p, false);
        const previous = await inspectRuntimeArtifact(installed, p.artifact);
        const upload = await inspectRuntimeArtifact(source, p.artifact);
        const cleanup = duplicates(source, installed);
        await previous.assertUnchanged();
        await upload.assertUnchanged();
        if (!same(original, identity())) throw Error('Changed receiver evidence');
        for (const [index, remove] of cleanup.entries()) {
          if (!(index % 4096)) check();
          remove();
        }
        check();
        fs.unlinkSync(archive);
        const fd = fs.openSync(stage, serviceReadFlags | fs.constants.O_DIRECTORY);
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        return { retired: p.inboxId, retained: p.artifact };
      } finally { await registry.close(); }
    });
  } catch { throw Error('Unconfirmed passive receiver input retention'); }
}
