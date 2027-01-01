// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import PipelinesPage from '../../webapp/src/pages/pipelines.js';

const read = vi.hoisted(() => vi.fn(async ({ offset, limit }: { offset: number; limit: number }) => {
  if (offset) throw Error('Page unavailable');
  const items = Array.from({ length: limit }, (_, i) => ({ id: String(i), name: `Task ${i}`, stepCount: 1 }));
  return { items, total: limit + 1 };
}));
vi.mock('src/netron/client', () => ({
  pipelines: {
    listPipelines: read,
    listWorkspace: async ({ definitionsPage }: { definitionsPage: Parameters<typeof read>[0] }) => {
      const { items, total } = await read(definitionsPage);
      return { definitions: items, definitionTotal: total, runs: [] };
    },
    listRuns: async () => [],
  },
  nodes: { listNodes: async () => [] },
}));
vi.mock('src/auth/access', () => ({ Can: () => null, useAccess: () => ({ can: () => true }) }));

it.each(['/pipelines', '/projects/sample/pipelines?stack=dev'])(
  'can return by keyboard if the next page of definitions fails at %s',
  async route => {
    read.mockClear();
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={[route]}><PipelinesPage /></MemoryRouter>);
    await user.click(await screen.findByRole('button', { name: /next page/i }));
    expect(await screen.findByText('Page unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Task 0')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    const back = screen.getByRole('button', { name: 'Previous page' });
    screen.getByRole('region', { name: 'Automation definitions' }).focus();
    await user.tab();
    expect(back).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Task 0')).toBeInTheDocument();
    expect(screen.queryByText('Page unavailable')).toBeNull();
    expect(read.mock.calls.map(([page]) => page.offset)).toEqual([0, 25, 0]);
  }
);
