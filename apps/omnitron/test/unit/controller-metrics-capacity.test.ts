import { MetricsService, type MetricSample, type MetricsDatabase } from '@omnitron-dev/titan-metrics';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { StorageRootPolicy } from '../../src/config/storage-roots.js';
import { ControllerMetricsStorage } from '../../src/monitoring/controller-metrics-storage.js';
import { MetricsBridge } from '../../src/observability/metrics-bridge.js';

const GiB = 1024 ** 3;
const initial = 1_800_000_000_000;

function cpu(app: string, value: number): MetricSample {
  return { name: 'cpu_percent', timestamp: Date.now(), labels: { app }, value };
}

function fixture(limits: { maxBufferSize?: number; maxBufferBytes?: number } = {}) {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(initial);
  const policy: StorageRootPolicy = {
    mode: 'virtual', revision: '1', digest: 'a'.repeat(64),
    roots: { vm: { path: '/vm', dev: '10', ino: '1' }, backing: { path: '/backing', dev: '20', ino: '2' } },
  };
  const space = { vm: 17 * GiB, backing: 18 * GiB, debt: 0, total: { vm: 1536 * GiB, backing: 1536 * GiB } };
  const read = vi.fn<() => StorageRootPolicy | undefined>(() => policy);
  const inserted: Record<string, unknown>[] = [];

  // Run the PostgreSQL compiler and return identities from the actual INSERT bindings.
  class Driver extends DummyDriver {
    override async acquireConnection() {
      const connection = await super.acquireConnection();
      connection.executeQuery = async <R>(query: CompiledQuery) => {
        if (query.sql.includes("current_setting('fsync')"))
          return { rows: [{ fsync: 'on', full_pages: 'on', persistence: 'p' }] as R[] };
        if (query.query.kind !== 'InsertQueryNode') return { rows: [] };
        const columns = query.query.columns?.map(c => c.column.name);
        if (!columns?.includes('id')) throw Error('Expected a metrics insert with sample IDs');
        const rows = [];
        for (let offset = 0; offset < query.parameters.length; offset += columns.length) {
          const entry = Object.fromEntries(columns.map((key, i) => [key, query.parameters[offset + i]]));
          inserted.push(entry);
          rows.push({ id: entry['id'] });
        }
        return { rows: rows as R[] };
      };
      return connection;
    }
  }
  const db = new Kysely<MetricsDatabase>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: database => new PostgresIntrospector(database), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  onTestFinished(() => db.destroy());
  const transaction = vi.spyOn(db, 'transaction');
  const storage = new ControllerMetricsStorage(db, read, () => space.debt, async (role, root) => {
    if (role === 'scratch') throw Error('Unexpected scratch root');
    return { role, device: root.dev, totalBytes: space.total[role], availableBytes: space[role], observedAt: new Date(Date.now()).toISOString() };
  });
  const service = new MetricsService({
    appName: 'control', collection: { enabled: false }, storage: { type: 'postgres', batchSize: 1000, ...limits },
  }, storage);
  const receipt = () => storage.withReceiptTransaction(db, async () => undefined);
  return { space, clock, read, storage, service, transaction, receipt, inserted };
}

afterEach(() => vi.restoreAllMocks());

