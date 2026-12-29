import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import { verifyOperatorInputs } from '../commands/system-delivery-inputs.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import type { KernelCatalogEntry } from '../shared/dto/kernel-catalog.js';
import { importKernelArchive } from './kernel-catalog.js';

const files = ['NATIVE.json', 'operator.json', 'runtime.tgz', 'system-transition-proof.json'];
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function physical(file: string) {
  if (!path.isAbsolute(file) || fs.realpathSync(file) !== file) throw Error('Expected a physical absolute catalog input');
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.uid !== BigInt(process.getuid!())) throw Error('Unexpected catalog input owner');
  return stat;
}

function snapshot(dir: string) {
  const parent = physical(dir);
  if (!parent.isDirectory() || (parent.mode & 0o7777n) !== 0o700n ||
      !isDeepStrictEqual(fs.readdirSync(dir).sort(), files))
    throw Error('Expected the private host-operator directory with four original files');
  const entries = files.map(name => {
    const st = physical(path.join(dir, name));
    // GitHub downloads may be readable inside the private directory. The
    // locally reviewed descriptor must remain private to its owner.
    if (!st.isFile() || st.nlink !== 1n || (st.mode & (name === 'operator.json' ? 0o7777n : 0o7733n)) !== 0o600n)
      throw Error('Unexpected catalog input type or mode');
    return [st.dev, st.ino, st.size, st.ctimeNs];
  });
  return [parent.dev, parent.ino, parent.ctimeNs, ...entries];
}

/** Controller-local admission only. Both independent reviews precede publication. */
export async function importReceiverCatalog(operatorDirectory: string, operatorReview: string, catalogReview: string,
  home = OMNITRON_HOME) {
  const parent = physical(home);
  if (!parent.isDirectory() || parent.mode & 0o022n) throw Error('Untrusted controller home');
  const before = snapshot(operatorDirectory);
  const data = (name: string) => readOwnedServiceBytes(path.join(operatorDirectory, name), process.getuid!(),
    16_384, name === 'operator.json');
  const op = verifyOperatorInputs(data('operator.json'), operatorReview, data('NATIVE.json'), data('system-transition-proof.json'));
  const { platform, arch, node: nodeVersion } = op.builds.at(-1)!;
  const expected: KernelCatalogEntry = { commit: op.operator, platform, arch, nodeVersion,
    artifact: op.operatorDigest, archive: op.archiveSha256, bytes: op.bytes };
  const receipt = Buffer.from(JSON.stringify(expected) + '\n');
  if (sha(receipt) !== catalogReview) throw Error('Native archive differs from the independent catalog review');
  const assertUnchanged = () => {
    if (!isDeepStrictEqual(before, snapshot(operatorDirectory))) throw Error('Receiver catalog inputs changed during import');
  };
  const { entry, catalogEntry } = await importKernelArchive(path.join(operatorDirectory, 'runtime.tgz'), expected,
    assertUnchanged, home);
  assertUnchanged();
  if (!readOwnedServiceBytes(catalogEntry, process.getuid!(), 4096, true).equals(receipt))
    throw Error('Published catalog receipt differs from the independent review');
  return { entry, catalogReview, catalogEntry };
}
