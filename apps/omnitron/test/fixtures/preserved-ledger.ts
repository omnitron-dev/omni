import { Client } from 'pg';
import { expect, vi } from 'vitest';
import type { privatePostgres } from '../../../../packages/titan-database/test/migration/private-postgres.js';

type ClientConfig = Awaited<ReturnType<ReturnType<typeof privatePostgres>['start']>>;
export const ledgerDdl = `
    create table items(id integer primary key, units integer not null);
    insert into items values (1, 100);
    create table receipts(id integer generated always as identity primary key,
      request uuid unique not null, amount integer not null check (amount > 0));
    create table holds(receipt integer primary key references receipts, amount integer not null check (amount > 0));
    create table ledger(receipt integer references holds, account text, delta integer not null, primary key(receipt, account));
`;

export async function transaction<T>(client: Client, work: () => Promise<T>) {
  await client.query('begin');
  try {
    const result = await work();
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback');
    throw error;
  }
}

// The application owns deduplication. A replay must return the stored receipt,
// including when the client never received the reply from the first writer.
export async function reserve(config: ClientConfig, key: string, amount: number, loseReply = false) {
  const client = new Client(config);
  await client.connect();
  try {
    const result = await transaction(client, async () => {
      const { rowCount } = await client.query(
        'insert into receipts (request, amount) values ($1, $2) on conflict (request) do nothing', [key, amount]);
      const { rows: [receipt] } = await client.query<{ id: number; amount: number }>(
        'select id, amount from receipts where request = $1 for update', [key]);
      if (!receipt || receipt.amount !== amount) throw Error('Request amount differs');
      if (rowCount === 1) {
        await client.query('select id from items where id = 1 for update');
        const hold = await client.query(`
          insert into holds select $1, $2::integer from items
          where id = 1 and units >= $2::integer + (select coalesce(sum(amount), 0) from holds)`, [receipt.id, amount]);
        if (hold.rowCount !== 1) throw Error('Insufficient units');
        await client.query(`insert into ledger values ($1, 'free', -$2::int), ($1, 'held', $2)`, [receipt.id, amount]);
      }
      return receipt.id;
    });
    if (loseReply) throw Error('Lost reply after commit');
    return result;
  } finally { await client.end(); }
}

export async function concurrentReplay(db: Client, config: ClientConfig, key: string) {
  // Hold the original row until *both* retry sessions are waiting. Simply
  // starting two promises can otherwise pass with sequential execution.
  await db.query('begin');
  await db.query('select id from receipts where request = $1 for update', [key]);
  const retries = Promise.allSettled([reserve(config, key, 30), reserve(config, key, 30)]);
  try {
    await vi.waitFor(async () => {
      // The private cluster has only this observer and the two retries.
      const result = await db.query(`
        select count(distinct pid)::int as waiting from pg_locks
        where not granted and locktype in ('tuple', 'transactionid')`);
      expect(result.rows).toEqual([{ waiting: 2 }]);
    }, { interval: 10, timeout: 5000 });
  } finally {
    await db.query('rollback');
    await retries;
  }
  return (await retries).map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}
