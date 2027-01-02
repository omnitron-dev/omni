import { useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { CountrySelect, FlagIcon } from './index.js';

const first = 'data:image/png;base64,AA==';
const next = 'data:image/png;base64,AQ==';
const countries = [
  { iso2: 'fi', en: 'Finland', ru: 'Финляндия' },
  { iso2: 'jp', en: 'Japan', ru: 'Япония' },
];

afterEach(cleanup);

it('exposes only the selected label in static pages with and without a flag URL', () => {
  const flags: string[] = [];
  for (const src of [undefined, first]) {
    const html = renderToStaticMarkup(<CountrySelect options={countries} value="fi" label="Country"
      onChange={() => {}} getFlagSrc={src ? () => src : undefined} />);
    expect(html).toContain('value="Finland"');
    expect(html).not.toMatch(/(?:alt|aria-label)="(?:Finland|FI)"/);
    // Snapshot only the public semantics, excluding generated styles and SVG drawing details.
    const page = document.createElement('template');
    page.innerHTML = html;
    const icon = page.content.querySelector('.MuiInputAdornment-root :is(img, svg)')!;
    const frame = icon.parentElement!;
    frame.replaceChildren(icon);
    icon.replaceChildren();
    for (const node of [frame, icon]) {
      for (const attr of node.getAttributeNames()) {
        if (!/^(alt|aria-.*|focusable|role|tabindex)$/.test(attr)) node.removeAttribute(attr);
      }
    }
    flags.push(frame.outerHTML);
  }
  expect(flags).toMatchInlineSnapshot(`
    [
      "<span aria-hidden="true"><svg aria-hidden="true" focusable="false"></svg></span>",
      "<span aria-hidden="true"><img alt=""></span>",
    ]
  `);
});

it.each([
  { alt: 'Finland', name: 'Finland' },
  { alt: undefined, name: 'FI' },
  { alt: '', name: '' },
  { alt: '   ', name: '' },
])('gives a standalone flag exactly one name or none for alt=$alt before and after an error', ({ alt, name }) => {
  const view = render(<FlagIcon src={first} code="fi" alt={alt} />);
  const img = view.container.querySelector('img')!;
  expect(img).toHaveAttribute('alt', name);
  expect(img.parentElement).not.toHaveAttribute('aria-label');
  if (name) expect(screen.getByRole('img', { name })).toBe(img);
  else {
    expect(img.parentElement).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('img')).toBeNull();
  }
  fireEvent.error(img);
  const svg = view.container.querySelector('svg')!;
  expect(svg).toHaveAttribute('aria-hidden', 'true');
  expect(svg).toHaveAttribute('focusable', 'false');
  if (name) expect(screen.getByRole('img', { name })).toBe(svg.parentElement);
  else {
    expect(svg.parentElement).toHaveAttribute('aria-hidden', 'true');
    expect(svg.parentElement).not.toHaveAttribute('aria-label');
    expect(svg.parentElement).not.toHaveAttribute('role');
    expect(screen.queryByRole('img')).toBeNull();
  }
});

it('isolates errors to one source and ignores late events after switching back', () => {
  const view = render(<FlagIcon src={first} alt="Finland" />);
  const old = screen.getByRole('img');
  fireEvent.error(old);
  view.rerender(<FlagIcon src={first} alt="Финляндия" />);
  expect(screen.getByRole('img', { name: 'Финляндия' }).tagName).toBe('SPAN');
  view.rerender(<FlagIcon src={next} alt="Japan" />);
  const japan = screen.getByRole('img', { name: 'Japan' });
  expect(japan).toHaveAttribute('src', next);
  view.rerender(<FlagIcon src={first} alt="Finland" />);
  fireEvent.error(japan);
  expect(screen.getByRole('img', { name: 'Finland' })).toHaveAttribute('src', first);
  view.rerender(<FlagIcon />);
  expect(screen.queryByRole('img')).toBeNull();
});

it.each(['ru', 'en'] as const)('keeps the input and every %s option free of decorative names', async locale => {
  const label = locale === 'ru' ? 'Страна' : 'Country';
  const world = locale === 'ru' ? 'Весь мир' : 'Worldwide';
  const resolve = vi.fn((iso: string) => iso === 'fi' ? first : next);
  const user = userEvent.setup();
  function Picker() {
    const [value, setValue] = useState<string | null>('fi');
    return <CountrySelect options={countries} value={value} onChange={setValue} label={label}
      getOptionLabel={country => country[locale]} getFlagSrc={resolve} worldwideValue="world" worldwideLabel={world} />;
  }
  const { container } = render(<Picker />);
  const field = screen.getByRole('combobox', { name: label });
  expect(field).toHaveValue(countries[0]![locale]);
  fireEvent.error(container.querySelector('img')!);
  const fallback = container.querySelector('.MuiInputAdornment-root svg[focusable="false"]');
  expect(fallback?.parentElement).toHaveAttribute('aria-hidden', 'true');
  await user.click(field);
  const list = within(await screen.findByRole('listbox'));
  expect(list.getByRole('option', { name: world })).toBeVisible();
  for (const country of countries) {
    const row = list.getByRole('option', { name: new RegExp('^' + country[locale] + ' ' + country.iso2 + '$', 'i') });
    const flag = row.querySelector('img')!;
    expect(flag).toHaveAttribute('alt', '');
    expect(flag.parentElement).toHaveAttribute('aria-hidden', 'true');
  }
  await user.click(list.getByRole('option', { name: /Japan|Япония/ }));
  expect(field).toHaveValue(countries[1]![locale]);
  expect(container.querySelector('img')).toHaveAttribute('src', next);
  await user.click(field);
  await user.click(await screen.findByRole('option', { name: world }));
  expect(field).toHaveValue(world);
  expect(resolve).not.toHaveBeenCalledWith('world');
  expect(screen.queryByRole('img')).toBeNull();
});
