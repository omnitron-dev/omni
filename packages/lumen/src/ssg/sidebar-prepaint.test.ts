// @vitest-environment node
import React from 'react';
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';
import { parseDocument } from '@omnitron-dev/lumen-ast';
import { DocSidebar } from '@omnitron-dev/prism/components/doc-layout';
import { PrismThemeScript } from '@omnitron-dev/prism/core';
import { renderDocumentHtml } from './render-html.js';

it('reveals the native current link on the first frame with the client still blocked', async () => {
  const ast = await parseDocument('# Article');
  const title = 'Guide </script><script>unsafe()</script>';
  const rail = React.createElement(DocSidebar, { title, activeId: 'target', items: [
    { id: 'part', label: 'Part', children: [{ id: 'target', href: '/target', label: 'Target' }] },
  ] });
  const html = await renderDocumentHtml(ast, {
    extraHead: ['<link rel="stylesheet" href="/app.css">'],
    renderLayout: content => React.createElement('main', null,
      React.createElement(PrismThemeScript, { modeStorageKey: 'theme', nonce: 'page' }),
      React.createElement('aside', { style: { overflowY: 'auto' } }, rail), content),
  });
  expect(await renderDocumentHtml(ast)).not.toContain('data-prism-sidebar-init');
  const { window } = new JSDOM(html, { url: 'https://example.test/target#article', runScripts: 'outside-only' });
  try {
    const { document } = window;
    const init = document.head.querySelector('script[data-prism-sidebar-init]')!;
    expect(document.querySelectorAll('script[data-prism-sidebar-init]')).toHaveLength(1);
    expect(init.getAttribute('nonce')).toBe('page');
    expect(init.textContent).not.toContain('unsafe()');
    expect(html.indexOf('data-prism-sidebar-init')).toBeLessThan(html.indexOf('/app.css'));
    const owner = document.querySelector('aside')!;
    const row = owner.querySelector('a[aria-current="page"]')!;
    expect(row.getAttribute('href')).toBe('/target');
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 640 });
    Object.defineProperties(owner, { clientHeight: { value: 200 }, scrollHeight: { value: 1000 } });
    row.getBoundingClientRect = () => new window.DOMRect(0, 590 - owner.scrollTop, 100, 20);
    const frames: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (fn: FrameRequestCallback) => frames.push(fn);
    const scope = 'prism:doc-sidebar:' + JSON.stringify(['en', title, 'part']);
    let type = 'navigate';
    Object.defineProperty(window.performance, 'getEntriesByType', { value: () => [{ type }] });
    const paint = (expected: number) => {
      delete owner.dataset.prismSidebarReady;
      window.eval(init.textContent!);
      frames.shift()!(0);
      expect(owner.scrollTop).toBe(expected);
      expect(window.scrollY).toBe(0);
      expect(owner.querySelector('a')).toBe(row);
    };
    paint(410);
    owner.scrollTop = 0;
    window.sessionStorage.setItem(scope, '480');
    paint(480);
    type = 'back_forward';
    owner.scrollTop = 0;
    window.sessionStorage.setItem(scope + ':/target', '540');
    paint(540);
    owner.scrollTop = 56;
    paint(56);
    owner.scrollTop = 0;
    row.id = 'current';
    window.history.replaceState(null, '', '#current');
    paint(0);
    window.history.replaceState(null, '', '#article');
    row.focus();
    paint(0);
    expect(document.activeElement).toBe(row);
  } finally {
    window.close();
  }
});
