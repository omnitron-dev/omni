import { expect, it, vi } from 'vitest';
import { createMultiBackendClient, getBackendCallFailure, Netron, Public, Service } from '@omnitron-dev/titan/netron';
import { HttpNativeServer } from '@omnitron-dev/titan/netron/transport/http';
import { ErrorCode } from '../../../src/errors/index.js';
import { createNullLogger } from '../../../src/types/logger.js';

const publication = 'ReplicaProbe@1.0.0';

@Service({ name: publication })
class ReplicaProbe {
  readonly entered = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();

  readonly calls: string[] = [];

  constructor(readonly id: string, private readonly receipts: Set<string>) {}

  @Public()
  async command({ action, commandId }: { action: 'send' | 'check'; commandId: string }): Promise<string> {
    this.calls.push(`${action}/${commandId}`);
    if (action === 'send') this.receipts.add(commandId);
    return this.receipts.has(commandId) ? 'recorded' : 'missing';
  }

  @Public()
  async hold(): Promise<string> {
    this.entered.resolve();
    await this.release.promise;
    return this.id;
  }

  @Public()
  async read(): Promise<string> {
    return this.id;
  }
}

function pair() {
  const receipts = new Set<string>();
  const replicas = ['a', 'b'].map((id) => ({
    id,
    url: `https://${id}.invalid`,
    node: new Netron(createNullLogger(), { id }),
    server: new HttpNativeServer(),
    probe: new ReplicaProbe(id, receipts),
  }));
  const client = createMultiBackendClient({
    backends: replicas.map(({ id, url }) => ({ id, url, services: [publication] })),
    router: { routes: [{ service: publication, backends: ['a', 'b'], strategy: 'round-robin' }] },
    healthChecks: false,
    healthyThreshold: 1,
    failover: true,
  });
  async function connect() {
    for (const { node, server, probe } of replicas) {
      await node.peer.exposeService(probe);
      server.setPeer(node.peer);
    }
    // Replace just the network hop. Both HTTP endpoints parse the client's
    // actual request and dispatch to their own Netron publication.
    const wire = vi.fn(async (url: string, init: RequestInit) => {
      const target = replicas.find((replica) => replica.url === new URL(url).origin);
      if (!target) throw new Error('Unknown replica');
      const response = await target.server.handleRequest(new Request(url, init));
      if (response.ok && target.probe.calls.at(-1)?.startsWith('send/')) throw new Error('Lost reply');
      return response;
    });
    vi.stubGlobal('fetch', wire);
    await client.connect();
    return wire;
  }
  async function close() {
    vi.unstubAllGlobals();
    await client.dispose();
    for (const { server, node } of replicas) {
      await server.close();
      await node.stop();
    }
  }
  return { client, replicas, receipts, connect, close };
}

it('does not resend after the effect on A, then checks the original ID on B through the same method', async () => {
  const { client, replicas, receipts, connect, close } = pair();
  try {
    const wire = await connect();
    const commandId = 'example';
    const send = client.service<Pick<ReplicaProbe, 'command'>>(publication).command({ action: 'send', commandId });
    await expect(send).rejects.toThrow('Lost reply');
    expect(await send.catch(getBackendCallFailure)).toEqual({ outcome: 'unknown', backendId: 'a', cancelled: false });
    expect(receipts.has(commandId)).toBe(true);
    expect(wire).toHaveBeenCalledTimes(1);
    await client.getBackend('a')!.disconnect();
    expect(client.getHealthyBackends().map(backend => backend.id)).toEqual(['b']);
    const pinned = client.invoke(publication, 'command', [{ action: 'check', commandId }], {
      context: { backendId: 'a' }, hints: { idempotent: true, noFailover: true },
    });
    expect(await pinned.catch(getBackendCallFailure)).toMatchObject({ outcome: 'not-sent' });
    expect(wire).toHaveBeenCalledTimes(1);
    const check = () => client.invoke(publication, 'command', [{ action: 'check', commandId }], {
      context: { backendId: 'a' }, hints: { idempotent: true },
    });
    await expect(check()).resolves.toBe('recorded');
    receipts.clear();
    await expect(check()).resolves.toBe('missing');
    expect(replicas.map(r => r.probe.calls)).toEqual([['send/example'], ['check/example', 'check/example']]);
    expect(wire).toHaveBeenCalledTimes(3);
    expect(client.getMetrics().totalFailovers).toBe(0);
  } finally {
    await close();
  }
});

it('drains two replicas of one published service without interrupting admitted work or replaying it', async () => {
  const { client, replicas, connect, close } = pair();
  const first = replicas[0]!;
  let pending: Promise<string> | undefined;
  try {
    const wire = await connect();
    const proxy = client.service<Pick<ReplicaProbe, 'read'>>(publication);
    pending = client.invoke<string>(publication, 'hold', [], { context: { backendId: 'a' } });
    await Promise.race([first.probe.entered.promise, pending]);
    expect(first.node.inbound.inflight).toBe(1);
    expect(client.setBackendDraining('a', true)).toBe(true);
    await expect(proxy.read()).resolves.toBe('b');
    expect(client.getBackendStatus('a')).toMatchObject({ draining: true, inFlight: 1, requestsSent: 1 });
    expect(first.server.getTrafficSnapshot()).toMatchObject({ requests: 1, active: 1 });

    expect(client.setBackendDraining('b', true)).toBe(true);
    await expect(proxy.read()).rejects.toMatchObject({ code: ErrorCode.SERVICE_UNAVAILABLE });
    expect(wire).toHaveBeenCalledTimes(2);
    expect(replicas.map((r) => r.server.getTrafficSnapshot().requests)).toEqual([1, 1]);
    first.probe.release.resolve();
    await expect(pending).resolves.toBe('a');
    expect(first.node.inbound.inflight).toBe(0);
    expect(client.getBackendStatus('a')).toMatchObject({ draining: true, inFlight: 0 });

    client.setBackendDraining('a', false);
    await expect(proxy.read()).resolves.toBe('a');
    client.setBackendDraining('b', false);
    expect([await proxy.read(), await proxy.read()].sort()).toEqual(['a', 'b']);
    expect(replicas.map((r) => r.server.getTrafficSnapshot().requests)).toEqual([3, 2]);
    expect(client.getMetrics()).toMatchObject({ totalRequests: 5, totalFailovers: 0, totalErrors: 0 });
  } finally {
    for (const { probe } of replicas) probe.release.resolve();
    await pending?.catch(() => undefined);
    await close();
  }
});
