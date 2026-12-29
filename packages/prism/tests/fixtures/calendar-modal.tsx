import { createRoot } from 'react-dom/client';
import { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';
import { AdapterDayjs } from '@mui/x-date-pickers/AdapterDayjs';
import { PrismDatePicker } from '../../src/components/date-input/date-input.js';

createRoot(document.getElementById('root')!).render(
  <LocalizationProvider dateAdapter={AdapterDayjs}>
    <main aria-label="Workspace">
      <PrismDatePicker label="Date" value="2025-02-28" invalidText="Invalid date" onChange={() => {}} />
      <button type="button">Other action</button>
    </main>
  </LocalizationProvider>
);
