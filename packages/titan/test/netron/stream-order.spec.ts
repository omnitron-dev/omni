import { Readable as NodeReadable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStreamPacket, decodePacket, encodePacket, type Packet } from '../../src/netron/packet/index.js';
import type { IStreamPeer } from '../../src/netron/interfaces/core-types.js';
import { NetronReadableStream, NetronWritableStream, StreamReference } from '../../src/netron/streams/index.js';

function endpoint() {
  const packets: Packet[] = [];
  const peer: IStreamPeer = {
    id: 'endpoint', netron: { options: { streamTimeout: 1000 } },
    readableStreams: new Map(), writableStreams: new Map(),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    async sendStreamChunk(id, data, index, last, live) {
      packets.push(decodePacket(encodePacket(createStreamPacket(index, id, index, last, live, data))));
    },
    sendPacket: vi.fn(async () => {}),
  };
  return { peer, packets };
}

const chunk = (index: number, data: unknown, last = false) => createStreamPacket(1, 7, index, last, false, data);
afterEach(() => { vi.useRealTimers(); });

describe('WIRE-2 ordered completion', () => {
  it('drains an early wire EOS after a gap, preserving the original chunks through backpressure', async () => {
    const { peer, packets } = endpoint();
    const out = new NetronWritableStream({ peer, streamId: 7 });
    const finished = new Promise<void>(resolve => out.once('finish', resolve));
    out.write('a');
    out.write('b');
    out.end('c');
    await finished;
    expect(packets).toHaveLength(4);
    const input = new NetronReadableStream({ peer, streamId: 7, highWaterMark: 1 });
    input.onPacket(packets[3]!);
    expect(input.isComplete).toBe(false);
    input.onPacket(packets[1]!);
    input.onPacket(chunk(1, 'replacement'));
    input.onPacket(packets[2]!);
    input.onPacket(packets[0]!);
    input.onPacket(packets[0]!);
    expect(input.readableLength).toBe(1);
    expect(await input.toArray()).toEqual(['a', 'b', 'c']);
    expect(input.isComplete).toBe(true);
    expect(peer.readableStreams.size).toBe(0);
  });

  it('delivers a data-bearing last packet once even if it arrives first', async () => {
    const { peer } = endpoint();
    const input = NetronReadableStream.create(peer, 7);
    input.onPacket(chunk(2, 'c', true));
    input.onPacket(chunk(2, 'duplicate', true));
    input.onPacket(chunk(0, 'a'));
    expect(input.isComplete).toBe(false);
    input.onPacket(chunk(1, 'b'));
    input.onPacket(chunk(3, 'late'));
    expect(await input.toArray()).toEqual(['a', 'b', 'c']);
  });

  it('binds a late RPC reference to the receiver that already accepted the first chunks', async () => {
    const { peer } = endpoint();
    const input = NetronReadableStream.create(peer, 7);
    input.onPacket(chunk(0, 'early'));
    const resolved = StreamReference.to(new StreamReference(7, 'writable', false, peer.id), peer);
    expect(resolved).toBe(input);
    input.onPacket(chunk(1, null, true));
    expect(await input.toArray()).toEqual(['early']);
  });

  it('never grows the Readable queue while paused and resumes without another packet', async () => {
    const { peer } = endpoint();
    const input = new NetronReadableStream({ peer, streamId: 7, highWaterMark: 1 });
    for (let i = 0; i < 30; i++) input.onPacket(chunk(i, i));
    input.onPacket(chunk(30, null, true));
    expect(input.readableLength).toBe(1);
    expect(await input.toArray()).toEqual(Array.from({ length: 30 }, (_, i) => i));
  });

  it.each([false, true])('expires a missing segment after EOS despite duplicates (live %s)', async live => {
    vi.useFakeTimers();
    const { peer } = endpoint();
    const input = NetronReadableStream.create(peer, 7, live);
    const failed = new Promise<Error>(resolve => input.once('error', resolve));
    input.onPacket(chunk(1, null, true));
    await vi.advanceTimersByTimeAsync(800);
    input.onPacket(chunk(1, null, true));
    await vi.advanceTimersByTimeAsync(201);
    expect(input.destroyed).toBe(true);
    expect((await failed).message).toContain('inactive');
    expect(input.isComplete).toBe(false);
    expect(peer.readableStreams.size).toBe(0);
  });

  it.each([false, true])('bounds the first missing frame despite later traffic (live=%s)', async isLive => {
    vi.useFakeTimers();
    const { peer } = endpoint();
    const input = new NetronReadableStream({ peer, streamId: 7, isLive });
    const failed = new Promise<Error>(resolve => input.once('error', resolve));
    input.onPacket(chunk(0, 'a'));
    input.onPacket(chunk(2, 'c'));
    await vi.advanceTimersByTimeAsync(800);
    input.onPacket(chunk(3, 'd'));
    await vi.advanceTimersByTimeAsync(201);
    expect(input.destroyed).toBe(true);
    expect((await failed).message).toContain('inactive');
    expect(input.isComplete).toBe(false);
    expect(peer.readableStreams.size).toBe(0);
  });

  it('tracks missing frames independently of a paused live reader and clears the deadline on catch-up', async () => {
    vi.useFakeTimers();
    const { peer } = endpoint();
    const input = new NetronReadableStream({ peer, streamId: 7, highWaterMark: 1, isLive: true });
    input.onPacket(chunk(0, 'a'));
    input.onPacket(chunk(3, 'd'));
    await vi.advanceTimersByTimeAsync(800);
    input.onPacket(chunk(1, 'b'));
    await vi.advanceTimersByTimeAsync(800);
    input.onPacket(chunk(2, 'c'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(input.destroyed).toBe(false);
    input.onPacket(chunk(4, null, true));
    expect(await input.toArray()).toEqual(['a', 'b', 'c', 'd']);
    expect(peer.readableStreams.size).toBe(0);
  });

  it('does not time out a complete transfer while its reader is paused', async () => {
    vi.useFakeTimers();
    const { peer } = endpoint();
    const input = new NetronReadableStream({ peer, streamId: 7, highWaterMark: 1 });
    input.onPacket(chunk(0, 'a'));
    input.onPacket(chunk(1, 'b', true));
    await vi.advanceTimersByTimeAsync(2000);
    expect(input.destroyed).toBe(false);
    expect(await input.toArray()).toEqual(['a', 'b']);
  });

  it.each([
    [chunk(0, null)],
    [chunk(-1, 'bad')],
    [chunk(0x100000000, 'bad')],
    [chunk(2, null, true), chunk(1, null, true)],
    [chunk(2, 'later'), chunk(1, null, true)],
    [chunk(2, null, true), chunk(3, 'later')],
  ])('rejects inconsistent segment boundaries (#%#)', (...packets) => {
    const { peer } = endpoint();
    const input = NetronReadableStream.create(peer, 7);
    for (const packet of packets) input.onPacket(packet);
    expect(input.destroyed).toBe(true);
    expect(input.isComplete).toBe(false);
    expect(peer.readableStreams.size).toBe(0);
  });

  it('caps the bytes held behind a gap even when there are very few packets', () => {
    const { peer } = endpoint();
    const input = NetronReadableStream.create(peer, 7);
    const data = Buffer.alloc(1024 * 1024);
    for (let i = 1; i <= 17; i++) input.onPacket(chunk(i, data));
    expect(input.destroyed).toBe(true);
    expect(input.isComplete).toBe(false);
    expect(peer.readableStreams.size).toBe(0);
  });

  it('accepts a missing segment that can drain a full queue', async () => {
    const { peer } = endpoint();
    const input = NetronReadableStream.create(peer, 7);
    const data = Buffer.alloc(1024 * 1024);
    for (let i = 1; i <= 16; i++) input.onPacket(chunk(i, data, i === 16));
    input.onPacket(chunk(16, data, true));
    input.onPacket(chunk(0, 'first'));
    const items = await input.toArray();
    expect(items).toHaveLength(17);
    expect(items[0]).toBe('first');
    expect(items[16]).toBe(data);
  });

  it('does not report success for an explicit close during a gap', async () => {
    const { peer } = endpoint();
    const input = NetronReadableStream.create(peer, 7);
    const closed = new Promise<void>(resolve => input.once('close', resolve));
    const end = vi.fn();
    input.on('end', end).resume();
    input.onPacket(chunk(2, null, true));
    input.forceClose('transfer interrupted');
    await closed;
    expect(input.isComplete).toBe(false);
    expect(end).not.toHaveBeenCalled();
    expect(peer.readableStreams.size).toBe(0);
  });

  it('delivers all contiguous buffered data before local graceful closure', async () => {
    const { peer } = endpoint();
    const input = new NetronReadableStream({ peer, streamId: 7, highWaterMark: 1 });
    input.onPacket(chunk(0, 'first'));
    input.onPacket(chunk(1, 'second'));
    input.closeStream();
    expect(await input.toArray()).toEqual(['first', 'second']);
    expect(input.isComplete).toBe(true);
  });

  it('cancels a pending terminal frame and cannot erase a replacement stream on late close', async () => {
    const { peer } = endpoint();
    const controller = new AbortController();
    const input = new NetronReadableStream({ peer, streamId: 7, signal: controller.signal });
    const closed = new Promise<void>(resolve => input.once('close', resolve));
    input.onPacket(chunk(1, null, true));
    controller.abort();
    const replacement = NetronReadableStream.create(peer, 7);
    await closed;
    expect(input.isComplete).toBe(false);
    expect(peer.readableStreams.get(7)).toBe(replacement);
    replacement.destroy();
  });
});

describe('WIRE-2 producer teardown', () => {
  it('does not register either direction when a signal is already aborted', () => {
    const { peer } = endpoint();
    const signal = AbortSignal.abort(new Error('cancelled'));
    expect(() => new NetronReadableStream({ peer, streamId: 7, signal })).toThrow('cancelled');
    expect(() => new NetronWritableStream({ peer, signal })).toThrow('cancelled');
    expect(peer.readableStreams.size + peer.writableStreams.size).toBe(0);
  });

  it('closes an idle Node Readable when its sender goes away', async () => {
    const { peer } = endpoint();
    const source = new NodeReadable({ read() {} });
    const output = new NetronWritableStream({ peer });
    const piping = output.pipeFrom(source);
    output.destroy();
    await piping;
    expect(source.destroyed).toBe(true);
  });

  it('cancels a backpressured transfer and releases its source without a drain event', async () => {
    const { peer } = endpoint();
    const controller = new AbortController();
    const output = new NetronWritableStream({ peer, highWaterMark: 1, signal: controller.signal });
    const sent = Promise.withResolvers<void>();
    const first = Promise.withResolvers<void>();
    peer.sendStreamChunk = vi.fn(() => {
      first.resolve();
      return sent.promise;
    });
    const release = vi.fn();
    async function* source() {
      try {
        yield 'first';
        yield 'late';
      } finally {
        release();
      }
    }
    const piping = output.pipeFrom(source());
    await first.promise;
    controller.abort();
    await piping;
    expect(release).toHaveBeenCalledTimes(1);
    expect(output.listenerCount('drain')).toBe(0);
    expect(peer.writableStreams.size).toBe(0);
    sent.reject(new Error('late write failure'));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(peer.sendStreamChunk).toHaveBeenCalledTimes(1);
    expect(peer.sendPacket).toHaveBeenCalledTimes(1);
  });

  it('abandons a pending iterator read on destroy and ignores late input', async () => {
    const { peer, packets } = endpoint();
    const output = new NetronWritableStream({ peer });
    const pending = Promise.withResolvers<IteratorResult<string>>();
    const source = {
      [Symbol.asyncIterator]() { return this; },
      next: vi.fn(() => pending.promise),
      return: vi.fn(async () => ({ done: true as const, value: undefined })),
    };
    const piping = output.pipeFrom(source);
    expect(source.next).toHaveBeenCalledTimes(1);
    output.destroy();
    await piping;
    expect(source.return).toHaveBeenCalledTimes(1);
    pending.resolve({ done: false, value: 'late' });
    await Promise.resolve();
    expect(packets).toHaveLength(0);
    expect(peer.sendPacket).toHaveBeenCalledTimes(1);
  });

  it('stops on a failed send while waiting for drain', async () => {
    const { peer } = endpoint();
    const output = new NetronWritableStream({ peer, highWaterMark: 1 });
    peer.sendStreamChunk = vi.fn(async () => { throw new Error('send failed'); });
    async function* source() {
      yield 'first';
      yield 'late';
    }
    await output.pipeFrom(source());
    expect(output.destroyed).toBe(true);
    expect(output.listenerCount('drain')).toBe(0);
    expect(peer.sendStreamChunk).toHaveBeenCalledTimes(1);
  });

  it('finishes pending writes before sending the graceful close marker', async () => {
    const { peer, packets } = endpoint();
    const output = new NetronWritableStream({ peer });
    const finished = new Promise<void>(resolve => output.once('finish', resolve));
    output.write('first');
    output.write('second');
    output.closeStream();
    await finished;
    expect(packets.map(p => [p.streamIndex, p.data, p.isLastChunk()])).toEqual([
      [0, 'first', false], [1, 'second', false], [2, null, true],
    ]);
    expect(peer.sendPacket).not.toHaveBeenCalled();
  });
});
