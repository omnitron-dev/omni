import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { AdminDataTable } from '../../src/components/admin-filters/admin-data-table.js';

const root = createRoot(document.querySelector('main')!);
const rows = [{ id: 'a', group: 'one' }, { id: 'b', group: 'one' }];
const render = (state: string) => flushSync(() => root.render(
  <>
    <AdminDataTable data={state.startsWith('replace') ? [rows[0]!, { id: 'b', group: 'two' }] : rows}
      rowKey={row => row.group + '/' + row.id}
      columns={[{ key: 'id', header: 'Name', render: row => row.id }]}
      page={0} pageSize={20} total={2} onPageChange={() => {}} refreshing={state.endsWith('busy')}
      selectable={state.startsWith('checks')}
      scrollLabel="Items" onRowClick={row => { document.title = row.group + '/' + row.id; }} />
    <button>After table</button>
  </>
));

window.addEventListener('read', event => render((event as CustomEvent<string>).detail));
render('ready');
