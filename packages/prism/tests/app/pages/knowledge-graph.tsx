import { useMemo, useState } from 'react';
import { Box, Button, Stack } from '@mui/material';
import { usePrismContext } from '../../../src/core/context';
import {
  KnowledgeGraph,
  type KnowledgeSelection,
  type KnowledgeViewport,
} from '../../../src/components/knowledge-graph';

const source = { id: 'source', kind: 'claim', label: 'Исходное утверждение / Source claim' };
const context = { id: 'context', kind: 'definition', label: 'Local context' };
const overview = { entities: [source], relations: [] };
const detail = { entities: [context, source], relations: [] };
const leaf = { entities: [context], relations: [] };

function ControlledMap() {
  const [viewport, setViewport] = useState<KnowledgeViewport>({ x: 24, y: 32, zoom: 1 });
  const [selection, setSelection] = useState<KnowledgeSelection | null>(null);
  const data = viewport.zoom >= 1.45 ? leaf : viewport.zoom > 1.05 ? detail : overview;
  return (
    <Box component="main" sx={{ p: 1 }}>
      <output aria-label="Scale" data-zoom={viewport.zoom}>
        {Math.round(100 * viewport.zoom)}%
      </output>
      <KnowledgeGraph
        data={data}
        viewport={viewport}
        onViewportChange={setViewport}
        selection={selection}
        onSelect={(next) => setSelection(next ?? null)}
        height={360}
      />
    </Box>
  );
}

/** Browser acceptance fixture: repeated roles are separate incidence edges. */
export function KnowledgeGraphTestPage() {
  const [long, setLong] = useState(false),
    [changed, setChanged] = useState(false),
    [removed, setRemoved] = useState(false);
  const { toggleMode } = usePrismContext();
  const data = useMemo(
    () => ({
      entities: [
        { id: 'source', kind: 'claim', label: 'Исходное утверждение / Source claim' },
        {
          id: 'proof',
          kind: 'formalization',
          label: 'Formal judgment',
          badges: [
            {
              label: changed ? 'Premises changed: attributed review required' : 'Proof verified',
              tone: changed ? ('warning' as const) : ('success' as const),
            },
          ],
        },
        { id: 'map', kind: 'interpretation', label: 'Source–formal correspondence' },
      ],
      relations: removed
        ? []
        : [
            {
              id: 'r',
              kind: 'context',
              label: 'Ordered dependency contract',
              inputs: Array.from({ length: 9 }, (_, i) => ({
                entity: i === 1 ? 'proof' : 'source',
                role: `${i + 1}. ${long ? 'Interpretation of a quantified variable / Интерпретация связанной переменной с точной цитатой источника Ω' : 'interpretation'} · context`,
              })),
              outputs: [{ entity: 'map', role: 'owner' }],
            },
          ],
    }),
    [long, changed, removed]
  );
  if (new URLSearchParams(window.location.search).get('viewport') === 'controlled') return <ControlledMap />;
  return (
    <Box component="main" sx={{ p: 2, bgcolor: 'background.paper', color: 'text.primary' }}>
      <h1>Knowledge graph acceptance</h1>
      <Stack direction="row" spacing={1} sx={{ mb: 2 }}>
        <Button onClick={() => setLong((v) => !v)}>Toggle long roles</Button>
        <Button onClick={toggleMode}>Toggle theme</Button>
        <Button onClick={() => setChanged((v) => !v)}>Change proof status</Button>
        <Button onClick={() => setRemoved((v) => !v)}>Toggle relation</Button>
      </Stack>
      <KnowledgeGraph data={data} height={650} />
    </Box>
  );
}
