import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { CodeBlock, ComponentExample } from '../src/blocks/index.js';
import { getCodeCopyLabels } from '../src/blocks/copy-code.js';
import { LumenShell } from '../src/hydration/index.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('uses the language of the site, preserving individual label overrides', () => {
  const locales = ['en-US', 'ru-RU', 'uk-UA', 'fr-FR', 'de-AT', 'es-MX', 'ja-JP', 'zh-Hans'];
  const translations = locales.map(tag => getCodeCopyLabels(tag));
  for (const key of ['copy', 'copied', 'copyFailed'] as const)
    expect(new Set(translations.map(labels => labels[key])).size).toBe(8);
  expect(getCodeCopyLabels('fi')).toEqual(translations[0]);
  expect(getCodeCopyLabels('ru', { copied: 'Готово' })).toEqual({ ...translations[1], copied: 'Готово' });
});

it('enhances a static layout and a live example once and cleans up after repeated mounts', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const source = '\tlet title = "a < b";  \n';
  const page = document.createElement('main');
  page.innerHTML = renderToStaticMarkup(<>
    <CodeBlock code={source} labels={{ copy: 'Example', copied: 'Done' }} />
    <CodeBlock code="private" copyable={false} />
    <CodeBlock code="" />
    <ComponentExample title="Demo" code="demo()"><div /></ComponentExample>
    <article className="lumen-doc"><pre><code>plain text</code></pre></article>
    <pre><code>outside</code></pre>
  </>);
  const mount = document.createElement('div');
  document.body.append(page, mount);
  expect(page.querySelector('button')).toBeNull();
  const root = createRoot(mount);
  try {
    await act(async () => root.render(<React.StrictMode>
      <LumenShell locale="de" /><LumenShell locale="de" />
    </React.StrictMode>));
    expect(page.querySelectorAll('button')).toHaveLength(3);
    const sample = page.querySelector<HTMLButtonElement>('button[aria-label="Example"]')!;
    expect(sample.closest('pre')).toBeNull();
    await act(async () => sample.click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(source);
    expect(page.querySelector('[role=status]')?.textContent).toBe('Done');
    expect(page.querySelector('details button')?.getAttribute('aria-label')).toBe('Code kopieren');
    expect(page.querySelector('article pre button')).toBeTruthy();
    expect(page.querySelector('code')?.textContent).toBe(source);
  } finally {
    await act(async () => root.unmount());
  }
  expect(page.querySelector('button, [data-lumen-copy-host]')).toBeNull();
});

it('ignores a delayed clipboard result after replacing the example', async () => {
  let resolve!: () => void;
  const writeText = vi.fn().mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  const render = (code: string) => <LumenShell><CodeBlock code={code} /></LumenShell>;
  try {
    await act(async () => root.render(render('before')));
    await act(async () => mount.querySelector('button')!.click());
    await act(async () => root.render(render('after')));
    await act(async () => resolve());
    expect(mount.querySelectorAll('button')).toHaveLength(1);
    expect(mount.querySelector('.lumen-code-copy')?.getAttribute('data-state')).toBe('idle');
    await act(async () => mount.querySelector('button')!.click());
    expect(writeText.mock.calls).toEqual([['before'], ['after']]);
  } finally {
    await act(async () => root.unmount());
  }
});
