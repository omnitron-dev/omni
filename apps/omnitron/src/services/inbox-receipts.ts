import { createHash } from 'node:crypto';
import { Errors } from '@omnitron-dev/titan/errors';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import { DAEMON_EVENTS } from '../shared/events.js';
import type { AuthService } from './auth.service.js';
import { daemonPrincipal } from './daemon-principal.js';
import type { EventBroadcasterService } from './event-broadcaster.service.js';

type Source = 'alert' | 'flow';
type Database = ReturnType<DaemonStateStore['initSync']>;
const key = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/** The catalog is authoritative. Receipts contain no alert text, flow data,
 * login, workspace, session, or client timestamps. Old receipts are evicted
 * before the private store can grow without bound. Unknown means unread. */
export class InboxReceipts {
  constructor(
    private readonly db: Database,
    private readonly auth: Pick<AuthService, 'validateSession'>,
    private readonly events: EventBroadcasterService,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS console_inbox_reads (
        reader TEXT NOT NULL, notice TEXT NOT NULL, PRIMARY KEY(reader,notice)
      );
      CREATE INDEX IF NOT EXISTS console_inbox_by_reader ON console_inbox_reads(reader);
    `);
  }

  /** A payload can fence off a response for an old login, never select the reader. */
  private async reader(source: Source, expected: string) {
    const { context } = await daemonPrincipal(this.auth, source === 'flow' ? 'admin' : 'viewer');
    if (!expected || context.userId !== expected) throw Errors.forbidden('Inbox account changed');
    return context.userId;
  }

  async project<T extends { id: string }>(source: Source, expected: string, items: readonly T[]) {
    const reader = key(await this.reader(source, expected));
    if (!items.length) return [];
    const ids = items.map(item => key(source, item.id));
    const present = this.db.prepare(
      'SELECT notice FROM console_inbox_reads WHERE reader=? AND notice IN (' + ids.map(() => '?').join(',') + ')'
    ).pluck().all(reader, ...ids);
    const read = new Set(present);
    return items.map((item, index) => ({ ...item, inboxRead: read.has(ids[index]!) }));
  }

  /** Mark exactly the reviewed set, never a moving high-water mark. No partial
   * acknowledgement when the visible window changed while the dialog was open. */
  async mark(source: Source, expected: string, input: string[], visible: () => Promise<readonly { id: string }[]>) {
    // Copy before waiting for authority or the catalog. Array.from also makes
    // holes explicit so sparse batches cannot evade the element checks.
    const ids = Array.isArray(input) && input.length <= (source === 'flow' ? 64 : 100) ? Array.from(input) : [];
    if (!ids.length || ids.some(id => typeof id !== 'string' || !id || id.length > 128)
        || new Set(ids).size !== ids.length)
      throw Errors.badRequest('Select a bounded set of distinct notifications');
    const account = await this.reader(source, expected);
    const available = new Set((await visible()).map(item => item.id));
    if (!ids.every(id => available.has(id))) throw Errors.badRequest('Notification window changed. Refresh and retry.');
    await this.reader(source, account);
    const reader = key(account);
    if (this.db.inTransaction) throw Error('Inbox storage is busy');
    const changed = this.db.transaction(() => {
      const notices = ids.map(id => key(source, id));
      const count = this.db.prepare(
        'SELECT count(*) FROM console_inbox_reads WHERE reader=? AND notice IN (' + notices.map(() => '?').join(',') + ')'
      ).pluck();
      if (count.get(reader, ...notices) === notices.length) return false;
      // Keep a mixed batch together even if one receipt was about to expire.
      const insert = this.db.prepare('INSERT OR REPLACE INTO console_inbox_reads(reader, notice) VALUES(?,?)');
      for (const notice of notices) insert.run(reader, notice);
      this.db.prepare(`DELETE FROM console_inbox_reads WHERE rowid IN
        (SELECT rowid FROM console_inbox_reads WHERE reader=? ORDER BY rowid DESC LIMIT -1 OFFSET 4096)`).run(reader);
      this.db.prepare(`DELETE FROM console_inbox_reads WHERE rowid IN
        (SELECT rowid FROM console_inbox_reads ORDER BY rowid DESC LIMIT -1 OFFSET 65536)`).run();
      if (count.get(reader, ...notices) !== notices.length) throw Error('Inbox receipts were not saved');
      return true;
    }).immediate();
    if (changed) this.notify(source, account);
    return { ids };
  }

  /** Only a wake-up. Every recipient re-reads its own authorized projection. */
  notify(source: Source, userId?: string) {
    this.events.broadcast(DAEMON_EVENTS.INBOX_CHANGED, { source }, {
      ...(userId && {userId}),
      ...(source === 'flow' && {role: 'admin'}),
    });
  }
}
