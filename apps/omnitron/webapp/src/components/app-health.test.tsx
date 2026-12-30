// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AppHealth } from './app-health';

const getHealth = vi.hoisted(() => vi.fn());
vi.mock('src/netron/client', () => ({ daemon: { getHealth } }));
afterEach(cleanup);

it('shows cached checks as history until a fresh measurement for this launch arrives', async () => {
  const now = Date.now();
  const appName = 'sample/staging/api';
  const app = { generation: 'one', status: 'healthy', checks: [{ name: 'database', status: 'pass' }] };
  getHealth.mockResolvedValueOnce({
    timestamp: now, apps: { [appName]: { ...app, observedAt: now - 45_000 } },
  }).mockResolvedValueOnce({
    timestamp: now, apps: { [appName]: { ...app, observedAt: now } },
  });
  render(<AppHealth appName={appName} generation="one" refreshToken={0} />);
  expect(await screen.findByText('Unverified')).toBeTruthy();
  expect(screen.getByText(/health report has expired/)).toBeTruthy();
  expect(screen.getByText('database')).toBeTruthy();
  expect(screen.queryByText('healthy')).toBeNull();
  expect(getHealth).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('healthy')).toBeTruthy();
  expect(screen.queryByText(/health report has expired/)).toBeNull();
  expect(getHealth).toHaveBeenCalledTimes(2);
});
