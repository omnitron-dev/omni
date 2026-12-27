import { useRef, useState } from 'react';
import { usePrismContext } from '../../../src/core/context';
import { ResearchComparison } from '../../../src/components/research';
import { ResearchEditor, type ResearchEditorHandle } from '../../../src/components/research-editor';
export function ResearchTestPage() {
  const editor = useRef<ResearchEditorHandle>(null);
  const [locked, setLocked] = useState(false),
    [saved, setSaved] = useState('');
  const { theme, setMode } = usePrismContext();
  const count = Math.min(2000, Number(new URLSearchParams(location.search).get('blocks')) || 0);
  const source = count
    ? Array.from({ length: count }, (_, i) => `Statement ${i}: precise source with Unicode Ω and 😀.`).join('\n\n')
    : 'First statement.\r\n\r\n$$\nx^2+y^2=z^2\n$$\n\nThird statement.\n';
  return (
    <main style={{ padding: 16 }}>
      <h1>Research editor acceptance</h1>
      <label>
        <input type="checkbox" checked={locked} onChange={(e) => setLocked(e.target.checked)} />
        Read only
      </label>
      <label>
        <input
          type="checkbox"
          checked={theme.palette.mode === 'dark'}
          onChange={(e) => setMode(e.target.checked ? 'dark' : 'light')}
        />
        Dark theme
      </label>
      <ResearchComparison
        before="a x b y."
        after="a 🐦 b ."
        changes={[
          { fromA: 2, toA: 3, fromB: 2, toB: 4 },
          { fromA: 6, toA: 7, fromB: 7, toB: 7 },
        ]}
      />
      <ResearchEditor ref={editor} initialSource={source} readOnly={locked} />
      <button type="button" onClick={() => setSaved(editor.current!.getSnapshot().getSource())}>
        Capture source
      </button>
      <label>
        Captured source
        <textarea aria-label="Captured source" value={saved} readOnly style={{ width: '100%', minHeight: 100 }} />
      </label>
      <output data-testid="captured-json" hidden>
        {JSON.stringify(saved)}
      </output>
    </main>
  );
}
