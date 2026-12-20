import React, { useEffect, useState, type ReactNode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import createCache from '@emotion/cache';
import { CacheProvider, ClassNames, Global } from '@emotion/react';

// Keep SSR caches per render. Evaluate the browser cache before any React mount.
const browserCache = typeof document === 'undefined' ? undefined : createCache({ key: 'rail' });
// Both the component and each individual Global must exceed the SSG threshold.
const swatches = Object.fromEntries(Array.from({ length: 24 }, (_, i) =>
  ['--swatch-' + i, 'rgb(' + i + ', 40, 80)']));

function ReadingPane() {
  const [cache] = useState(() => browserCache ?? createCache({ key: 'rail' }));
  const [middle, setMiddle] = useState('blue');
  const [count, setCount] = useState(3);
  useEffect(() => { document.body.dataset.ready = 'yes'; }, []);
  return <CacheProvider value={cache}>
    {['red', middle, 'red'].slice(0, count).map((color, index) => <Global key={index}
      styles={{ '#rail': { ...swatches, '--ink': color, '--inset': '20px' } }} />)}
    <ClassNames>{({ css }) => <div id="rail" tabIndex={0} className={css({
      ...swatches, width: 200, height: 84, overflow: 'auto', color: 'var(--ink, green)',
      border: '2px solid currentColor', paddingInline: 'var(--inset, 0px)',
    })}>
      <table style={{ width: 560 }}><tbody><tr><td>Wide reference table</td></tr></tbody></table>
    </div>}</ClassNames>
    <button onClick={() => setMiddle('purple')}>Change middle</button>
    <button onClick={() => setCount(current => current - 1)}>Remove last</button>
  </CacheProvider>;
}

export function Layout({ children }: { children: ReactNode }) {
  return <>
    <link rel="icon" href="data:," />
    <div style={{ height: 850 }} />
    <div id="example"><ReadingPane /></div>
    <div style={{ height: 850 }} />
    {children}
  </>;
}

if (typeof window !== 'undefined') {
  hydrateRoot(document.getElementById('example')!, <ReadingPane />);
}
