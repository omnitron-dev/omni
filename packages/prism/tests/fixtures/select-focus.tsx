import { createRoot } from 'react-dom/client';
import { MenuItem, Select, TextField } from '../../src/ui/index.js';

const menu = { transitionDuration: { enter: 0, exit: 3000 } };
const options = ['A', 'B', 'C'].map(value => <MenuItem key={value} value={value}>{value}</MenuItem>);

createRoot(document.querySelector('main')!).render(
  location.hash === '#field'
    ? <TextField select label="Topic" defaultValue="A" slotProps={{ select: { MenuProps: menu } }}>{options}</TextField>
    : <Select inputProps={{ 'aria-label': 'Topic' }} defaultValue="A" MenuProps={menu}>{options}</Select>
);
