import 'reflect-metadata';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { AlertRpcService } from '../../src/services/alert.rpc-service.js';
import type { AlertService } from '../../src/services/alert.service.js';
import { runWithAuth } from '../../src/services/auth-context.js';
import { EventBroadcasterService } from '../../src/services/event-broadcaster.service.js';
import { InboxReceipts } from '../../src/services/inbox-receipts.js';
import type { OmnitronAuthUser } from '../../src/shared/dto/services.js';
import { DAEMON_EVENTS } from '../../src/shared/events.js';

const account = 'reader-123';
const other = 'other-account';
const incident = { id: 'alert-456', message: 'Controller details', acknowledged: false };
const visible = async () => [incident];
const sessions = new Map<string, string>();
const actor = (sessionId = 'desktop', userId = account, role = 'viewer') => ({
  userId, roles: [role], permissions: [], metadata: { sessionId },
});

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const action of cleanup.splice(0).reverse()) action();
  sessions.clear();
});

function open(path = ':memory:') {
  const db = new Database(path);
  cleanup.push(() => { if (db.open) db.close(); });
  sessions.set('desktop', account);
  sessions.set('mobile', account);
  sessions.set('other', other);
  const auth = {
    validateSession: async (sessionId: string) => {
      const id = sessions.get(sessionId);
      return id ? { id, role: 'viewer' } as OmnitronAuthUser : null;
    },
  };
  const events = new EventBroadcasterService(createNullLogger());
  const inbox = new InboxReceipts(db, auth, events);
  const acknowledgeAlert = vi.fn();
  const service = { getActiveAlerts: visible, acknowledgeAlert } as unknown as AlertService;
  const rpc = new AlertRpcService(service, inbox);
  return { db, inbox, rpc, events, acknowledgeAlert };
}

describe('Console notification receipts', () => {
  it('persists only opaque keys and wakes just one account once, independent of acknowledgement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'console-inbox-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'state.db');
    const { db, rpc, events, acknowledgeAlert } = open(path);
    const desktop = vi.fn(), phone = vi.fn(), visitor = vi.fn(), anonymous = vi.fn();
    events.subscribe(['daemon.*'], desktop, actor());
    events.subscribe(['*'], phone, actor('mobile'));
    events.subscribe(['*'], visitor, actor('other', other));
    events.subscribe(['*'], anonymous);
    const request = { inboxFor: account, ids: [incident.id] };
    await runWithAuth(actor(), async () => {
      expect(await rpc.getActiveAlerts()).toEqual([incident]);
      expect(await rpc.getActiveAlerts({ inboxFor: account })).toEqual([{ ...incident, inboxRead: false }]);
      expect(await rpc.markNotificationsRead(request)).toEqual({ ids: [incident.id] });
      expect(await rpc.markNotificationsRead(request)).toEqual({ ids: [incident.id] });
    });
    expect(acknowledgeAlert).not.toHaveBeenCalled();
    for (const handler of [desktop, phone]) {
      expect(handler).toHaveBeenCalledOnce();
      expect(handler).toHaveBeenCalledWith({ channel: DAEMON_EVENTS.INBOX_CHANGED, data: { source: 'alert' }, timestamp: expect.any(Number) });
    }
    expect(visitor).not.toHaveBeenCalled();
    expect(anonymous).not.toHaveBeenCalled();
    expect(db.prepare('SELECT * FROM console_inbox_reads').all()).toEqual([{
      reader: expect.stringMatching(/^[a-f0-9]{64}$/), notice: expect.stringMatching(/^[a-f0-9]{64}$/),
    }]);
    db.close();
    const reopened = open(path).rpc;
    await runWithAuth(actor('mobile'), async () => {
      expect(await reopened.getActiveAlerts({ inboxFor: account })).toEqual([{ ...incident, inboxRead: true }]);
    });
    await runWithAuth(actor('other', other), async () => {
      expect(await reopened.getActiveAlerts({ inboxFor: other })).toEqual([{ ...incident, inboxRead: false }]);
      await expect(reopened.markNotificationsRead(request)).rejects.toThrow(/account/);
      await expect(reopened.getActiveAlerts({ inboxFor: account })).rejects.toThrow(/account/);
    });
  });

  it('refuses invalid batches, absent notices, revoked sessions and stale privileges without any receipt', async () => {
    const { db, inbox, events } = open();
    const pulse = vi.fn(), list = vi.fn(visible);
    events.subscribe(['*'], pulse, actor());
    await runWithAuth(actor(), async () => {
      for (const ids of [[], [incident.id, incident.id], ['x'.repeat(129)], new Array<string>(1), Array.from({ length: 101 }, (_, i) => String(i))]) {
        await expect(inbox.mark('alert', account, ids, list)).rejects.toThrow(/bounded/);
      }
      expect(list).not.toHaveBeenCalled();
      await expect(inbox.mark('alert', account, [incident.id, 'evicted'], list)).rejects.toThrow(/window changed/);
      await expect(inbox.mark('flow', account, [incident.id], list)).rejects.toThrow(/admin/);
      await expect(inbox.mark('alert', account, [incident.id], async () => {
        sessions.delete('desktop');
        return visible();
      })).rejects.toThrow(/revoked/);
    });
    expect(db.prepare('SELECT count(*) FROM console_inbox_reads').pluck().get()).toBe(0);
    expect(pulse).not.toHaveBeenCalled();
  });

  it('does not manufacture a receipt or emit an event when SQLite rejects part of a batch', async () => {
    const { db, inbox, events } = open();
    const pulse = vi.fn();
    events.subscribe(['*'], pulse, actor());
    db.exec(`CREATE TRIGGER refuse_second BEFORE INSERT ON console_inbox_reads
      WHEN EXISTS (SELECT 1 FROM console_inbox_reads) BEGIN SELECT RAISE(IGNORE); END`);
    await runWithAuth(actor(), async () => {
      await expect(inbox.mark('alert', account, ['a', 'b'], async () => [{ id: 'a' }, { id: 'b' }])).rejects.toThrow(/not saved/);
    });
    expect(db.prepare('SELECT count(*) FROM console_inbox_reads').pluck().get()).toBe(0);
    expect(pulse).not.toHaveBeenCalled();
  });

  it('retains every reviewed key in a mixed batch even at the per-account limit', async () => {
    const { db, inbox } = open();
    await runWithAuth(actor(), async () => {
      await inbox.mark('alert', account, [incident.id], visible);
      const reader = db.prepare('SELECT reader FROM console_inbox_reads').pluck().get();
      db.prepare(`WITH RECURSIVE indices(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM indices WHERE n<4095)
        INSERT INTO console_inbox_reads(reader, notice) SELECT ?, n FROM indices`).run(reader);
      const items = [incident, { id: 'new' }];
      const ids = items.map(item => item.id);
      const pending = inbox.mark('alert', account, ids, async () => items);
      ids[1] = 'replaced';
      expect(await pending).toEqual({ ids: [incident.id, 'new'] });
      expect((await inbox.project('alert', account, items)).map(item => item.inboxRead)).toEqual([true, true]);
      expect(db.prepare('SELECT count(*) FROM console_inbox_reads').pluck().get()).toBe(4096);
    });
  });
});
