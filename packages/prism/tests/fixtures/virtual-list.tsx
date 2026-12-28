import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { VirtualList } from '../../src/components/virtual-list/index.js';

const getKey = (id: number) => id;

function Probe() {
  const [items, setItems] = useState(() => Array.from({ length: 100 }, (_, id) => id));
  const [loads, setLoads] = useState(0);
  return (
    <>
      <VirtualList items={items} getKey={getKey} maxHeight={240} onEndReached={() => setLoads((n) => n + 1)}>
        {(id) => <div style={{ height: 48 }}>Row {id}</div>}
      </VirtualList>
      <output>{loads}</output>
      <button onClick={() => setItems([...items, items.length])}>Append</button>
    </>
  );
}

createRoot(document.querySelector('main')!).render(<Probe />);
