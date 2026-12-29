import { expect, it } from 'vitest';
import { Public, Service } from '../../../../src/decorators/core.js';
import { getCurrentInvocationContext } from '../../../../src/netron/invocation-context.js';
import { Netron } from '../../../../src/netron/netron.js';
import { HttpTransportClient } from '../../../../src/netron/transport/http/client.js';
import { HttpServer } from '../../../../src/netron/transport/http/server.js';
import { createNullLogger } from '../../../../src/types/logger.js';

@Service({ name: 'CancellationProbe' })
class CancellationProbe {
  client!: HttpTransportClient;
  readonly entered = Promise.withResolvers<void>();
  readonly stopped = Promise.withResolvers<void>();
  readonly completed = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();

  @Public({ auth: false })
  async parent() {
    try {
      return await this.client.invoke('CancellationProbe', 'child', []);
    } finally {
      this.completed.resolve();
    }
  }

  @Public({ auth: false })
  async child() {
    const signal = getCurrentInvocationContext()!.signal!;
    signal.addEventListener('abort', () => {
      this.stopped.resolve();
      this.release.resolve();
    }, { once: true });
    this.entered.resolve();
    await this.release.promise;
    return 'late';
  }
}

it('propagates a socket close through a real nested HTTP invocation before either deadline', async () => {
  const netron = new Netron(createNullLogger());
  const server = new HttpServer({ host: '127.0.0.1', port: 0, requestTimeout: 60_000 });
  const probe = new CancellationProbe();
  const caller = new AbortController();
  try {
    await netron.start();
    await netron.peer.exposeService(probe);
    server.setPeer(netron.peer);
    await server.listen();
    const base = 'http://127.0.0.1:' + server.port;
    probe.client = new HttpTransportClient(base);
    const reply = fetch(base + '/netron/invoke', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: caller.signal,
      body: JSON.stringify({ id: 'outer', service: 'CancellationProbe', method: 'parent', input: [] }),
    });
    await Promise.race([probe.entered.promise, reply.then(reply => {
      throw new Error('Outer request unexpectedly returned HTTP ' + reply.status);
    })]);
    caller.abort();
    await expect(reply).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.all([probe.completed.promise, probe.stopped.promise]);
    await server.drain(1000);
    expect(server.getTrafficSnapshot()).toMatchObject({ active: 0, requests: 2 });
  } finally {
    caller.abort();
    probe.release.resolve();
    await probe.client?.close();
    await server.close();
    await netron.stop();
  }
}, 5000);
