import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Markdown } from '../../src/components/content-renderer/markdown.js';
import '../../src/components/research/research.css';

function Message() {
  const [content, setContent] = useState('Plain message');
  const [math, setMath] = useState(false);
  return (
    <>
      <textarea aria-label="Message" value={content} onChange={event => setContent(event.target.value)} />
      <label><input type="checkbox" checked={math} onChange={event => setMath(event.target.checked)} />Math</label>
      <article><Markdown compact math={math} embeddedMedia="text">{content}</Markdown></article>
    </>
  );
}

createRoot(document.querySelector('main')!).render(<Message />);
