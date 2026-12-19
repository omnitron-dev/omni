import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { transferChunks } from '../../src/files/transfer-chunks.js';
import { FILE_LIMITS } from '../../src/files/file-node.js';
import type { FileUpload } from '../../src/shared/dto/files.js';

const admission: FileUpload = { id: 'upload', size: 16, offset: 0, state: 'receiving' };
const receipt = (offset: number): FileUpload => ({ ...admission, offset });
const payload = Buffer.from('0123456789abcdef');
function setup() {
  const writes: number[] = [],
    progress: number[] = [];
  const transfer: Parameters<typeof transferChunks>[1] = {
    id: admission.id,
    size: admission.size,
    localArchive: true,
    checkpoint: async () => {},
    read: async (offset) => {
      const bytes = payload.subarray(offset, offset + 1);
      return {
        offset,
        eof: offset === payload.length - 1,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        data: bytes.toString('base64'),
      };
    },
    write: async (chunk) => {
      writes.push(chunk.offset);
      return receipt(chunk.offset + 1);
    },
    progress: (offset) => progress.push(offset),
    status: async () => {
      throw new Error('Unexpected reconciliation');
    },
  };
  return { transfer, writes, progress };
}

describe('durable mesh archive transfer', () => {
  it('requires explicit range support and keeps the matching prefix on a large digest miss', async () => {
    const frame = FILE_LIMITS.archiveChunk, size = FILE_LIMITS.archiveReuse;
    const data = Buffer.alloc(frame, 5);
    const chunk = { data: data.toString('base64'), sha256: createHash('sha256').update(data).digest('hex') };
    for (const enabled of [false, true]) {
      const { transfer, writes, progress } = setup();
      transfer.size = size;
      const attempts: number[] = [];
      const reads: number[] = [];
      transfer.read = async (offset, maximum) => {
        expect(maximum).toBe(frame);
        reads.push(offset);
        return { ...chunk, offset, eof: offset + frame === size };
      };
      transfer.reuse = {
        members: [{ entry: 0, offset: 0, size, ranges: { bytes: size, sha256: ['a'.repeat(64)] } }],
        copy: async ({ offset }, _member, length) => {
          attempts.push(length);
          return length === size ? null : { ...receipt(offset + length), size };
        },
      };
      await transferChunks({ ...admission, size, archiveReuse: true, archiveChunkBytes: frame,
        ...(enabled && { archiveReuseBytes: size }) }, transfer);
      expect(attempts).toEqual([...(enabled ? [size] : []), frame, frame, frame, frame]);
      expect(reads).toEqual([0, frame, frame * 2, frame * 3]);
      expect(progress).toEqual([0, frame, frame * 2, frame * 3, size]);
      expect(writes).toEqual([]);
    }
  });

  it('refuses an intermediate journal position after a lost range reply without a second copy', async () => {
    const { transfer, writes, progress } = setup();
    const size = FILE_LIMITS.archiveReuse;
    transfer.size = size;
    const copy = vi.fn(async () => { throw new Error('lost range acknowledgement'); });
    transfer.reuse = { members: [{ entry: 0, offset: 0, size, ranges: { bytes: size, sha256: ['a'.repeat(64)] } }], copy };
    transfer.read = async () => { throw new Error('unexpected source read'); };
    transfer.status = async () => ({ ...receipt(FILE_LIMITS.archiveChunk), size });
    await expect(transferChunks({ ...admission, size, archiveReuse: true, archiveReuseBytes: size }, transfer))
      .rejects.toThrow('lost range acknowledgement');
    expect(copy).toHaveBeenCalledOnce();
    expect(writes).toEqual([]);
    expect(progress).toEqual([0]);
  });

  it('does not infer receiver support from a local hint or offer remote source data for reuse', async () => {
    for (const localArchive of [true, false]) {
      const { transfer, writes } = setup();
      transfer.localArchive = localArchive;
      const copy = vi.fn(async () => { throw new Error('unexpected reuse'); });
      transfer.reuse = { members: [{ entry: 1, offset: 2, size: 14 }], copy };
      await transferChunks(localArchive ? admission : { ...admission, archiveReuse: true }, transfer);
      expect(copy).not.toHaveBeenCalled();
      expect(writes).toEqual([...payload.keys()]);
    }
  });

  it('restarts at the exact member offset and respects cancellation before a literal retry', async () => {
    const { transfer, writes } = setup();
    let paused = false;
    transfer.reuse = {
      members: [{ entry: 1, offset: 2, size: 14 }],
      copy: async (chunk, member) => {
        expect(chunk.offset - member.offset).toBe(6);
        paused = true;
        return null;
      },
    };
    transfer.checkpoint = async () => {
      if (paused) throw new Error('paused during reuse');
    };
    await expect(transferChunks({ ...receipt(8), archiveReuse: true }, transfer)).rejects.toThrow('paused during reuse');
    expect(writes).toEqual([]);
  });

  it.each([
    { localArchive: false, frame: undefined, window: 1 },
    { localArchive: true, frame: undefined, window: 6 },
    { localArchive: true, frame: FILE_LIMITS.archiveChunk, window: 2 },
  ])(
    'bounds in-flight writes and only reports the confirmed prefix (window $window)',
    async ({ localArchive, frame, window }) => {
      const { transfer, writes, progress } = setup();
      const first = Promise.withResolvers<FileUpload>();
      const send = transfer.write;
      transfer.localArchive = localArchive;
      transfer.write = async (chunk) => {
        const result = await send(chunk);
        return chunk.offset === 3 ? first.promise : result;
      };
      const result = transferChunks(
        { ...receipt(3), ...(frame !== undefined && { archiveChunkBytes: frame }) },
        transfer
      );
      await vi.waitFor(() => expect(writes).toHaveLength(window));
      expect(progress).toEqual([3]);
      first.resolve(receipt(4));
      expect(await result).toEqual(receipt(16));
      expect(writes).toEqual(Array.from({ length: 13 }, (_, i) => i + 3));
      expect(progress).toEqual(Array.from({ length: 14 }, (_, i) => i + 3));
    }
  );

  it('waits for pending writes when paused, sends nothing further and resumes from the recipient', async () => {
    const { transfer, writes } = setup();
    const last = Promise.withResolvers<FileUpload>();
    const write = transfer.write;
    transfer.write = async (chunk) => {
      const result = await write(chunk);
      return chunk.offset === 1 ? last.promise : result;
    };
    transfer.checkpoint = async () => {
      if (writes.length === 2) throw new Error('paused');
    };
    let finished = false;
    const result = transferChunks(admission, transfer).finally(() => {
      finished = true;
    });
    const rejected = expect(result).rejects.toThrow('paused');
    await vi.waitFor(() => expect(writes).toEqual([0, 1]));
    expect(finished).toBe(false);
    last.resolve(receipt(2));
    await rejected;
    transfer.checkpoint = async () => {};
    await transferChunks(receipt(2), transfer);
    expect(writes).toEqual([...payload.keys()]);
  });

  it('will not start a write if a pause arrives during a read', async () => {
    const { transfer, writes } = setup();
    const read = transfer.read;
    transfer.read = (offset, limit) => {
      transfer.checkpoint = async () => {
        throw new Error('interrupted');
      };
      return read(offset, limit);
    };
    await expect(transferChunks(admission, transfer)).rejects.toThrow('interrupted');
    expect(writes).toEqual([]);
  });

  it.each([{ offset: 0 }, { offset: 9 }, { size: 12 }, { id: 'different' }, { state: 'complete' as const }])(
    'rejects an inconsistent receipt %o without counting unverified bytes',
    async (patch) => {
      const { transfer, progress } = setup();
      transfer.write = async () => ({ ...receipt(1), ...patch });
      await expect(transferChunks(admission, transfer)).rejects.toThrow(/receipt|acknowledge/);
      expect(progress).toEqual([0]);
    }
  );
  it('recovers an unordered window once, at the confirmed offset, without skipping any bytes', async () => {
    const { transfer, writes, progress } = setup();
    const send = transfer.write;
    let reordered = true;
    transfer.write = async (chunk) => {
      const reply = await send(chunk);
      if (reordered && chunk.offset > 3) throw new Error('Out of order');
      return reply;
    };
    transfer.status = async () => {
      reordered = false;
      return receipt(4);
    };
    expect(await transferChunks(receipt(3), transfer)).toEqual(receipt(16));
    expect(writes.slice(0, 7)).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(writes.slice(7)).toEqual([...payload.keys()].slice(4));
    expect(progress).toEqual(Array.from({ length: 14 }, (_, i) => i + 3));
  });
  it('never replays over a contradictory acknowledgement in the rest of the window', async () => {
    const { transfer, progress } = setup();
    const send = transfer.write;
    transfer.write = async (chunk) => {
      if (chunk.offset === 0) throw new Error('Lost reply');
      return send(chunk);
    };
    transfer.status = async () => receipt(1);
    await expect(transferChunks(admission, transfer)).rejects.toThrow('Lost reply');
    expect(progress).toEqual([0]);
  });
  it.each([0, 7, 16])('stops on a stalled or out-of-window journal after lost replies (%i)', async (offset) => {
    const { transfer, progress } = setup();
    transfer.write = vi.fn(async () => {
      throw new Error('timeout');
    });
    transfer.status = async () => receipt(offset);
    await expect(transferChunks(admission, transfer)).rejects.toThrow('timeout');
    expect(transfer.write).toHaveBeenCalledTimes(offset === 0 ? 7 : 6);
    expect(progress).toEqual([0]);
  });
  it('rejects an oversized capability before reading or allocating a frame', async () => {
    const { transfer } = setup();
    transfer.read = vi.fn(transfer.read);
    await expect(
      transferChunks({ ...admission, archiveChunkBytes: FILE_LIMITS.archiveChunk + 1 }, transfer)
    ).rejects.toThrow(/frame size/);
    expect(transfer.read).not.toHaveBeenCalled();
  });
});
