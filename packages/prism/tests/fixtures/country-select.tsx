import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PrismProvider } from '../../src/core/provider.js';
import { CountrySelect, FlagIcon } from '../../src/components/country-select/index.js';

const locale = location.hash.startsWith('#ru') ? 'ru' : 'en';
const missing = location.hash.endsWith('-missing');
const label = locale === 'ru' ? 'Страна' : 'Country';
const world = locale === 'ru' ? 'Весь мир' : 'Worldwide';
const countries = [
  { iso2: 'fi', en: 'Finland', ru: 'Финляндия' },
  { iso2: 'gb', en: 'United Kingdom', ru: 'Великобритания' },
  { iso2: 'jp', en: 'Japan', ru: 'Япония' },
];
const flag = (iso: string) => iso === 'fi' ? '/broken.svg' : '/flag.svg';

function Picker() {
  const [value, setValue] = useState<string | null>('fi');
  return (
    <div style={{ padding: 12 }}>
      <h1 style={{ fontSize: '1rem' }}>{locale === 'ru' ? 'Регион' : 'Region'}</h1>
      <CountrySelect label={label} value={value} onChange={setValue} options={countries}
        worldwideValue="world" worldwideLabel={world} getOptionLabel={item => item[locale]}
        getFlagSrc={missing ? undefined : flag}
        autocompleteProps={locale === 'ru' ? { openText: 'Открыть', closeText: 'Закрыть', clearText: 'Очистить' } : {}} />
      <div data-testid="standalone">
        <FlagIcon code="fi" src={missing ? undefined : flag('fi')} alt={countries[0]![locale]} />
        <FlagIcon code="jp" src={missing ? undefined : flag('jp')} alt={countries[2]![locale]} />
        <FlagIcon code="jp" src={missing ? undefined : flag('jp')} alt="" />
      </div>
      <button type="button">{locale === 'ru' ? 'Далее' : 'Continue'}</button>
    </div>
  );
}

document.title = label;
document.documentElement.lang = locale;
createRoot(document.querySelector('main')!).render(<PrismProvider mode="light"><Picker /></PrismProvider>);
