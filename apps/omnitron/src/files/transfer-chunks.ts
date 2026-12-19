import type { FileArchiveMember, FileChunk, FileUpload } from '../shared/dto/files.js';
import { FILE_LIMITS } from './file-node.js';

interface Transfer {
  id: string;
  size: number;
  /** Only the controller's sealed local snapshot can be read ahead. */
  localArchive: boolean;
  checkpoint(): Promise<void>;
  read(offset: number, maxBytes: number): Promise<FileChunk>;
  write(chunk: FileChunk): Promise<FileUpload>;
  status(): Promise<FileUpload>;
  reuse?: {
    members: FileArchiveMember[];
    copy(chunk: Pick<FileChunk, 'offset' | 'sha256'>, member: FileArchiveMember, length: number): Promise<FileUpload | null>;
  };
  progress(offset: number, reusedBytes?: number): void;
}

type Outcome = { receipt: FileUpload } | { error: unknown };
type Frame = { end: number; outcome: Promise<Outcome> };

/**
 * FileNode serializes writes per root, syncs bytes, then journals the offset.
 * Overlap the mesh round trips, never the receiver's durable commits. Only
 * retire frames in order, even if the last RPC finishes first.
 */
export async function transferChunks(admission: FileUpload, transfer: Transfer): Promise<FileUpload> {
  const { size, id } = transfer;
  function check(receipt: FileUpload) {
    if (
      receipt.id !== id ||
      receipt.size !== size ||
      !Number.isSafeInteger(receipt.offset) ||
      receipt.offset < 0 ||
      receipt.offset > size ||
      (receipt.offset < size && receipt.state !== 'receiving')
    )
      throw new Error('Invalid destination upload receipt');
  }
  function acknowledge(receipt: FileUpload, end: number) {
    check(receipt);
    if (receipt.offset !== end || receipt.state !== 'receiving')
      throw new Error('Destination did not acknowledge the exact transfer frame');
  }
  check(admission);
  const limit = transfer.localArchive ? (admission.archiveChunkBytes ?? FILE_LIMITS.chunk) : FILE_LIMITS.chunk;
  if (!Number.isSafeInteger(limit) || limit < FILE_LIMITS.chunk || limit > FILE_LIMITS.archiveChunk)
    throw new Error('Invalid destination archive frame size');

  // At most 4 MiB of raw payload per transfer and 6 outstanding RPCs per
  // destination. Four simultaneous transfers stay below FileNode's 32-call cap.
  let capacity = transfer.localArchive ? Math.min(6, Math.floor((4 * 1024 ** 2) / limit)) : 1;
  let confirmed = admission;
  let next = confirmed.offset;
  const pending: Frame[] = [];
  const drain = () => Promise.all(pending.map((frame) => frame.outcome));
  const reuse = transfer.localArchive && admission.archiveReuse === true ? transfer.reuse : undefined;
  const rangeBytes = FILE_LIMITS.archiveReuse;
  const literal = new Set<number>();
  transfer.progress(next, confirmed.reusedBytes);
  try {
    while (confirmed.offset < size) {
      while (pending.length < capacity && next < size) {
        await transfer.checkpoint();
        const member = reuse?.members.find(item => !literal.has(item.entry) && next < item.offset + item.size);
        const inside = member && next >= member.offset;
        // A cache miss needs a literal retry at the same offset. Keep that
        // decision ordered with respect to the receiver's durable cursor.
        if (inside && pending.length) break;
        // A digest-only request can commit several frames in one durable write.
        // An explicit miss retries the first small frame at the same offset.
        // A lost reply goes through the ordinary journal reconciliation below.
        if (reuse && member && inside && admission.archiveReuseBytes === rangeBytes &&
            member.ranges?.bytes === rangeBytes && next + rangeBytes <= Math.min(size, member.offset + member.size)) {
          const index = (next - member.offset) / rangeBytes;
          const sha256 = Number.isSafeInteger(index) && member.ranges.sha256[index];
          if (sha256 && /^[0-9a-f]{64}$/.test(sha256)) {
            const offset = next;
            const outcome = await Promise.resolve().then(() => reuse.copy({ offset, sha256 }, member, rangeBytes))
              .then(receipt => receipt === null ? null : { receipt }, (error: unknown) => ({ error }));
            if (outcome !== null) {
              next += rangeBytes;
              pending.push({ end: next, outcome: Promise.resolve(outcome) });
              break;
            }
            await transfer.checkpoint();
          }
        }
        const maximum = member
          ? Math.min(limit, member.offset + (inside ? member.size : 0) - next)
          : limit;
        const chunk = await transfer.read(next, maximum);
        const length = typeof chunk.data === 'string' ? Buffer.byteLength(chunk.data, 'base64') : 0;
        if (
          chunk.offset !== next ||
          !length ||
          length > maximum ||
          next + length > size ||
          chunk.eof !== (next + length === size)
        )
          throw new Error('Source returned an invalid transfer frame');
        // Pause/cancellation can arrive during the read. Never admit more writes afterwards.
        await transfer.checkpoint();
        next += length;
        // Attach both handlers immediately. A later response can fail before the head settles.
        const send = async () => {
          if (reuse && member && inside) {
            const receipt = await reuse.copy(chunk, member, length);
            if (receipt !== null) return receipt;
            // The rest of a compressed stream usually changes after the
            // first mismatch. Resume normal pipelining until the next member.
            literal.add(member.entry);
            await transfer.checkpoint();
          }
          return transfer.write(chunk);
        };
        const outcome = send().then(
          (receipt) => ({ receipt }),
          (error) => ({ error })
        );
        pending.push({ end: next, outcome });
        if (inside) break;
      }
      const head = pending.shift()!;
      const result = await head.outcome;
      if ('error' in result) {
        if (!transfer.localArchive) throw result.error;
        // A missing reply says nothing about the bytes on disk. First drain
        // outstanding RPCs, then require a durable boundary from the same upload.
        const later = await drain();
        let minimum = confirmed.offset;
        for (const [index, reply] of later.entries()) {
          if ('error' in reply) continue;
          acknowledge(reply.receipt, pending[index]!.end);
          minimum = reply.receipt.offset;
        }
        await transfer.checkpoint();
        const status = await transfer.status();
        check(status);
        // A reordered window can leave the first missing frame entirely unwritten.
        // Replay that prefix at most once, serially, after validating the journal.
        const replay = capacity > 1 && status.offset === confirmed.offset;
        if (
          status.state !== 'receiving' ||
          status.offset < minimum ||
          (!replay && status.offset !== head.end && !pending.some((p) => p.end === status.offset))
        )
          throw result.error;
        confirmed = status;
        pending.length = 0;
        next = status.offset;
        capacity = 1;
        if (replay) continue;
      } else {
        acknowledge(result.receipt, head.end);
        confirmed = result.receipt;
      }
      transfer.progress(confirmed.offset, confirmed.reusedBytes);
    }
    return confirmed;
  } finally {
    // controlTransfer and daemon shutdown must not race a still-running write.
    await drain();
  }
}
