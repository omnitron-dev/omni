import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CodeBlock } from '../src/blocks/code-block.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const lazy = vi.hoisted(() => ({
  requested: Promise.withResolvers<void>(),
  loaded: Promise.withResolvers<void>(),
  calls: vi.fn(async (code: string, _language: string, options: { signal: AbortSignal }) => {
    options.signal.throwIfAborted();
    return { highlighted: true, lines: [{ tokens: [{ content: code }], ending: '' }] };
  }),
}));

vi.mock('@omnitron-dev/lumen-ast/highlight', async () => {
  lazy.requested.resolve();
  await lazy.loaded.promise;
  return { highlightCode: lazy.calls };
});

it('skips abandoned examples during lazy import and aborts tokenization when leaving the page', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  const page = (code: string) => <CodeBlock code={code} copyable={false} />;
  try {
    await act(async () => root.render(page('old')));
    await lazy.requested.promise;
    await act(async () => root.render(null));
    await act(async () => {
      lazy.loaded.resolve();
      await vi.dynamicImportSettled();
    });
    expect(lazy.calls).not.toHaveBeenCalled();
    await act(async () => root.render(page('current')));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(lazy.calls).toHaveBeenCalledTimes(1);
    expect(lazy.calls.mock.calls[0]![0]).toBe('current');
    const { signal } = lazy.calls.mock.calls[0]![2];
    expect(signal.aborted).toBe(false);
    expect(mount.querySelector('pre[data-highlight=ready] code')?.textContent).toBe('current');
    await act(async () => root.render(null));
    expect(signal.aborted).toBe(true);
  } finally {
    lazy.loaded.resolve();
    await act(async () => root.unmount());
    mount.remove();
    vi.unstubAllGlobals();
  }
});
