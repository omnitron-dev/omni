import { afterEach, describe, expect, it, vi } from 'vitest';
import { Netron } from '../../../src/netron/netron.js';
import { createPacket, encodePacket, serializer, TYPE_CALL, type Packet } from '../../../src/netron/packet/index.js';
import { RemotePeer } from '../../../src/netron/remote-peer.js';
import { BaseConnection } from '../../../src/netron/transport/base-transport.js';
import { TransportConnectionFactory } from '../../../src/netron/transport/transport-adapter.js';
import { createMockLogger } from '../test-utils.js';

// Supply complete frames at the same boundary as TCP, Unix and WebSocket.
class Incoming extends BaseConnection {
  get remoteAddress() { return 'remote'; }
  get localAddress() { return 'local'; }
  async send() {}
  async close() {}
  protected async doReconnect() {}
  receive(frame: Buffer) { this.handleData(frame); }
}

const reply = (id: number, data: unknown = 'ok') => createPacket(id, 0, TYPE_CALL, data);

describe('decoded packet delivery to RemotePeer', () => {
  let netron: Netron;
  let peer: RemotePeer;
  async function connect(peerLimit?: number, transportLimit?: number) {
    netron = await Netron.create(createMockLogger(), { id: 'local', maxPacketSize: peerLimit });
    const connection = new Incoming({ maxPacketSize: transportLimit });
    const socket = TransportConnectionFactory.fromConnection(connection);
    peer = new RemotePeer(socket, netron, 'remote');
    await peer.init();
    return { connection, socket, handled: vi.spyOn(peer, 'handlePacket') };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    peer?.handleTransportLost();
    await netron?.stop();
  });

  it('decodes each frame just once and delivers both the first and subsequent replies in order', async () => {
    const { connection, handled } = await connect();
    const frames = [encodePacket(reply(1)), encodePacket(reply(2))];
    const encode = vi.spyOn(serializer, 'encode');
    const decode = vi.spyOn(serializer, 'decode');
    for (const frame of frames) connection.receive(frame);
    expect(handled.mock.calls.map(([packet]) => packet.id)).toEqual([1, 2]);
    expect(encode.mock.calls.length).toBe(0);
    expect(decode.mock.calls.length).toBe(2);
  });

  it.each(['peer', 'transport'])('respects the smaller %s limit and still accepts the next valid frame', async limit => {
    const small = encodePacket(reply(1));
    const large = encodePacket(reply(2, 'larger'));
    const { connection, handled } = await connect(
      limit === 'peer' ? small.length : large.length,
      limit === 'transport' ? small.length : large.length,
    );
    connection.receive(large);
    connection.receive(small);
    connection.receive(large);
    connection.receive(small.subarray(0, -1));
    connection.receive(small);
    expect(handled.mock.calls.map(([packet]) => packet.id)).toEqual([1, 1]);
  });

  it('keeps raw message observers in order without sharing a mutable packet or delivering twice', async () => {
    const { connection, socket, handled } = await connect();
    const message = vi.fn();
    socket.binaryType = 'arraybuffer';
    socket.once('message', message);
    const first = encodePacket(reply(1));
    connection.receive(first);
    expect(message).toHaveBeenCalledWith(expect.any(ArrayBuffer), true);
    expect(Buffer.from(message.mock.calls[0]![0])).toEqual(first);
    expect(handled).toHaveBeenCalledBefore(message);

    connection.once('packet', (packet: Packet) => { packet.data.text = 'changed'; });
    connection.receive(encodePacket(reply(2, { text: 'original' })));
    connection.receive(encodePacket(reply(3)));
    expect(handled.mock.calls.map(([packet]) => packet.data)).toEqual(['ok', { text: 'original' }, 'ok']);
    expect(message).toHaveBeenCalledTimes(1);
  });

  it('does not treat manually emitted packet or message arguments as an admitted frame', async () => {
    const small = encodePacket(reply(1));
    const { connection, socket, handled } = await connect(small.length);
    connection.emit('packet', reply(2, 'too large'), small);
    socket.emit('message', small.subarray(0, -1), true, reply(3));
    socket.emit('message', small, true);
    expect(handled.mock.calls.map(([packet]) => packet.id)).toEqual([1]);
  });

  it('reports a rejected handler once and continues receiving subsequent frames', async () => {
    const { connection, handled } = await connect();
    const failure = new Error('handler failed');
    handled.mockRejectedValueOnce(failure);
    connection.receive(encodePacket(reply(1)));
    connection.receive(encodePacket(reply(2)));
    await Promise.resolve();
    expect(peer.logger.error).toHaveBeenCalledWith({ err: failure, peerId: 'remote' }, 'Failed to handle incoming packet');
    expect(peer.logger.error).toHaveBeenCalledTimes(1);
    expect(handled.mock.calls.map(([packet]) => packet.id)).toEqual([1, 2]);
  });
});
