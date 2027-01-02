import { useState } from 'react';
import type {} from '@mui/material/themeCssVarsAugmentation';
import { createRoot } from 'react-dom/client';
import CssBaseline from '@mui/material/CssBaseline';
import { FilterToolbar, type FilterValues } from '../../src/components/admin-filters/filter-toolbar.js';
import { ComparisonScale } from '../../src/components/table/index.js';
import { Button, ButtonBase, Chip, MenuItem, PrismThemeProvider, Stack, Tab, Tabs, TextField } from '../../src/ui/index.js';
import { createPrismTheme, iconFocusRingProps } from '../../src/theme/index.js';
import { CompactControls } from '../../examples/compact-controls.js';
import { PositionStrip } from '../../examples/position-strip.js';

const query = new URLSearchParams(location.search);
const mode = query.get('mode') === 'dark' ? 'dark' : 'light';
const locale = query.get('locale') === 'en' ? 'en' : 'ru';

function Scale() {
  const [reversed, setReversed] = useState(false);
  const ru = locale === 'ru';
  const rows = [
    { id: 'zero', label: ru ? 'Минимум' : 'Minimum', value: 0, shape: 'circle' },
    {
      id: 'a',
      label: ru ? 'Предварительная обработка запроса' : 'Preliminary request preprocessing',
      value: 12,
      shape: 'square',
    },
    { id: 'b', label: ru ? 'ПродолжительностьОбновления' : 'SynchronizationDuration', value: 12, shape: 'diamond' },
    { id: 'max', label: ru ? 'Максимум' : 'Maximum', value: 24, shape: 'triangle' },
    { id: 'missing', label: ru ? 'Резерв' : 'Fallback', value: null, shape: 'circle' },
  ] as const;
  return (
    <>
      <ComparisonScale
        min={0}
        max={24}
        caption={ru ? 'Время ответа' : 'Response time'}
        unit={ru ? 'мс' : 'ms'}
        missingLabel={ru ? 'Нет данных' : 'No data'}
        rows={reversed ? [...rows].reverse() : rows}
      />
      <button onClick={() => setReversed(!reversed)}>Reverse</button>
    </>
  );
}

function Filters() {
  const [values, setValues] = useState<FilterValues>({ countMin: '1200', countMax: '3500' });
  return (
    <section aria-label="Shipment filters">
      <FilterToolbar
        filters={[
          { key: 'count', type: 'number-range', label: 'Number of items per shipment' },
          { key: 'ready', type: 'boolean', label: 'Show only items available for immediate shipping' },
        ]}
        values={values}
        onChange={setValues}
        resetLabel="Clear all filters"
        total={1234567890123456}
        resultsLabel={count => `${count} results`}
      />
    </section>
  );
}

function FormControls() {
  return (
    <Stack data-testid="form-controls" spacing={2} sx={{ p: 2 }}>
      {(['small', 'medium'] as const).map(size => (
        <Stack key={size} spacing={2} direction={{ xs: 'column', sm: 'row' }} sx={{ alignItems: 'center' }}>
          {(['outlined', 'filled', 'standard'] as const).map(variant => (
            <TextField key={variant} size={size} variant={variant} fullWidth select label="Группа" defaultValue="one">
              <MenuItem value="one">Первая</MenuItem>
            </TextField>
          ))}
          <Button size={size} sx={{ flexShrink: 0 }} variant="contained">Поиск</Button>
          <Button size={size} sx={{ flexShrink: 0 }} variant="outlined">Сброс</Button>
          <Chip size={size} variant="outlined" label="Фильтр" />
        </Stack>
      ))}
    </Stack>
  );
}

createRoot(document.querySelector('main')!).render(
  <PrismThemeProvider theme={createPrismTheme({ mode })} defaultMode={mode} storageManager={null}>
    <CssBaseline />
    {query.has('form') && <FormControls />}
    {query.has('form') && <Filters />}
    <CompactControls locale={locale} />
    <ButtonBase data-testid="no-icon" {...iconFocusRingProps()}>
      Fallback
    </ButtonBase>
    {[1, 18, 19, 24, 25].map((count) => (
      <PositionStrip
        key={count}
        count={count}
        current={count === 18 ? undefined : Math.ceil(count / 2)}
        locale={locale}
      />
    ))}
    <Scale />
    <Tabs aria-label="Status" variant="scrollable" value="Current">
      {['All', 'Current', 'Drafts', 'Suspended', 'Archive'].map((name) => (
        <Tab key={name} label={name} value={name} />
      ))}
    </Tabs>
  </PrismThemeProvider>
);
