import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { authenticatePeer, SlaveConnector } from '../../src/cluster/slave-connector.js';
import { meshReading } from '../../src/shared/sync-reading.js';

const network = vi.hoisted(() => ({ peers: [] as any[], instances: [] as any[] }));
vi.mock('@omnitron-dev/titan/netron', () => ({
  NETRON_EVENT_PEER_DISCONNECT: 'peer:disconnect',
  Netron: class {
    handlers = new Map<string, () => void>();
    stop = vi.fn(async () => {});
    constructor() { network.instances.push(this); }
    registerTransport() {}
    setTransportOptions() {}
    on(name: string, handler: () => void) { this.handlers.set(name, handler); }
    connect = vi.fn(async () => network.peers.shift());
  },
}));
const connectors: SlaveConnector[] = [];
const config = { host: 'test.invalid', port: 9700, nodeId: 'registered-id', project: 'project', stack: 'production' };
const status = (pendingItems = 0) => ({ connected: false, oldestPendingAgeMs: 1000, pendingItems, bufferSize: 100, lastSyncAt: Date.now(), failedAttempts: 0, lastError: null });
function serviceAuth() {
  return { success: true, context: { roles: ['service_role'], metadata: { principalType: 'service', expiresAt: Date.now() + 1_800_000 } } };
}
function peer() {
  const ping = vi.fn(async () => ({ version: 'test' }));
  const getSyncStatus = vi.fn(async () => status());
  return { ping, getSyncStatus, runTask: vi.fn(async () => serviceAuth()), queryInterface: vi.fn(async (name: string) => name === 'OmnitronDaemon'
    ? { ping } : { getSyncStatus, drainBuffer: async () => ({ entries: [] }) }) };
}
function connector(dial?: any, sync: ConstructorParameters<typeof SlaveConnector>[1] = null) {
  const c = new SlaveConnector(createNullLogger(), sync, { cleanupTimeout: 50, heartbeatInterval: 60000,
    dial: dial ?? (async () => ({ via: 'ssh-tunnel', url: 'tcp://127.0.0.1:1', token: 'worker-service', close: async () => {} })) });
  connectors.push(c); return c;
}
beforeEach(() => { vi.useFakeTimers(); network.peers.length = 0; network.instances.length = 0; });
afterEach(async () => {
  for (const c of connectors.splice(0)) { const closing = c.dispose(); await vi.advanceTimersByTimeAsync(50); await closing; }
  vi.useRealTimers();
});
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('mesh recovery and resource ownership', () => {
  it('waits for acknowledgement of the current page before releasing the old transport', async () => {
    const first = peer(), next = peer();
    const idle = async () => ({ execution:{phase:'active',blockers:{terminalSessions:0,fileTransfers:0,
      pipelineRuns:0,releaseBuilds:0,backupOperations:0}} }) as never;
    const order:string[] = [];
    let commit!: () => void;
    const pending = new Promise<void>(resolve => { commit = resolve; });
    const source = {
      getSyncStatus:first.getSyncStatus,
      drainBuffer:async () => { order.push('read'); return { entries:[{id:'seq'}] }; },
      ackDrained:async () => { order.push('receipt'); return { released: 1 }; },
      issueAlertDrill:async () => {
        order.push('drill');
        return { eventId:'13c11c0f-e4b1-4cfe-9593-199ee7ae374b', firedAt:new Date().toISOString(),
          resolvedAt:new Date().toISOString(), firing:'a'.repeat(32)+':1', resolved:'a'.repeat(32)+':2' };
      },
    };
    first.queryInterface = vi.fn(async (name:string) =>
      name === 'OmnitronDaemon' ? { ping:first.ping, status:idle } : source) as unknown as typeof first.queryInterface;
    network.peers.push(first,next);
    const c = connector(undefined,{ receiveBatch:async () => {
      await pending; order.push('commit'); return { acceptedIds:['seq'] };
    } } as never);
    await c.addSlave(config); await settle();
    const checking = c.alertDrill(config.host,config.port,config.nodeId,true,idle);
    await vi.advanceTimersByTimeAsync(100);
    expect(order).toEqual(['read']);
    commit();
    await vi.advanceTimersByTimeAsync(800);
    expect((await checking).reconnect).not.toBeNull();
    expect(order).toEqual(['read','commit','receipt','drill']);
  });

  it('requires an idle authenticated link and only a replacement peer can drain a reconnect drill', async () => {
    const original = peer(), next = peer();
    const activity = { terminalSessions: 0, fileTransfers: 0, pipelineRuns: 0, releaseBuilds: 0, backupOperations: 0 };
    const idle = async () => ({ execution: { phase: 'active', blockers: activity } }) as never;
    const marker = { eventId:'13c11c0f-e4b1-4cfe-9593-199ee7ae374b', firedAt:new Date().toISOString(),
      resolvedAt:new Date().toISOString(), firing:'a'.repeat(32)+':1', resolved:'a'.repeat(32)+':2' };
    let ticketIssued = false;
    const seen: string[] = [];
    for (const p of [original, next]) {
      p.queryInterface = vi.fn(async (name: string) => name === 'OmnitronDaemon'
        ? { ping:p.ping, status: idle }
        : { getSyncStatus:p.getSyncStatus,
          issueAlertDrill: async () => { ticketIssued = true; return marker; },
          drainBuffer: async () => { if (ticketIssued) seen.push(p === original ? 'old' : 'new'); return { entries:[] }; }
        }) as typeof p.queryInterface;
    }
    network.peers.push(original, next);
    const c=connector(undefined, { receiveBatch:vi.fn() } as never);
    await c.addSlave(config); await settle();
    const start = () => c.alertDrill(config.host, config.port, config.nodeId, true, idle);
    activity.pipelineRuns=1;
    await expect(start()).rejects.toThrow('busy');
    expect(ticketIssued).toBe(false);
    activity.pipelineRuns=0;
    await expect(c.alertDrill(config.host, config.port, 'wrong-id', true, idle)).rejects.toThrow('authenticated');
    const result=start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toMatchObject({nodeId:config.nodeId,ticket:marker,reconnect:{connectedAt:expect.any(String)}});
    expect(seen).toEqual(['new']);
    expect(network.instances[0]!.stop).toHaveBeenCalledTimes(1);
    expect(next.runTask).toHaveBeenCalled();
  });
  it('reports the new peer while its first authenticated pull is pending', async () => {
    const first = peer(), next = peer();
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    const discover = next.queryInterface;
    next.queryInterface = vi.fn(async (name: string) => name === 'OmnitronSync'
      ? { getSyncStatus: () => status(20), drainBuffer: async () => { await waiting; return { entries: [] }; } }
      : discover(name)) as typeof next.queryInterface;
    network.peers.push(first, next);
    const link = { via: 'ssh-tunnel', url: 'tcp://127.0.0.1:1' };
    const dial = vi.fn().mockResolvedValueOnce(link)
      .mockResolvedValueOnce({ ...link, token: 'new-peer', expiresAt: Date.now() + 300_000 });
    const c = connector(dial, { receiveBatch: vi.fn() } as never);
    await c.addSlave(config); await settle();
    expect(c.getConnections()[0]?.lastPullError).toMatch(/verified service credential/);
    network.instances[0].handlers.get('peer:disconnect')();
    await vi.advanceTimersByTimeAsync(5000);
    try {
      expect(c.getConnections()[0]).toMatchObject({ authenticated: true, lastPullError: null, lastSyncStatusError: null,
        syncStatus: { pendingItems: 20 } });
    } finally { resume(); await settle(); }
  });

  it('survives twenty successive transport losses without accumulating connections or changing registry identity', async () => {
    for (let n = 0; n < 21; n++) network.peers.push(peer());
    const closed = vi.fn(async () => {});
    const c = connector(async () => ({ url: 'tcp://127.0.0.1:1', via: 'ssh-tunnel', close: closed }));
    await c.addSlave(config); await settle();
    for (let cycle = 0; cycle < 20; cycle++) {
      network.instances[cycle].handlers.get('peer:disconnect')(); await settle();
      expect(c.getConnections()[0]).toMatchObject({ status: 'error', reconnectAttempt: 1 });
      await vi.advanceTimersByTimeAsync(5000);
      expect(c.getConnections()).toHaveLength(1);
      expect(c.getConnections()[0]).toMatchObject({ status: 'connected', reconnectAttempt: 0 });
      expect((c as any).connections.get('test.invalid:9700').config).toEqual(config);
    }
    expect(closed).toHaveBeenCalledTimes(20);
    for (const old of network.instances.slice(0, -1)) expect(old.stop).toHaveBeenCalledOnce();
  });

  it('redials a stack-discovered node with its registered identity and refuses a conflicting registration', async () => {
    network.peers.push(peer(), peer());
    const dial = vi.fn(async () => ({ url: 'tcp://127.0.0.1:1', via: 'ssh-tunnel', token: 'worker-service' }));
    const c = connector(dial);
    await c.addSlave({ host: config.host, port: config.port });
    await settle();
    await c.addSlave(config);
    await settle();
    expect(dial.mock.calls).toEqual([[{ host: config.host, port: config.port }],
      [{ host: config.host, port: config.port, nodeId: config.nodeId }]]);
    expect(network.instances[0].stop).toHaveBeenCalledOnce();
    await expect(c.addSlave({ ...config, nodeId: 'other' })).rejects.toThrow(/conflicting registered node identities/i);
    expect(dial).toHaveBeenCalledTimes(2);
  });

  it('never sends a bearer token to a network endpoint outside a local tunnel listener', async () => {
    const remote = peer();
    await expect(authenticatePeer(remote, { url: 'tcp://203.0.113.8:9700', via: 'direct', token: 'private' }))
      .rejects.toThrow(/loopback/);
    expect(remote.runTask).not.toHaveBeenCalled();
  });

  it.each([
    { success: true },
    { success: true, context: { roles: ['admin'], metadata: { principalType: 'human' } } },
    { success: true, context: { roles: ['service_role', 'admin'], metadata: { principalType: 'service' } } },
    { success: true, context: { roles: ['service_role'], metadata: { principalType: 'service' } } },
    { success: true, context: { roles: ['service_role'], metadata: { principalType: 'service', expiresAt: 1 } } },
  ])('requires a bounded, current service identity in the authentication response', async result => {
    const remote = { ...peer(), runTask: vi.fn(async () => result) };
    network.peers.push(remote);
    const c = connector();
    await c.addSlave(config);
    await settle();
    expect(c.getConnections()[0]).toMatchObject({ status: 'error', authenticated: false, lastCredentialError: expect.any(String) });
    expect(remote.queryInterface).not.toHaveBeenCalled();
  });

  it('reports authentication only after this peer verifies the credential and drops it on disconnect', async () => {
    let accept!: (value: { success: boolean }) => void;
    const authenticated = { ...peer(), runTask: vi.fn(() => new Promise(resolve => { accept = resolve; })) };
    network.peers.push(authenticated, { ...peer(), runTask: undefined });
    const c = connector(async () => ({ url: 'tcp://127.0.0.1:1', via: 'direct', token: 'test-credential', close: async () => {} }));
    await c.addSlave(config); await settle();
    expect(c.getConnections()[0]).toMatchObject({ status: 'connecting', authenticated: false });
    accept(serviceAuth()); await settle();
    expect(c.getConnections()[0]).toMatchObject({ status: 'connected', authenticated: true });
    network.instances[0].handlers.get('peer:disconnect')(); await settle();
    expect(c.getConnections()[0]?.authenticated).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(c.getConnections()[0]?.authenticated).toBe(false);
  });

  it('renews once for concurrent calls on the same peer without replaying any operation or replacing its tunnel', async () => {
    const effects = vi.fn(async () => 'done');
    const remote = { ...peer(), runTask: vi.fn(async () => serviceAuth()) };
    const discover = remote.queryInterface;
    remote.queryInterface = vi.fn(async (name: string) => name === 'Mutations' ? { execute: effects } : discover(name)) as any;
    network.peers.push(remote);
    const close = vi.fn(async () => {});
    const renew = vi.fn(async () => ({ token: 'renewed', expiresAt: Date.now() + 300_000 }));
    const c = connector(async () => ({ url: 'tcp://127.0.0.1:1', via: 'ssh-tunnel', token: 'initial',
      expiresAt: Date.now() + 300_000, refreshCredential: renew, close }));
    await c.addSlave(config); await settle();
    vi.setSystemTime(Date.now() + 275_000);
    await Promise.all(Array.from({ length: 12 }, () => c.invokeOnSlave(config.host, 9700, 'Mutations', 'execute', [])));
    expect(renew).toHaveBeenCalledOnce();
    expect(remote.runTask.mock.calls).toEqual([
      ['authenticate', { token: 'initial' }], ['authenticate', { token: 'renewed' }],
    ]);
    expect(effects).toHaveBeenCalledTimes(12);
    expect(close).not.toHaveBeenCalled();
    expect(network.instances).toHaveLength(1);
    expect(c.getConnections()[0]).toMatchObject({ authenticated: true, credentialExpiresAt: Date.now() + 300_000,
      credentialRefreshedAt: Date.now(), lastCredentialError: null });
  });

  it('refuses a mutation after renewal rejection and reports the actual authentication failure', async () => {
    const remote = { ...peer(), runTask: vi.fn().mockResolvedValueOnce(serviceAuth()).mockResolvedValue({ success: false, error: 'signature mismatch' }) };
    network.peers.push(remote);
    const rejected = vi.fn();
    const c = connector(async () => ({ url: 'tcp://127.0.0.1:1', via: 'direct', token: 'initial', expiresAt: Date.now() + 300_000,
      refreshCredential: async () => ({ token: 'renewed', expiresAt: Date.now() + 300_000 }), onRejected: rejected }));
    await c.addSlave(config); await settle();
    const calls = remote.ping.mock.calls.length;
    vi.setSystemTime(Date.now() + 275_000);
    await expect(c.invokeOnSlave(config.host, 9700, 'OmnitronDaemon', 'ping', [])).rejects.toThrow('signature mismatch');
    expect(remote.ping).toHaveBeenCalledTimes(calls);
    expect(rejected).toHaveBeenCalledWith('signature mismatch');
    expect(c.getConnections()[0]).toMatchObject({ authenticated: false, status: 'error', lastCredentialError: expect.stringContaining('signature mismatch') });
  });

  it('never publishes a late refresh into a replacement connection', async () => {
    let finish!: (value: { token: string; expiresAt: number }) => void;
    const remote = { ...peer(), runTask: vi.fn(async () => serviceAuth()) };
    const next = { ...peer(), runTask: vi.fn(async () => serviceAuth()) };
    network.peers.push(remote, next);
    const firstLink = { url: 'tcp://127.0.0.1:1', via: 'direct', token: 'initial', expiresAt: Date.now() + 300_000,
      refreshCredential: () => new Promise(resolve => { finish = resolve; }) };
    const nextLink = { url: 'tcp://127.0.0.1:2', via: 'direct', token: 'replacement', expiresAt: Date.now() + 900_000 };
    const c = connector(vi.fn().mockResolvedValueOnce(firstLink).mockResolvedValue(nextLink));
    await c.addSlave(config); await settle(); vi.setSystemTime(Date.now() + 275_000);
    const result = c.invokeOnSlave(config.host, 9700, 'OmnitronDaemon', 'ping', []).catch(error => error);
    await settle();
    network.instances[0].handlers.get('peer:disconnect')(); await settle();
    await vi.advanceTimersByTimeAsync(5000);
    finish({ token: 'late-old-token', expiresAt: Date.now() + 300_000 }); await settle();
    expect(await result).toMatchObject({ message: expect.stringContaining('connection changed') });
    expect(c.getConnections()[0]).toMatchObject({ status: 'connected', authenticated: true, lastCredentialError: null });
    expect(remote.runTask).toHaveBeenCalledTimes(1);
    expect(next.runTask).toHaveBeenCalledWith('authenticate', { token: 'replacement' });
    expect(nextLink.token).toBe('replacement');
  });

  it('expires non-renewable credentials before dispatch and never advertises expired authority', async () => {
    const remote = { ...peer(), runTask: vi.fn(async () => serviceAuth()) };
    network.peers.push(remote);
    const c = connector(async () => ({ url: 'tcp://127.0.0.1:1', via: 'direct', token: 'initial', expiresAt: Date.now() + 300_000 }));
    await c.addSlave(config); await settle();
    vi.setSystemTime(Date.now() + 300_001);
    expect(c.getConnections()[0]?.authenticated).toBe(false);
    const calls = remote.ping.mock.calls.length;
    await expect(c.invokeOnSlave(config.host, 9700, 'OmnitronDaemon', 'ping', [])).rejects.toThrow('credential expired');
    expect(remote.ping).toHaveBeenCalledTimes(calls);
  });

  it('bounds a stuck refresh and fences a late authentication completion after timeout', async () => {
    let accept!: (value: { success: boolean }) => void;
    const remote = { ...peer(), runTask: vi.fn().mockResolvedValueOnce(serviceAuth())
      .mockImplementation(() => new Promise(resolve => { accept = resolve; })) };
    network.peers.push(remote);
    const link = { url: 'tcp://127.0.0.1:1', via: 'direct', token: 'initial', expiresAt: Date.now() + 300_000,
      refreshCredential: async () => ({ token: 'late', expiresAt: Date.now() + 300_000 }) };
    const c = connector(async () => link);
    await c.addSlave(config); await settle(); vi.setSystemTime(Date.now() + 275_000);
    const result = c.invokeOnSlave(config.host, 9700, 'OmnitronDaemon', 'ping', []).catch(error => error);
    await settle(); await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toMatchObject({ message: expect.stringContaining('renewal timed out') });
    accept(serviceAuth()); await settle();
    expect(link.token).toBe('initial');
    expect(c.getConnections()[0]).toMatchObject({ authenticated: false, lastCredentialError: 'Service credential renewal timed out' });
  });

  it('recovers past a stuck tunnel close and ignores callbacks from the old connection', async () => {
    const first = peer(), next = peer(); network.peers.push(first, next);
    const dial = vi.fn()
      .mockResolvedValueOnce({ via: 'ssh-tunnel', url: 'tcp://127.0.0.1:1', close: () => new Promise(() => {}) })
      .mockResolvedValue({ via: 'ssh-tunnel', url: 'tcp://127.0.0.1:2', close: async () => {} });
    const c = connector(dial); await c.addSlave(config); await settle();
    first.ping.mockRejectedValueOnce(new Error('Socket closed during RPC'));
    await expect(c.invokeOnSlave(config.host, 9700, 'OmnitronDaemon', 'ping', [])).rejects.toThrow('Socket closed');
    expect(c.getConnections()[0]?.status).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(50);
    expect(c.getConnections()[0]).toMatchObject({ status: 'error', cleanupError: expect.stringContaining('cleanup timed out'), reconnectAttempt: 1 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(c.getConnections()[0]?.status).toBe('connected');
    expect((c as any).connections.get('test.invalid:9700').config).toEqual(config);
    network.instances[0].handlers.get('peer:disconnect')(); await settle();
    expect(c.getConnections()[0]?.status).toBe('connected');
    expect(dial).toHaveBeenCalledTimes(2);
  });

  it('does not resurrect a removed node after a slow dial completes', async () => {
    let finish!: (link: any) => void;
    const close = vi.fn(async () => {});
    const c = connector(() => new Promise(resolve => { finish = resolve; }));
    await c.addSlave(config); await settle();
    await c.removeSlave(config.host, 9700);
    finish({ url: 'tcp://127.0.0.1:1', via: 'ssh-tunnel', close }); await settle();
    await vi.advanceTimersByTimeAsync(10000);
    expect(c.getConnections()).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
    expect(network.instances).toHaveLength(0);
  });

  it('uses the actual Netron disconnect event and never retries business failures', async () => {
    const first = peer(); network.peers.push(first, peer());
    const c = connector(); await c.addSlave(config); await settle();
    first.ping.mockRejectedValueOnce(new Error('Missing required role'));
    await expect(c.invokeOnSlave(config.host, 9700, 'OmnitronDaemon', 'ping', [])).rejects.toThrow('Missing required role');
    expect(c.getConnections()[0]?.status).toBe('connected');
    network.instances[0].handlers.get('peer:disconnect')(); await settle();
    expect(c.getConnections()[0]).toMatchObject({ status: 'error', lastError: 'RPC transport disconnected' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(c.getConnections()[0]?.status).toBe('connected');
  });

  it('keeps one slow status RPC per peer even after the heartbeat times out', async () => {
    const first = peer();
    let finish!: (value: ReturnType<typeof status>) => void;
    first.getSyncStatus.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    network.peers.push(first);
    const c = connector(); await c.addSlave(config); await settle();
    const conn = (c as any).connections.get('test.invalid:9700');
    const started = Date.now();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(conn.lastSyncStatusError).toContain('timed out');
    await (c as any).refreshSyncStatus(conn);
    expect(first.getSyncStatus).toHaveBeenCalledTimes(1);
    finish(status(720)); await settle();
    expect(conn).toMatchObject({ syncStatusAt: started, syncStatus: { pendingItems: 720 }, lastSyncStatusError: null });
    await (c as any).refreshSyncStatus(conn);
    expect(first.getSyncStatus).toHaveBeenCalledTimes(2);
  });

  it('discards a replication reading completed by a replaced peer', async () => {
    const first = peer(), next = peer();
    let finish!: (value: any) => void;
    first.getSyncStatus.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    next.getSyncStatus.mockResolvedValue(status(23));
    network.peers.push(first);
    const c = connector(); await c.addSlave(config); await settle();
    const conn = (c as any).connections.get('test.invalid:9700');
    conn.peer = next;
    await (c as any).refreshSyncStatus(conn);
    finish(status(999)); await settle();
    expect(c.getConnections()[0]?.syncStatus?.pendingItems).toBe(23);
  });

  it('amortizes slow acknowledgements without exceeding the sweep limit or growing past a lost receipt', async () => {
    const c = connector();
    const offered: number[] = [];
    let released = 0, loseAck = false;
    const drainBuffer = async ({ limit }: { limit: number }) => {
      offered.push(limit);
      return { entries: Array.from({ length: limit }, (_, n) => ({ id: String(released + n), category: 'metrics' })) };
    };
    const ackDrained = async ({ ids, receipt }: { ids: string[]; receipt: { committedIds: string[] } }) => {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(receipt.committedIds).toEqual(ids);
      if (loseAck) throw new Error('lost ack');
      released += ids.length;
      return { released: ids.length };
    };
    const remote = { queryInterface: async () => ({ drainBuffer, ackDrained }) };
    (c as any).syncService = { receiveBatch: async ({ entries }: { entries: { id: string }[] }) => {
      const ids = entries.map(row => row.id);
      return { acceptedIds: ids, committedIds: ids, receiptVersion: 1 };
    } };
    const conn = { config, authenticated: true, peer: remote, status: 'connected',
      link: { via: 'ssh-tunnel', url: 'tcp://127.0.0.1:1', token: 'worker-service', expiresAt: Date.now() + 300_000 } };
    const pull = () => (c as any).pullSyncData('test.invalid:9700', conn);
    await pull();
    expect(offered).toEqual([1_000, 2_000, 4_000, 3_000]);
    expect(released).toBe(10_000);
    loseAck = true;
    await pull();
    expect(conn).toMatchObject({ nextPullRows: 1_000, lastPullError: 'lost ack' });
    expect(released).toBe(10_000);
  });

  it('shares expensive commits only after two fresh receipts and never carries that allowance across sweeps', async () => {
    const c = connector();
    const offered: number[] = [], released: string[] = [];
    let replay = false, loseAck = false, cancel = false;
    const drainBuffer = async ({ limit }: { limit: number }) => {
      offered.push(limit);
      return { entries: Array.from({ length: limit }, (_, n) => ({ id: String(released.length + n), category: 'metrics' })) };
    };
    const ackDrained = async ({ ids, receipt }: { ids: string[]; receipt: { committedIds: string[] } }) => {
      expect(receipt.committedIds).toEqual(ids);
      if (loseAck && ids.length === 2_000) throw new Error('lost ack');
      released.push(...ids);
      return { released: ids.length };
    };
    const remote = { queryInterface: async () => ({ drainBuffer, ackDrained }) };
    (c as any).syncService = { receiveBatch: async ({ entries }: { entries: { id: string }[] }) => {
      const ids = entries.map(row => row.id);
      if (cancel && ids.length === 2_000) return { cancelled: true };
      await vi.advanceTimersByTimeAsync(5_500);
      const duplicates = replay && offered.length === 2;
      return { acceptedIds: duplicates ? [] : ids, duplicateIds: duplicates ? ids : [], committedIds: ids,
        receiptVersion: 1, metricTransaction: { statementsMs: 500, finishMs: 5_000 } };
    } };
    const conn = { config, authenticated: true, peer: remote, status: 'connected',
      link: { via: 'ssh-tunnel', url: 'tcp://127.0.0.1:1', token: 'worker-service', expiresAt: Date.now() + 300_000 } };
    const pull = () => (c as any).pullSyncData('test.invalid:9700', conn);
    await pull();
    expect(offered).toEqual([1000, 1000, 2000, 2000, 2000, 2000]);
    expect(released).toEqual(Array.from({ length: 10_000 }, (_, n) => String(n)));
    offered.length = 0;
    replay = loseAck = true;
    await pull();
    expect(offered).toEqual([1000, 1000, 1000, 1000, 2000]);
    expect(released).toHaveLength(14_000);
    expect(conn).toMatchObject({ nextPullRows: 1000, lastPullError: 'lost ack' });
    offered.length = 0;
    replay = loseAck = false;
    cancel = true;
    await pull();
    expect(offered).toEqual([1000, 1000, 2000]);
    expect(released).toHaveLength(16_000);
    expect(conn).toMatchObject({ nextPullRows: 1000, lastPullError: expect.stringContaining('57014') });
  });

  it('backs off a cancelled transaction on the next sweep and recovers only on confirmed delivery', async () => {
    const c = connector();
    const pending = Array.from({ length: 1_500 }, (_, n) => ({ id: String(n) }));
    const offered: number[] = [], durable = new Set<string>();
    let cancel = true, loseAck = true;
    const ackDrained = vi.fn(async ({ ids, receipt }: { ids: string[]; receipt: { committedIds: string[] } }) => {
      if (loseAck) { loseAck = false; throw new Error('Lost confirmation'); }
      expect(receipt.committedIds).toEqual(ids);
      expect(pending.splice(0, ids.length).map(row => row.id)).toEqual(ids);
      return { released: ids.length };
    });
    const drainBuffer = async ({ limit }: { limit: number }) => {
      offered.push(limit);
      return { entries: pending.slice(0, limit) };
    };
    const remote = { queryInterface: async () => ({ drainBuffer, ackDrained }) };
    (c as any).syncService = { receiveBatch: async ({ entries }: { entries: { id: string }[] }) => {
      const ids = entries.map(e => e.id);
      if (cancel) { cancel = false; return { cancelled: true, failedIds: ids }; }
      const acceptedIds = ids.filter(id => !durable.has(id)), duplicateIds = ids.filter(id => durable.has(id));
      for (const id of ids) durable.add(id);
      return { acceptedIds, duplicateIds, discardedIds: [], receiptVersion: 1, committedIds: ids };
    } };
    const conn = { config, authenticated: true,
      link: { via: 'ssh-tunnel', url: 'tcp://127.0.0.1:1', token: 'worker-service', expiresAt: Date.now() + 300_000 },
      peer: remote, status: 'connected', lastPullError: null };
    const pull = () => (c as any).pullSyncData('test.invalid:9700', conn);
    await pull();
    expect(conn.lastPullError).toContain('57014');
    expect(offered).toEqual([1_000]);
    expect(ackDrained).not.toHaveBeenCalled();
    await pull();
    expect(durable.size).toBe(500);
    expect(pending).toHaveLength(1_500);
    expect(offered).toEqual([1_000, 500]);
    await pull();
    expect(offered.slice(2, 4)).toEqual([500, 625]);
    expect(pending).toHaveLength(0);
    expect(durable.size).toBe(1_500);
    expect(conn.lastPullError).toBeNull();
  });

  it.each(['partial', 'missing', 'repeated', 'foreign', 'failed'] as const)(
    'does not re-read or grow a reduced pull on a %s acknowledgement', async fault => {
      const c = connector();
      const ids = ['1', '2'];
      const drainBuffer = vi.fn(async () => ({ entries: ids.map(id => ({ id, category: 'metrics' })) }));
      const ackDrained = vi.fn(async () => fault === 'missing' ? undefined : { released: 1 });
      const remote = { queryInterface: async () => ({ drainBuffer, ackDrained }) };
      (c as any).syncService = { receiveBatch: async () => ({
        acceptedIds: fault === 'repeated' ? ['1', '1'] : fault === 'failed' ? [] : ids,
        receiptVersion: 1, committedIds: fault === 'foreign' ? ['2', '3'] : fault === 'failed' ? [] : ids,
        failedIds: fault === 'failed' ? ids : [],
      }) };
      const conn = { config, nextPullRows: 2, authenticated: true, peer: remote, status: 'connected',
        link: { via: 'ssh-tunnel', url: 'tcp://127.0.0.1:1', token: 'worker-service', expiresAt: Date.now() + 300_000 } };
      await (c as any).pullSyncData('test.invalid:9700', conn);
      expect(drainBuffer).toHaveBeenCalledTimes(1);
      expect(ackDrained).toHaveBeenCalledTimes(fault === 'partial' || fault === 'missing' ? 1 : 0);
      expect(conn).toMatchObject({ nextPullRows: 2, lastPullError: expect.any(String) });
      expect(conn).not.toHaveProperty('lastPullAt');
    }
  );

  it('retains a stalled ingestion cause until a successful pull, without acknowledging rejected entries', async () => {
    const c = connector();
    const ackDrained = vi.fn();
    const drainBuffer = vi.fn(async () => ({ entries: [{ id: 'rejected' }] }));
    const remote = { queryInterface: async () => ({ drainBuffer, ackDrained }) };
    (c as any).syncService = { receiveBatch: async () => ({ acceptedIds: [], duplicateIds: [], discardedIds: [] }) };
    const conn = { config, authenticated: true,
    link: { via: 'ssh-tunnel', url: 'tcp://127.0.0.1:1', token: 'worker-service', expiresAt: Date.now() + 300_000 }, peer: remote, status: 'connected', lastPullError: null };
    await (c as any).pullSyncData('test.invalid:9700', conn);
    expect(conn.lastPullError).toContain('Replication stalled');
    expect(drainBuffer).toHaveBeenCalledTimes(1);
    expect(ackDrained).not.toHaveBeenCalled();
    drainBuffer.mockResolvedValue({ entries: [] });
    await (c as any).pullSyncData('test.invalid:9700', conn);
    expect(conn.lastPullError).toBeNull();
  });
});

it('reports connection, retries, fresh acknowledgements and unknown stale readings separately', () => {
  const now = Date.now();
  const mesh = { nodeId: 'node', inMesh: true, status: 'connected' as const, via: 'ssh-tunnel' as const,
    authenticated: true, lastHeartbeat: now, lastError: null, syncStatus: status(5), syncStatusAt: now };
  expect(meshReading(mesh, now)).toMatchObject({ state: 'connected', replication: 'keeping up · 5 waiting, oldest 1 s' });
  expect(meshReading(mesh, now + 61000)).toMatchObject({ state: 'stale', replication: expect.stringContaining('Unknown') });
  expect(meshReading({ ...mesh, lastPullError: 'database unavailable' }, now).replication).toContain('database unavailable');
  const lost = meshReading({ ...mesh, status: 'error', lastError: 'Heartbeat timeout', reconnectAt: now + 3000, reconnectAttempt: 2 }, now);
  expect(lost.connection).toContain('Retry in 3 s (attempt 2)');
  expect(lost.replication).toContain('Unknown');
  expect(lost.error).toBe('Heartbeat timeout');
});
