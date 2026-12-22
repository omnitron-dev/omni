// @vitest-environment jsdom
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ResearchDiagram } from './diagram.js';
import { defaultResearchLabels } from './document.js';

const engine = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock('mermaid', () => ({ default: engine }));

it('keeps image focus and scroll on host font loads, retains source on errors and recovers on theme change', async () => {
  const fonts = new EventTarget();
  const original = Object.getOwnPropertyDescriptor(document, 'fonts');
  Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
  const diagram = (mode: 'light' | 'dark') => (
    <ThemeProvider theme={createTheme({ palette: { mode } })}>
      <ResearchDiagram source="flowchart LR; A-->B" engine="mermaid" labels={{ ...defaultResearchLabels, diagram: 'Diagramm' }} />
    </ThemeProvider>
  );
  const image = (label: string, width: number) => ({
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 100"><title>${label}</title></svg>`,
  });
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
