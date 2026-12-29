// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { FlowGraph } from './flow-graph';
import { PipelineDependencies } from './pipeline-dependencies';

afterEach(cleanup);

it('keeps both React Flow editors mounted and follows the Console theme on a mode change', async () => {
  const editors = (mode: 'light' | 'dark') => (
    <ThemeProvider theme={createTheme({ palette: { mode } })}>
      <FlowGraph
        editable={false}
        definition={{ version: 1, name: 'Example', nodes: [{ id: 'note', type: 'notification', config: {} }], edges: [] }}
        catalog={[]}
        selected={null}
        preview={null}
        onSelect={vi.fn()}
        onConnect={vi.fn()}
        onDisconnect={vi.fn()}
      />
      <PipelineDependencies steps={[{ name: 'prepare', run: 'echo example' }]} selected={0} onSelect={vi.fn()} onLink={vi.fn()} />
    </ThemeProvider>
  );
  const { container, rerender } = render(editors('light'));
  const graphs = container.querySelectorAll('.react-flow.light');
  expect(graphs).toHaveLength(2);
  await waitFor(() => {
    for (const graph of graphs) expect(graph.querySelector('.react-flow__node')).not.toBeNull();
  });
  rerender(editors('dark'));
  for (const graph of graphs) {
    expect(graph.isConnected).toBe(true);
    expect(graph.classList.contains('dark')).toBe(true);
    expect(graph.classList.contains('light')).toBe(false);
  }
});
