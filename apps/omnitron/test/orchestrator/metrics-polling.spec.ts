import { afterEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';

afterEach(() => { vi.useRealTimers(); });

it('takes one OS snapshot across applications and retains a missing process’s own reading', async () => {
  vi.useFakeTimers();
  const owner = new OrchestratorService(createNullLogger(), {} as never, {} as never);
  const apps = [41, 42, 43].map(pid => {
    const app = new AppHandle({ name: `fixture-${pid}`, bootstrap: 'unused.mjs' }, pid === 43 ? 'classic' : 'bootstrap');
    app.status = 'online';
    app.pid = pid;
    if (pid === 43) app.childProcess = { pid } as never;
    app.lastMetrics = { cpu: 1, memory: 17, requests: 8, errors: 2 };
    return app;
  });
  const read = vi.fn(async (_pids: number[]) => new Map([
    [41, { cpu: 3, memory: 61 }], [43, { cpu: 4, memory: 62 }],
  ]));
  const internals = owner as unknown as { handles: Map<string, AppHandle>; sampleProcessMetricsBatch: typeof read };
  for (const app of apps) internals.handles.set(app.name, app);
  internals.sampleProcessMetricsBatch = read;
  owner.setConfig({ ...DEFAULT_ECOSYSTEM, apps: apps.map(app => app.entry) });
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledExactlyOnceWith([41, 42, 43]);
    expect(apps.map(app => app.lastMetrics)).toEqual([
      { cpu: 3, memory: 61 },
      { cpu: 1, memory: 17, requests: 8, errors: 2 },
      { cpu: 4, memory: 62, requests: 8, errors: 2 },
    ]);
  } finally {
    internals.handles.clear();
    await owner.stopAll();
  }
});

it.each(['resolve', 'reject', 'retire'])('does not overlap slow metrics polls (%s)', async (outcome) => {
  vi.useFakeTimers();
  const owner = new OrchestratorService(createNullLogger(), {} as never, {} as never);
  const handle = new AppHandle({ name: 'fixture', bootstrap: 'unused.mjs' }, 'bootstrap');
  handle.status = 'online';
  handle.pid = 41;
  const sample = new Map([[41, { cpu: 2, memory: 64 }]]);
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  const read = vi.fn(async () => sample).mockImplementationOnce(async () => {
    await blocked;
    if (outcome === 'reject') throw new Error('one failed read');
    return sample;
  });
  const internals = owner as unknown as { handles: Map<string, AppHandle>; sampleProcessMetricsBatch: typeof read };
  internals.handles.set(handle.name, handle);
  internals.sampleProcessMetricsBatch = read;
  owner.setConfig({ ...DEFAULT_ECOSYSTEM, apps: [handle.entry] });

  try {
    await vi.advanceTimersByTimeAsync(15_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith([41]);
    if (outcome === 'retire') handle.invalidateRelease();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(handle.lastMetrics).toEqual(outcome === 'resolve' ? sample.get(41) : null);
    expect(handle.childMetrics.size).toBe(outcome === 'resolve' ? 1 : 0);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(handle.lastMetrics).toEqual(sample.get(41));
  } finally {
    finish();
    internals.handles.clear();
    await owner.stopAll();
  }
});
