import { describe, expect, it } from 'vitest';
import { DeliveryWindow } from '../../src/cluster/delivery-window.js';
import { inSync, syncFinding, syncSeverity, syncWords } from '../../src/shared/sync-reading.js';
import type { ISyncStatus, ReplicationEvidence } from '../../src/shared/dto/project.js';

function status(pendingItems = 20000, evidence: Partial<ReplicationEvidence> = {}): ISyncStatus {
  return {
    pendingItems, oldestPendingAgeMs: 120000, lastSyncAgeMs: 10, lastSyncAt: 1, deliveryRatePerSecond: 0,
    connected: true, bufferSize: 0, lastError: null, failedAttempts: 0,
    evidence: {
      epoch: 'a', since: '2026-01-01T00:00:00.000Z', firstTrackedId: '1', producedThrough: '20010',
      releasedThrough: '10', committedThrough: '0', committedRows: 1, discardedRows: 0, evictedRows: 9,
      unverifiedRows: 0, lastCommittedAt: null, lastLossAt: null, ...evidence,
    },
  };
}

describe('controller delivery window', () => {
  it('distinguishes recent acks from a growing queue across a long page', () => {
    const window = new DeliveryWindow();
    expect(window.read(status(), 0, true).deliveryWindow).toBeUndefined();
    const measured = window.read(status(27587, { producedThrough: '35504', committedRows: 7908 }), 703800, true);
    expect(measured.deliveryWindow).toEqual({
      elapsedMs: 703800, produced: 15494, committed: 7907, pendingDelta: 7587,
      evicted: 0, unverified: 0, discarded: 0,
    });
    const finding = syncFinding(measured);
    expect(finding.state).toBe('backlogged');
    expect(syncSeverity(finding)).toBe('warning');
    expect(inSync(finding)).toBe(false);
    expect(syncWords(finding)).toContain('22.0/s in, 11.2/s committed, queue +7587 in 704 s');
  });

  it('counts confirmed rows after a historical gap without counting evictions as delivery', () => {
    const window = new DeliveryWindow();
    window.read(status(), 0, true);
    const mixed = status(19300, { committedRows: 601, evictedRows: 106, unverifiedRows: 2, discardedRows: 1 });
    const finding = syncFinding(window.read(mixed, 60000));
    expect(finding.state).toBe('backlogged');
    expect(syncWords(finding)).toContain('10.0/s committed, queue -700');
    expect(syncWords(finding)).toContain('97 evicted, 1 rejected, 2 unverified');
    const delivered = window.read(status(19300, { committedRows: 701 }), 70000);
    expect(syncFinding(delivered).state).toBe('catching-up');
    expect(delivered.deliveryWindow?.committed).toBe(700);
  });

  it('ignores peer estimates and isolates queries from the heartbeat baseline', () => {
    const window = new DeliveryWindow();
    const peer = status();
    peer.deliveryWindow = { elapsedMs: 60000, produced: 0, committed: 1, pendingDelta: -1, evicted: 0, discarded: 0, unverified: 0 };
    expect(window.read(peer, 0, true).deliveryWindow).toBeUndefined();
    expect(peer.deliveryWindow.committed).toBe(1);
    expect(window.read(peer, 59000, true).deliveryWindow).toBeUndefined();
    for (let i = 0; i < 90; i++) expect(window.read(peer, 60000 + i).deliveryWindow?.elapsedMs).toBe(60000 + i);
    expect(window.read(peer, 900001, true).deliveryWindow?.elapsedMs).toBe(841001);
    expect(window.read(peer, 1800002, true).deliveryWindow).toBeUndefined();
  });

  it.each([
    status(20000, { epoch: 'b' }), status(20000, { committedRows: 0 }), status(5), status(20000, { producedThrough: '0x1' }),
    status(20000, { evictedRows: -1 }), status(Number.NaN),
  ])('resets on a change of epoch or an invalid counter set', row => {
    const window = new DeliveryWindow();
    window.read(status(), 0, true);
    expect(window.read(row, 90000, true).deliveryWindow).toBeUndefined();
    expect(window.read(status(), 91000, true).deliveryWindow).toBeUndefined();
  });

  it('preserves precision above Number.MAX_SAFE_INTEGER and resets on clock reversal', () => {
    const window = new DeliveryWindow();
    const row = status(20000, { producedThrough: '9999999999999999' });
    window.read(row, 60000, true);
    const next = status(20001, { producedThrough: '10000000000000000' });
    expect(window.read(next, 120000, true).deliveryWindow?.produced).toBe(1);
    expect(window.read(next, 10000, true).deliveryWindow).toBeUndefined();
  });
});
