import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { getExecutionSignal } from '@xec-sh/core';
import { registry } from './registry-reader.js';
import { archiveFilename, readRegular, readXecGraph, readXecReceipt, verifyPackage } from './xec-archives.js';

/** The independently supplied digest authenticates the selected offline evidence.
 * This makes no network request and does not attest to current registry state. */
export async function verifyXecArchives({ lockfile, importer, receipt, receiptSha256, archives }, signal = getExecutionSignal()) {
  signal?.throwIfAborted();
  const proof = await readXecReceipt(receipt, receiptSha256, signal);
  const { lockSha256, xecVersion, pins, snapshots } = await readXecGraph({ lockfile, importer }, signal);
  if (proof.lockSha256 !== lockSha256 || proof.importer !== importer)
    throw Error('Receipt must bind the exact registry, importer and lockfile');
  const remaining = new Set(pins.keys());
  for (const [id, integrity] of proof.pins) {
    if (!remaining.delete(id) || integrity !== pins.get(id).integrity) throw Error('Unexpected or mismatched archive in Xec receipt');
  }
  if (remaining.size) throw Error('Incomplete Xec receipt, missing ' + [...remaining].sort().join(', '));
  if (!(await lstat(archives)).isDirectory()) throw Error('Expected a physical archive directory');
  const directory = await realpath(archives);
  let bytes = 0;
  for (const [id, pin] of pins) {
    signal?.throwIfAborted();
    const file = archiveFilename(pin);
    const content = await readRegular(path.join(directory, file), 64, signal).catch(() => {
      signal?.throwIfAborted();
      throw Error('Missing or invalid original archive for ' + id);
    });
    await verifyPackage(content, id, pin, signal);
    bytes += content.length;
  }
  return { mode: 'offline', registry, importer, xecVersion, lockSha256, receiptSha256, packages: pins.size, snapshots, bytes };
}
