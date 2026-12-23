import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ArticleCover, ArticleFeed, orderArticles, type ArticleFeedItem } from './index.js';
import { defaultLumenContextValue, LumenContext } from '../hydration/context.js';

const cover = { src: '/cover.svg', alt: '', width: 1600, height: 900 } as const;
const first = { href: '/old', title: 'Earlier', publishedAt: '2024-02-29', id: 'old', cover };
const latest = {
  href: '/new', title: 'New & improved', publishedAt: '2024-03-01T23:30:00-03:00',
  id: 'new', authors: ['Ada', 'Mei'], tags: ['A', 'B'], description: 'A short introduction.',
  cover: { ...cover, alt: 'A diagram' },
};
const items = Object.freeze([first, latest]);

function render(node: React.ReactElement) {
  const root = document.createElement('div');
  root.innerHTML = renderToStaticMarkup(node);
  return root;
}

describe('orderArticles', () => {
  it('compares instants with no dependence on input order or locale, retaining the original entries', () => {
    const equal = { ...latest, href: '/Z', publishedAt: '2024-03-02T02:30Z', custom: 3 };
    const sorted = orderArticles([...items, equal]);
    expect(sorted).toEqual([equal, latest, first]);
    expect(sorted[0]).toBe(equal);
    expect(orderArticles([...sorted].reverse())).toEqual(sorted);
    expect(orderArticles(items)[0]).toBe(latest);
    expect(items[0]).toBe(first);
  });

  it.each(['', '0000-01-01', '2023-02-29', '2024-04-31T10:00+03:00', '2024-03-01T12:00',
    '2024-03-01T24:00Z', '2024-03-01T00:00:00+24:00', '2024-02-01 14:25', '2024-2-1'])(
    'rejects invalid or ambiguous dates even in a single entry (%s)', publishedAt => {
      expect(() => orderArticles([{ ...first, publishedAt }])).toThrow(/publishedAt/);
    });

  it('rejects duplicate destinations', () => {
    expect(() => orderArticles([first, first])).toThrow(/Duplicate/);
  });
});

describe('ArticleFeed SSR', () => {
  it('renders one native link per article, a stable heading anchor and complete metadata', () => {
    const root = render(<ArticleFeed items={items} featured="latest" locale="en-US" />);
    const cards = root.querySelectorAll('ol[aria-label="Articles"] > li > article');
    expect(cards).toHaveLength(2);
    const card = cards[0]!;
    expect(root.querySelectorAll('a')).toHaveLength(2);
    expect(card.getAttribute('aria-labelledby')).toBe('new');
    expect(card.querySelector('h2#new > a[href="/new"]')?.textContent).toBe(latest.title);
    expect(card.querySelector('time')?.getAttribute('datetime')).toBe(latest.publishedAt);
    expect(card.querySelector('time')?.textContent).toBe('March 2, 2024');
    expect(card.querySelector('[aria-label="Authors"]')?.querySelectorAll('li')).toHaveLength(2);
    expect(card.querySelector('[aria-label="Tags"]')?.querySelectorAll('li')).toHaveLength(2);
    expect(card.querySelector('p')?.textContent).toBe(latest.description);
    expect(root.querySelectorAll('[data-featured="true"]')).toHaveLength(1);
    expect(card.querySelector('img[alt="A diagram"][loading="eager"]')).toBeTruthy();
    expect(cards[1]?.querySelector('img[alt=""][loading="lazy"][width="1600"][height="900"]')).toBeTruthy();
  });

  it.each(['en', 'de', 'fr', 'es', 'ja', 'uk', 'zh-Hans', 'ru-RU'])('uses the shell locale %s with per-label overrides', locale => {
    const root = render(<LumenContext.Provider value={{ ...defaultLumenContextValue, locale }}>
      <ArticleFeed items={items} featured="latest" labels={{ feed: 'Index' }} />
    </LumenContext.Provider>);
    expect(root.querySelector('ol')?.getAttribute('aria-label')).toBe('Index');
    expect(root.querySelector('time')?.textContent).toBe(new Intl.DateTimeFormat(locale, {
      dateStyle: 'long', timeZone: 'UTC',
    }).format(Date.parse('2024-03-02')));
    if (locale !== 'en') expect(root.querySelector('.lumen-article-featured')?.textContent).not.toBe('Latest article');
  });

  it('omits an empty feed, absent metadata and opt-in highlights', () => {
    expect(renderToStaticMarkup(<ArticleFeed items={[]} />)).toBe('');
    const root = render(<ArticleFeed items={[first]} />);
    expect(root.querySelector('ul, p, [data-featured]')).toBeNull();
    expect(root.querySelector('img')?.getAttribute('loading')).toBe('lazy');
    expect(render(<ArticleCover {...cover} loading="eager" />).querySelector('img[loading="eager"]')).toBeTruthy();
  });

  it('rejects ambiguous anchors, empty labels and unusable image dimensions', () => {
    const feed = (item: ArticleFeedItem) => render(<ArticleFeed items={[first, item]} />);
    expect(() => feed({ ...latest, id: 'old' })).toThrow(/duplicate article id/);
    expect(() => feed({ ...latest, id: 'two words' })).toThrow(/article id/);
    expect(() => feed({ ...latest, title: ' ' })).toThrow(/title/);
    expect(() => render(<ArticleCover {...cover} width={0} />)).toThrow(/dimensions/);
    expect(() => render(<ArticleCover {...cover} height={0.5} />)).toThrow(/dimensions/);
  });

  it.each(['javascript:alert(1)', '//remote.test/path', 'data:text/html,abc', 'https:\\x', ' '])(
    'validates links and image sources (%s)', url => {
      expect(() => render(<ArticleFeed items={[{ ...first, href: url }]} />)).toThrow(/article href/);
      expect(() => render(<ArticleCover {...cover} src={url} />)).toThrow(/cover src/);
    });
});
