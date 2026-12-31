import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { describe, expect, it } from 'vitest';
import { readMetricsWaits } from '../../src/database/metrics-waits.js';

const table = { live: '1500', dead: '30', inserted: '2000', deleted: '500' };
const wait = { state: 'active', waitType: 'IO', waitEvent: 'WalSync', sessions: 1, holdsMetricsLock: true, blocked: false };

async function observe(sizes: object[] | Error, database: string | Error = '10000000000000000') {
  const queries: string[] = [];
  class Driver extends DummyDriver {
    override async acquireConnection() {
      const connection = await super.acquireConnection();
      connection.executeQuery = async <R>(query: CompiledQuery) => {
        queries.push(query.sql);
        const rows = [[table], [wait], [], sizes, database instanceof Error ? database : [{ bytes: database }]][queries.length - 1];
        if (!rows || rows instanceof Error) throw rows ?? Error('Unexpected query');
        return { rows: rows as R[] };
      };
      return connection;
    }
  }
  const db = new Kysely({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: database => new PostgresIntrospector(database), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  try { return { queries, result: await readMetricsWaits(db) }; }
  finally { await db.destroy(); }
}

describe('on-demand PostgreSQL storage measurements', () => {
  it('uses one bounded catalog query for the same three tables and preserves exact JSON bytes', async () => {
    const databaseBytes = '10000000000000000';
    const metricIndexes = [
      { name: 'metrics_samples_series_time', mainBytes: '9007199254740993', scans: '0', usable: true },
      { name: 'metrics_samples_name_app_time', mainBytes: '12288', scans: '4', usable: false },
    ];
    const { result, queries } = await observe([
      { name: 'metrics_samples', dataBytes: '9007199254740992', indexBytes: '1', metricIndexes },
      { name: 'logs', dataBytes: '0', indexBytes: '8192' },
      { name: 'sync_ingested', dataBytes: null, indexBytes: null },
    ]);
    expect(queries).toHaveLength(5);
    const sizeQuery = queries[3]!;
    expect(sizeQuery).not.toContain('pg_catalog.pg_database_size');
    expect(queries[4]).toContain('pg_catalog.pg_database_size');
    expect(sizeQuery).toContain('pg_catalog.pg_table_size');
    expect(sizeQuery).toContain('pg_catalog.pg_indexes_size');
    expect(sizeQuery).toContain('c.relnamespace');
    expect(sizeQuery).toContain('pg_stat_user_indexes');
    expect(sizeQuery).toContain('pg_relation_size');
    expect(sizeQuery).toContain('metrics_samples_name_app_time');
    expect(sizeQuery).toContain('metrics_samples_series_time');
    expect(sizeQuery).toContain('indisready');
    expect(sizeQuery).toContain('indisvalid');
    expect(sizeQuery).toContain('indislive');
    expect(result.metricIndexes).toEqual(metricIndexes);
    for (const name of ['metrics_samples', 'logs', 'sync_ingested']) expect(sizeQuery).toContain(`'${name}'`);
    expect(sizeQuery).not.toMatch(/\b(?:FROM|JOIN)\s+(?:public\.)?(?:metrics_samples|logs|sync_ingested)\b|\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
    expect(JSON.parse(JSON.stringify(result))).toMatchObject({
      table, waits: [wait], databaseBytes,
      relations: [
        { name: 'metrics_samples', dataBytes: '9007199254740992', indexBytes: '1', totalBytes: '9007199254740993' },
        { name: 'logs', dataBytes: '0', indexBytes: '8192', totalBytes: '8192' },
        { name: 'sync_ingested', dataBytes: null, indexBytes: null, totalBytes: null },
      ],
    });
  });

  it('retains relation sizes even if calculating the size of the whole database times out', async () => {
    const { result, queries } = await observe([
      { name: 'metrics_samples', dataBytes: '16384', indexBytes: '8192' },
    ], Error('private database error'));
    expect(queries).toHaveLength(5);
    expect(result).toMatchObject({
      table, waits: [wait], vacuum: [], databaseBytes: null,
      relations: [{ name: 'metrics_samples', totalBytes: '24576' }],
    });
    expect(JSON.stringify(result)).not.toContain('private database error');
    expect(result.metricIndexes).toBeNull();
  });

  it('keeps existing wait and activity evidence when a file size read times out', async () => {
    const { result, queries } = await observe(Error('private database error'));
    expect(queries).toHaveLength(4);
    expect(result).toMatchObject({ table, waits: [wait], vacuum: [], databaseBytes: null, relations: null });
    expect(JSON.stringify(result)).not.toContain('private database error');
  });
});
