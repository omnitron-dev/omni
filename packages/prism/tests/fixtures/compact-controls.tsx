import { useState } from 'react';
import type {} from '@mui/material/themeCssVarsAugmentation';
import { createRoot } from 'react-dom/client';
import CssBaseline from '@mui/material/CssBaseline';
import { ComparisonScale } from '../../src/components/table/index.js';
import { ButtonBase, PrismThemeProvider, Tab, Tabs } from '../../src/ui/index.js';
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

createRoot(document.querySelector('main')!).render(
  <PrismThemeProvider theme={createPrismTheme({ mode })} defaultMode={mode} storageManager={null}>
    <CssBaseline />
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
