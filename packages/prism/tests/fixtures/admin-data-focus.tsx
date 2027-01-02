import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ThemeProvider } from '@mui/material/styles';
import Button from '@mui/material/Button';
import { createPrismTheme } from '../../src/theme/create-theme.js';
import { AdminDataTable } from '../../src/components/admin-filters/admin-data-table.js';
import { ConfirmDialog } from '../../src/components/confirm-dialog/confirm-dialog.js';
import { Drawer } from '../../src/components/drawer/drawer.js';

const root = createRoot(document.querySelector('main')!);
const rows = [{ id: 'a', group: 'one' }, { id: 'b', group: 'one' }];
const results = Array.from({ length: 41 }, (_, index) => ({ id: String(index + 1), group: 'results' }));
const theme = createPrismTheme();

function Decision() {
  const [open, setOpen] = useState(false);
  return <>
    <button onClick={() => setOpen(true)}>After table</button>
    <ConfirmDialog mobileSheet open={open} title="Clear list?" content="Discard all entries in the current list?"
      onClose={() => setOpen(false)} onConfirm={() => new Promise<void>((_, reject) => {
        document.title = 'confirm';
        window.addEventListener('refuse', () => reject(Error('Refused')), { once: true });
      })} />
  </>;
}

function ReviewQueue() {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(true);
  const filters = useRef<HTMLButtonElement>(null);
  const obscured = useRef<HTMLButtonElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  return <>
    <div style={{ height: 40, overflow: 'hidden', position: 'relative' }}>
      <button ref={obscured} type="button" style={{ position: 'absolute' }}>Category</button>
      <div aria-hidden style={{ position: 'absolute', inset: 0, background: 'white' }} />
      <div style={{ height: 56 }} />
      <button ref={filters} type="button">All requests</button>
    </div>
    <AdminDataTable
      data={pending ? rows.slice(0, 1) : []}
      viewportRef={viewport} scrollLabel="Pending requests"
      rowKey={row => row.id} page={0} pageSize={20} total={pending ? 1 : 0}
      onPageChange={() => {}}
      columns={[{ key: 'id', header: 'Request', render: () =>
        <button ref={opener} type="button" onClick={() => setOpen(true)}>Review</button> }]}
    />
    <Drawer open={open} width={420} title="Проверка заявки №20270000000001" closeLabel="Закрыть"
      returnFocusRef={opener} fallbackFocusRef={[filters, obscured, viewport]} onClose={() => setOpen(false)}>
      <button type="button" onClick={() => { setPending(false); setOpen(false); }}>Resolve</button>
    </Drawer>
  </>;
}

function DensePager() {
  const [size, setSize] = useState(25);
  return <AdminDataTable dense data={rows.slice(0, 1)} rowKey={row => row.id} scrollLabel="Items"
    columns={[{ key: 'id', header: 'Name', render: row => row.id }]}
    page={0} total={46} pageSize={size} pageSizeOptions={[10, 25, 50]}
    onPageChange={() => {}} onPageSizeChange={setSize} />;
}

function BulkSelection({ ru }: { ru: boolean }) {
  const [keys, setKeys] = useState(new Set<string>());
  return <AdminDataTable selectable selectedKeys={keys} onSelectionChange={setKeys}
    data={rows} rowKey={row => row.id} scrollLabel="Items" total={rows.length} page={0} pageSize={20} onPageChange={() => {}}
    columns={[{ key: 'id', header: 'Name', render: row => row.id }]}
    selectionLabels={{ selectedCount: count => ru ? `Выбрано строк: ${count}` : `${count} rows selected` }}
    bulkActions={selected => <>
      <Button size="small" variant="outlined" onClick={() => { document.title = 'review-' + selected.size; }}>
        {ru ? 'Отправить на проверку' : 'Send for review'}
      </Button>
      <Button size="small" variant="contained" onClick={() => { document.title = 'publish-' + selected.size; }}>
        {ru ? 'Опубликовать выбранные' : 'Publish selected items'}
      </Button>
    </>} />;
}

function render(state: string) {
  if (state.startsWith('bulk-')) {
    const direction = document.documentElement.dir === 'rtl' ? 'rtl' : 'ltr';
    flushSync(() => root.render(<ThemeProvider theme={createPrismTheme({ direction })}>
      <BulkSelection key={state + direction} ru={state === 'bulk-ru'} />
    </ThemeProvider>));
    return;
  }
  if (state === 'review' || state === 'size-dense') {
    flushSync(() => root.render(
      <ThemeProvider theme={theme}>{state === 'review' ? <ReviewQueue /> : <DensePager />}</ThemeProvider>
    ));
    return;
  }
  const wide = state.startsWith('actions');
  const page = ['first', 'middle', 'last'].indexOf(state);
  const data = page >= 0 ? results.slice(20 * page, 20 * (page + 1))
    : state === 'empty' ? [] : state.startsWith('replace') ? [rows[0]!, { id: 'b', group: 'two' }] : rows;
  flushSync(() => root.render(
    <ThemeProvider theme={theme}>
      <AdminDataTable data={data}
        rowKey={row => row.group + '/' + row.id}
        columns={wide ? [
          { key: 'id', header: 'Name', render: row => <div style={{ width: 'var(--item-width, 253px)' }}>{row.id}</div> },
          { key: 'action', header: 'Action', render: row => <Button size="small">{row.id === 'a' ? 'Pause' : 'Publish'}</Button> },
        ] : [{ key: 'id', header: 'Name', render: row => row.id }]}
        loading={state === 'loading'}
        loadError={state === 'partial' ? 'Unavailable-' + 'x'.repeat(40) : undefined}
        page={page >= 0 ? page : state === 'empty' ? 1 : 0} pageSize={20}
        total={page >= 0 ? results.length : state.startsWith('size') ? 2_000_000 : 2}
        onPageChange={index => { document.title = 'page-' + index; }} refreshing={state.endsWith('busy')}
        onPageSizeChange={state.startsWith('size') ? size => { document.title = 'size-' + size; } : undefined}
        selectable={state.startsWith('checks')}
        scrollLabel="Items" onRowClick={row => { document.title = row.group + '/' + row.id; }} />
      {wide && <input aria-label="Next field" />}
      <Decision />
    </ThemeProvider>
  ));
}

window.addEventListener('read', event => render((event as CustomEvent<string>).detail));
render('ready');
