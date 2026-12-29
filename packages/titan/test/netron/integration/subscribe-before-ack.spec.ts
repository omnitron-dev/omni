import { CORE_TASK_SUBSCRIBE } from '@omnitron-dev/netron-protocol';
import { expect, it } from 'vitest';
import { WebSocketPeer } from '../../../../netron-browser/src/transport/ws/peer.js';
import { Netron } from '../../../src/netron/netron.js';
import type { RemotePeer } from '../../../src/netron/remote-peer.js';
import { createMockLogger } from '../test-utils.js';

const event = 'app:snapshot';

class SnapshotServer extends Netron {
  override async runTask(peer: RemotePeer, name: string, ...args: unknown[]) {
    const result = await super.runTask(peer, name, ...args);
    if (name === CORE_TASK_SUBSCRIBE && args[0] === event) {
      // The forwarding listener returns the remote emit task. Wait for its
      // reply before allowing Netron to acknowledge the subscription.
      const replies = await this.emitParallel(event, { revision: 1 });
      expect(replies).toHaveLength(1);
    }
    return result;
  }
}

it.each(['Titan', 'WebSocketPeer'])('%s delivers a one-shot event sent before the subscribe ACK exactly once', async (kind) => {
  const server = new SnapshotServer(createMockLogger(), { id: 'snapshot-server' });
  let client: Netron | undefined;
  let browser: WebSocketPeer | undefined;
  server.registerTransportServer('websocket', { name: 'websocket', options: { host: '127.0.0.1', port: 0 } });
  try {
    await server.start();
    const port = server.transportServers.get('websocket')!.port;
    const url = `ws://127.0.0.1:${port}`;
    let peer: Pick<RemotePeer, 'subscribe' | 'unsubscribe'>;
    if (kind === 'Titan') {
      client = new Netron(createMockLogger(), { id: 'snapshot-client' });
      await client.start();
      peer = await client.connect(url, false);
    } else {
      browser = new WebSocketPeer(url, { reconnect: false, requestTimeout: 5000, connectTimeout: 5000 });
      await browser.connect();
      expect(await browser.ping()).toBeGreaterThanOrEqual(0);
      peer = browser;
    }
    const received: unknown[] = [];
    const listener = (snapshot: unknown) => received.push(snapshot);
    await peer.subscribe(event, listener);
    expect(received).toEqual([{ revision: 1 }]);
    await server.emitParallel(event, { revision: 2 });
    await peer.unsubscribe(event, listener);
    expect(await server.emitParallel(event, { revision: 3 })).toHaveLength(0);
    expect(received).toEqual([{ revision: 1 }, { revision: 2 }]);
  } finally {
    await browser?.close();
    await client?.stop();
    await server.stop();
  }
});
