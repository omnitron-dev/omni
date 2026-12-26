import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DocLayout, DocSectionNav } from '@omnitron-dev/lumen-ui/layout';
import { LumenShell } from '@omnitron-dev/lumen-ui/runtime';
import { PrismProvider } from '@omnitron-dev/prism/core';
import { ScrollSpyProvider, ScrollSpySection, DocSectionNav as PrismSectionNav } from '@omnitron-dev/prism/components/doc-layout';

function Nested() {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement>(null);
  return <PrismProvider><ScrollSpyProvider root={root} containerRef={content} headingSelector="">
    <div id="nested-nav"><PrismSectionNav headings={[
      { id: 'nested-first', text: 'Nested first', level: 2 },
      { id: 'nested-last', text: 'Nested last', level: 2 },
    ]} /></div>
    <div id="nested-root" ref={setRoot}><div ref={content}>
      <ScrollSpySection id="nested-first"><div style={{ height: 1000 }}><h2>Nested first</h2></div></ScrollSpySection>
      <ScrollSpySection id="nested-last"><div style={{ height: 80 }}><h2>Nested last</h2></div></ScrollSpySection>
    </div></div>
  </ScrollSpyProvider></PrismProvider>;
}
function Embedded() {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const headings = [
    { id: 'start', title: 'Start', level: 2 },
    { id: 'near', title: 'Near the end', level: 2 },
    { id: 'end', title: 'End', level: 2 },
  ];
  return <PrismProvider>
    <button type="button">Toolbar</button>
    <div role="dialog" aria-label="Help">
      <DocLayout className="embedded" mainRef={setRoot}
        sectionNav={<DocSectionNav headings={headings} root={root} ariaLabel="Article outline" />}>
        <h2 id="start" style={{ height: 880 }}>Start</h2>
        <h2 id="near" style={{ height: 80 }}>Near the end</h2>
        <h2 id="end" style={{ height: 80 }}>End</h2>
      </DocLayout>
    </div>
  </PrismProvider>;
}

const query = new URL(location.href).searchParams;
if (query.has('nested') || query.has('embedded')) {
  for (const selector of ['#toc', '#article', 'footer']) document.querySelector(selector)?.remove();
  createRoot(document.getElementById('root')!).render(query.has('embedded') ? <Embedded /> : <Nested />);
} else {
  createRoot(document.getElementById('root')!).render(<LumenShell theme="light" islands={{ DocSectionNav }} />);
}
