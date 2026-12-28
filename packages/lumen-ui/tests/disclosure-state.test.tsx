import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { PortalIslandManager } from '../src/hydration/shell.js';

const mounted: { root: Root; container: HTMLElement }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { root, container } of mounted.splice(0)) {
    await act(async () => root.unmount());
    container.remove();
  }
});

function disclosure(key: string | null, open = false) {
  return `<details${key === null ? '' : ` data-lumen-disclosure="${key}"`}${open ? ' open' : ''}><summary>Source</summary><pre>Complete source</pre></details>`;
}

async function fixture(server: string, client: string) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  container.innerHTML = `<button id="outside">Outside</button><div data-lumen-island="preview" data-component="Preview" data-hydrate="onactivate">${server}</div><div id="runtime"></div>`;
  const root = createRoot(container.querySelector('#runtime')!);
  mounted.push({ root, container });
  const host = container.querySelector<HTMLElement>('[data-lumen-island="preview"]')!;
  await act(async () => root.render(<PortalIslandManager registry={{
    Preview: () => <div dangerouslySetInnerHTML={{ __html: client }} />,
    Nested: () => <span>Nested</span>,
  }} />));
  return {
    container, host,
    activate: () => act(async () => { host.dispatchEvent(new Event('activate')); }),
  };
}

it('preserves independently keyed native disclosures and their focused summary at replacement', async () => {
  const { host, activate } = await fixture(disclosure('first') + disclosure('second', true), disclosure('second') + disclosure('first', true));
  const old = host.querySelector<HTMLDetailsElement>('[data-lumen-disclosure="first"]')!;
  old.open = true;
  host.querySelector<HTMLDetailsElement>('[data-lumen-disclosure="second"]')!.open = false;
  old.querySelector<HTMLElement>('summary')!.focus();
  await activate();
  expect(old.isConnected).toBe(false);
  expect(host.querySelector<HTMLDetailsElement>('[data-lumen-disclosure="first"]')!.open).toBe(true);
  expect(host.querySelector<HTMLDetailsElement>('[data-lumen-disclosure="second"]')!.open).toBe(false);
  expect(document.activeElement).toBe(host.querySelector('[data-lumen-disclosure="first"] > summary'));
});

it('does not move focus back when the reader leaves a pending island', async () => {
  const { container, host, activate } = await fixture(disclosure('source', true), disclosure('source'));
  host.querySelector<HTMLElement>('summary')!.focus();
  const outside = container.querySelector<HTMLButtonElement>('#outside')!;
  outside.focus();
  await activate();
  expect(document.activeElement).toBe(outside);
  expect(host.querySelector<HTMLDetailsElement>('details')!.open).toBe(true);
});

it('does not transfer a nested island disclosure through its parent scope', async () => {
  const nested = (open: boolean) => `<div data-lumen-island="nested" data-component="Nested" data-hydrate="onnever">${disclosure('source', open)}</div>`;
  const { host, activate } = await fixture(disclosure('source', true) + nested(true), disclosure('source') + nested(false));
  await activate();
  const disclosures = [...host.querySelectorAll('details')];
  expect(disclosures.map(item => item.open)).toEqual([true, false]);
});

it.each([
  [disclosure('duplicate', true) + disclosure('duplicate', true), disclosure('duplicate')],
  [disclosure('duplicate', true), disclosure('duplicate') + disclosure('duplicate')],
  [disclosure(null, true), disclosure(null)],
  [disclosure('', true), disclosure('')],
])('does not guess missing or ambiguous disclosure identities (%#)', async (server, client) => {
  const { host, activate } = await fixture(server, client);
  await activate();
  expect([...host.querySelectorAll('details')].some(item => item.open)).toBe(false);
});

it('transfers explicit focus without scrolling, and both offsets before the preview is detached', async () => {
  const { host, activate } = await fixture(
    '<div data-lumen-scroll="grid"><a data-lumen-focus="chapter" href="#x">Chapter</a></div>',
    '<a data-lumen-focus="another" href="#x">Same route</a>' +
    '<div data-lumen-scroll="grid" aria-hidden="false"><a data-lumen-focus="chapter" href="#x">Live</a></div>',
  );
  const source = host.querySelector('div')!;
  Object.defineProperties(source, {
    scrollLeft: { get: () => source.isConnected ? -17 : 0 },
    scrollTop: { get: () => source.isConnected ? 92 : 0 },
  });
  source.querySelector('a')!.focus();
  const spy = vi.spyOn(HTMLElement.prototype, 'focus');
  await activate();
  const live = host.querySelector<HTMLElement>('[data-lumen-scroll="grid"]')!;
  expect(source.isConnected).toBe(false);
  expect(document.activeElement).toBe(live.querySelector('a'));
  expect(spy).toHaveBeenCalledWith({ preventScroll: true });
  expect([live.scrollLeft, live.scrollTop]).toEqual([-17, 92]);
});

it('keeps a focused static menu navigable until focus leaves an island with no live counterpart', async () => {
  const { container, host, activate } = await fixture(
    '<nav><a data-lumen-focus="one" href="/one">One</a><a href="/two">Two</a></nav>',
    '<button aria-expanded="false">Navigation</button>',
  );
  const [one, two] = host.querySelectorAll('a');
  one!.focus();
  await activate();
  expect(document.activeElement).toBe(one);
  expect(host.querySelector('button')).toBeNull();
  await act(async () => two!.focus());
  expect(document.activeElement).toBe(two);
  expect(host.querySelector('button')).toBeNull();
  const outside = container.querySelector<HTMLButtonElement>('#outside')!;
  await act(async () => outside.focus());
  expect(document.activeElement).toBe(outside);
  expect(host.querySelector('a')).toBeNull();
  expect(host.querySelector('button')?.textContent).toBe('Navigation');
});

it('hands a keyed summary to a different control without guessing the disclosure state', async () => {
  const { host, activate } = await fixture(
    '<details><summary data-lumen-focus="section">Section</summary></details>',
    '<button data-lumen-focus="section" aria-expanded="true">Section</button>',
  );
  host.querySelector('summary')!.focus();
  await activate();
  expect(document.activeElement).toBe(host.querySelector('button'));
  expect(host.querySelector('button')!.getAttribute('aria-expanded')).toBe('true');
});

const row = '<button data-lumen-focus="row" data-lumen-scroll="row">Row</button>';
const nested = '<div data-lumen-island="nested" data-component="Nested" data-hydrate="onnever">' + row + '</div>';
it.each([
  [row + row, row],
  [row, row + row],
  [nested, row],
  [row, nested],
  [row, row.replace('<button', '<button disabled')],
  [row, row.replace('<button', '<button hidden')],
  [row, row.replace('<button', '<button aria-hidden="true"')],
  [row, `<nav aria-hidden="true">${row}</nav>`],
  [row, `<nav aria-hidden="TRUE"><div aria-hidden="false">${row}</div></nav>`],
])('never steals focus for duplicate, nested, or unavailable targets (%#)', async (server, client) => {
  const { host, activate, container } = await fixture(server, client);
  const original = host.querySelector('button')!;
  original.focus();
  original.scrollLeft = 38;
  await activate();
  expect(original.isConnected).toBe(true);
  expect(document.activeElement).toBe(original);
  await act(async () => container.querySelector<HTMLButtonElement>('#outside')!.focus());
  expect(original.isConnected).toBe(false);
  if (!client.includes('disabled') && !client.includes('hidden')) {
    expect([...host.querySelectorAll('button')].every(item => item.scrollLeft === 0)).toBe(true);
  }
});
