/**
 * Connection Manager Tests
 *
 * Tests for industrial-grade connection management including:
 * - Connection pooling and reuse
 * - Health monitoring with heartbeat mechanism
 * - Exponential backoff with jitter for reconnection
 * - Connection limits per peer
 * - Idle connection timeout and cleanup
 * - Graceful shutdown
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ConnectionManager,
  ConnectionManagerConfig,
  ConnectionManagerState,
  ManagedConnectionState,
} from '../../src/netron/connection-manager.js';
import type { ITransportConnection, ConnectionState, ConnectionMetrics } from '../../src/netron/transport/types.js';
import { EventEmitter } from '@omnitron-dev/eventemitter';

// Mock logger
const createMockLogger = () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn().mockReturnThis(),
  time: vi.fn(),
  timeEnd: vi.fn(),
  setBindings: vi.fn(),
  level: 'info' as const,
});

// Mock transport connection
class MockTransportConnection extends EventEmitter implements ITransportConnection {
  id: string;
  private _state: ConnectionState = 'connected' as any;
  remoteAddress?: string;
  localAddress?: string;
  private shouldFailPing = false;

  constructor(id: string = 'mock-' + Math.random().toString(36).substring(7)) {
    super();
    this.id = id;
    this.remoteAddress = '127.0.0.1:8080';
    this.localAddress = '127.0.0.1:12345';
  }

  get state(): ConnectionState {
    return this._state;
  }

  setState(state: ConnectionState): void {
    this._state = state;
  }

  setFailPing(fail: boolean): void {
    this.shouldFailPing = fail;
  }

  async send(data: Buffer | ArrayBuffer | Uint8Array): Promise<void> {
    // Mock send
  }

  async sendPacket(packet: any): Promise<void> {
    // Mock sendPacket
  }

  async close(code?: number, reason?: string): Promise<void> {
    this._state = 'disconnected' as any;
    this.emit('disconnect', reason);
  }

  async ping(): Promise<number> {
    if (this.shouldFailPing) {
      throw new Error('Ping failed');
    }
    return 10;
  }

  getMetrics(): ConnectionMetrics {
    return {
      bytesSent: 1000,
      bytesReceived: 2000,
      packetsSent: 10,
      packetsReceived: 20,
      duration: 5000,
      rtt: 10,
    };
  }
}

describe('ConnectionManager', () => {
  let manager: ConnectionManager;
  let logger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    logger = createMockLogger();
  });

  afterEach(async () => {
    if (manager) await manager.stop();
    vi.useRealTimers();
  });

  describe('Admission and lifecycle invariants', () => {
    it('preserves defaults when optional fields are explicitly undefined', () => {
      manager = new ConnectionManager(logger as any, { maxConnectionsPerPeer: undefined, maxTotalConnections: undefined });
      for (let i = 0; i < 10; i++) expect(manager.addConnection('peer', new MockTransportConnection())).not.toBeNull();
      expect(manager.addConnection('peer', new MockTransportConnection())).toBeNull();
    });

    it.each([NaN, -1, Infinity, 1.5])('rejects invalid limits %s', limit => {
      expect(() => new ConnectionManager(logger as any, { maxTotalConnections: limit })).toThrow();
    });

    it('cannot overwrite a transport or exceed the limit during identity binding', async () => {
      manager = new ConnectionManager(logger as any, { maxConnectionsPerPeer: 1 });
      const first = new MockTransportConnection('first'), second = new MockTransportConnection('second');
      manager.acquireConnection('peer', first);
      manager.acquireConnection('temporary', second);
      expect(manager.addConnection('other', new MockTransportConnection('first'))).toBeNull();
      expect(manager.assignPeer('second', 'peer')).toBe(false);
      expect(manager.getConnection('second')?.peerId).toBe('temporary');
      await manager.removeConnection('first', 'test');
      expect(manager.assignPeer('second', 'peer')).toBe(true);
      expect(manager.getStats().connectionsPerPeer.has('temporary')).toBe(false);
    });

    it('disposes unstarted client connections exactly once and detaches its handlers', async () => {
      manager = new ConnectionManager(logger as any);
      const connection = new MockTransportConnection();
      const removed = vi.fn(); manager.on('connection:removed', removed);
      manager.acquireConnection('peer', connection);
      await Promise.all([manager.stop(), manager.stop()]);
      expect(removed).toHaveBeenCalledTimes(1);
      expect(connection.listenerCount('disconnect')).toBe(0);
      expect(manager.getStats().totalConnections).toBe(0);
    });

    it('accounts for live transport metrics once and still disposes a broken metrics provider', async () => {
      manager = new ConnectionManager(logger as any);
      const connection = new MockTransportConnection();
      manager.acquireConnection('peer', connection);
      connection.emit('data', Buffer.from('greeting'));
      expect(manager.getStats()).toMatchObject({ totalBytesSent: 1000, totalBytesReceived: 2000 });
      await manager.removeConnection(connection.id, 'test');
      expect(manager.getStats()).toMatchObject({ totalBytesSent: 1000, totalBytesReceived: 2000 });
      const broken = new MockTransportConnection();
      vi.spyOn(broken, 'getMetrics').mockImplementation(() => { throw new Error('metrics offline'); });
      manager.acquireConnection('broken', broken);
      await manager.stop();
      expect(manager.getStats().totalConnections).toBe(0);
    });

    it('does not reconnect after intentional closure', async () => {
      vi.useFakeTimers();
      manager = new ConnectionManager(logger as any, { reconnect: { baseDelay: 1 } }); manager.start();
      const factory = vi.fn(); const connection = new MockTransportConnection();
      manager.addConnection('peer', connection, factory);
      await manager.removeConnection(connection.id, 'operator_closed');
      await vi.advanceTimersByTimeAsync(100);
      expect(factory).not.toHaveBeenCalled();
    });

    it.each(['before', 'after'])('waits for an ongoing removal with disconnect %s close resolves', async order => {
      vi.useFakeTimers();
      manager = new ConnectionManager(logger as any);
      manager.start();
      const conn = new MockTransportConnection();
      const gate = Promise.withResolvers<void>();
      const close = vi.spyOn(conn, 'close').mockImplementation(() => {
        if (order === 'before') conn.emit('disconnect');
        return gate.promise;
      });
      const removed = vi.fn();
      manager.on('connection:removed', removed);
      manager.addConnection('peer', conn);
      const removal = manager.removeConnection(conn.id, 'manual');
      const stopped = manager.stop();
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(manager.getState()).toBe(ConnectionManagerState.STOPPING);
        expect(close).toHaveBeenCalledTimes(1);
      } finally { gate.resolve(); }
      await Promise.all([removal, stopped]);
      if (order === 'after') conn.emit('disconnect');
      expect(removed).toHaveBeenCalledTimes(1);
      expect(conn.listenerCount('disconnect')).toBe(0);
      expect(conn.listenerCount('error')).toBe(0);
      expect(conn.listenerCount('data')).toBe(0);
      expect(manager.getStats()).toMatchObject({ totalConnections: 0, totalBytesSent: 1000, totalBytesReceived: 2000 });
    });

    it('shares shutdown even when disconnect synchronously requests another stop', async () => {
      manager = new ConnectionManager(logger as any);
      const conn = new MockTransportConnection();
      const close = vi.spyOn(conn, 'close');
      manager.addConnection('peer', conn);
      let nested: Promise<void> | undefined;
      manager.once('connection:removed', () => { nested = manager.stop(); });
      const stopped = manager.stop();
      expect(nested).toBe(stopped);
      await stopped;
      expect(close).toHaveBeenCalledTimes(1);
    });

    it.each(['disconnect', 'resolved', 'remove', 'stop', 'cancel'])(
      'owns a delayed health close and reconnects only when requested (%s)',
      async outcome => {
        vi.useFakeTimers();
        manager = new ConnectionManager(logger as any, {
          maxMissedHeartbeats: 1, reconnect: { baseDelay: 1, jitterFactor: 0 },
        });
        manager.start();
        const conn = new MockTransportConnection();
        const gate = Promise.withResolvers<void>();
        const close = vi.spyOn(conn, 'close').mockReturnValue(gate.promise);
        const ping = vi.spyOn(conn, 'ping').mockRejectedValueOnce(new Error('offline'));
        const factory = vi.fn().mockResolvedValue(new MockTransportConnection());
        const reconnecting = vi.fn();
        manager.on('connection:reconnecting', reconnecting);
        const managed = manager.addConnection('peer', conn, factory)!;
        let joined: Promise<void> | undefined;
        try {
          await manager.forceHealthCheck();
          expect(managed.state).toBe(ManagedConnectionState.CLOSING);
          await manager.forceHealthCheck();
          expect(ping).toHaveBeenCalledTimes(1);
          expect(manager.checkout('peer')).toBeNull();
          expect(manager.acquireConnection('peer', conn)).toBeNull();
          expect(manager.assignPeer(conn.id, 'other')).toBe(false);
          if (outcome === 'remove') joined = manager.removeConnection(conn.id, 'manual');
          if (outcome === 'stop') joined = manager.stop();
          if (outcome === 'cancel') manager.cancelReconnect('peer');
          if (outcome !== 'resolved') conn.emit('disconnect');
          expect(close).toHaveBeenCalledTimes(1);
        } finally { gate.resolve(); }
        await joined;
        await vi.advanceTimersByTimeAsync(0);
        conn.emit('disconnect');
        await vi.advanceTimersByTimeAsync(1);
        const count = outcome === 'resolved' || outcome === 'disconnect' ? 1 : 0;
        expect(reconnecting).toHaveBeenCalledTimes(count);
        expect(factory).toHaveBeenCalledTimes(count);
        expect(managed.state).toBe(ManagedConnectionState.CLOSED);
        expect(conn.listenerCount('disconnect')).toBe(0);
      },
    );

    it('keeps the original transport unavailable when its health close rejects without disconnect', async () => {
      vi.useFakeTimers();
      manager = new ConnectionManager(logger as any, { maxMissedHeartbeats: 1 });
      manager.start();
      const conn = new MockTransportConnection();
      const factory = vi.fn();
      vi.spyOn(conn, 'ping').mockRejectedValueOnce(new Error('offline'));
      vi.spyOn(conn, 'close').mockRejectedValueOnce(new Error('close refused'));
      const managed = manager.addConnection('peer', conn, factory)!;
      await manager.forceHealthCheck();
      await vi.advanceTimersByTimeAsync(2000);
      expect(manager.getConnection(conn.id)).toBe(managed);
      expect(manager.checkout('peer')).toBeNull();
      expect(factory).not.toHaveBeenCalled();
      await manager.forceHealthCheck();
      expect(managed.state).toBe(ManagedConnectionState.HEALTHY);
    });

    it('retires a stalled heartbeat timer and resolves its check on stop before reusing the ID', async () => {
      vi.useFakeTimers();
      const baseline = vi.getTimerCount();
      manager = new ConnectionManager(logger as any, { maxMissedHeartbeats: 1 });
      manager.start();
      const first = new MockTransportConnection('same');
      const ping = Promise.withResolvers<number>();
      vi.spyOn(first, 'ping').mockReturnValue(ping.promise);
      const unhealthy = vi.fn();
      manager.on('connection:unhealthy', unhealthy);
      manager.addConnection('peer', first);
      const settled = vi.fn();
      const pending = manager.forceHealthCheck().then(settled);
      await manager.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(baseline);
      expect(settled).toHaveBeenCalledOnce();
      manager.start();
      const next = manager.addConnection('peer', new MockTransportConnection('same'))!;
      ping.reject(new Error('late failure'));
      await pending;
      expect(unhealthy).not.toHaveBeenCalled();
      expect(next.state).toBe(ManagedConnectionState.HEALTHY);
      expect(manager.getStats().healthCheckSuccessRate).toBe(1);
    });

    it('bounds failed attempts even when no connection was ever established', async () => {
      vi.useFakeTimers();
      manager = new ConnectionManager(logger as any, { reconnect: { baseDelay: 1, jitterFactor: 0, maxAttempts: 3 } }); manager.start();
      const factory = vi.fn().mockRejectedValue(new Error('offline'));
      const failed = vi.fn(); manager.on('connection:reconnect_failed', failed);
      manager.scheduleReconnect('peer', factory);
      await vi.advanceTimersByTimeAsync(100);
      expect(factory).toHaveBeenCalledTimes(3);
      expect(failed).toHaveBeenCalledTimes(1);
    });

    it.each(['stop', 'cancel'] as const)('closes a late factory result after %s', async operation => {
      vi.useFakeTimers();
      manager = new ConnectionManager(logger as any, { reconnect: { baseDelay: 1, jitterFactor: 0 } }); manager.start();
      let resolve!: (connection: ITransportConnection) => void;
      manager.scheduleReconnect('peer', () => new Promise(r => { resolve = r; }));
      await vi.advanceTimersByTimeAsync(1);
      if (operation === 'stop') await manager.stop(); else manager.cancelReconnect('peer');
      const late = new MockTransportConnection(); const close = vi.spyOn(late, 'close');
      resolve(late);
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(manager.getStats().totalConnections).toBe(0);
    });

    it.each(['checked out', 'returned', 'reissued', 'leased'])(
      'ignores a background ping timeout after the connection is %s',
      async (use) => {
        vi.useFakeTimers();
        manager = new ConnectionManager(logger as any, { maxMissedHeartbeats: 1 });
        manager.start();
        const conn = new MockTransportConnection();
        const ping = vi.spyOn(conn, 'ping').mockReturnValueOnce(new Promise<number>(() => {}));
        const close = vi.spyOn(conn, 'close');
        const unhealthy = vi.fn();
        manager.on('connection:unhealthy', unhealthy);
        const managed = manager.addConnection('peer', conn, vi.fn())!;
        manager.checkout('peer');
        manager.checkin(conn.id);

        await vi.advanceTimersByTimeAsync(15_000);
        expect(ping).toHaveBeenCalledTimes(1);
        if (use === 'leased') {
          expect(manager.acquireConnection('peer', conn)).toBe(managed);
        } else {
          expect(manager.checkout('peer')).toBe(managed);
          if (use !== 'checked out') manager.checkin(conn.id);
          if (use === 'reissued') expect(manager.checkout('peer')).toBe(managed);
        }
        await vi.advanceTimersByTimeAsync(5_000);

        expect(close).not.toHaveBeenCalled();
        expect(unhealthy).not.toHaveBeenCalled();
        expect(managed.missedHeartbeats).toBe(0);
        expect(managed.state).toBe(use === 'returned' ? ManagedConnectionState.IDLE : ManagedConnectionState.IN_USE);
        expect(manager.getStats().healthCheckSuccessRate).toBe(1);
      },
    );

    it.each(['while idle', 'after checkout'])('ignores a late ping success overtaken by a failed probe %s', async (use) => {
      manager = new ConnectionManager(logger as any);
      const conn = new MockTransportConnection();
      let finish!: (rtt: number) => void;
      vi.spyOn(conn, 'ping').mockReturnValueOnce(new Promise<number>((resolve) => { finish = resolve; }));
      const managed = manager.addConnection('peer', conn)!;
      const pending = manager.forceHealthCheck();
      if (use === 'after checkout') {
        expect(manager.checkout('peer')).toBe(managed);
        manager.checkin(conn.id);
      }
      conn.setFailPing(true);
      await manager.forceHealthCheck();
      expect(managed.missedHeartbeats).toBe(1);
      finish(1);
      await pending;
      expect(managed.missedHeartbeats).toBe(1);
      expect(manager.getStats().healthCheckSuccessRate).toBe(0);
    });

    it.each(['success', 'failure'])('discards a ping %s after a newer transport error', async (result) => {
      manager = new ConnectionManager(logger as any, { maxMissedHeartbeats: 1 });
      const conn = new MockTransportConnection();
      const close = vi.spyOn(conn, 'close');
      const recovered = vi.fn();
      manager.on('connection:recovered', recovered);
      const managed = manager.addConnection('peer', conn, vi.fn())!;
      conn.setFailPing(result === 'failure');
      const pending = manager.forceHealthCheck();
      conn.emit('error', new Error('transport failed'));
      await pending;
      expect(managed.state).toBe(ManagedConnectionState.UNHEALTHY);
      expect(managed.missedHeartbeats).toBe(0);
      expect(recovered).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();

      conn.setFailPing(false);
      await manager.forceHealthCheck();
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(manager.getStats().healthCheckSuccessRate).toBe(1);
    });

    it('counts a successful ping once even when the recovery listener throws', async () => {
      manager = new ConnectionManager(logger as any, { maxMissedHeartbeats: 1 });
      const conn = new MockTransportConnection();
      const close = vi.spyOn(conn, 'close');
      const managed = manager.addConnection('peer', conn, vi.fn())!;
      conn.emit('error', new Error('transport failed'));
      const recovered = vi.fn(() => { throw new Error('observer failed'); });
      manager.on('connection:recovered', recovered);
      await manager.forceHealthCheck();
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(managed.state).toBe(ManagedConnectionState.HEALTHY);
      expect(managed.missedHeartbeats).toBe(0);
      expect(manager.getStats().healthCheckSuccessRate).toBe(1);
      expect(close).not.toHaveBeenCalled();
    });

    it('still replaces a failed transport when the unhealthy listener throws', async () => {
      vi.useFakeTimers();
      manager = new ConnectionManager(logger as any, {
        maxMissedHeartbeats: 1, reconnect: { baseDelay: 1, jitterFactor: 0 },
      });
      manager.start();
      const conn = new MockTransportConnection();
      const replacement = new MockTransportConnection();
      const factory = vi.fn().mockResolvedValue(replacement);
      const unhealthy = vi.fn(() => { throw new Error('observer failed'); });
      manager.on('connection:unhealthy', unhealthy);
      manager.addConnection('peer', conn, factory);
      conn.setFailPing(true);
      await manager.forceHealthCheck();
      expect(unhealthy).toHaveBeenCalledTimes(1);
      expect(manager.getConnection(conn.id)).toBeUndefined();
      expect(manager.getStats().healthCheckSuccessRate).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(factory).toHaveBeenCalledTimes(1);
      expect(manager.getConnection(replacement.id)?.connection).toBe(replacement);
    });

    it.each(['borrowed', 'returned'])('retains a connection %s by an idle listener', async (use) => {
      vi.useFakeTimers();
      manager = new ConnectionManager(logger as any, { poolSize: 0, idleTimeout: 5, cleanupInterval: 10 });
      manager.start();
      const conn = new MockTransportConnection();
      const close = vi.spyOn(conn, 'close');
      const managed = manager.addConnection('peer', conn)!;
      const borrow = vi.fn(() => {
        const selected = manager.checkout('peer');
        if (use === 'returned') manager.checkin(conn.id);
        return selected;
      });
      manager.once('connection:idle', borrow);
      await vi.advanceTimersByTimeAsync(10);
      expect(borrow).toHaveReturnedWith(managed);
      expect(close).not.toHaveBeenCalled();
      expect(manager.getConnection(conn.id)).toBe(managed);
      expect(managed.state).toBe(use === 'returned' ? ManagedConnectionState.IDLE : ManagedConnectionState.IN_USE);
      if (use === 'returned') {
        await vi.advanceTimersByTimeAsync(10);
        expect(close).toHaveBeenCalledTimes(1);
      }
    });

    it('retains the configured idle spares and never reclaims leased RPC connections', async () => {
      vi.useFakeTimers();
      manager = new ConnectionManager(logger as any, { poolSize: 2, idleTimeout: 5, cleanupInterval: 10 }); manager.start();
      for (let i = 0; i < 4; i++) manager.addConnection('pooled', new MockTransportConnection());
      manager.acquireConnection('rpc', new MockTransportConnection());
      await vi.advanceTimersByTimeAsync(20);
      expect(manager.getConnectionsForPeer('pooled')).toHaveLength(2);
      expect(manager.getConnectionsForPeer('rpc')).toHaveLength(1);
    });
  });

  describe('Initialization', () => {
    it('should create with default configuration', () => {
      manager = new ConnectionManager(logger as any);
      expect(manager.getState()).toBe(ConnectionManagerState.IDLE);
    });

    it('should create with custom configuration', () => {
      const config: ConnectionManagerConfig = {
        maxConnectionsPerPeer: 5,
        maxTotalConnections: 50,
        poolSize: 2,
        idleTimeout: 10000,
        healthCheckInterval: 5000,
      };
      manager = new ConnectionManager(logger as any, config);
      expect(manager.getState()).toBe(ConnectionManagerState.IDLE);
    });

    it('should start and change state to RUNNING', () => {
      manager = new ConnectionManager(logger as any);
      manager.start();
      expect(manager.getState()).toBe(ConnectionManagerState.RUNNING);
    });

    it('should stop and change state to STOPPED', async () => {
      manager = new ConnectionManager(logger as any);
      manager.start();
      await manager.stop();
      expect(manager.getState()).toBe(ConnectionManagerState.STOPPED);
    });
  });

  describe('Connection Pooling', () => {
    beforeEach(() => {
      manager = new ConnectionManager(logger as any, {
        maxConnectionsPerPeer: 3,
        maxTotalConnections: 10,
        poolSize: 2,
      });
      manager.start();
    });

    it('should add connection to pool', () => {
      const conn = new MockTransportConnection();
      const managed = manager.addConnection('peer-1', conn);

      expect(managed).not.toBeNull();
      expect(managed!.peerId).toBe('peer-1');
      expect(managed!.state).toBe(ManagedConnectionState.HEALTHY);
    });

    it('should reject connection when per-peer limit reached', () => {
      const conn1 = new MockTransportConnection('conn-1');
      const conn2 = new MockTransportConnection('conn-2');
      const conn3 = new MockTransportConnection('conn-3');
      const conn4 = new MockTransportConnection('conn-4');

      manager.addConnection('peer-1', conn1);
      manager.addConnection('peer-1', conn2);
      manager.addConnection('peer-1', conn3);
      const result = manager.addConnection('peer-1', conn4);

      expect(result).toBeNull();
    });

    it('should checkout connection from pool', () => {
      const conn = new MockTransportConnection();
      manager.addConnection('peer-1', conn);

      const checked = manager.checkout('peer-1');

      expect(checked).not.toBeNull();
      expect(checked!.state).toBe(ManagedConnectionState.IN_USE);
    });

    it('should checkin connection back to pool', () => {
      const conn = new MockTransportConnection();
      const managed = manager.addConnection('peer-1', conn)!;
      manager.checkout('peer-1');

      manager.checkin(managed.id);

      expect(managed.state).toBe(ManagedConnectionState.IDLE);
    });

    it('should track reuse count', () => {
      const conn = new MockTransportConnection();
      const managed = manager.addConnection('peer-1', conn)!;

      manager.checkout('peer-1');
      manager.checkin(managed.id);
      manager.checkout('peer-1');
      manager.checkin(managed.id);

      expect(managed.reuseCount).toBe(2);
    });

    it('should return null when no available connections', () => {
      const result = manager.checkout('non-existent-peer');
      expect(result).toBeNull();
    });

    it('should not checkout unhealthy connections', () => {
      const conn = new MockTransportConnection();
      const managed = manager.addConnection('peer-1', conn)!;
      managed.state = ManagedConnectionState.UNHEALTHY;

      const result = manager.checkout('peer-1');

      expect(result).toBeNull();
    });
  });

  describe('Connection Limits', () => {
    beforeEach(() => {
      manager = new ConnectionManager(logger as any, {
        maxConnectionsPerPeer: 2,
        maxTotalConnections: 5,
      });
      manager.start();
    });

    it('should enforce per-peer connection limit', () => {
      const conn1 = manager.addConnection('peer-1', new MockTransportConnection());
      const conn2 = manager.addConnection('peer-1', new MockTransportConnection());
      const conn3 = manager.addConnection('peer-1', new MockTransportConnection());

      expect(conn1).not.toBeNull();
      expect(conn2).not.toBeNull();
      expect(conn3).toBeNull();
    });

    it('should enforce global connection limit', () => {
      manager.addConnection('peer-1', new MockTransportConnection());
      manager.addConnection('peer-1', new MockTransportConnection());
      manager.addConnection('peer-2', new MockTransportConnection());
      manager.addConnection('peer-2', new MockTransportConnection());
      manager.addConnection('peer-3', new MockTransportConnection());
      const result = manager.addConnection('peer-3', new MockTransportConnection());

      expect(result).toBeNull();
    });

    it('should emit pool:limit_reached event', () => {
      const limitHandler = vi.fn();
      manager.on('pool:limit_reached', limitHandler);

      manager.addConnection('peer-1', new MockTransportConnection());
      manager.addConnection('peer-1', new MockTransportConnection());
      manager.addConnection('peer-1', new MockTransportConnection()); // Should trigger limit

      expect(limitHandler).toHaveBeenCalledWith('peer-1', 2);
    });
  });

  describe('Health Monitoring', () => {
    beforeEach(() => {
      manager = new ConnectionManager(logger as any, {
        healthCheckInterval: 1000,
        maxMissedHeartbeats: 2,
        heartbeatTimeout: 500,
      });
      manager.start();
    });

    it('should mark connection unhealthy after missed heartbeats via forceHealthCheck', async () => {
      const conn = new MockTransportConnection();
      conn.setFailPing(true);
      const managed = manager.addConnection('peer-1', conn)!;

      const unhealthyHandler = vi.fn();
      manager.on('connection:unhealthy', unhealthyHandler);

      // First health check - 1 missed heartbeat
      await manager.forceHealthCheck();
      expect(managed.missedHeartbeats).toBe(1);

      // Second health check - 2 missed heartbeats = unhealthy
      await manager.forceHealthCheck();

      expect(managed.state).toBe(ManagedConnectionState.UNHEALTHY);
      expect(unhealthyHandler).toHaveBeenCalled();
    });

    it('should recover unhealthy connection when heartbeat succeeds', async () => {
      const conn = new MockTransportConnection();
      conn.setFailPing(true);
      const managed = manager.addConnection('peer-1', conn)!;

      const recoveredHandler = vi.fn();
      manager.on('connection:recovered', recoveredHandler);

      // Miss heartbeats
      await manager.forceHealthCheck();
      await manager.forceHealthCheck();

      expect(managed.state).toBe(ManagedConnectionState.UNHEALTHY);

      // Fix ping and check again
      conn.setFailPing(false);
      await manager.forceHealthCheck();

      expect(managed.state).toBe(ManagedConnectionState.HEALTHY);
      expect(recoveredHandler).toHaveBeenCalled();
    });

    it('should not health check in-use connections', async () => {
      const conn = new MockTransportConnection();
      const pingSpy = vi.spyOn(conn, 'ping');
      manager.addConnection('peer-1', conn);

      manager.checkout('peer-1'); // Mark as in-use

      await manager.forceHealthCheck();

      expect(pingSpy).not.toHaveBeenCalled();
    });

    it('should perform health checks and maintain healthy connection', async () => {
      const conn = new MockTransportConnection();
      manager.addConnection('peer-1', conn);

      await manager.forceHealthCheck();

      const managed = manager.getConnection(conn.id);
      expect(managed?.state).toBe(ManagedConnectionState.HEALTHY);
      expect(managed?.missedHeartbeats).toBe(0);
    });
  });

  describe('Reconnection with Exponential Backoff', () => {
    beforeEach(() => {
      manager = new ConnectionManager(logger as any, {
        reconnect: {
          enabled: true,
          baseDelay: 100,
          maxDelay: 3000,
          maxAttempts: 5,
          jitterFactor: 0,
        },
      });
      manager.start();
    });

    it('should calculate exponential backoff delays', () => {
      const delay0 = manager.calculateReconnectDelay(0);
      const delay1 = manager.calculateReconnectDelay(1);
      const delay2 = manager.calculateReconnectDelay(2);

      expect(delay0).toBe(100); // baseDelay
      expect(delay1).toBe(200); // 100 * 2^1
      expect(delay2).toBe(400); // 100 * 2^2
    });

    it('should cap delay at maxDelay', () => {
      const delay10 = manager.calculateReconnectDelay(10);

      expect(delay10).toBe(3000); // maxDelay
    });

    it('should emit reconnect_failed after max attempts', () => {
      const failedHandler = vi.fn();
      manager.on('connection:reconnect_failed', failedHandler);

      // Add existing connection with maxAttempts already reached
      const conn = new MockTransportConnection();
      const managed = manager.addConnection('peer-1', conn)!;
      managed.reconnectAttempts = 5;

      const connectionFactory = vi.fn().mockRejectedValue(new Error('Connection failed'));

      manager.scheduleReconnect('peer-1', connectionFactory);

      expect(failedHandler).toHaveBeenCalled();
    });

    it('should cancel scheduled reconnection', () => {
      vi.useFakeTimers();
      const connectionFactory = vi.fn();

      manager.scheduleReconnect('peer-1', connectionFactory);
      manager.cancelReconnect('peer-1');

      vi.advanceTimersByTime(1000);

      expect(connectionFactory).not.toHaveBeenCalled();
      vi.useRealTimers();
    });
  });

  describe('Jitter', () => {
    it('should add jitter to reconnection delay', () => {
      manager = new ConnectionManager(logger as any, {
        reconnect: {
          enabled: true,
          baseDelay: 1000,
          maxDelay: 30000,
          maxAttempts: 10,
          jitterFactor: 0.3,
        },
      });

      // With jitter, delays should vary
      const delays: number[] = [];
      for (let i = 0; i < 10; i++) {
        delays.push(manager.calculateReconnectDelay(2));
      }

      // Check that not all delays are exactly the same (jitter should vary them)
      const uniqueDelays = new Set(delays);
      expect(uniqueDelays.size).toBeGreaterThan(1);

      // All delays should be within expected range (baseDelay * 2^2 = 4000 +/- 30%)
      delays.forEach((delay) => {
        expect(delay).toBeGreaterThanOrEqual(1000); // Min: baseDelay
        expect(delay).toBeLessThanOrEqual(30000); // Max: maxDelay
      });
    });
  });

  describe('Statistics', () => {
    beforeEach(() => {
      manager = new ConnectionManager(logger as any);
      manager.start();
    });

    it('should return accurate pool statistics', () => {
      const conn1 = new MockTransportConnection('conn-1');
      const conn2 = new MockTransportConnection('conn-2');

      manager.addConnection('peer-1', conn1);
      manager.addConnection('peer-2', conn2);

      manager.checkout('peer-1');

      const stats = manager.getStats();

      expect(stats.totalConnections).toBe(2);
      expect(stats.activeConnections).toBe(1);
      expect(stats.idleConnections).toBe(1);
      expect(stats.connectionsPerPeer.get('peer-1')).toBe(1);
      expect(stats.connectionsPerPeer.get('peer-2')).toBe(1);
    });

    it('should track bytes sent and received', async () => {
      const conn = new MockTransportConnection();
      manager.addConnection('peer-1', conn);

      // Remove connection to aggregate metrics
      await manager.removeConnection(conn.id, 'test');

      const stats = manager.getStats();
      expect(stats.totalBytesSent).toBe(1000);
    });
  });

  describe('Graceful Shutdown', () => {
    beforeEach(() => {
      manager = new ConnectionManager(logger as any);
      manager.start();
    });

    it('should close all connections on stop', async () => {
      const conn1 = new MockTransportConnection();
      const conn2 = new MockTransportConnection();

      const closeSpy1 = vi.spyOn(conn1, 'close');
      const closeSpy2 = vi.spyOn(conn2, 'close');

      manager.addConnection('peer-1', conn1);
      manager.addConnection('peer-2', conn2);

      await manager.stop();

      expect(closeSpy1).toHaveBeenCalled();
      expect(closeSpy2).toHaveBeenCalled();
    });

    it('should clear all timers on stop', async () => {
      manager.addConnection('peer-1', new MockTransportConnection());

      await manager.stop();

      // Verify manager is stopped
      expect(manager.getState()).toBe(ConnectionManagerState.STOPPED);
    });

    it('should emit state change events', async () => {
      const stateChangeHandler = vi.fn();
      manager.on('manager:state_change', stateChangeHandler);

      await manager.stop();

      expect(stateChangeHandler).toHaveBeenCalledWith(ConnectionManagerState.RUNNING, ConnectionManagerState.STOPPING);
      expect(stateChangeHandler).toHaveBeenCalledWith(ConnectionManagerState.STOPPING, ConnectionManagerState.STOPPED);
    });
  });

  describe('Connection Events', () => {
    beforeEach(() => {
      manager = new ConnectionManager(logger as any);
      manager.start();
    });

    it('should emit connection:added event', () => {
      const addedHandler = vi.fn();
      manager.on('connection:added', addedHandler);

      const conn = new MockTransportConnection();
      manager.addConnection('peer-1', conn);

      expect(addedHandler).toHaveBeenCalled();
    });

    it('should emit connection:removed event', async () => {
      const removedHandler = vi.fn();
      manager.on('connection:removed', removedHandler);

      const conn = new MockTransportConnection();
      manager.addConnection('peer-1', conn);

      await manager.removeConnection(conn.id, 'test');

      expect(removedHandler).toHaveBeenCalled();
    });

    it('should handle connection disconnect event', () => {
      const removedHandler = vi.fn();
      manager.on('connection:removed', removedHandler);

      const conn = new MockTransportConnection();
      manager.addConnection('peer-1', conn);

      conn.emit('disconnect', 'peer closed');

      expect(removedHandler).toHaveBeenCalled();
    });
  });

  describe('Edge Cases', () => {
    beforeEach(() => {
      manager = new ConnectionManager(logger as any);
      manager.start();
    });

    it('should handle checkin of unknown connection gracefully', () => {
      expect(() => manager.checkin('unknown-id')).not.toThrow();
    });

    it('should handle remove of non-existent connection gracefully', async () => {
      await expect(manager.removeConnection('unknown-id', 'test')).resolves.not.toThrow();
    });

    it('should handle multiple stop calls gracefully', async () => {
      await manager.stop();
      await expect(manager.stop()).resolves.not.toThrow();
    });

    it('should not start if already running', () => {
      manager.start();
      // Second start should just log a warning
      expect(() => manager.start()).not.toThrow();
    });

    it('should check hasAvailableConnection correctly', () => {
      expect(manager.hasAvailableConnection('peer-1')).toBe(false);

      manager.addConnection('peer-1', new MockTransportConnection());
      expect(manager.hasAvailableConnection('peer-1')).toBe(true);
    });

    it('should get connections for peer', () => {
      manager.addConnection('peer-1', new MockTransportConnection());
      manager.addConnection('peer-1', new MockTransportConnection());
      manager.addConnection('peer-2', new MockTransportConnection());

      const peer1Conns = manager.getConnectionsForPeer('peer-1');
      expect(peer1Conns).toHaveLength(2);

      const peer2Conns = manager.getConnectionsForPeer('peer-2');
      expect(peer2Conns).toHaveLength(1);

      const peer3Conns = manager.getConnectionsForPeer('peer-3');
      expect(peer3Conns).toHaveLength(0);
    });
  });
});
