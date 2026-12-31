// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import '@testing-library/jest-dom/vitest';
import PruneReleasesAction from '../../webapp/src/pages/releases/prune-releases-dialog.js';
import { releaseApi } from '../../webapp/src/netron/release-wire.js';

const prune = vi.fn();
vi.mock('src/netron/client', () => ({
  releases: { prune: (...args: unknown[]) => prune(...args) },
}));

const review = 'a'.repeat(64);
const id = 'sample-202609221438-6c62b7ae-09d95ed2';
const protectedId = 'sample-202609230810-66740d9c-5a3315fc';
const building = 'sample-202609230811-66740d9c-5a3315fc';
const other = 'sample-demo-202609221438-6c62b7ae-09d95ed2';
const answer = (over: Record<string, unknown> = {}) => ({
  project: 'sample', keep: 5, review, applied: false,
  doomed: [{ id, bytes: 2_000_000, keptSource: false }],
  removed: [],
  kept: 5,
  freedBytes: 2_000_000,
  spared: [],
  protectedByDeployment: [],
  unknown: null,
  ...over,
});
const theme = createTheme();
const view = (project: string | null, onPruned = vi.fn()) => (
  <ThemeProvider theme={theme}>
    <PruneReleasesAction key={JSON.stringify([project])} project={project} onPruned={onPruned} />
  </ThemeProvider>
);
const button = (name: string) => screen.getByRole('button', { name });
const open = () => fireEvent.click(button('Prune…'));
const preview = () => fireEvent.click(button('Preview'));

beforeEach(() => { prune.mockReset(); });

describe('reviewing a release cleanup', () => {
  it('does not remove anything when the controller cannot establish deployment protection', async () => {
    prune.mockResolvedValue(answer({ unknown: 'the daemon has no audit trail' }));
    render(view('sample'));
    open();
    preview();
    expect(await screen.findByText(/the daemon has no audit trail/)).toBeInTheDocument();
    expect(button('Remove 1')).toBeDisabled();
  });

  it('submits only the reviewed selection, respecting deployments and separately protected builds', async () => {
    const protection = { protectedByDeployment: [protectedId], spared: [building] };
    prune.mockResolvedValueOnce(answer(protection))
      .mockResolvedValueOnce(answer({ ...protection, applied: true, removed: [id] }));
    const onPruned = vi.fn();
    render(view('sample', onPruned));
    open();
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Project sample · all stacks on this controller');
    preview();
    expect(await screen.findByText(new RegExp(protectedId))).toBeVisible();
    expect(screen.getByText(new RegExp(building))).toBeVisible();
    await userEvent.setup().click(button('Remove 1'));
    expect(await screen.findByText(/Removed 1 release/)).toBeVisible();
    expect(onPruned).toHaveBeenCalledTimes(1);
    expect(prune.mock.calls).toEqual([[{ project: 'sample', keep: 5 }], [{ project: 'sample', keep: 5, review }]]);
  });

  it('requires an explicit preview, invalidates on edit, and never issues a second request on blur', async () => {
    prune.mockResolvedValue(answer({ project: null }));
    render(view(null));
    open();
    const keep = screen.getByRole('spinbutton', { name: 'Keep the newest' });
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('All projects on this controller');
    for (const value of ['', '-1', '1.5', '5']) {
      fireEvent.change(keep, { target: { value } });
      fireEvent.blur(keep);
      expect(button('Preview').hasAttribute('disabled')).toBe(value !== '5');
    }
    expect(prune).not.toHaveBeenCalled();
    preview();
    await screen.findByText(id);
    fireEvent.change(keep, { target: { value: '0' } });
    fireEvent.blur(keep);
    fireEvent.change(keep, { target: { value: '5' } });
    expect(button('Remove')).toBeDisabled();
    expect(prune.mock.calls).toEqual([[{ keep: 5 }]]);
  });

  it('discards a late preview on close or workspace change', async () => {
    let finish!: (value: unknown) => void;
    prune.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const page = render(view('sample'));
    open();
    preview();
    fireEvent.click(button('Cancel'));
    open();
    await act(async () => { finish(answer()); });
    expect(button('Remove')).toBeDisabled();
    prune.mockResolvedValueOnce(answer());
    preview();
    await screen.findByText(id);
    page.rerender(view('sample-demo'));
    expect(screen.queryByRole('dialog')).toBeNull();
    open();
    expect(button('Remove')).toBeDisabled();
    expect(screen.queryByText(id)).toBeNull();
  });

  it.each([
    { review: undefined }, { keep: 6 }, { project: null }, { applied: true },
    { doomed: [{ ...answer().doomed[0], id: other }] },
    { protectedByDeployment: [other] }, { spared: [other] }, { spared: [id] },
    { protectedByDeployment: [id] }, { removed: [id] },
  ])('rejects an unreviewable preview %j', async bad => {
    prune.mockResolvedValue(answer(bad));
    await expect(releaseApi.prune('sample', 5)).rejects.toMatchObject({ message: expect.stringMatching(/did not confirm/) });
  });

  it('requires a fresh review after a lost acknowledgement and never retries the removal', async () => {
    prune.mockResolvedValueOnce(answer()).mockRejectedValueOnce(Error('Connection lost'));
    const onPruned = vi.fn();
    render(view('sample', onPruned));
    open();
    preview();
    await screen.findByText(id);
    fireEvent.click(button('Remove 1'));
    expect(await screen.findByText(/Removal was not confirmed/)).toBeVisible();
    expect(button('Remove')).toBeDisabled();
    expect(button('Preview')).toBeEnabled();
    expect(onPruned).not.toHaveBeenCalled();
    expect(prune).toHaveBeenCalledTimes(2);
  });

  it.each([
    { kept: 4 }, { protectedByDeployment: [protectedId] }, { spared: [building] },
    { doomed: [{ id, bytes: 2_000_000, keptSource: true }] },
    { doomed: [{ id, bytes: 10, keptSource: false }], freedBytes: 10 },
  ])('checks the complete receipt against the preview %j', async changed => {
    prune.mockResolvedValueOnce(answer()).mockResolvedValueOnce(answer({ applied: true, removed: [id], ...changed }));
    const plan = await releaseApi.prune('sample', 5);
    await expect(releaseApi.prune('sample', 5, plan)).rejects.toMatchObject({ message: expect.stringMatching(/did not confirm/) });
  });

  it.each([
    { applied: false, removed: [] }, { applied: true, removed: [protectedId] },
    { applied: true, removed: [id], review: 'b'.repeat(64) },
  ])('does not reuse the plan or announce success after an unconfirmed removal %j', async bad => {
    prune.mockResolvedValueOnce(answer()).mockResolvedValueOnce(answer(bad));
    const onPruned = vi.fn();
    render(view('sample', onPruned));
    open();
    preview();
    await screen.findByText(id);
    fireEvent.click(button('Remove 1'));
    await waitFor(() => expect(screen.getByText(/Removal was not confirmed/)).toBeVisible());
    expect(onPruned).not.toHaveBeenCalled();
    expect(button('Remove')).toBeDisabled();
    expect(prune).toHaveBeenCalledTimes(2);
  });
});
