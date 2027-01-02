// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import type { PipelineRunSummary } from '@omnitron-dev/omnitron/dto/services';
import { PipelineRunHistory, runLimit } from './pipeline-run-history';

const theme = createTheme();
const at = '2026-05-11T10:00:00Z';
const summary: PipelineRunSummary = {
  pipelineId: '83cbd112-5037-4e0d-81dd-94401f20be4e', id: 'run-01', status: 'success',
  triggeredBy: 'nightly', startedAt: at, completedAt: at,
};
const failed: PipelineRunSummary = {
  ...summary, id: 'run-02', pipelineName: 'Rebuild catalog', status: 'failed', completedAt: null,
  activity: { kind: 'build', project: 'catalog', stack: 'test', nodeId: 'worker-1', projectCommit: 'a'.repeat(40),
    omniCommit: 'b'.repeat(40) },
};

function view(runs: PipelineRunSummary[], onOpen?: (row: PipelineRunSummary) => void,
  overrides: { error?: string; loading?: boolean } = {}) {
  return <ThemeProvider theme={theme}>
    <PipelineRunHistory runs={runs} scoped loading={false} error={null} onOpen={onOpen} {...overrides} />
  </ThemeProvider>;
}
afterEach(() => cleanup());

it.each(['cancelled', 'cancelling', 'interrupted'] as const)('flags remote work for a %s run even without detail access', status => {
  render(view([summary, { ...failed, status }]));
  const warning = 'Check any remote work on the node.';
  expect(within(screen.getByRole('row', { name: /run-02/ })).getByText(warning)).toBeVisible();
  expect(within(screen.getByRole('row', { name: /run-01/ })).queryByText(warning)).toBeNull();
});

it('does not infer a name from another definition or report elapsed time for an unfinished failure', () => {
  render(view([summary, failed]));
  const first = within(screen.getByRole('row', { name: /run-01/ }));
  expect(first.getByText(summary.pipelineId)).toBeVisible();
  expect(first.getByText('0s')).toBeVisible();
  const second = within(screen.getByRole('row', { name: /run-02/ }));
  expect(second.getByText('—')).toBeVisible();
  expect(second.getByText('worker-1').parentElement).toHaveTextContent('catalog/test · worker-1');
  expect(first.queryByRole('button')).toBeNull();
  expect(second.queryByRole('button')).toBeNull();
});

it('combines local scope, actor, run and status filters across the entire capped history', () => {
  const open = vi.fn();
  render(view([...Array.from({ length: runLimit - 1 }, (_, i) => ({ ...summary, id: 'mirror-' + i })), failed], open));
  expect(screen.getByText('100 of the latest 100 runs')).toBeVisible();
  expect(screen.queryByText(failed.id)).toBeNull();
  const input = screen.getByLabelText('Search runs');
  const status = screen.getByLabelText('Run status');
  fireEvent.change(input, { target: { value: '  CATALOG/Test NIGHTLY 20be4e worker-1 RUN-02  ' } });
  fireEvent.change(status, { target: { value: 'attention' } });
  expect(screen.getByText(failed.id)).toBeVisible();
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  expect(open).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(open).toHaveBeenCalledExactlyOnceWith(failed);
  fireEvent.change(status, { target: { value: 'active' } });
  expect(screen.getByText('No runs match these filters.')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
  expect(input).toHaveFocus();
  expect(input).toHaveValue('');
  expect(status).toHaveValue('');
  expect(screen.getByText('mirror-0')).toBeVisible();
});

it('distinguishes a pending list, a retained snapshot, a denied read and a successful empty workspace', () => {
  const tree = render(view([], undefined, { loading: true }));
  const empty = 'No recorded runs target this workspace.';
  expect(screen.queryByText(empty)).toBeNull();
  tree.rerender(view([failed], undefined, { error: 'Temporarily offline' }));
  expect(screen.getByText(/Showing the last available run history/)).toBeVisible();
  expect(screen.getByText(failed.id)).toBeVisible();
  tree.rerender(view([], undefined, { error: 'Read denied' }));
  expect(screen.getByText(/Read denied/)).toBeVisible();
  expect(screen.queryByText(failed.id)).toBeNull();
  expect(screen.queryByText(empty)).toBeNull();
  tree.rerender(view([]));
  expect(screen.getByText(empty)).toBeVisible();
});
