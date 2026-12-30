/**
 * Connecting the daemon client, once.
 *
 * Every method on both clients opens with `await this.ensureConnected()`,
 * and the `connected` flag it checked is set two awaits in. A flag set after
 * an await guards the second CALL, not the second CALLER — so two methods
 * started together each opened a socket, each queried the interface, and the
 * loser's peer was left open with nothing pointing at it: `disconnect()` can
 * only tear down the one the fields hold.
 *
 * The client is constructed at 43 sites in this package, so the shape
 * matters more than any one caller does today.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

/** A Netron stand-in that records how often a connection was opened. */
const netron = {
  connects: 0,
  stops: 0,
  registerTransport: vi.fn(),
  setTransportOptions: vi.fn(),
  connect: vi.fn(),
  stop: vi.fn(),
};

vi.mock('@omnitron-dev/titan/netron', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@omnitron-dev/titan/netron');
  return {
    ...actual,
    Netron: class {
      peers = new Map();
      on = vi.fn();
      registerTransport = netron.registerTransport;
      setTransportOptions = netron.setTransportOptions;
      connect = async (...args: unknown[]) => {
        const peer = await netron.connect(...args);
        this.peers.set(peer.id, peer);
        return peer;
      };
      stop = async (...args: unknown[]) => { this.peers.clear(); await netron.stop(...args); };
    },
  };
});

const peer = {
  id: 'test-peer',
  disconnect: vi.fn(async () => undefined),
  queryInterface: vi.fn(async () => ({
    $def: { id: 'test-service', meta: { methods: { ping: {} }, properties: {} } },
    $peer: { call: vi.fn(async () => ({ uptime: 1, version: 'x', pid: 1 })) },
  })),
};

let handshake = Promise.withResolvers<() => void>();

async function nextHandshake(): Promise<() => void> {
  const complete = await handshake.promise;
  handshake = Promise.withResolvers<() => void>();
  return complete;
}

beforeEach(() => {
  handshake = Promise.withResolvers<() => void>();
  netron.connects = 0;
  netron.stops = 0;
  netron.connect.mockReset();
  netron.stop.mockReset();
  peer.queryInterface.mockClear();

  netron.connect.mockImplementation(
    () =>
      new Promise((resolve) => {
        netron.connects += 1;
        handshake.resolve(() => resolve(peer));
      })
  );
  netron.stop.mockImplementation(async () => {
    netron.stops += 1;
  });
});

async function freshClients() {
  vi.resetModules();
  return import('../../src/daemon/daemon-client.js');
}

describe('DaemonClient.ensureConnected', () => {
  it('uses the requested handshake budget in both Netron and its caller', async () => {
    const { createDaemonClient } = await freshClients();
    const client = createDaemonClient('/tmp/review.sock', 15_000, 45_000);
    vi.useFakeTimers();
    try {
      const first = client.service('A');
      const complete = await nextHandshake();
      expect(netron.setTransportOptions).toHaveBeenLastCalledWith('unix', { requestTimeout: 15_000, connectTimeout: 45_000 });
      await vi.advanceTimersByTimeAsync(30_000);
      complete();
      await first;
      await client.disconnect();
    } finally { vi.useRealTimers(); }
  });

  it('opens one connection for two concurrent callers', async () => {
    const { DaemonClient } = await freshClients();
    const client = new DaemonClient('/tmp/does-not-matter.sock');

    const a = client.service('A');
    const b = client.service('B');
    const complete = await nextHandshake();

    // Both callers arrived before the first connect settled. Before the fix
    // this was 2, and the first socket had nothing left pointing at it.
    expect(netron.connects).toBe(1);

    complete();
    await Promise.all([a, b]);

    expect(netron.connects).toBe(1);
  });

  it('does not connect again once connected', async () => {
    const { DaemonClient } = await freshClients();
    const client = new DaemonClient('/tmp/does-not-matter.sock');

    const first = client.service('A');
    (await nextHandshake())();
    await first;

    await client.service('B');

    expect(netron.connects).toBe(1);
  });

  it('can try again after a failed attempt', async () => {
    // The shared promise has to be released however the attempt ends. A
    // rejected one left in place would replay the first failure forever —
    // against a daemon that was merely still starting, the client could
    // never reach it again.
    const { DaemonClient } = await freshClients();
    const client = new DaemonClient('/tmp/does-not-matter.sock');

    netron.connect.mockImplementationOnce(async () => {
      netron.connects += 1;
      throw new Error('ECONNREFUSED');
    });

    await expect(client.service('A')).rejects.toThrow('ECONNREFUSED');

    const retry = client.service('A');
    (await nextHandshake())();
    await retry;

    expect(netron.connects).toBe(2);
  });

  it('does not come back connected after disconnecting mid-connect', async () => {
    // `disconnect()` used to test only `connected`, which an in-flight
    // connect has not set yet — so it found nothing to tear down, returned,
    // and the connect then completed and set `connected` to true around a
    // live peer nothing pointed at. A socket surviving a clean shutdown
    // surfaces on the NEXT start, a lifetime away from its cause.
    const { DaemonClient } = await freshClients();
    const client = new DaemonClient('/tmp/does-not-matter.sock');

    const inFlight = client.service('A');
    const complete = await nextHandshake();

    const closing = client.disconnect();
    complete();
    await inFlight.catch(() => undefined);
    await closing;

    expect(netron.stops).toBe(1);

    // And the next call reconnects rather than reusing a peer that was
    // supposed to be gone.
    const after = client.service('A');
    (await nextHandshake())();
    await after;

    expect(netron.connects).toBe(2);
  });

  it('reconnects after an explicit disconnect', async () => {
    const { DaemonClient } = await freshClients();
    const client = new DaemonClient('/tmp/does-not-matter.sock');

    const first = client.service('A');
    (await nextHandshake())();
    await first;

    await client.disconnect();
    expect(netron.stops).toBe(1);

    const second = client.service('A');
    (await nextHandshake())();
    await second;

    expect(netron.connects).toBe(2);
  });
});

