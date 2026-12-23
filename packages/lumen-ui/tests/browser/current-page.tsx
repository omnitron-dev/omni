import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LumenNavbar, preventCurrentPageNavigation } from '@omnitron-dev/lumen-ui/layout';
import { LumenShell } from '@omnitron-dev/lumen-ui/runtime';
import { Drawer } from '@omnitron-dev/prism/components';
import { ListItemButton } from '@omnitron-dev/prism/ui';

function Navigation() {
  const [count, setCount] = useState(0);
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return <>
    <button onClick={() => setCount(value => value + 1)}>Count {count}</button>
    <a id="hydrated" href="/manual/en/topic/" aria-current="page" onClick={preventCurrentPageNavigation}>
      <span>Hydrated page</span>
    </a>
    <button ref={opener} onClick={() => setOpen(true)}>Open drawer</button>
    <Drawer open={open} onClose={() => setOpen(false)} returnFocusRef={opener}>
      <ListItemButton component="a" href="/manual/en/topic" aria-current="page" onClick={event => {
        if (preventCurrentPageNavigation(event, { trailingSlash: 'ignore' })) setOpen(false);
      }}>
        <span>Mobile topic</span>
      </ListItemButton>
    </Drawer>
    <LumenNavbar title="" items={[{ label: 'Group', items: [
      { label: 'Repeat', to: '/manual/en/topic/', active: true },
    ] }]} />
  </>;
}

createRoot(document.getElementById('root')!).render(
  <LumenShell theme="light" currentPath="/manual/en/topic/"><Navigation /></LumenShell>
);
