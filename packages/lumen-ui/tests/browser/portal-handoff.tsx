import React from 'react';
import { createRoot } from 'react-dom/client';
import { LumenShell } from '@omnitron-dev/lumen-ui/runtime';

function Menu() {
  const collapsed = new URLSearchParams(window.location.search).has('collapsed');
  return <div data-live="menu">
    <a data-lumen-focus="topic" href="#chapter">Chapter</a>
    <details data-lumen-disclosure="notes"><summary>Notes</summary>Details</details>
    <nav data-lumen-scroll="rail" aria-hidden={collapsed}>
      <div><a data-lumen-focus="index" href="#index" tabIndex={collapsed ? -1 : undefined}>Index</a></div>
    </nav>
  </div>;
}

function Drawer() {
  return <button aria-expanded="false">Open menu</button>;
}

function Neighbor() {
  return <span>Ready</span>;
}

createRoot(document.getElementById('root')!).render(
  <LumenShell disablePrismProvider islands={{ Menu, Drawer, Neighbor }} />,
);
