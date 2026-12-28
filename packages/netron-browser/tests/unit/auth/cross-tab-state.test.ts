import { afterEach, expect, it, vi } from 'vitest';
import { AuthenticationClient } from '../../../src/auth/client.js';
import { MemoryTokenStorage } from '../../../src/auth/storage.js';

const syncKey = 'fixture-session-change';
let reader: AuthenticationClient;
let writer: AuthenticationClient;
afterEach(() => {
  reader?.destroy();
  writer?.destroy();
  vi.useRealTimers();
});

function deliver(type: 'authenticated' | 'unauthenticated') {
  window.dispatchEvent(new StorageEvent('storage', {
    key: syncKey, newValue: JSON.stringify({ type, timestamp: Date.now() }),
  }));
}

it('drops the local identity and inactivity deadline before reporting a signed-out tab', () => {
  vi.useFakeTimers();
  const storage = new MemoryTokenStorage();
  const inactive = vi.fn();
  writer = new AuthenticationClient({ storage, crossTabSync: { enabled: false }, inactivityConfig: { timeout: 0 } });
  reader = new AuthenticationClient({
    storage, crossTabSync: { enabled: true, syncKey }, inactivityConfig: { timeout: 50, onInactivity: inactive },
  });
  reader.setAuth({
    success: true, context: { userId: 'reader', roles: ['member'], permissions: [] },
    metadata: { accessToken: 'fixture', refreshToken: 'fixture-refresh' },
  });
  const snapshots: unknown[] = [];
  reader.on('cross-tab-sync', () => snapshots.push(reader.getState()));
  writer.clearAuth();
  deliver('unauthenticated');
  expect(snapshots).toEqual([{ authenticated: false }]);
  expect(reader.getAuthHeaders()).toEqual({});
  vi.advanceTimersByTime(60);
  expect(inactive).not.toHaveBeenCalled();
});

it('uses the current shared state when a logout notification arrives after another sign-in', () => {
  const storage = new MemoryTokenStorage();
  writer = new AuthenticationClient({ storage, crossTabSync: { enabled: false } });
  reader = new AuthenticationClient({ storage, crossTabSync: { enabled: true, syncKey } });
  reader.setToken('previous');
  writer.clearAuth();
  writer.setToken('current');
  deliver('unauthenticated');
  expect(reader.getToken()).toBe('current');
});
