import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBackendStatusStore as store } from '../../webapp/src/stores/backend-status.store.js';

const { startPolling, probe } = store.getState();
const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
const fetchHealth = vi.fn(async (_url: string, _options: RequestInit) => Response.json({ status: 'online' }));
const releases: Array<() => void> = [];

function mount() {
  const stop = startPolling();
  releases.push(stop);
  return stop;
}

function visibility(state: 'hidden' | 'visible') {
  page.visibilityState = state;
  page.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  page.visibilityState = 'visible';
  vi.stubGlobal('document', page);
  vi.stubGlobal('fetch', fetchHealth);
  store.setState(store.getInitialState());
});

afterEach(() => {
  for (const release of releases.splice(0)) release();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  fetchHealth.mockReset();
});

describe('Console backend health', () => {
  it('shares the initial probe through a remount, overlapping banners and manual retries', async () => {
    mount()();
    const leaveAuth = mount();
    const leaveConsole = mount();
    await Promise.all([probe(), probe()]);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    expect(store.getState().status).toBe('online');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchHealth).toHaveBeenCalledTimes(2);
    leaveAuth();
    leaveAuth();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchHealth).toHaveBeenCalledTimes(3);
    leaveConsole();
    visibility('hidden');
    visibility('visible');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchHealth).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('suspends background polling and checks once on each return to the page', async () => {
    visibility('hidden');
    mount();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchHealth).not.toHaveBeenCalled();
    visibility('visible');
    visibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    visibility('hidden');
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    visibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchHealth).toHaveBeenCalledTimes(2);
  });

  it('keeps the deadline through body delivery and releases the probe after abort', async () => {
    fetchHealth.mockImplementationOnce(async (_, { signal }) => new Response(new ReadableStream({
      start(controller) {
        signal!.addEventListener('abort', () => controller.error(signal!.reason), { once: true });
      },
    })));
    const pending = Promise.all([probe(), probe()]);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(store.getState().status).toBe('unknown');
    await vi.advanceTimersByTimeAsync(1);
    expect(store.getState().status).toBe('degraded');
    await pending;
    expect(store.getState().consecutiveUnreachable).toBe(1);
    await probe();
    expect(fetchHealth).toHaveBeenCalledTimes(2);
    expect(store.getState().status).toBe('online');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the deadline on network failure and preserves explicit offline evidence', async () => {
    fetchHealth.mockRejectedValueOnce(new Error('connection lost'));
    await probe();
    expect(vi.getTimerCount()).toBe(0);
    expect(store.getState().status).toBe('degraded');
    fetchHealth.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await probe();
    expect(store.getState()).toMatchObject({ status: 'offline', consecutiveUnreachable: 0 });
  });
});
