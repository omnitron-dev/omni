import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { AdminDataTable } from '../../src/components/admin-filters/admin-data-table.js';

const root = createRoot(document.querySelector('main')!);
const rows = [{ id: 'a' }, { id: 'b' }];
const render = (state: string) => flushSync(() => root.render(
  <>
    <AdminDataTable data={state === 'replace' ? [rows[0]!, { id: 'c' }] : rows}
      columns={[{ key: 'id', header: 'Name', render: row => row.id }]}
      page={0} pageSize={20} total={2} onPageChange={() => {}} refreshing={state.endsWith('busy')}
      selectable={state.startsWith('checks')}
      scrollLabel="Items" onRowClick={row => { document.title = row.id; }} />
    <button>After table</button>
  </>
));

window.addEventListener('read', event => render((event as CustomEvent<string>).detail));
render('ready');
