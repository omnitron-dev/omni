// @vitest-environment happy-dom

/**
 * What the status bar says when one of its three queries fails.
 *
 * The bar polls three independent resources. A failed request must never
 * be displayed as a verified zero.
 *
 * Carrying the last known count forward can show an alert that has since
 * cleared. That direction is the safe one: a stale count sends someone to the
 * alerts page, a false zero sends them nowhere.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { type ReactElement } from 'react';
import userEvent from '@testing-library/user-event';
import { render as renderView, screen, waitFor, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useBackendStatusStore } from '../../webapp/src/stores/backend-status.store.js';

const can = vi.fn((_permission: string) => true);
let principal: string | null = 'reader-1';
vi.mock('src/auth/access', () => ({ useAccess: () => ({ can, snapshot: principal ? { userId: principal } : null }) }));
const render = (ui: ReactElement) => renderView(ui, { wrapper: ({ children }) => <MemoryRouter initialEntries={[activeProject ? '/projects/' + activeProject : '/']}>{children}</MemoryRouter> });
const status = vi.fn();
const ping = vi.fn();
const listNodes = vi.fn();
const getSummary = vi.fn();
const fetchStacks = vi.fn();
let activeProject: string | null = null;
const releaseRealtime = vi.fn();
const initializeRealtime = vi.fn(() => releaseRealtime);

vi.mock('src/netron/client', () => ({
  daemon: { status: () => status(), ping: () => ping() },
  nodes: { listNodes: () => listNodes() },
  alerts: { getSummary: () => getSummary() },
}));

vi.mock('src/stores/project.store', () => ({
  useProjectStore: (selector: (s: unknown) => unknown) =>
    selector({ activeProject, activeStack: null, projects: [], fetchStacks, stacksByProject: {} }),
  useActiveProjectStacks: () => [],
}));

/**
 * The realtime store, driven by the test.
 *
 * The bar polls every 30s when the socket is up, which is far too long to
 * wait for a second poll. It also re-fetches immediately on a realtime event,
 * and that path is the one an operator actually hits — an alert firing IS a
 * realtime event. Driving it here keeps the test at millisecond scale and
 * exercises the path that matters.
 */
let realtime: { connected: boolean; lastEvent: { channel: string; data?: { status: string } } | null } = {
  connected: true,
  lastEvent: null,
};
vi.mock('src/stores/realtime.store', () => ({
  useRealtimeStore: (selector: (s: unknown) => unknown) => selector({ ...realtime, initialize: initializeRealtime }),
}));

const { StatusBar } = await import('../../webapp/src/components/status-bar.js');

/** The nodes chip renders `Nodes` beside `online/total`. */
const nodesChip = () =>
  screen.queryAllByText((_c, el) => /^Nodes\s*\d+\/\d+$/.test(el?.textContent?.replace(/\s+/g, ' ').trim() ?? ''));

/** The alert chip's text is split across JSX nodes, so match the whole line. */
const alertChip = () =>
  screen.queryAllByText((_content, el) => /^\d+ alerts?$/.test(el?.textContent?.trim() ?? ''));

beforeEach(() => {
  useBackendStatusStore.setState(useBackendStatusStore.getInitialState());
  can.mockReturnValue(true);
  principal = 'reader-1';
  activeProject = null;
  fetchStacks.mockClear();
  initializeRealtime.mockClear();
  releaseRealtime.mockClear();
  status.mockReset();
  ping.mockReset();
  ping.mockResolvedValue({ pid: 1, uptime: 1000, version: '1.0.0' });
  listNodes.mockReset();
  getSummary.mockReset();
  status.mockResolvedValue({ apps: [], uptime: 1000, version: '1.0.0', pid: 1 });
  listNodes.mockResolvedValue([]);
  realtime = { connected: true, lastEvent: null };
});

