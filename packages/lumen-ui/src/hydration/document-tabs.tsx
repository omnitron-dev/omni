import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Tabs } from '@omnitron-dev/prism/components/tabs';

interface DocumentPanel {
  section: HTMLElement;
  heading: HTMLElement;
  value: string;
}

interface TabPreference { key: string; value: string }
const syncEvent = 'lumen:document-tab-change';

function shareSelection(group: HTMLElement, value: string) {
  const key = group.dataset.syncKey;
  if (key) group.ownerDocument.dispatchEvent(new CustomEvent<TabPreference>(syncEvent, { detail: { key, value } }));
}

function fragmentTarget(doc: Document): HTMLElement | null {
  const hash = doc.defaultView?.location.hash;
  if (!hash) return null;
  try { return doc.getElementById(decodeURIComponent(hash.slice(1))); } catch { return null; }
}

function initialSelection(group: HTMLElement, panels: DocumentPanel[]): number {
  const doc = group.ownerDocument;
  const { syncKey } = group.dataset;
  // The strip is a sibling of the static panels. Hiding the one the reader
  // has already entered would lose focus before the first interactive paint.
  for (const target of [doc.activeElement, fragmentTarget(doc)]) {
    if (!target) continue;
    const own = panels.findIndex(panel => panel.section.contains(target));
    if (own >= 0) return own;
    // A matching group may mount in the same commit, before either strip
    // has published its active value.
    if (!syncKey) continue;
    const other = target.closest<HTMLElement>('.lumen-tabs > .lumen-tab-item');
    if (other?.parentElement?.dataset.syncKey !== syncKey) continue;
    const shared = panels.findIndex(panel => panel.value === other.dataset.value);
    if (shared >= 0) return shared;
  }
  if (!syncKey) return 0;
  const peer = Array.from(doc.querySelectorAll<HTMLElement>('.lumen-tabs[data-active-value]'))
    .find(item => item !== group && item.dataset.syncKey === syncKey);
  return Math.max(0, panels.findIndex(panel => panel.value === peer?.dataset.activeValue));
}

/** Enhance just the controls. Panel DOM belongs to the document, including its links and islands. */
export function DocumentTabs(): React.JSX.Element {
  const strip = useRef<HTMLDivElement>(null);
  const instance = useId();
  const [panels, setPanels] = useState<DocumentPanel[]>([]);
  const [selected, setSelected] = useState(0);
  const group = strip.current?.closest<HTMLElement>('.lumen-tabs');
  const syncKey = group?.dataset.syncKey;

  useLayoutEffect(() => {
    const container = strip.current?.closest<HTMLElement>('.lumen-tabs');
    if (!container) return;
    const sections = Array.from(container.querySelectorAll<HTMLElement>(':scope > .lumen-tab-item'));
    const items: DocumentPanel[] = [];
    for (const section of sections) {
      const heading = section.querySelector<HTMLElement>(':scope > .lumen-tab-label');
      if (!heading) return;
      items.push({ section, heading, value: section.dataset.value ?? heading.textContent ?? '' });
    }
    const index = initialSelection(container, items);
    const active = items[index];
    // Already interactive peers may have mounted before the user entered this panel.
    if (active?.section.contains(container.ownerDocument.activeElement)) shareSelection(container, active.value);
    setSelected(index);
    setPanels(items);
  }, []);

  useLayoutEffect(() => {
    const tabs = strip.current?.querySelectorAll<HTMLElement>('[role="tab"]');
    if (!group || !panels.length || tabs?.length !== panels.length) return undefined;
    panels.forEach(({ section, heading }, index) => {
      const tab = tabs[index]!;
      section.id = `${instance}-panel-${index}`;
      section.setAttribute('role', 'tabpanel');
      section.setAttribute('aria-labelledby', tab.id);
      section.tabIndex = 0;
      tab.setAttribute('aria-controls', section.id);
      heading.hidden = true;
      section.hidden = index !== selected;
    });
    group.dataset.activeValue = panels[selected]!.value;
    return () => {
      delete group.dataset.activeValue;
      for (const { section, heading } of panels) {
        section.hidden = false;
        heading.hidden = false;
        for (const attribute of ['id', 'role', 'aria-labelledby', 'tabindex']) section.removeAttribute(attribute);
      }
    };
  }, [group, instance, panels, selected]);

  useEffect(() => {
    if (!group || !panels.length) return undefined;
    const doc = group.ownerDocument;
    const onSync = (event: Event) => {
      const choice = (event as CustomEvent<TabPreference>).detail;
      if (!choice || choice.key !== syncKey) return;
      const index = panels.findIndex(item => item.value === choice.value);
      if (index >= 0) setSelected(index);
    };
    const onHashChange = () => {
      const anchor = fragmentTarget(doc);
      const index = panels.findIndex(item => anchor && item.section.contains(anchor));
      if (index >= 0) {
        setSelected(index);
        shareSelection(group, panels[index]!.value);
      }
    };
    if (syncKey) doc.addEventListener(syncEvent, onSync);
    doc.defaultView?.addEventListener('hashchange', onHashChange);
    return () => {
      if (syncKey) doc.removeEventListener(syncEvent, onSync);
      doc.defaultView?.removeEventListener('hashchange', onHashChange);
    };
  }, [group, panels, syncKey]);

  function select(value: string) {
    const index = Number(value);
    setSelected(index);
    if (group) shareSelection(group, panels[index]!.value);
  }

  return <div ref={strip}>{panels.length > 0 && <Tabs
    aria-label={group?.dataset.label || panels.map(item => item.heading.textContent).join(' / ')}
    tabs={panels.map((item, index) => ({ label: item.heading.textContent ?? item.value, value: String(index) }))}
    value={String(selected)}
    onChange={select}
    selectionFollowsFocus
    variant="scrollable"
    scrollButtons="auto"
  />}</div>;
}