describe('controller metrics storage under disk pressure', () => {
  it('bounds concurrent scrapes while publishing live gauges and archiving status transitions and restarts', async () => {
    const { service, storage, space, clock, receipt, inserted } = fixture();
    const exporter = { name: 'omnitron_app_status', app: 'worker', labels: { status: 'online' }, points: [{ timestamp: initial, value: 1 }] };
    const query = vi.spyOn(storage, 'query').mockResolvedValue([exporter]);
    const app = { name: 'worker', status: 'online', uptime: 17, restarts: 1, cpu: 10, memory: 100 };
    const bridge = new MetricsBridge(service);
    bridge.attachOrchestrator({ list: () => [app] } as unknown as Parameters<MetricsBridge['attachOrchestrator']>[0]);
    bridge.refreshAppGauges();
    bridge.refreshAppGauges();
    clock.mockReturnValue(initial + 5_000);
    Object.assign(app, { status: 'errored', uptime: 2, restarts: 2, cpu: 42 });
    bridge.refreshAppGauges();
    await service.flush();
    expect(inserted.slice(0, 10).filter(row => row['name'] === 'omnitron_app_status')).toHaveLength(6);
    expect(inserted.slice(10).map(row => [row['name'], row['value']])).toEqual([
      ['omnitron_app_status', 0], ['omnitron_app_status', 1], ['omnitron_app_restarts', 2], ['omnitron_app_uptime_seconds', 2],
    ]);
    expect(service.getRegistry().toPrometheusText()).toContain('omnitron_app_cpu_percent{app="worker"} 42');
    expect(service.getStorageStatus()).toMatchObject({ writtenSamples: 14, sampledOut: 16, droppedSamples: 0 });
    expect((await service.getSnapshot()).apps).toEqual({});
    query.mockResolvedValue([exporter, { ...exporter, name: 'cpu_percent', labels: {}, points: [{ timestamp: initial, value: 12 }] }]);
    expect((await service.getSnapshot()).apps).toMatchObject({ worker: { cpu: 12 } });
    expect(await service.querySeries({ apps: ['worker'] })).toHaveLength(2);

    await service.evictApp('worker');
    space.vm = space.backing = 100 * GiB;
    await receipt();
    for (const delta of [0, 0, 1_000, 4_999, 5_000]) {
      clock.mockReturnValue(initial + 5_000 + delta);
      bridge.refreshAppGauges();
    }
    await service.flush();
    expect(inserted).toHaveLength(34);
  });

  it.each(['vm', 'backing'] as const)('holds writes and receipts before a transaction when committed debt consumes the %s reserve', async role => {
    const { space, service, transaction, receipt, inserted } = fixture();
    space[role] = 9 * GiB;
    space.debt = GiB;
    service.record({ ...cpu('worker', 7), id: 'queued' });
    await expect(service.flush()).rejects.toThrow(/reserve/i);
    await expect(receipt()).rejects.toThrow(/reserve/i);
    expect(transaction).not.toHaveBeenCalled();
    expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 1, writtenSamples: 0, droppedSamples: 0, failedWrites: 1 });

    space.debt = 0;
    await service.flush();
    await service.flush();
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(inserted).toEqual([expect.objectContaining({ id: 'queued', app: 'worker', value: 7 })]);
    expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 0, writtenSamples: 1, droppedSamples: 0, lastError: null });
  });

  it('checks each volume against its own write watermark before opening a transaction', async () => {
    const { space, storage, transaction, receipt } = fixture();
    // The smaller absolute margin on the VM is safe. The backing margin is below 1/16 of its own reserve.
    space.total = { vm: 64 * GiB, backing: 1024 * GiB };
    space.vm = 1.125 * GiB;
    space.backing = 8.25 * GiB;
    await expect(storage.write([cpu('worker', 1)])).rejects.toThrow(/reserve/i);
    await expect(receipt()).rejects.toThrow(/reserve/i);
    expect(transaction).not.toHaveBeenCalled();
    space.backing = 9 * GiB;
    await receipt();
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it.each([{ maxBufferSize: 1 }, { maxBufferBytes: 210 }, { maxBufferSize: 1, maxBufferBytes: 210 }])(
    'keeps live readings when the queue is full without consuming the next archive slot (%j)', async limits => {
      const { space, service, storage, clock, inserted } = fixture(limits);
      vi.spyOn(storage, 'query').mockResolvedValue([]);
      space.vm = GiB;
      service.record(cpu('worker', 1));
      await expect(service.flush()).rejects.toThrow(/reserve/i);
      clock.mockReturnValue(initial + 35_000);
      service.record(cpu('worker', 2));
      expect((await service.getSnapshot()).apps).toMatchObject({ worker: { cpu: 2 } });
      expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 1, sampledOut: 1, droppedSamples: 0 });

      clock.mockReturnValue(initial + 60_000);
      service.record(cpu('worker', 3));
      expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 1, sampledOut: 1, droppedSamples: 1 });
      space.vm = 17 * GiB;
      await service.flush();
      expect(inserted.map(row => row['value'])).toEqual([1]);

      clock.mockReturnValue(initial + 61_000);
      service.record(cpu('worker', 4));
      await service.flush();
      expect(inserted.map(row => row['value'])).toEqual([1, 4]);
      expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 0, writtenSamples: 2, sampledOut: 1, droppedSamples: 1 });
      expect((await service.getSnapshot()).apps).toMatchObject({ worker: { cpu: 4 } });
      await service.evictApp('worker');
      expect((await service.getSnapshot()).apps).toEqual({});
    });

  it('pins live observations at snapshot start even when a newer reading arrives during the SQL query', async () => {
    const { service, storage, clock } = fixture();
    const query = Promise.withResolvers<never[]>();
    const read = vi.spyOn(storage, 'query').mockResolvedValue([]).mockReturnValueOnce(query.promise);
    service.record(cpu('worker', 0));
    clock.mockReturnValue(initial + 35_000);
    service.record(cpu('worker', 35));
    clock.mockReturnValue(initial + 36_000);
    const snapshot = service.getSnapshot();
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ to: initial + 36_000 }));
    clock.mockReturnValue(initial + 40_000);
    service.record(cpu('worker', 40));
    query.resolve([]);
    expect(await snapshot).toMatchObject({ timestamp: initial + 36_000, apps: { worker: { cpu: 35 } } });
    expect((await service.getSnapshot()).apps).toMatchObject({ worker: { cpu: 40 } });
  });

  it('does not retain a prior capacity grant when the configured roots disappear', async () => {
    const { storage, read, transaction, receipt } = fixture();
    await receipt();
    read.mockReturnValue(undefined);
    await expect(receipt()).rejects.toThrow(/root/i);
    await expect(storage.write([cpu('worker', 1)])).rejects.toThrow(/root/i);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('archives each local CPU series once per minute while retaining fresh values for the live snapshot', async () => {
    const { service, receipt, storage, inserted, clock } = fixture();
    await receipt();
    vi.spyOn(storage, 'query').mockResolvedValue([]);
    for (let second = 0; second <= 60; second += 5) {
      clock.mockReturnValue(initial + second * 1000);
      service.record(cpu('worker', second));
      service.recordBatch([{ ...cpu('control', second + 1), labels: { app: 'control', source: 'daemon' } }]);
      if (second === 45) {
        const { apps } = await service.getSnapshot();
        expect(apps).toMatchObject({ worker: { cpu: 45 }, control: { cpu: 46 } });
      }
    }
    await service.flush();
    expect(inserted.map(row => [row['app'], row['value'], row['timestamp']])).toEqual([
      ['worker', 0, initial], ['control', 1, initial], ['worker', 60, initial + 60_000], ['control', 61, initial + 60_000],
    ]);
    expect(service.getStorageStatus()).toMatchObject({ writtenSamples: 4, sampledOut: 22, droppedSamples: 0, pendingSamples: 0 });
    clock.mockReturnValue(initial + 91_000);
    expect((await service.getSnapshot()).apps).toEqual({});
  });

  it('preserves caller identities, typed and durable writes, RPC traffic, status changes and restarts', async () => {
    const { service, receipt, inserted, clock } = fixture();
    await receipt();
    for (const i of [0, 1]) {
      clock.mockReturnValue(initial + i * 5000);
      const sample = cpu('worker', i);
      service.recordBatch([
        { ...sample, id: 'caller-' + i }, { ...sample, name: 'rpc_requests_total' },
        { ...sample, name: 'app_status' }, { ...sample, name: 'app_restarts' },
      ]);
      service.recordTyped('gauge', sample.name, sample.labels, 10 + i);
      await expect(service.recordDurable([{ ...sample, value: 20 + i }])).resolves.toMatchObject({ durability: 'persistent', samples: 1 });
    }
    await service.flush();
    expect(inserted.filter(row => row['name'] === 'cpu_percent').map(row => row['value']).sort((a, b) => Number(a) - Number(b)))
      .toEqual([0, 1, 10, 11, 20, 21]);
    expect(inserted.map(row => row['id'])).toEqual(expect.arrayContaining(['caller-0', 'caller-1']));
    for (const name of ['rpc_requests_total', 'app_status', 'app_restarts'])
      expect(inserted.filter(row => row['name'] === name).map(row => row['value'])).toEqual([0, 1]);
    expect(service.getStorageStatus()).toMatchObject({ writtenSamples: 12, droppedSamples: 0 });
  });

  it('starts conservatively and resumes full archive cadence once both volumes have ample headroom', async () => {
    const { space, service, receipt, inserted, clock } = fixture();
    space.vm = space.backing = 100 * GiB;
    service.record(cpu('worker', 0));
    clock.mockReturnValue(initial + 5000);
    service.record(cpu('worker', 1));
    expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 1, sampledOut: 1 });
    await receipt();
    for (const i of [2, 3]) {
      clock.mockReturnValue(initial + i * 5000);
      service.record(cpu('worker', i));
    }
    await service.flush();
    expect(inserted.map(row => row['value'])).toEqual([0, 2, 3]);
  });
});
