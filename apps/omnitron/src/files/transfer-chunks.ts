import type { FileChunk, FileUpload } from '../shared/dto/files.js';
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
  progress(offset: number): void;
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
  transfer.progress(next);
  try {
    while (confirmed.offset < size) {
      while (pending.length < capacity && next < size) {
        await transfer.checkpoint();
        const chunk = await transfer.read(next, limit);
        const length = typeof chunk.data === 'string' ? Buffer.byteLength(chunk.data, 'base64') : 0;
        if (
          chunk.offset !== next ||
          !length ||
          length > limit ||
          next + length > size ||
          chunk.eof !== (next + length === size)
        )
          throw new Error('Source returned an invalid transfer frame');
        // Pause/cancellation can arrive during the read. Never admit more writes afterwards.
        await transfer.checkpoint();
        next += length;
        // Attach both handlers immediately. A later response can fail before the head settles.
        const outcome = transfer.write(chunk).then(
          (receipt) => ({ receipt }),
          (error) => ({ error })
        );
        pending.push({ end: next, outcome });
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
      transfer.progress(confirmed.offset);
    }
    return confirmed;
  } finally {
    // controlTransfer and daemon shutdown must not race a still-running write.
    await drain();
  }
}
