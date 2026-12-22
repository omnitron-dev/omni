import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { diagramMediaStyle, useDiagramFontRevision } from './diagram-layout.js';

describe('diagram media layout', () => {
  it('allows explicit fitting without enlarging a narrow diagram', () => {
    expect(diagramMediaStyle('0 0 1509 1971', true)?.width).toBe('min(100%, 1509px)');
    expect(diagramMediaStyle('0 0 202.5 1248', true)?.width).toBe('min(100%, 202.5px)');
  });

  it('remeasures only for late fonts from the current theme and releases the listener', () => {
    const fonts = new EventTarget();
    const removed = vi.spyOn(fonts, 'removeEventListener');
    const original = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
    const loaded = (...names: string[]) => act(() => {
      const fontfaces = names.map((family) => ({ family }));
      fonts.dispatchEvent(Object.assign(new Event('loadingdone'), { fontfaces }));
    });
    const view = renderHook((family) => useDiagramFontRevision(family), {
      initialProps: '"Text, Sans", Office, sans-serif',
    });
    try {
      loaded('Icon Font', 'Sans');
      expect(view.result.current).toBe(0);
      loaded('text, sans', '"Office"');
      expect(view.result.current).toBe(1);
      view.rerender("'Other', sans-serif");
      loaded('Office');
      expect(view.result.current).toBe(1);
      loaded('other');
      expect(view.result.current).toBe(2);
    } finally {
      view.unmount();
      if (original) Object.defineProperty(document, 'fonts', original);
      else Reflect.deleteProperty(document, 'fonts');
    }
    expect(removed).toHaveBeenCalledWith('loadingdone', expect.any(Function));
  });

  it.each(['-20 6.5 202.5 1248', '  -20, 6.5, 202.5,1248  ', '-2e1\t+6.5 2.025e2, 1248'])(
    'uses the viewBox dimensions independently of its origin (%s)',
    (viewBox) => {
      expect(diagramMediaStyle(viewBox)).toMatchObject({
        width: 'clamp(151.875px, 100%, 202.5px)',
        height: 'auto',
        aspectRatio: '202.5 / 1248',
        display: 'block',
        marginInline: 'auto',
        minWidth: 0,
        maxWidth: 'none',
      });
    }
  );

  it.each([null, '', '1 2 3', '1 2 3 4 5', '0,,0,3,4', 'x 0 1 1', '0 0 -1 5', '0 0 5 0',
    '0 0 NaN 1', '0 0 0xA 1', '0 0 4 1e999', '0 0 123px 50'])('rejects invalid dimensions (%s)', (viewBox) => {
    expect(diagramMediaStyle(viewBox)).toBeUndefined();
  });
});
