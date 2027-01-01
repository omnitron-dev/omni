import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { FormProvider, useForm } from 'react-hook-form';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { AdminDataTable } from '../../src/components/admin-filters/admin-data-table.js';
import { FieldSelect } from '../../src/components/field/field-select.js';
import { Table } from '../../src/components/table/table.js';
import { MenuItem, Select, TextField } from '../../src/ui/index.js';

const menu = { transitionDuration: { enter: 0, exit: 3000 } };
const values = ['A', 'B', 'C'];
const options = values.map(value => <MenuItem key={value} value={value}>{value}</MenuItem>);
let changes = 0;
document.title = '0';
function changed() { document.title = String(++changes); }

function Form() {
  const methods = useForm({ defaultValues: { topic: 'A' } });
  return <FormProvider {...methods}>
    <FieldSelect name="topic" label="Topic" options={values.map(value => ({ value, label: value }))}
      rules={{ onChange: changed }} slotProps={{ select: () => ({ MenuProps: menu }) }} />
  </FormProvider>;
}

function PageSize() {
  const [size, setSize] = useState(20);
  const data = [{ id: 'one' }];
  const resize = (next: number) => { changed(); setSize(next); };
  const theme = createTheme({ components: { MuiTablePagination: { defaultProps: { slotProps: { select: { MenuProps: menu } } } } } });
  return <ThemeProvider theme={theme}>
    {location.hash === '#table'
      ? <Table data={data} columns={[{ id: 'id', label: 'Name' }]} paginated onPageChange={() => {}}
          rowsPerPage={size} rowsPerPageOptions={[20, 25]} onRowsPerPageChange={resize} />
      : <AdminDataTable data={data} columns={[{ key: 'id', header: 'Name', render: row => row.id }]}
          page={0} total={1} pageSize={size} pageSizeOptions={[20, 25]} onPageChange={() => {}} onPageSizeChange={resize} />}
  </ThemeProvider>;
}

function Fixture() {
  switch (location.hash) {
    case '#table':
    case '#admin': return <PageSize />;
    case '#form': return <Form />;
    case '#field': return <TextField select label="Topic" defaultValue="A" onChange={changed}
      slotProps={{ select: { MenuProps: menu } }}>{options}</TextField>;
    default: return <Select inputProps={{ 'aria-label': 'Topic' }} defaultValue="A" onChange={changed} MenuProps={menu}>{options}</Select>;
  }
}

createRoot(document.querySelector('main')!).render(<Fixture />);
