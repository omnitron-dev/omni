import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { CodeBlock, ComponentExample } from '../src/blocks/index.js';
import { getCodeCopyLabels } from '../src/blocks/copy-code.js';
import { LumenShell } from '../src/hydration/index.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function mutate(change: () => void) {
  await act(async () => {
    change();
    // Deliver document mutations before React flushes the portal update.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });
}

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

it('keeps a literal tail compact across example changes without normalizing Unicode or line endings', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  const render = async (code: string, language: string) => {
    await act(async () => root.render(
      <ComponentExample title="Demo" code={code} language={language}><div /></ComponentExample>
    ));
    mount.querySelector('details')!.open = true;
    await act(async () => { await vi.dynamicImportSettled(); });
    const element = mount.querySelector('pre code')!;
    expect(element.textContent).toBe(code);
    await act(async () => mount.querySelector<HTMLButtonElement>('details button')!.click());
    expect(writeText).toHaveBeenLastCalledWith(code);
    return element;
  };
  try {
    const endings = ['\n', '\r\n', '\r'];
    const snippet = Array.from({ length: 2600 }, (_, i) =>
      (i < 400 ? 'const value' + i + ' = ' + i + ';' : '// хвост 🌐 ' + i) + (i === 2599 ? '' : endings[i % 3])
    ).join('');
    const highlighted = await render(snippet, 'ts');
    expect(highlighted.closest('pre')?.dataset.highlight).toBe('ready');
    expect(highlighted.querySelector('span[style]')).toBeTruthy();
    const tail = snippet.slice(snippet.indexOf('// хвост'));
    expect(highlighted.lastChild?.nodeValue).toBe(tail);
    const tailSpans = Array.from(highlighted.children).filter(el => el.textContent?.includes('хвост')).length;
    const plain = await render('⟨π⟩\r\nПривет 🌐\n\t<raw>\r', 'custom-language');
    expect(plain.closest('pre')?.dataset.highlight).toBe('plain');
    expect({ tailSpans, plainElements: plain.childElementCount }).toEqual({ tailSpans: 0, plainElements: 0 });
    expect(plain.childNodes).toHaveLength(1);
    const restored = await render(snippet, 'ts');
    expect(restored.querySelector('span[style]')).toBeTruthy();
    expect(restored.lastChild?.nodeValue).toBe(tail);
  } finally {
    await act(async () => root.unmount());
  }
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

it('copies the current document when a static example keeps its toolbar but replaces its source', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const page = document.createElement('main');
  page.innerHTML = renderToStaticMarkup(<CodeBlock code="old document" />);
  const mount = document.createElement('div');
  document.body.append(page, mount);
  const root = createRoot(mount);
  try {
    await act(async () => root.render(<LumenShell />));
    const replacement = document.createElement('pre');
    replacement.innerHTML = '<code>new document</code>';
    await mutate(() => page.querySelector('pre')!.replaceWith(replacement));
    await act(async () => page.querySelector('button')!.click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith('new document');
    await mutate(() => replacement.setAttribute('data-lumen-copy', 'false'));
    expect(page.querySelector('button')).toBeNull();
    await mutate(() => replacement.removeAttribute('data-lumen-copy'));
    expect(page.querySelectorAll('button')).toHaveLength(1);
    await mutate(() => replacement.remove());
    expect(page.querySelector('button')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('skips unrelated code blocks on DOM removal and retires only detached copy controls', async () => {
  const page = document.createElement('article');
  page.className = 'lumen-doc';
  page.innerHTML = '<p>temporary</p>' + '<section><pre><code>sample</code></pre></section>'.repeat(32);
  const mount = document.createElement('div');
  document.body.append(page, mount);
  const root = createRoot(mount);
  try {
    await act(async () => root.render(<LumenShell />));
    expect(page.querySelectorAll('button')).toHaveLength(32);
    const reads = vi.fn();
    const connected = Object.getOwnPropertyDescriptor(Node.prototype, 'isConnected')!.get!;
    for (const block of page.querySelectorAll('pre')) {
      Object.defineProperty(block, 'isConnected', { get() { reads(); return connected.call(this); } });
    }
    await mutate(() => page.querySelector('p')!.remove());
    expect(reads).not.toHaveBeenCalled();
    const detached = page.querySelector('section')!;
    const button = detached.querySelector('button');
    await mutate(() => page.append(detached));
    expect(detached.querySelector('button')).toBe(button);
    await mutate(() => detached.setAttribute('contenteditable', 'true'));
    expect(detached.querySelector('button')).toBeNull();
    await mutate(() => detached.removeAttribute('contenteditable'));
    expect(detached.querySelectorAll('button')).toHaveLength(1);
    await mutate(() => detached.remove());
    expect(detached.querySelector('[data-lumen-copy-host]')).toBeNull();
    expect(page.querySelectorAll('button')).toHaveLength(31);
    await mutate(() => page.append(detached));
    expect(detached.querySelectorAll('button')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
  }
});
