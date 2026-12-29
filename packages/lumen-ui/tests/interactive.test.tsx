import React, { act } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { vi, it, expect, describe, beforeEach, afterEach } from 'vitest';
import { ApiExplorer, NetronPlayground, executeSandboxedCode, type NetronPlaygroundProps, type PlaygroundServiceResult } from '../src/interactive/index.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('interactive documentation', () => {
  let container: HTMLDivElement;
  let root: Root;
  const mount = async (props: NetronPlaygroundProps) => { await act(async () => root.render(<NetronPlayground {...props} />)); };
  const run = async () => { await act(async () => (container.querySelector('button') as HTMLButtonElement).click()); };
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('renders API methods without executing them', () => {
    const html = renderToStaticMarkup(<ApiExplorer symbol="CorpusGraph" module="@omnitron-dev/lumen" methods={[{ name: 'getBacklinks', signature: 'getBacklinks(id: string): Set<string>' }]} tags={['ast']} />);
    expect(html).toContain('getBacklinks(id: string): Set&lt;string&gt;');
    expect(html).toContain('#ast');
  });

  it('navigates the whole virtual symbol list with the keyboard and resets after filtering', async () => {
    const symbols = Array.from({ length: 1000 }, (_, index) => ({ id: `symbol-${index}`, name: `Symbol ${index}` }));
    const onSelectSymbol = vi.fn();
    await act(async () => root.render(<ApiExplorer symbols={symbols} onSelectSymbol={onSelectSymbol} maxListHeight={144} />));
    const list = container.querySelector('[role="listbox"]') as HTMLElement;
    expect(container.querySelectorAll('[role="option"]').length).toBeLessThan(12);
    list.focus();
    await act(async () => { list.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })); });
    const active = container.querySelector(`[id="${list.getAttribute('aria-activedescendant')}"]`);
    expect(active?.textContent).toBe('Symbol 999');
    await act(async () => { list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(onSelectSymbol).toHaveBeenCalledExactlyOnceWith(symbols[999]);
    await act(async () => root.render(<ApiExplorer symbols={symbols} searchQuery="Symbol 237" onSelectSymbol={onSelectSymbol} maxListHeight={144} />));
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(1);
    expect(container.querySelector('[role="option"]')?.textContent).toBe('Symbol 237');
    expect(list.scrollTop).toBe(0);
    await act(async () => { list.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })); });
    expect(onSelectSymbol.mock.lastCall).toEqual([symbols[237]]);
  });

  it('hydrates a virtual list without replacing the referenced option or selecting on scroll', async () => {
    const symbols = Array.from({ length: 100 }, (_, index) => ({ name: `Item ${index}` }));
    const onSelectSymbol = vi.fn();
    const onRecoverableError = vi.fn();
    const view = <ApiExplorer symbols={symbols} onSelectSymbol={onSelectSymbol} maxListHeight={144} />;
    await act(async () => root.unmount());
    container.innerHTML = renderToString(view);
    const list = container.querySelector<HTMLElement>('[role=listbox]')!;
    const first = document.getElementById(list.getAttribute('aria-activedescendant')!);
    expect(first?.textContent).toBe('Item 0');
    await act(async () => { root = hydrateRoot(container, view, { onRecoverableError }); });
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(document.getElementById(list.getAttribute('aria-activedescendant')!)).toBe(first);
    await act(async () => {
      list.scrollTop = 360;
      list.dispatchEvent(new Event('scroll'));
    });
    expect(document.getElementById(list.getAttribute('aria-activedescendant')!)?.textContent).toBe('Item 10');
    expect(onSelectSymbol).not.toHaveBeenCalled();
    expect(list.querySelector('[aria-selected=true]')).toBeNull();
  });

  it('keeps keyboard selection inside the viewport after scrolling past the buffered rows', async () => {
    const symbols = Array.from({ length: 1000 }, (_, index) => ({ name: `Symbol ${index}` }));
    const onSelectSymbol = vi.fn();
    await act(async () => root.render(<ApiExplorer symbols={symbols} onSelectSymbol={onSelectSymbol} maxListHeight={144} />));
    const list = container.querySelector<HTMLElement>('[role=listbox]')!;
    list.focus();
    const scroll = async (top: number) => act(async () => {
      list.scrollTop = top;
      list.dispatchEvent(new Event('scroll'));
    });
    const press = async (key: string) => act(async () => {
      list.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
    const focused = () => {
      const option = document.getElementById(list.getAttribute('aria-activedescendant')!);
      expect(list.querySelector('[data-focused=true]')).toBe(option);
      return option?.textContent;
    };
    await scroll(3600);
    await press('Enter');
    expect(onSelectSymbol).toHaveBeenCalledExactlyOnceWith(symbols[100]);
    expect(focused()).toBe('Symbol 100');
    await scroll(3636); // 100 remains mounted in the buffer, outside the viewport.
    expect(focused()).toBe('Symbol 101');
    await press('ArrowDown');
    await scroll(3600);
    expect(focused()).toBe('Symbol 102');
    await scroll(1800);
    expect(focused()).toBe('Symbol 53');
    await press(' ');
    expect(onSelectSymbol.mock.lastCall).toEqual([symbols[53]]);
    expect(onSelectSymbol).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(list);
  });

  it('rejects invalid virtual row geometry instead of silently rendering an empty explorer', () => {
    for (const itemHeight of [0, -1, NaN, Infinity]) {
      expect(() => renderToStaticMarkup(<ApiExplorer itemHeight={itemHeight} />)).toThrow('positive finite');
    }
  });

  it('keeps recorded output separate from a failed local run when Workers are unavailable', async () => {
    vi.stubGlobal('Worker', undefined);
    const onExecute = vi.fn();
    const code = 'return 42';
    await mount({ code, snapshot: { code, result: 42 }, onExecute });
    await run();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Web Worker runtime is unavailable');
    expect(container.querySelector('.lumen-playground-result')).toBeNull();
    expect(container.querySelector('.lumen-playground-snapshot')?.textContent).toContain('Recorded output42');
    expect(container.querySelector('.lumen-playground-snapshot button')?.getAttribute('aria-expanded')).toBe('true');
    expect(onExecute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ result: undefined, error: expect.any(String) }));
  });

  it('uses one typed remote method and preserves service errors', async () => {
    const code = 'return 6 * 7';
    const execute = vi.fn().mockResolvedValue({ code, result: 42 });
    const onExecute = vi.fn();
    await mount({ code, execute, onExecute });
    await run();
    expect(execute).toHaveBeenCalledExactlyOnceWith(code);
    expect(container.querySelector('.lumen-playground-result')?.textContent).toBe('42');
    execute.mockResolvedValue({ code, result: null, error: 'Permission denied' });
    await run();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Permission denied');
    expect(container.querySelector('.lumen-playground-result')).toBeNull();
    expect(onExecute.mock.lastCall?.[0].result).toBeUndefined();
  });

  it('fails server execution without a configured queried service rather than running locally', async () => {
    const worker = vi.fn();
    vi.stubGlobal('Worker', worker);
    await mount({ code: 'return 42', mode: 'server' });
    await run();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Netron executePlayground method is required');
    expect(worker).not.toHaveBeenCalled();
  });

  it('does not report a stale remote response after the snippet changes', async () => {
    let resolve!: (value: PlaygroundServiceResult) => void;
    const execute = () => new Promise<PlaygroundServiceResult>(done => { resolve = done; });
    const onExecute = vi.fn();
    await mount({ code: 'return 1', execute, onExecute });
    await run();
    expect(container.querySelector('[role="status"]')?.textContent).toBe('Running code…');
    await mount({ code: 'return 2', execute, onExecute });
    await act(async () => resolve({ code: 'return 1', result: 1 }));
    expect(onExecute).not.toHaveBeenCalled();
    expect(container.querySelector('.lumen-playground-result')).toBeNull();
  });

  it('terminates its worker on unmount without reporting completion', async () => {
    const terminate = vi.fn();
    const options: unknown[] = [];
    vi.stubGlobal('Worker', class {
      constructor(...args: unknown[]) { options.push(args); }
      terminate = terminate;
      postMessage() {}
    });
    const onExecute = vi.fn();
    await mount({ code: 'while(true){}', onExecute });
    await run();
    expect(options[0]).toEqual([expect.any(URL), { type: 'module', name: 'lumen-playground' }]);
    await act(async () => root.render(null));
    expect(terminate).toHaveBeenCalledOnce();
    expect(onExecute).not.toHaveBeenCalled();
  });

  it('enforces the host deadline even when the worker never responds', async () => {
    vi.useFakeTimers();
    const terminate = vi.fn();
    vi.stubGlobal('Worker', class { terminate = terminate; postMessage() {} });
    const outcome = executeSandboxedCode('while(true){}', 100).catch(error => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await outcome).toEqual(new Error('Execution timed out after 100ms'));
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('rejects oversized snippets and deadlines outside the shared limit before creating workers', async () => {
    const worker = vi.fn();
    vi.stubGlobal('Worker', worker);
    await expect(executeSandboxedCode('x'.repeat(65_537))).rejects.toThrow('65536 bytes');
    for (const timeout of [0, -1, 5001, Number.NaN, Infinity])
      await expect(executeSandboxedCode('return 42', timeout)).rejects.toThrow('between 1 and 5000');
    expect(worker).not.toHaveBeenCalled();
  });
});
