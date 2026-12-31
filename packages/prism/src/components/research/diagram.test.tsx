// @vitest-environment jsdom
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { ResearchDiagram, defaultResearchLabels } from './index.js';

const engine = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock('mermaid', () => ({ default: engine }));
beforeEach(() => { vi.clearAllMocks(); });

const image = (label: string, width = 100) => ({
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 100"><title>${label}</title></svg>`,
});

it('keeps image focus and scroll on host font loads, retains source on errors and recovers on theme change', async () => {
  const fonts = new EventTarget();
  const original = Object.getOwnPropertyDescriptor(document, 'fonts');
  Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
  const diagram = (mode: 'light' | 'dark') => (
    <ThemeProvider theme={createTheme({ palette: { mode } })}>
      <ResearchDiagram source="flowchart LR; A-->B" engine="mermaid" labels={{ ...defaultResearchLabels, diagram: 'Diagramm' }} />
    </ThemeProvider>
  );
  engine.render.mockResolvedValueOnce(image('First', 100)).mockResolvedValueOnce(image('Dark', 120));
  const view = render(diagram('light'));
  try {
    const first = await screen.findByRole('img', { name: 'First' });
    expect(first.style.aspectRatio).toBe('100 / 100');
    const viewport = screen.getByRole('group', { name: 'Diagramm' });
    expect(first.parentElement).toBe(viewport);
    expect(viewport.tabIndex).toBe(0);
    viewport.focus();
    viewport.scrollLeft = 42;
    act(() => {
      fonts.dispatchEvent(Object.assign(new Event('loadingdone'), { fontfaces: [{ family: 'Host font' }] }));
    });
    expect(viewport).toHaveFocus();
    expect(viewport.scrollLeft).toBe(42);
    expect(engine.render).toHaveBeenCalledTimes(1);
    fireEvent.error(first);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(defaultResearchLabels.invalid);
    expect(screen.getByText('flowchart LR; A-->B').closest('details')?.open).toBe(true);
    view.rerender(diagram('dark'));
    expect((await screen.findByRole('img', { name: 'Dark' })).style.aspectRatio).toBe('120 / 100');
    expect(screen.queryByRole('status')).toBeNull();
  } finally {
    view.unmount();
    if (original) Object.defineProperty(document, 'fonts', original);
    else Reflect.deleteProperty(document, 'fonts');
  }
});

it('never commits a previous image beside new standalone source, even before passive effects run', async () => {
  const commits: (string | null)[] = [];
  function Block({ source }: { source: string }) {
    useLayoutEffect(() => { commits.push(screen.queryByRole('img')?.getAttribute('alt') ?? null); }, [source]);
    return <ResearchDiagram engine="mermaid" source={source} labels={defaultResearchLabels} />;
  }
  engine.render.mockResolvedValueOnce(image('Old')).mockResolvedValueOnce(image('New'));
  const view = render(<Block source="flowchart LR; A-->B" />);
  await screen.findByRole('img', { name: 'Old' });
  view.rerender(<Block source="flowchart LR; C-->D" />);
  expect(commits).toEqual([null, null]);
  expect(await screen.findByRole('img', { name: 'New' })).toBeVisible();
});

it('shows unsupported formats as immediately available plain source on server and client', () => {
  const source = 'activityDiagram\n  <b>source only</b>';
  const block = <ResearchDiagram engine="pintora" source={source} labels={defaultResearchLabels} />;
  expect(renderToStaticMarkup(block)).not.toContain(defaultResearchLabels.loading);
  const view = render(block);
  expect(view.container.querySelector('pre')?.textContent).toBe(source);
  expect(view.container.querySelector('b, img, svg, [role=status]')).toBeNull();
  expect(engine.initialize).not.toHaveBeenCalled();
  expect(engine.render).not.toHaveBeenCalled();
});
