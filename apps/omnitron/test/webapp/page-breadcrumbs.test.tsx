// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { Breadcrumbs } from '../../webapp/src/components/page-breadcrumbs.js';

vi.mock('src/auth/access', () => ({ useAccess: () => ({ can: () => true }) }));
afterEach(cleanup);

function Location() {
  return <output aria-label="Current path">{useLocation().pathname}</output>;
}

describe('Console page navigation', () => {
  it('shows the overview title once without a one-word trail back to itself', () => {
    render(<MemoryRouter initialEntries={['/?view=dashboard']}><Breadcrumbs heading="Overview" /></MemoryRouter>);
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
  });

  it('keeps the project name and avoids a self-link for an equivalent route', () => {
    render(<MemoryRouter initialEntries={['/projects/%45xample/?view=dashboard']}><Breadcrumbs heading="Overview" /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Console' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('Example');
    expect(screen.queryByRole('link', { name: 'Example' })).toBeNull();
  });

  it('keeps titles accessible and navigates within the mounted application', () => {
    render(
      <MemoryRouter initialEntries={['/nodes/edge']}>
        <Breadcrumbs
          heading="Edge node"
          links={[{ name: 'Nodes', href: '/nodes' }, { name: 'Edge node' }]}
          action={<button>Inspect</button>}
        />
        <Location />
      </MemoryRouter>
    );
    const heading = screen.getByRole('heading', { level: 1, name: 'Edge node' });
    expect(heading).toBeVisible();
    expect(heading).toHaveAttribute('aria-current', 'page');
    expect(screen.getAllByText('Edge node')).toEqual([heading]);
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('Nodes');
    expect(document.title).toBe('Edge node · Omnitron');
    expect(screen.getByRole('button', { name: 'Inspect' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Nodes' }));
    expect(screen.getByLabelText('Current path')).toHaveTextContent('/nodes');
    fireEvent.click(screen.getByRole('link', { name: 'Console' }));
    expect(screen.getByLabelText('Current path')).toHaveTextContent('/');
  });

  it('does not let a mounted inactive workspace replace the current page title', () => {
    const { rerender } = render(
      <MemoryRouter>
        <Breadcrumbs heading="Audit" />
      </MemoryRouter>
    );
    rerender(
      <MemoryRouter>
        <Breadcrumbs heading="SSH workspace" active={false} />
      </MemoryRouter>
    );
    expect(document.title).toBe('Audit · Omnitron');
    rerender(
      <MemoryRouter>
        <Breadcrumbs heading="SSH workspace" />
      </MemoryRouter>
    );
    expect(document.title).toBe('SSH workspace · Omnitron');
  });
});
