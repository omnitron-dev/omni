import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Global } from '@emotion/react';
import { CopyCode } from '../blocks/copy-code.js';

type Slot = { host: HTMLSpanElement; key: number; code: string; toolbar?: DOMStringMap };
const toolbar = '[data-lumen-copy-slot]';
const frame = '.lumen-code-frame, .lumen-diagram-source';
const blocks = 'pre.lumen-code-block[data-code], .lumen-doc pre, pre[data-lumen-copy]';
const candidate = `${blocks}, ${toolbar}`;
// In a moved subtree the qualifying .lumen-doc can be outside the search root.
// The final candidate and exclusions are checked against the connected node in source().
const subtree = `pre, ${toolbar}`;
const tools = '[data-lumen-copy-host]';
const excluded = '[data-lumen-copy="false"], [contenteditable="true"]';
const outside = `:is(${excluded}, ${frame}, .lumen-diagram)`;
const pending = `:where(${blocks}):not(${outside}, ${outside} *, [data-code=""]):has(> code:not(:empty)):not(:has(> ${tools}))`;
const control = {
  display: 'flex', float: 'inline-end', position: 'sticky', insetInlineStart: 'calc(100% - 32px)',
  width: 32, height: 32, marginBlockStart: '-6px', marginBlockEnd: '2px', marginInlineStart: '8px',
  lineHeight: 1, userSelect: 'none', whiteSpace: 'normal', zIndex: 1,
} as const;
const sourceLayout = { display: 'flow-root', width: 'max-content' } as const;
// Render the same float on the server and client. The host takes its place
// immediately, even if React commits the portal in a subsequent frame.
const styles = {
  '@media screen and (scripting: enabled)': {
    [`${pending}::before`]: { ...control, content: '""', pointerEvents: 'none' },
    [`${pending} > code`]: sourceLayout,
  },
  [`pre > ${tools}`]: { ...control, '@media print': { display: 'none' } },
  [`pre > ${tools} + code`]: sourceLayout,
} as const;

function source(target: HTMLElement) {
  if (!target.isConnected || !target.matches(candidate) || target.closest(excluded)) return '';
  if (target.matches(toolbar)) {
    const code = target.closest(frame)?.querySelector(':scope > pre > code');
    return code && !code.closest(excluded) ? code.textContent ?? '' : '';
  }
  if (target.closest(frame + ', .lumen-diagram')) return '';
  const code = target.querySelector(':scope > code');
  if (!code) return '';
  // Highlighted markup also contains popup text. The emitter already removed
  // compiler directives and preserved tabs, newlines and significant spaces.
  return target.getAttribute('data-code') ?? code.textContent ?? '';
}

/** Enhance the actual static elements, including headers and tab panels.
 * Keep the scrollable pre and its code member in place across island handoff. */
export function DocumentCode(): React.ReactNode {
  const [slots, setSlots] = useState<Slot[]>([]);
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const attached = new Map<HTMLElement, Slot>();
    const owners = new WeakMap<Element, HTMLElement>();
    let sequence = 0;
    function sync(target: HTMLElement) {
      const previous = attached.get(target);
      const code = source(target);
      if (previous && code && previous.host.parentElement === target) {
        if (previous.code === code) return false;
        attached.set(target, { ...previous, code });
        return true;
      }
      if (previous) {
        attached.delete(target);
        owners.delete(previous.host);
        previous.host.remove();
      }
      if (!code || target.querySelector(tools + ', .lumen-code-copy')) return Boolean(previous);
      const host = document.createElement('span');
      host.setAttribute('data-lumen-copy-host', '');
      host.setAttribute('data-pagefind-ignore', '');
      if (target.matches(toolbar)) host.style.display = 'contents';
      target.prepend(host);
      owners.set(host, target);
      attached.set(target, { host, code, key: ++sequence, toolbar: target.matches(toolbar) ? target.dataset : undefined });
      return true;
    }
    for (const target of document.querySelectorAll<HTMLElement>(candidate)) sync(target);
    if (attached.size) setSlots([...attached.values()]);

    const observer = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(records => {
      const changed = new Set<HTMLElement>();
      const removedHost = (node: Element) => {
        const owner = owners.get(node);
        if (owner) changed.add(owner);
      };
      for (const record of records) {
        const target = record.target instanceof Element ? record.target : record.target.parentElement;
        if (target?.closest(tools)) continue;
        const parent = target?.closest('pre');
        if (parent) changed.add(parent.closest(frame)?.querySelector<HTMLElement>(toolbar) ?? parent);
        // Replacing a whole pre mutates its frame, not the original pre.
        if (target?.matches(frame)) {
          const slot = target.querySelector<HTMLElement>(toolbar);
          if (slot) changed.add(slot);
        }
        if (record.type === 'attributes' && target && record.attributeName !== 'data-code') {
          if (target instanceof HTMLElement && target.matches(toolbar)) changed.add(target);
          target.querySelectorAll<HTMLElement>(subtree).forEach(item => changed.add(item));
        }
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.matches(candidate)) changed.add(node);
          node.querySelectorAll<HTMLElement>(subtree).forEach(item => changed.add(item));
        }
        // Visit only removed subtrees. A moved block may already be reattached
        // when this batch arrives, so sync its current placement before retiring it.
        for (const node of record.removedNodes) {
          if (!(node instanceof Element) || !attached.size) continue;
          removedHost(node);
          node.querySelectorAll(tools).forEach(removedHost);
        }
      }
      let update = false;
      for (const element of changed) if (sync(element)) update = true;
      if (update) setSlots([...attached.values()]);
    });
    observer?.observe(document.body, { childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['data-code', 'data-lumen-copy', 'contenteditable'] });
    return () => {
      observer?.disconnect();
      for (const { host } of attached.values()) host.remove();
      attached.clear();
    };
  }, []);

  return <>
    <Global styles={styles} />
    {slots.map(({ host, key, code, toolbar: data }) => createPortal(
      data ? <CopyCode code={code} locale={data.locale}
        labels={{ copy: data.copy, copied: data.copied, copyFailed: data.failed }} /> :
        <CopyCode code={code} />, host, key,
    ))}
  </>;
}