describe('StatusBar', () => {
  it('does not request inventory for an unverified reader or missing destination', () => {
    principal = null;
    const { unmount } = render(<StatusBar />);
    unmount();
    principal = 'reader-1';
    renderView(<MemoryRouter initialEntries={['/projects/example/apps/missing']}>
      <StatusBar />
    </MemoryRouter>);
    expect(status).not.toHaveBeenCalled();
    expect(ping).not.toHaveBeenCalled();
    expect(fetchStacks).not.toHaveBeenCalled();
    expect(getSummary).not.toHaveBeenCalled();
    expect(listNodes).not.toHaveBeenCalled();
  });

  it('uses the shared online observation when inventory is unavailable', async () => {
    useBackendStatusStore.setState({ status: 'online', lastChecked: Date.now() });
    status.mockRejectedValue(new Error('No inventory'));
    getSummary.mockResolvedValue({ firing: 0 });
    render(<StatusBar />);
    await screen.findByLabelText(/Infrastructure status: online, applications unknown, nodes 0\/0/);
    expect(ping).not.toHaveBeenCalled();
  });

  it('does not infer offline from a timeout and follows independent health observations', async () => {
    status.mockRejectedValue(new Error('Inventory timeout'));
    ping.mockRejectedValue(new Error('Ping timeout'));
    getSummary.mockResolvedValue({ firing: 0 });
    render(<StatusBar />);
    await screen.findByRole('group', { name: /Infrastructure status: unknown, applications unknown/ });
    expect(screen.getByText('Unknown')).toBeVisible();
    act(() => useBackendStatusStore.setState({ status: 'offline', lastChecked: Date.now() }));
    expect(screen.getByLabelText(/Infrastructure status: offline/)).toHaveTextContent('Offline');
    act(() => useBackendStatusStore.setState({ status: 'degraded', lastChecked: Date.now() }));
    expect(screen.getByLabelText(/Infrastructure status: unknown/)).toHaveTextContent('Unknown');
    act(() => useBackendStatusStore.setState({ status: 'online', lastChecked: Date.now() }));
    expect(screen.getByLabelText(/Infrastructure status: online, applications unknown/)).toHaveTextContent('Online');
  });

  it('does not start a fallback ping after the reader leaves during the inventory request', async () => {
    let fail!: () => void;
    status.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('timeout')); }));
    getSummary.mockResolvedValue({ firing: 0 });
    const { unmount } = render(<StatusBar />);
    expect(status).toHaveBeenCalledOnce();
    unmount();
    await act(async () => { fail(); });
    expect(ping).not.toHaveBeenCalled();
  });

  it('does not revive an old offline observation after a successful RPC and a later timeout', async () => {
    useBackendStatusStore.setState({ status: 'offline', lastChecked: Date.now() - 500 });
    getSummary.mockResolvedValue({ firing: 0 });
    const { rerender } = render(<StatusBar />);
    await screen.findByRole('group', { name: /Infrastructure status: online/ });
    status.mockRejectedValueOnce(new Error('timeout'));
    ping.mockRejectedValueOnce(new Error('timeout'));
    realtime = { connected: true, lastEvent: { channel: 'app.started' } };
    rerender(<StatusBar />);
    await screen.findByRole('group', { name: /Infrastructure status: unknown/ });
  });

  it('ignores existing events on mount and account changes, then observes new events', async () => {
    realtime = { connected: true, lastEvent: { channel: 'alert.fired' } };
    getSummary.mockResolvedValue({ firing: 0 });
    const { rerender } = render(<StatusBar />);
    await screen.findByLabelText(/Infrastructure status: online/);
    expect(status).toHaveBeenCalledOnce();
    principal = 'reader-2';
    rerender(<StatusBar />);
    await screen.findByLabelText(/Infrastructure status: online/);
    expect(status).toHaveBeenCalledTimes(2);
    realtime = { connected: true, lastEvent: { channel: 'alert.fired' } };
    getSummary.mockResolvedValue({ firing: 1 });
    rerender(<StatusBar />);
    await screen.findByLabelText(/View 1 firing alert/);
    expect(getSummary).toHaveBeenCalledTimes(3);
    expect(status).toHaveBeenCalledTimes(2);
    expect(listNodes).toHaveBeenCalledTimes(2);
  });

  it('does not refetch inventory, nodes or alerts during deployment progress', async () => {
    getSummary.mockResolvedValue({ firing: 0 });
    const { rerender } = render(<StatusBar />);
    await screen.findByLabelText(/Infrastructure status: online/);
    for (let index = 0; index < 10; index++) {
      realtime = { connected: true, lastEvent: { channel: 'stack.deploy_progress' } };
      rerender(<StatusBar />);
    }
    expect(status).toHaveBeenCalledOnce();
    expect(getSummary).toHaveBeenCalledOnce();
    expect(listNodes).toHaveBeenCalledOnce();
    realtime = { connected: true, lastEvent: { channel: 'stack.deploy_progress', data: { status: 'success' } } };
    rerender(<StatusBar />);
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    expect(getSummary).toHaveBeenCalledOnce();
    expect(listNodes).toHaveBeenCalledOnce();
  });

  it('ignores hidden deployment progress and refreshes once when the tab returns', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      getSummary.mockResolvedValue({ firing: 0 });
      const { rerender } = render(<StatusBar />);
      await screen.findByLabelText(/Infrastructure status: online/);
      visibility.mockReturnValue('hidden');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      realtime = { connected: true, lastEvent: { channel: 'stack.deploy_progress' } };
      rerender(<StatusBar />);
      expect(status).toHaveBeenCalledOnce();
      visibility.mockReturnValue('visible');
      getSummary.mockResolvedValue({ firing: 2 });
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await screen.findByLabelText(/View 2 firing alerts/);
      expect(status).toHaveBeenCalledTimes(2);
    } finally { visibility.mockRestore(); }
  });

  it('does not dispatch a queued refresh or a fallback ping once hidden', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      let fail!: () => void;
      status.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('timeout')); }));
      getSummary.mockResolvedValue({ firing: 0 });
      const { rerender } = render(<StatusBar />);
      realtime = { connected: true, lastEvent: { channel: 'app.started' } };
      rerender(<StatusBar />);
      visibility.mockReturnValue('hidden');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        fail();
      });
      expect(status).toHaveBeenCalledOnce();
      expect(ping).not.toHaveBeenCalled();
      visibility.mockReturnValue('visible');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await screen.findByRole('group', { name: /Infrastructure status: online/ });
      expect(status).toHaveBeenCalledTimes(2);
    } finally { visibility.mockRestore(); }
  });

  it('distinguishes unanswered node and alert reads from verified empty responses', async () => {
    listNodes.mockRejectedValueOnce(new Error('Node registry offline')).mockResolvedValue([]);
    getSummary.mockRejectedValueOnce(new Error('Alert count offline')).mockResolvedValue({ firing: 0 });
    const { rerender } = render(<StatusBar />);
    await screen.findByLabelText(/nodes unknown, Alerts unknown/);
    realtime = { connected: true, lastEvent: { channel: 'alert.resolved' } };
    rerender(<StatusBar />);
    await screen.findByLabelText(/nodes unknown, 0 alerts/);
    expect(listNodes).toHaveBeenCalledOnce();
    realtime = { connected: true, lastEvent: { channel: 'node.went_online' } };
    rerender(<StatusBar />);
    await screen.findByLabelText(/nodes 0\/0, 0 alerts/);
    expect(getSummary).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenCalledOnce();
  });

  it('opens the firing list with the keyboard from the system workspace', async () => {
    function Location() { const { pathname, hash } = useLocation(); return <output>{pathname}{hash}</output>; }
    getSummary.mockResolvedValue({ firing: 1, resolved: 8 });
    render(<><StatusBar /><Location /></>);
    const link = await screen.findByRole('link', { name: 'View 1 firing alert across all workspaces' });
    expect(link).toHaveAttribute('href', '/alerts#firing');
    const user = userEvent.setup();
    await user.tab();
    expect(link).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('/alerts#firing')).toBeInTheDocument();
  });

  it('omits the global count and its query when alerts are unavailable to the caller', async () => {
    can.mockReturnValue(false);
    activeProject = 'project';
    getSummary.mockResolvedValue({ firing: 2 });
    render(<StatusBar />);
    await screen.findByLabelText(/Infrastructure status/);
    expect(getSummary).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    expect(listNodes).not.toHaveBeenCalled();
    expect(fetchStacks).not.toHaveBeenCalled();
    expect(ping).toHaveBeenCalledOnce();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByLabelText(/Infrastructure status/)).toHaveAttribute('aria-label', 'Infrastructure status: online');
  });

  it('drops old readings synchronously on revocation and rejects the previous identity’s late result', async () => {
    status.mockResolvedValueOnce({ apps: [{ status: 'online' }] });
    getSummary.mockResolvedValueOnce({ firing: 3 });
    const { rerender } = render(<StatusBar />);
    await screen.findByRole('link', { name: /View 3 firing/ });
    let finish!: (result: { firing: number }) => void;
    getSummary.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    realtime = { connected: true, lastEvent: { channel: 'alert.fired' } };
    rerender(<StatusBar />);
    await waitFor(() => expect(getSummary).toHaveBeenCalledTimes(2));
    can.mockReturnValue(false);
    rerender(<StatusBar />);
    expect(screen.queryByRole('link')).toBeNull();
    await screen.findByLabelText('Infrastructure status: online');
    principal = 'reader-2';
    can.mockReturnValue(true);
    getSummary.mockRejectedValue(new Error('Timeout'));
    status.mockRejectedValue(new Error('Timeout'));
    rerender(<StatusBar />);
    await screen.findByLabelText(/applications unknown/);
    await act(async () => { finish({ firing: 4 }); });
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByLabelText(/applications 1\/1/)).toBeNull();
  });

  it('keeps a realtime subscription on routes that do not own one themselves', async () => {
    getSummary.mockResolvedValue({ firing: 0 });
    const { rerender, unmount } = render(<StatusBar />);
    await waitFor(() => expect(initializeRealtime).toHaveBeenCalledTimes(1));
    rerender(<StatusBar />);
    expect(initializeRealtime).toHaveBeenCalledTimes(1);
    unmount();
    expect(releaseRealtime).toHaveBeenCalledTimes(1);
  });
  it('does not retain a previous account’s readings when both accounts have identical grants', async () => {
    getSummary.mockResolvedValueOnce({ firing: 2 }).mockRejectedValue(new Error('Timeout'));
    listNodes.mockResolvedValueOnce([{ status: { omnitronConnected: true } }]).mockRejectedValue(new Error('Timeout'));
    const { rerender } = render(<StatusBar />);
    await screen.findByRole('link', { name: /View 2 firing/ });
    principal = 'another-reader';
    rerender(<StatusBar />);
    expect(screen.queryByRole('link')).toBeNull();
    await waitFor(() => expect(listNodes).toHaveBeenCalledTimes(2));
    expect(nodesChip()).toEqual([]);
  });
  it('keeps a reachable backend online when owner inventory is unavailable without inventing zero apps', async () => {
    status.mockRejectedValue(new Error('Execution owner inventory is stale'));
    getSummary.mockResolvedValue({ firing: 0 });
    render(<StatusBar />);
    await waitFor(() => expect(screen.getByLabelText(/Infrastructure status: online, applications unknown/)).toBeTruthy());
    expect(ping).toHaveBeenCalled();
    expect(screen.getByText('unknown')).toBeTruthy();
  });

  it('retains the actual application count and marks it stale after owner observation fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      status.mockResolvedValueOnce({ apps: [{ status: 'online' }], uptime: 1000, version: '1.0.0', pid: 1 });
      status.mockRejectedValue(new Error('Execution owner inventory is stale'));
      getSummary.mockResolvedValue({ firing: 0 });
      render(<StatusBar />);
      await vi.waitFor(() => expect(screen.getByLabelText(/applications 1\/1,/)).toBeTruthy());
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      await vi.waitFor(() => expect(screen.getByLabelText(/Infrastructure status: online, applications 1\/1 stale/)).toBeTruthy());
    } finally { vi.useRealTimers(); }
  });

  it('keeps the alert count when the alerts query fails', async () => {
    getSummary.mockResolvedValueOnce({ firing: 3 });
    getSummary.mockRejectedValue(new Error('daemon unreachable'));

    const { rerender } = render(<StatusBar />);
    await waitFor(() => expect(alertChip().length).toBeGreaterThan(0));

    // A realtime event drives the second poll; its alerts call rejects.
    // Before this the chip vanished, which on a status bar reads as
    // "nothing is firing".
    realtime = { connected: true, lastEvent: { channel: 'alert.fired' } };
    rerender(<StatusBar />);

    await waitFor(() => expect(getSummary).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('link', { name: /View 3 firing alerts.*last available count/ })).toHaveTextContent('3 alerts stale');
  });

  it('keeps the alert count when the POLL\'s alerts call fails', async () => {
    // The realtime path and the poll path each build the count, and a test
    // that drives one says nothing about the other: restoring the defect in
    // the poll left both tests above green. This drives the poll, with the
    // clock advanced rather than waited out.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      getSummary.mockResolvedValueOnce({ firing: 4 });
      getSummary.mockRejectedValue(new Error('daemon unreachable'));

      render(<StatusBar />);
      await vi.waitFor(() => expect(alertChip().length).toBeGreaterThan(0));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });

      await vi.waitFor(() => expect(getSummary).toHaveBeenCalledTimes(2));
      expect(screen.getByRole('link', { name: /View 4 firing alerts.*last available count/ })).toHaveTextContent('4 alerts stale');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the node counts when the nodes call fails', async () => {
    // The same shape one chip over. Left untested, restoring the defect here
    // passed every assertion above — the nodes branch and the alerts branch
    // are separate code, and a test aimed at one is silent about the other.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      listNodes.mockResolvedValueOnce([
        { status: { omnitronConnected: true } },
        { status: { omnitronConnected: false } },
      ]);
      listNodes.mockRejectedValue(new Error('daemon unreachable'));
      getSummary.mockResolvedValue({ firing: 0 });

      render(<StatusBar />);
      await vi.waitFor(() => expect(nodesChip().length).toBeGreaterThan(0));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });

      await vi.waitFor(() => expect(listNodes).toHaveBeenCalledTimes(2));
      expect(screen.getByText('1/2 stale')).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a cleared alert as cleared', async () => {
    // The carry-forward must not outlive a successful answer, or a resolved
    // alert would stay on screen for as long as the page is open.
    getSummary.mockResolvedValueOnce({ firing: 2 });
    getSummary.mockResolvedValue({ firing: 0 });

    const { rerender } = render(<StatusBar />);
    await waitFor(() => expect(alertChip().length).toBeGreaterThan(0));

    realtime = { connected: true, lastEvent: { channel: 'alert.resolved' } };
    rerender(<StatusBar />);

    await waitFor(() => expect(alertChip()).toEqual([]));
  });
});

it('denied poll results erase just the corresponding status counts', async () => {
  const refusal = { details: { error: { code: '403' } } };
  status.mockResolvedValueOnce({ apps: [{ status: 'online' }], uptime: 10 }).mockRejectedValueOnce(refusal);
  listNodes.mockResolvedValueOnce([{ status: { omnitronConnected: true } }]).mockRejectedValueOnce(Error('Temporary'));
  getSummary.mockResolvedValueOnce({ firing: 3 }).mockRejectedValueOnce(refusal);
  const { rerender } = render(<StatusBar />);
  await screen.findByLabelText(/applications 1\/1, nodes 1\/1, 3 alerts/);
  realtime = { connected: true, lastEvent: { channel: 'daemon.started' } };
  rerender(<StatusBar />);
  await screen.findByLabelText(/applications unknown, nodes 1\/1 stale, Alerts unknown/);
  listNodes.mockRejectedValueOnce({ status: 401 });
  getSummary.mockResolvedValueOnce({ firing: 4 });
  realtime = { connected: true, lastEvent: { channel: 'daemon.started' } };
  rerender(<StatusBar />);
  await screen.findByLabelText(/nodes unknown, 4 alerts/);
});
