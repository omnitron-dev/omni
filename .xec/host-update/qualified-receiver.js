import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { openReceiverCatalog } from './receiver.js';
import { checkedTree, withTreeVerifier } from './tree-verifier.js';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// Fleet permits only the controller reader to differ from the CI descriptor.
export function checkQualifiedInventory(ci, entry, catalogReview, verifier) {
  if (!digest(ci.readerArtifact) || ci.readerArtifact === entry.artifact || !digest(ci.manifestSha256) ||
      !isDeepStrictEqual(ci, { schema: 1, kind: 'receiver-inventory', activationAuthorized: false,
        readerArtifact: ci.readerArtifact, catalogReview, entry, verifier,
        manifestSha256: ci.manifestSha256, tree: checkedTree(ci.tree) }))
    throw Error('CI receiver inventory differs from the selected catalog or qualified Linux verifier');
}

// The installed reader authenticates the native and system proofs together.
// A missing or rejected proof must stop delivery, never trigger a local build.
export async function prepareQualifiedReceiver(home, values) {
  const { operatorDirectory, operatorReview, qualification, qualificationSha256, catalogReview, linuxFs } = values;
  if (![operatorDirectory, qualification].every(p => typeof p === 'string' && path.isAbsolute(p)) ||
      !digest(operatorReview) || !digest(qualificationSha256))
    throw Error('Supply the receiver operator directory, CI qualification and both review digests');

  const { entry, signal, local, resolve, save } = await openReceiverCatalog(home, values);
  const { receiverCatalogReview } = await local('services/fleet-receiver-inputs.js');
  if (typeof receiverCatalogReview !== 'function') throw Error('The installed SDK cannot verify CI receiver qualifications');
  const ci = receiverCatalogReview(operatorDirectory, operatorReview, qualification, qualificationSha256);
  return withTreeVerifier(linuxFs, entry.arch, async ({ verifier, binary }) => {
    checkQualifiedInventory(ci, entry, catalogReview, verifier);
    // The reader hashes the original compressed archive. No runtime directory
    // is created, no candidate code is loaded, and the host still verifies its tree.
    await resolve();
    return save(verifier, binary, ci);
  }, signal);
}
