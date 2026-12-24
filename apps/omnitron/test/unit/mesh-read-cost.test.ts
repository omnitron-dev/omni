import 'reflect-metadata';
import Database from 'better-sqlite3';
import { Kysely, SqliteDialect, sql } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import type { OmnitronDatabase } from '../../src/database/schema.js';
import { NodeManagerRpcService } from '../../src/services/node-manager.rpc-service.js';
import { SyncService } from '../../src/services/sync.service.js';

function mesh(observations: Array<object | null>, service?: SyncService) {
  const nodes = observations.map((_, i) => ({ id: 'node-' + i, host: 'fixture', daemonPort: 9000 + i, isLocal: true }));
  const connections = observations.map((syncStatus, i) => ({ host: 'fixture', port: 9000 + i, syncStatus }));
  const rpc = new NodeManagerRpcService({
    listNodes: () => nodes, getNode: (id: string) => nodes.find(n => n.id === id), setSlaveConnector() {},
  } as never);
  rpc.setSlaveConnector({ getConnections: () => [
    ...connections, { host: 'fixture', port: 8000, syncStatus: { evidence: { epoch: 'unknown' } } },
  ] } as never);
  const summaries = vi.fn(async () => [{ nodeId: 'node-0', epoch: 'previous' }, { nodeId: 'node-0', epoch: 'current' }]);
  const history = vi.fn(async () => [{ nodeId: 'node-1' }, { nodeId: 'node-2' }]);
  rpc.setSyncService(service ?? {
    getStatus: async () => observations[0], getReconciliationSummaries: summaries, getHistoryCoverage: history,
  } as never);
  return { rpc, summaries, history };
}

describe('replication reads for mesh observations', () => {
  it('makes no reads for missing observations or unregistered connections', async () => {
    const { rpc, summaries, history } = mesh([null]);
    expect(await rpc.getMeshStatus()).toMatchObject([{ syncStatus: null }]);
    expect(summaries).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
  });

  it('only reads prior sources for a node without an epoch', async () => {
    const { rpc, summaries, history } = mesh([{}]);
    await rpc.getNodeSyncStatus({ nodeId: 'node-0' });
    expect(summaries).not.toHaveBeenCalled();
    expect(history).toHaveBeenCalledExactlyOnceWith(['node-0']);
  });

  it('batches both views by node, matches the epoch and leaves the connector snapshot untouched', async () => {
    const source = { evidence: { epoch: 'current' } };
    const { rpc, summaries, history } = mesh([source, {}, null]);
    const result = await rpc.getMeshStatus();
    expect(summaries).toHaveBeenCalledExactlyOnceWith(['node-0']);
    expect(history).toHaveBeenCalledExactlyOnceWith(['node-0', 'node-1']);
    expect(result[0]?.syncStatus).toMatchObject({ history: [], evidence: {
      reconciliation: { scope: 'master', epoch: 'current' },
    } });
    expect(result[1]?.syncStatus?.history).toEqual([{ nodeId: 'node-1' }]);
    expect(result[2]?.syncStatus).toBeNull();
    expect(source).toEqual({ evidence: { epoch: 'current' } });
  });

  it('keeps independent history available on a totals failure and retries at the next poll', async () => {
    const { rpc, summaries } = mesh([{ evidence: { epoch: 'current' } }, { evidence: { epoch: 'later' } }, {}]);
    summaries.mockRejectedValueOnce(new Error('totals offline'));
    const result = await rpc.getMeshStatus();
    expect(result[1]?.syncStatus).toMatchObject({ reconciliationError: 'totals offline', history: [{ nodeId: 'node-1' }] });
    expect(result[2]?.syncStatus?.reconciliationError).toBeUndefined();
    expect((await rpc.getMeshStatus())[1]?.syncStatus?.reconciliationError).toBeUndefined();
    expect(summaries).toHaveBeenCalledTimes(2);
  });

  it('retains the source warning and matching master evidence if the history read fails', async () => {
    const { rpc, history } = mesh([{ evidence: { epoch: 'current' }, reconciliationError: 'source unavailable' }]);
    history.mockRejectedValueOnce(new Error('history offline'));
    const { sync } = await rpc.getNodeSyncStatus({ nodeId: 'node-0' });
    expect(sync?.reconciliationError).toContain('source unavailable');
    expect(sync?.reconciliationError).toContain('history offline');
    expect(sync?.evidence?.reconciliation?.scope).toBe('master');
  });

  it('filters both SQL queries before parsing unrelated manifests, and preserves unscoped diagnostics', async () => {
    const db = new Kysely<OmnitronDatabase>({ dialect: new SqliteDialect({ database: new Database(':memory:') }) });
    try {
      await sql`CREATE TABLE sync_history_sources (id TEXT, "nodeId" TEXT, manifest TEXT)`.execute(db);
      await sql`CREATE TABLE sync_reconciliation_totals ("nodeId" TEXT, epoch TEXT)`.execute(db);
      await sql`INSERT INTO sync_reconciliation_totals VALUES ('node-0','current'), ('other','previous')`.execute(db);
      await sql`INSERT INTO sync_history_sources VALUES ('one','node-0','{"gaps":[]}'), ('two','other','invalid')`.execute(db);
      const sync = new SyncService(db, createNullLogger(), 'fixture', 'master');
      const { rpc } = mesh([{ evidence: { epoch: 'current' } }], sync);
      const result = (await rpc.getMeshStatus())[0]?.syncStatus;
      expect(result?.reconciliationError).toBeUndefined();
      expect(result?.history).toMatchObject([{ sourceId: 'one' }]);
      expect(result?.evidence?.reconciliation?.scope).toBe('master');
      expect(await sync.getReconciliationSummaries(['node-0'])).toEqual([{ nodeId: 'node-0', epoch: 'current' }]);
      expect(await sync.getReconciliationSummaries()).toHaveLength(2);
      await expect(sync.getHistoryCoverage()).rejects.toThrow();
      expect(await sync.getHistoryCoverage([])).toEqual([]);
      expect(await sync.getReconciliationSummaries([])).toEqual([]);
    } finally { await db.destroy(); }
  });
});
