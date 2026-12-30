import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Link, useLocation } from 'react-router-dom';
import type { Window as HappyWindow } from 'happy-dom';
import { PanelLayout } from './panel-layout.js';
import { DashboardLayout } from './dashboard/layout.js';
import { useSettingsStore } from '../state/stores/settings.js';

const viewport = (window as unknown as HappyWindow).happyDOM;
let desktop = true;
beforeEach(() => {
  viewport.setWindowSize({ width: 1440 });
  useSettingsStore.getState().reset();
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: desktop && query.includes('min-width'),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent() {
        return true;
      },
      onchange: null,
    }))
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  viewport.setWindowSize({ width: 1024 });
  desktop = true;
});
const labels = { expand: 'Expand contents', collapse: 'Collapse contents', close: 'Close contents' };
const groupedNav = [
  { id: 'workspace', subheader: 'Workspace', items: [
    { id: 'home', title: 'Home', path: '/' },
    { id: 'search', title: 'Search', path: '/search' },
  ] },
  { id: 'data', subheader: 'Data', collapsible: true, items: [
    { id: 'orders', title: 'Orders', path: '/orders?status=open' },
    { id: 'stock', title: 'Inventory', path: '/stock' },
  ] },
  { id: 'read', subheader: 'Help', collapsible: true, items: [
    { id: 'docs', title: 'Documents', path: '/docs' },
  ] },
];

describe('dashboard navigation groups', () => {
  it('leaves ordinary and single-link groups accessible, and keeps every compact link', () => {
    render(<MemoryRouter><DashboardLayout navData={groupedNav} /></MemoryRouter>);
    expect(screen.getByLabelText('Home')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByLabelText('Search')).toBeVisible();
    expect(screen.getByLabelText('Documents')).toBeVisible();
    expect(screen.queryByLabelText('Orders')).toBeNull();
    const data = screen.getByRole('button', { name: 'Data' });
    const list = document.getElementById(data.getAttribute('aria-controls')!);
    expect(data).toHaveAttribute('aria-expanded', 'false');
    expect(list).toHaveAttribute('hidden');
    fireEvent.click(data);
    expect(data).toHaveAttribute('aria-expanded', 'true');
    expect(within(list!).getByLabelText('Orders')).toHaveAttribute('href', '/orders?status=open');
    fireEvent.click(data);
    fireEvent.click(screen.getByLabelText('Collapse sidebar'));
    expect(screen.queryByRole('button', { name: 'Data' })).toBeNull();
    expect(screen.getByLabelText('Orders')).toBeVisible();
    expect(screen.getByLabelText('Inventory')).toBeVisible();
    fireEvent.click(screen.getByLabelText('Expand sidebar'));
    expect(screen.queryByLabelText('Orders')).toBeNull();
  });

  it('opens a filtered list on direct entry and follows the router into a detail page', async () => {
    render(
      <MemoryRouter initialEntries={['/orders/?status=open']}>
        <DashboardLayout navData={groupedNav}><Link to="/stock/2">Inspect</Link></DashboardLayout>
      </MemoryRouter>
    );
    expect(screen.getByLabelText('Orders')).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByRole('link', { name: 'Inspect' }));
    await waitFor(() => expect(screen.getByLabelText('Inventory')).toHaveAttribute('aria-current', 'location'));
    expect(screen.getByLabelText('Orders')).not.toHaveAttribute('aria-current');
  });

  it('honors router-owned selection in the mobile drawer and on the rail', () => {
    desktop = false;
    viewport.setWindowSize({ width: 360 });
    const nav = [...groupedNav, { id: 'team', subheader: 'Team', collapsible: true, items: [
      { id: 'staff', title: 'Staff', path: '/staff', current: 'location' as const },
      { id: 'teams', title: 'Teams', path: '/teams', current: false as const },
    ] }];
    render(<MemoryRouter initialEntries={['/teams']}><DashboardLayout navData={nav} /></MemoryRouter>);
    fireEvent.click(screen.getByLabelText('Open menu'));
    const drawer = within(screen.getByRole('dialog', { name: 'Main navigation' }));
    expect(drawer.getByLabelText('Staff')).toHaveAttribute('aria-current', 'location');
    expect(drawer.getByLabelText('Teams')).not.toHaveAttribute('aria-current');
    expect(drawer.queryByLabelText('Orders')).toBeNull();
    fireEvent.click(drawer.getByRole('button', { name: 'Data' }));
    expect(drawer.getByLabelText('Orders')).toHaveAttribute('href', '/orders?status=open');
    expect(screen.getAllByLabelText('Orders')).toHaveLength(2);
  });
});

