import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import { createPrismTheme } from '../../src/theme/create-theme.js';
import { DurationPicker } from '../../src/components/duration-picker/duration-picker.js';

function Review() {
  const medium = location.search === '?medium';
  const [duration, setDuration] = useState<number | null>(3 * 3600);
  const [valid, setValid] = useState(true);
  return (
    <form onSubmit={event => { event.preventDefault(); document.title = String(duration); }}>
      {medium && <CssBaseline />}
      <DurationPicker size={medium ? 'medium' : 'small'} value={duration} onChange={setDuration} onValidityChange={setValid}
        labels={{ title: 'Срок', amount: 'Количество', unit: 'Единица', hours: 'Часы', days: 'Дни',
          weeks: medium ? 'Календарные недели' : 'Недели', custom: 'Свой срок', invalidAmount: 'Введите целое число от 1 до 9999.',
          presets: { '1h': '1 час', '6h': '6 часов', '1d': 'День', '7d': 'Неделя', '30d': '30 дней', permanent: 'Бессрочно' } }} />
      <button type="submit" disabled={!valid}>Подтвердить</button>
    </form>
  );
}

createRoot(document.querySelector('main')!).render(<ThemeProvider theme={createPrismTheme()}><Review /></ThemeProvider>);