describe('RemoteDaemonClient.ensureConnected', () => {
  it('only overrides the TCP request budget when explicitly provided', async () => {
    const { createRemoteDaemonClient } = await freshClients();
    netron.setTransportOptions.mockClear();
    for (const budget of [undefined, 30_000]) {
      const client = createRemoteDaemonClient('10.0.0.5', 9700, budget);
      const service = client.service('OmnitronDaemon');
      (await nextHandshake())();
      await service;
      await client.disconnect();
      if (budget === undefined) expect(netron.setTransportOptions).not.toHaveBeenCalled();
    }
    expect(netron.setTransportOptions).toHaveBeenCalledOnce();
    expect(netron.setTransportOptions).toHaveBeenCalledWith('tcp', { requestTimeout: 30_000 });
  });

  it('opens one connection for two concurrent callers', async () => {
    // Same shape over TCP, in the same file, with the same defect — the kind
    // that gets fixed in one copy and left in the other.
    const { RemoteDaemonClient } = await freshClients();
    const client = new RemoteDaemonClient('10.0.0.5', 9700);

    const a = client.service('A');
    const b = client.service('B');
    const complete = await nextHandshake();

    expect(netron.connects).toBe(1);

    complete();
    await Promise.all([a, b]);

    expect(netron.connects).toBe(1);
  });
});

it('fences a handshake that completes after bounded disconnect and a new connection', async () => {
  vi.useFakeTimers();
  try {
    const { DaemonClient } = await freshClients();
    const client = new DaemonClient('/tmp/does-not-matter.sock');
    const old = client.service('A').catch(error => error as Error);
    const completeOld = await nextHandshake();
    const closing = client.disconnect();
    await vi.advanceTimersByTimeAsync(1001);
    await closing;
    const next = client.service<{ ping(): Promise<unknown> }>('A');
    (await nextHandshake())();
    const handle = await next;
    completeOld();
    expect(await old).toBeInstanceOf(Error);
    expect(peer.disconnect).toHaveBeenCalled();
    await handle.ping();
    expect(netron.connects).toBe(2);
    await client.disconnect();
  } finally {
    vi.useRealTimers();
  }
});

it('bounds a silent handshake and teardown independently of the reachability probe', async () => {
  vi.useFakeTimers();
  try {
    const { DaemonClient } = await freshClients();
    const client = new DaemonClient('/tmp/does-not-matter.sock');
    let settled = false;
    const call = client.service('A').catch(error => { settled = true; return error as Error; });
    const probe = client.isReachable();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await probe).toBe(false);
    expect(settled).toBe(false);
    netron.stop.mockImplementation(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(10000);
    expect(await call).toMatchObject({ message: expect.stringContaining('did not complete a connection within 15s') });
    await vi.advanceTimersByTimeAsync(1001);
    await client.disconnect();
    expect(netron.connects).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