function RoutedPanel(props: React.ComponentProps<typeof PanelLayout>) {
  const location = useLocation();
  return <PanelLayout {...props} navigationKey={location.key} />;
}
function Surface() {
  return (
    <MemoryRouter>
      <DashboardLayout
        persistKey="primary"
        navData={[{ id: 'work', items: [{ id: 'docs', title: 'Documents', path: '/', icon: <span>•</span> }] }]}
      >
        <RoutedPanel
          title="Contents"
          labels={labels}
          persistKey="secondary"
          panel={<input aria-label="Search chapters" defaultValue="" />}
        >
          <textarea aria-label="Document draft" defaultValue="Theorem" />
        </RoutedPanel>
      </DashboardLayout>
    </MemoryRouter>
  );
}
describe('independent application and document navigation', () => {
  it('retains document and panel state while collapsing either rail, and persists each preference independently', async () => {
    const view = render(<Surface />);
    const draft = screen.getByLabelText('Document draft');
    const search = screen.getByLabelText('Search chapters');
    fireEvent.change(draft, { target: { value: 'Unpublished proof' } });
    fireEvent.change(search, { target: { value: 'Continuity' } });
    fireEvent.click(screen.getByLabelText('Collapse contents'));
    expect(search).not.toBeVisible();
    fireEvent.click(screen.getByLabelText('Collapse sidebar'));
    await act(async () => {});
    expect(screen.getByLabelText('Documents')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByLabelText('Document draft')).toBe(draft);
    expect(draft).toHaveValue('Unpublished proof');
    fireEvent.click(screen.getByLabelText('Expand contents'));
    expect(screen.getByLabelText('Search chapters')).toBe(search);
    expect(search).toHaveValue('Continuity');
    expect(useSettingsStore.getState().sidebarCollapsed).toMatchObject({ primary: true, secondary: false });
    view.unmount();
    render(<Surface />);
    expect(screen.getByLabelText('Expand sidebar')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByLabelText('Collapse contents')).toHaveAttribute('aria-expanded', 'true');
  });
  it('keeps the content editable when preference storage is unavailable', () => {
    const original = window.localStorage;
    vi.stubGlobal('localStorage', {
      getItem() {
        throw new Error('blocked');
      },
      setItem() {
        throw new Error('quota');
      },
    });
    render(<Surface />);
    fireEvent.click(screen.getByLabelText('Collapse contents'));
    fireEvent.click(screen.getByLabelText('Expand contents'));
    expect(screen.getByLabelText('Document draft')).toHaveValue('Theorem');
    vi.stubGlobal('localStorage', original);
  });
  it('closes mobile contents after navigation, preserves its search on reopening, and never remounts the document', async () => {
    desktop = false;
    render(
      <MemoryRouter>
        <RoutedPanel
          title="Contents"
          labels={labels}
          panel={
            <>
              <input aria-label="Search chapters" />
              <Link to="/chapter/2">Chapter 2</Link>
            </>
          }
        >
          <textarea aria-label="Document draft" defaultValue="Theorem" />
        </RoutedPanel>
      </MemoryRouter>
    );
    const draft = screen.getByLabelText('Document draft');
    fireEvent.click(screen.getByRole('button', { name: 'Contents' }));
    expect(screen.getByRole('dialog', { name: 'Contents' })).toBeVisible();
    fireEvent.change(screen.getByLabelText('Search chapters'), { target: { value: 'Continuity' } });
    fireEvent.click(screen.getByRole('link', { name: 'Chapter 2' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Contents' })).toHaveAttribute('aria-expanded', 'false')
    );
    fireEvent.click(screen.getByRole('button', { name: 'Contents' }));
    expect(screen.getByLabelText('Search chapters')).toHaveValue('Continuity');
    fireEvent.click(screen.getByLabelText('Close contents'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Contents' })).toBeNull());
    expect(screen.getByLabelText('Document draft')).toBe(draft);
  });
});

it('exposes compact navigation without replacing the editable document or its panel state', () => {
  const select = vi.fn();
  render(
    <PanelLayout
      title="Contents"
      labels={labels}
      height={640}
      panel={({ collapsed }) => (
        <>
          <input aria-label="Panel search" hidden={collapsed} defaultValue="" />
          {collapsed && <button onClick={select}>Chapter two</button>}
        </>
      )}
    >
      <textarea aria-label="Proof draft" defaultValue="Original" />
    </PanelLayout>
  );
  const search = screen.getByLabelText('Panel search'),
    draft = screen.getByLabelText('Proof draft');
  fireEvent.change(search, { target: { value: 'sequence' } });
  fireEvent.change(draft, { target: { value: 'Unpublished' } });
  fireEvent.click(screen.getByLabelText('Collapse contents'));
  expect(search).not.toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Chapter two' }));
  expect(select).toHaveBeenCalledOnce();
  expect(screen.getByLabelText('Proof draft')).toBe(draft);
  expect(draft).toHaveValue('Unpublished');
  fireEvent.click(screen.getByLabelText('Expand contents'));
  expect(screen.getByLabelText('Panel search')).toBe(search);
  expect(search).toHaveValue('sequence');
});

describe('dashboard logo variants', () => {
  const fullLogo = (
    <Link to="/" aria-label="Full project wordmark">
      app.
    </Link>
  );
  const compactLogo = (
    <Link to="/" aria-label="Compact project wordmark">
      a.
    </Link>
  );

  it('switches the desktop wordmark without remounting the working document', () => {
    render(
      <MemoryRouter>
        <DashboardLayout logo={fullLogo} compactLogo={compactLogo}>
          <textarea aria-label="Unpublished draft" defaultValue="Original" />
        </DashboardLayout>
      </MemoryRouter>
    );
    const draft = screen.getByLabelText('Unpublished draft');
    fireEvent.change(draft, { target: { value: 'Unsaved work' } });
    expect(screen.getByRole('link', { name: 'Full project wordmark' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Compact project wordmark' })).toBeNull();
    fireEvent.click(screen.getByLabelText('Collapse sidebar'));
    expect(screen.getByRole('link', { name: 'Compact project wordmark' })).toHaveAttribute('href', '/');
    expect(screen.queryByRole('link', { name: 'Full project wordmark' })).toBeNull();
    fireEvent.click(screen.getByLabelText('Expand sidebar'));
    expect(screen.getByRole('link', { name: 'Full project wordmark' })).toBeVisible();
    expect(screen.getByLabelText('Unpublished draft')).toBe(draft);
    expect(draft).toHaveValue('Unsaved work');
  });

  it('uses the compact logo for a mini rail and keeps the original logo as the default fallback', () => {
    const view = render(
      <MemoryRouter>
        <DashboardLayout logo={fullLogo} compactLogo={compactLogo} initialConfig={{ sidenavVariant: 'mini' }} />
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: 'Compact project wordmark' })).toBeVisible();
    expect(screen.queryByLabelText('Collapse sidebar')).toBeNull();
    view.unmount();
    render(
      <MemoryRouter>
        <DashboardLayout logo={fullLogo} initialConfig={{ sidenavCollapsed: true }} />
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: 'Full project wordmark' })).toBeVisible();
    expect(screen.getByLabelText('Expand sidebar')).toBeVisible();
  });

  it('keeps the first menu activation when the mobile breakpoint and click arrive together', async () => {
    vi.unstubAllGlobals();
    viewport.setWindowSize({ width: 360 });
    render(
      <MemoryRouter>
        <DashboardLayout>
          <input aria-label="Working document" />
        </DashboardLayout>
      </MemoryRouter>
    );
    const trigger = screen.getByLabelText('Open menu');
    const documentInput = screen.getByLabelText('Working document');
    const drawer = () => screen.queryByRole('dialog', { name: 'Main navigation' });
    const overflow = document.body.style.overflow;
    fireEvent.click(trigger);
    expect(drawer()).toBeVisible();
    act(() => viewport.setWindowSize({ width: 1440 }));
    await waitFor(() => expect(drawer()).toBeNull());
    expect(document.body.style.overflow).toBe(overflow);
    documentInput.focus();
    expect(documentInput).toHaveFocus();

    // CSS can show the trigger before React finishes processing matchMedia.
    act(() => {
      viewport.setWindowSize({ width: 360 });
      trigger.focus();
      trigger.click();
    });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(drawer()).toBeVisible();
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Main navigation' }), { key: 'Escape' });
    await waitFor(() => expect(drawer()).toBeNull());
    expect(trigger).toHaveFocus();
  });

  it('keeps the full wordmark in the mobile drawer even when the desktop rail is collapsed', async () => {
    desktop = false;
    viewport.setWindowSize({ width: 390 });
    render(
      <MemoryRouter>
        <DashboardLayout logo={fullLogo} compactLogo={compactLogo} initialConfig={{ sidenavCollapsed: true }} />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByLabelText('Open menu'));
    const drawer = screen.getByRole('dialog', { name: 'Main navigation' });
    expect(within(drawer).getByRole('link', { name: 'Full project wordmark' })).toBeVisible();
    expect(within(drawer).queryByRole('link', { name: 'Compact project wordmark' })).toBeNull();
    fireEvent.click(within(drawer).getByLabelText('Close menu'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Main navigation' })).toBeNull());
    expect(screen.getByLabelText('Expand sidebar')).toHaveAttribute('aria-expanded', 'false');
  });
});
