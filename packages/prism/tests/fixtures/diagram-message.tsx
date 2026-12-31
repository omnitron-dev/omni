import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ResearchDiagram } from '../../src/components/research/diagram.js';
import { defaultResearchLabels } from '../../src/components/research/document.js';

function Message() {
  const [source, setSource] = useState('');
  return <>
    <textarea aria-label="Diagram" value={source} onChange={event => setSource(event.target.value)} />
    <ResearchDiagram engine="mermaid" labels={defaultResearchLabels} source={source} embeddedMedia="text" />
  </>;
}
createRoot(document.querySelector('main')!).render(<Message />);
