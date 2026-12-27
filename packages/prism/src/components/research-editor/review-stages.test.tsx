import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import { ReviewerPicker, ReviewStages, StageTiming, stageLabels } from './review-stages.js';
import type { ResearchWorkflow } from './workflow.js';

afterEach(cleanup);

it('advances the reminder and deadline display at their boundaries and clears the timer on close', () => {
  vi.useFakeTimers();
  try {
    const now = Date.UTC(2026, 0, 1);
    vi.setSystemTime(now);
    const stage = {
      id: 'science',
      label: 'Science',
      reviewerId: 'Lee',
      status: 'current',
      version: null,
      dueInMs: 2000,
      remindBeforeMs: 1000,
      dueAt: now + 2000,
      remindAt: now + 1000,
    } as const;
    const view = render(<StageTiming stage={stage} labels={stageLabels} />, { wrapper: TestWrapper });
    expect(screen.getByText(/^Reminder scheduled/)).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText(/^Reminder scheduled/)).toBeNull();
    expect(screen.getByText(/^Due /).getAttribute('datetime')).toBe(new Date(stage.dueAt).toISOString());
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText(/^Overdue/)).toBeTruthy();
    view.rerender(<StageTiming stage={{ ...stage, dueAt: now + 3000 }} labels={stageLabels} />);
    expect(vi.getTimerCount()).toBe(1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('announces progress to quorum and only offers transfer of an unanswered vote', () => {
  const change = vi.fn();
  const stage = {
    id: 'methods',
    label: 'Methods',
    status: 'current',
    version: null,
    reviewerId: null,
    quorum: 2,
    reviewers: [
      { reviewerId: 'Anna', status: 'approved', version: 2 },
      { reviewerId: 'Luis', status: 'current', version: null },
    ],
  } as const;
  render(<ReviewStages stages={[stage]} labels={{ ...stageLabels, retryDiscussion: 'Retry' }} change={change} />, {
    wrapper: TestWrapper,
  });
  expect(screen.getByRole('progressbar', { name: 'Methods' }).getAttribute('aria-valuetext')).toBe('1 of 2 approvals');
  expect(screen.queryByRole('button', { name: 'Reassign Anna in Methods' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Reassign Luis in Methods' }));
  expect(change).toHaveBeenCalledWith(stage, 'Luis');
});

function setup(reviewers: ResearchWorkflow['reviewers']) {
  const onPick = vi.fn();
  render(
    <ReviewerPicker
      api={{ reviewers }}
      stage={{ id: 'methods', label: 'Methods', reviewerId: null, status: 'pending', version: null }}
      labels={{ ...stageLabels, retryDiscussion: 'Retry' }}
      exclude={['already-picked']}
      value={null}
      disabled={false}
      autoFocus={false}
      onPick={onPick}
    />,
    { wrapper: TestWrapper }
  );
  const input = screen.getByRole('combobox', { name: 'Reviewer for Methods' });
  fireEvent.mouseDown(input);
  return { input, onPick };
}

it('ignores obsolete directory responses, excludes duplicates and supports keyboard selection', async () => {
  let finish!: (items: string[]) => void;
  const lookup = vi
    .fn<ResearchWorkflow['reviewers']>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    )
    .mockResolvedValueOnce(['already-picked', 'Lee']);
  const { input, onPick } = setup(lookup);
  await waitFor(() => expect(lookup).toHaveBeenCalledWith('methods', ''));
  fireEvent.change(input, { target: { value: 'Lee' } });
  await screen.findByRole('option', { name: 'Lee' });
  await act(async () => finish(['Late']));
  expect(screen.getAllByRole('option')).toHaveLength(1);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onPick).toHaveBeenCalledWith('Lee');
});

it('does not offer cached choices when a user returns to an earlier filter', async () => {
  const lookup = vi.fn<ResearchWorkflow['reviewers']>().mockResolvedValueOnce(['Lee']).mockResolvedValueOnce(['Ali']);
  const { input } = setup(lookup);
  await screen.findByRole('option', { name: 'Lee' });
  fireEvent.change(input, { target: { value: 'A' } });
  fireEvent.change(input, { target: { value: '' } });
  expect(screen.queryByRole('option', { name: 'Lee' })).toBeNull();
  await screen.findByRole('option', { name: 'Ali' });
});

it('keeps a failed filter across focus transfer and retries only that search', async () => {
  const lookup = vi
    .fn<ResearchWorkflow['reviewers']>()
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(['Rae']);
  const { input } = setup(lookup);
  await screen.findByText(stageLabels.reviewerEmpty);
  fireEvent.change(input, { target: { value: 'Ra' } });
  const button = await screen.findByRole('button', { name: 'Retry' });
  fireEvent.blur(input);
  expect(button.isConnected).toBe(true);
  fireEvent.click(button);
  await screen.findByRole('option', { name: 'Rae' });
  expect(lookup.mock.calls).toEqual([
    ['methods', ''],
    ['methods', 'Ra'],
    ['methods', 'Ra'],
  ]);
  expect(document.activeElement).toBe(input);
});
