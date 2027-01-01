// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { OperationElapsed, OperationStatus } from '../../webapp/src/components/operation-status.js';
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
it('continues from the original timestamp and stops at the recorded result, with no live tick announcements', () => {
  vi.useFakeTimers();
  vi.setSystemTime(70_000);
  const view = render(<OperationElapsed label="Since submission" from={5000} />);
  expect(screen.getByRole('timer')).toHaveTextContent('Since submission 1m 5s');
  expect(screen.getByRole('timer')).toHaveAttribute('aria-live', 'off');
  act(() => vi.advanceTimersByTime(2000));
  view.rerender(<OperationElapsed label="Following" from={5000} />);
  expect(screen.getByRole('timer')).toHaveTextContent('Following 1m 7s');
  view.rerender(<OperationElapsed label="Completed in" from={5000} until={18_000} />);
  expect(screen.getByRole('timer')).toHaveTextContent('Completed in 13s');
  expect(vi.getTimerCount()).toBe(0);
  view.rerender(<OperationElapsed label="Invalid" from={Number.NaN} />);
  expect(screen.queryByRole('timer')).toBeNull();
});
it('shows elapsed waiting without inventing progress, resets on a new operation and stops its timer', () => {
  vi.useFakeTimers();
  const view = render(<OperationStatus active label="Connecting" />);
  expect(screen.getByRole('status')).toHaveTextContent('Connecting');
  act(() => vi.advanceTimersByTime(11000));
  expect(screen.getByText('Still waiting for confirmation…')).toBeInTheDocument();
  expect(screen.getByText('11s')).toHaveAttribute('aria-hidden', 'true');
  view.rerender(<OperationStatus active label="Reading policy" />);
  expect(screen.getByText('0s')).toBeInTheDocument();
  view.rerender(<OperationStatus active={false} label="Reading policy" />);
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(vi.getTimerCount()).toBe(0);
});
