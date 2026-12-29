import { act } from 'react';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { fireEvent, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { SimpleAccordion } from './accordion.js';

it('keeps deep links and distinct labelled regions across SSR, hydration and expansion', async () => {
  const list = (
    <>
      <SimpleAccordion id="billing" title="Details">First</SimpleAccordion>
      <SimpleAccordion title="Details" defaultExpanded>Second</SimpleAccordion>
    </>
  );
  const host = document.createElement('div');
  document.body.appendChild(host);
  let root: Root | undefined;
  try {
    host.innerHTML = renderToString(list);
    const buttons = () => within(host).getAllByRole('button', { name: 'Details' });
    const associations = () => buttons().map((button) => {
      const id = button.getAttribute('aria-controls');
      expect(id).toBeTruthy();
      expect(button.id).toBeTruthy();
      const region = document.getElementById(id!);
      expect(region?.getAttribute('role')).toBe('region');
      expect(region?.getAttribute('aria-labelledby')).toBe(button.id);
      return [button.id, id];
    });
    const ids = associations();
    expect(ids).toHaveLength(2);
    expect(new Set(ids.flat()).size).toBe(4);
    expect(host.querySelector('#billing')?.contains(buttons()[0]!)).toBe(true);
    expect(buttons()[0]!.id).not.toBe('billing');
    const errors: unknown[] = [];
    await act(async () => {
      root = hydrateRoot(host, list, { onRecoverableError: error => { errors.push(error); } });
    });
    expect(errors).toEqual([]);
    expect(associations()).toEqual(ids);
    fireEvent.click(buttons()[0]!);
    expect(buttons()[0]!.getAttribute('aria-expanded')).toBe('true');
    expect(associations()).toEqual(ids);
    expect(host.querySelector('#billing')?.textContent).toContain('First');
  } finally {
    await act(async () => { root?.unmount(); });
    host.remove();
  }
});
