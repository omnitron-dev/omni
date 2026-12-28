import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { StrictMode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createUpdateMonitor,
  type UpdateMonitorOptions,
  type UpdateObservation,
} from '../../update-monitor/index.js';
import { useUpdateMonitor } from './use-update-monitor.js';

type Read = UpdateMonitorOptions<string>['read'];
const current = { kind: 'current', data: 'v1' } as const;
const available = { kind: 'available', data: 'v2' } as const;

// A reader that ignores cancellation, including one whose response is already in flight.
function pendingRead() {
  let resolve!: (value: UpdateObservation<string>) => void;
  const promise = new Promise<UpdateObservation<string>>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('update monitor', () => {
  const stops: Array<() => void> = [];
  function start(read: Read) {
    const monitor = createUpdateMonitor({ read, intervalMs: 30_000, heldIntervalMs: 5_000, timeoutMs: 2_000 });
    stops.push(monitor.start());
    return monitor;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('shares one read across StrictMode, two views, and concurrent refreshes', async () => {
    const read = vi.fn<Read>().mockResolvedValue(current);
    const monitor = createUpdateMonitor({ read });
    const first = renderHook(() => useUpdateMonitor(monitor), { wrapper: StrictMode });
    const second = renderHook(() => useUpdateMonitor(monitor), { wrapper: StrictMode });
    await act(async () => {
      const request = monitor.refresh();
      expect(monitor.refresh()).toBe(request);
      await request;
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(first.result.current).toBe(second.result.current);
    expect(first.result.current.data).toBe('v1');
    expect(monitor.getServerSnapshot().data).toBeNull();
    first.unmount();
    read.mockResolvedValue(available);
    await act(async () => { await monitor.refresh(); });
    expect(second.result.current).toMatchObject(available);
    second.unmount();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('discards a late all-clear after a new refusal and keeps the new check scheduled', async () => {
    const late = pendingRead();
    const read = vi.fn<Read>().mockResolvedValueOnce({ kind: 'holding', data: 'first' })
      .mockReturnValueOnce(late.promise).mockResolvedValue(available);
    const monitor = start(read);
    await monitor.refresh();
    const recovery = monitor.refresh();
    await Promise.resolve();
    late.resolve(current);
    monitor.hold('second');
    expect(read.mock.calls[1][0].aborted).toBe(true);
    await recovery;
    expect(monitor.getSnapshot()).toMatchObject({ kind: 'holding', data: 'second' });
    await vi.advanceTimersByTimeAsync(4_999);
    monitor.hold('third');
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[2][1]).toMatchObject({ kind: 'holding', data: 'third' });
    expect(monitor.getSnapshot()).toMatchObject(available);
  });

  it('checks at an announcement deadline without assuming a transition or spinning on a past time', async () => {
    const now = Date.now();
    const read = vi.fn<Read>()
      .mockResolvedValueOnce({ kind: 'scheduled', data: 'soon', checkAt: now + 3_000 })
      .mockResolvedValueOnce({ kind: 'scheduled', data: 'late', checkAt: now - 1 })
      .mockResolvedValueOnce({ ...current, checkAt: now + 90_000 })
      .mockResolvedValue(available);
    const monitor = start(read);
    await monitor.refresh();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(monitor.getSnapshot()).toMatchObject({ kind: 'scheduled', data: 'late' });
    await vi.advanceTimersByTimeAsync(999);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(monitor.getSnapshot()).toMatchObject(current);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(monitor.getSnapshot()).toMatchObject(available);
  });

  it('waits for a visible, online tab and cancels a read while hidden', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const late = pendingRead();
    const read = vi.fn<Read>().mockReturnValueOnce(late.promise).mockResolvedValue(current);
    const monitor = start(read);
    monitor.hold('maintenance');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(read.mock.calls[0][0].aborted).toBe(true);
    late.resolve(available);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(monitor.getSnapshot().kind).toBe('holding');
    online.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(monitor.getSnapshot()).toMatchObject({ kind: 'unconfirmed', data: 'maintenance' });
    expect(read).toHaveBeenCalledTimes(1);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(monitor.getSnapshot()).toMatchObject(current);
  });

  it('bounds a hung read and retains the hold across timeouts, errors and inconclusive replies', async () => {
    const hung = pendingRead();
    const read = vi.fn<Read>().mockReturnValueOnce(hung.promise)
      .mockRejectedValueOnce(new Error('disconnected')).mockResolvedValueOnce(null).mockResolvedValue(current);
    const monitor = start(read);
    monitor.hold('deployment');
    const request = monitor.refresh();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(read.mock.calls[0][0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await request;
    expect(read.mock.calls[0][0].aborted).toBe(true);
    const unconfirmed = monitor.getSnapshot();
    expect(unconfirmed).toMatchObject({ kind: 'unconfirmed', data: 'deployment' });
    hung.resolve(available);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(monitor.getSnapshot()).toBe(unconfirmed);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(monitor.getSnapshot()).toMatchObject(current);
  });

  it('checks after preload errors without masking a hold or claiming a new build', async () => {
    const read = vi.fn<Read>().mockResolvedValue(current);
    const monitor = start(read);
    await monitor.refresh();
    window.dispatchEvent(new Event('vite:preloadError'));
    window.dispatchEvent(new Event('vite:preloadError'));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(monitor.getSnapshot()).toEqual({ kind: 'load-error', data: 'v1', loadFailed: true });
    monitor.hold('deploy');
    window.dispatchEvent(new Event('vite:preloadError'));
    expect(monitor.getSnapshot().kind).toBe('holding');
    read.mockResolvedValue(available);
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.getSnapshot()).toEqual({ ...available, loadFailed: true });
  });

  it('stops once per user and ignores late results and browser events after the last stop', async () => {
    const late = pendingRead();
    const read = vi.fn<Read>().mockReturnValue(late.promise);
    const monitor = createUpdateMonitor({ read });
    const stop = monitor.start();
    const stopLast = monitor.start();
    stops.push(stop, stopLast);
    const listener = vi.fn();
    const unsubscribe = monitor.subscribe(listener);
    await Promise.resolve();
    stop();
    stop();
    expect(read.mock.calls[0][0].aborted).toBe(false);
    stopLast();
    expect(read.mock.calls[0][0].aborted).toBe(true);
    late.resolve(available);
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('vite:preloadError'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(listener).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});

it('retains a real HTTP hold until the status endpoint confirms recovery', async () => {
  const statuses = [503, 502, 200];
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const status = statuses.shift() ?? 500;
    res.writeHead(status, { 'Cache-Control': 'no-store', Connection: 'close' });
    res.end(status === 503 ? 'holding' : status === 200 ? 'current' : 'unknown');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test port');
    const monitor = createUpdateMonitor<string>({
      read: () => new Promise((resolve, reject) => {
        get(`http://127.0.0.1:${address.port}/status`, (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => { body += chunk; });
          response.on('error', reject);
          response.on('end', () => {
            if (response.statusCode === 503 && body === 'holding') resolve({ kind: 'holding', data: 'v1' });
            else if (response.statusCode === 200 && body === 'current') resolve(current);
            else resolve(null);
          });
        }).on('error', reject);
      }),
    });
    const stop = monitor.start();
    try {
      await monitor.refresh();
      expect(monitor.getSnapshot().kind).toBe('holding');
      await monitor.refresh();
      expect(monitor.getSnapshot().kind).toBe('unconfirmed');
      await monitor.refresh();
      expect(monitor.getSnapshot()).toMatchObject(current);
      expect(requests).toEqual(['GET /status', 'GET /status', 'GET /status']);
    } finally {
      stop();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
