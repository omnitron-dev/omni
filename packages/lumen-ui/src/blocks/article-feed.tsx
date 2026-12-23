import React from 'react';
import clsx from 'clsx';
import { Box } from '@omnitron-dev/prism/ui';
import { useLumenLocale } from '../hydration/context.js';

export interface ArticleCoverProps {
  src: string;
  /** Use an empty string when the illustration is decorative. */
  alt: string;
  width: number;
  height: number;
  loading?: 'eager' | 'lazy';
  className?: string;
}

export interface ArticleFeedItem {
  href: string;
  title: string;
  /** Calendar date in UTC, or an ISO timestamp with an explicit offset. */
  publishedAt: string;
  id?: string;
  description?: string;
  authors?: readonly string[];
  tags?: readonly string[];
  cover?: ArticleCoverProps;
}

export interface ArticleFeedLabels {
  feed: string;
  featured: string;
  authors: string;
  tags: string;
}

export interface ArticleFeedProps {
  items: readonly ArticleFeedItem[];
  featured?: 'latest';
  locale?: string;
  labels?: Partial<ArticleFeedLabels>;
  className?: string;
}

const messages: Record<string, ArticleFeedLabels> = {
  en: { feed: 'Articles', featured: 'Latest article', authors: 'Authors', tags: 'Tags' },
  de: { feed: 'Artikel', featured: 'Neuester Artikel', authors: 'Verfasst von', tags: 'Schlagwörter' },
  es: { feed: 'Artículos', featured: 'Último artículo', authors: 'Autores', tags: 'Etiquetas' },
  fr: { feed: 'Articles', featured: 'Dernier article', authors: 'Auteurs', tags: 'Mots-clés' },
  ja: { feed: '記事一覧', featured: '最新記事', authors: '著者', tags: 'タグ' },
  ru: { feed: 'Статьи', featured: 'Последняя статья', authors: 'Авторы', tags: 'Теги' },
  uk: { feed: 'Статті', featured: 'Остання стаття', authors: 'Автори', tags: 'Теги' },
  zh: { feed: '文章列表', featured: '最新文章', authors: '作者', tags: '标签' },
};

function publicationTime(value: string): number {
  // Date.parse alone accepts impossible dates and assumes a local time zone for bare timestamps.
  const iso = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;
  const day = typeof value === 'string' && iso.exec(value)?.[1];
  const instant = day ? Date.parse(value) : NaN;
  if (!day || day.startsWith('0000') || !Number.isFinite(instant) || new Date(day).toISOString().slice(0, 10) !== day) {
    throw new RangeError('Invalid article publishedAt: ' + value);
  }
  return instant;
}

function checkUrl(value: string, field: string): void {
  if (typeof value !== 'string' || !value || /[\s\\\p{Cc}]/u.test(value) || value.startsWith('//') ||
      !['http:', 'https:'].includes(new URL(value, 'https://lumen.invalid/').protocol)) {
    throw new TypeError('Invalid article ' + field);
  }
}

/** Newest first, using a locale-independent tie break and retaining caller metadata. */
export function orderArticles<T extends Pick<ArticleFeedItem, 'href' | 'publishedAt'>>(items: readonly T[]): T[] {
  const links = new Set<string>();
  return items.map(item => {
    checkUrl(item.href, 'href');
    if (links.has(item.href)) throw new Error('Duplicate article href: ' + item.href);
    links.add(item.href);
    return { item, time: publicationTime(item.publishedAt) };
  }).sort((a, b) => b.time - a.time || (a.item.href < b.item.href ? -1 : a.item.href > b.item.href ? 1 : 0))
    .map(({ item }) => item);
}

export function ArticleCover({ src, alt, width, height, className, loading = 'lazy' }: ArticleCoverProps): React.JSX.Element {
  checkUrl(src, 'cover src');
  if (typeof alt !== 'string') throw new TypeError('Article cover requires alt text or alt=""');
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new RangeError('Article cover dimensions must be positive integers');
  }
  return <img className={clsx('lumen-article-cover', className)} src={src} alt={alt} width={width} height={height}
    decoding="async" loading={loading} style={{ display: 'block', width: '100%', height: 'auto' }} />;
}

const feedStyles = {
  display: 'grid', containerType: 'inline-size', gap: 'var(--feed-gap)', listStyle: 'none', p: 0, m: 0,
  // A spanning lead keeps empty auto-fit tracks alive. Size the minimum
  // track for the actual number of ordinary cards, including the gutters.
  '--feed-gap': '1.5rem',
  '--feed-share': 'calc((100% + var(--feed-gap)) / var(--feed-count) - var(--feed-gap))',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, max(18rem, var(--feed-share))), 1fr))',
  '& > li': { minWidth: 0, m: 0, p: 0 },
  '& .lumen-article-card': {
    position: 'relative', isolation: 'isolate',
    height: '100%', boxSizing: 'border-box', display: 'grid', alignContent: 'start', minWidth: 0,
    border: '1px solid', borderColor: 'divider', borderRadius: 2, color: 'text.primary', bgcolor: 'background.paper',
  },
  '& .lumen-article-cover': { borderRadius: 'inherit', minWidth: 0, alignSelf: 'center', pointerEvents: 'none' },
  '& .lumen-article-body': { minWidth: 0, overflowWrap: 'anywhere', p: 'clamp(1rem, 4cqi, 1.75rem)' },
  '& .lumen-article-title': { mt: '0.5rem', mb: 0, fontSize: '1.375rem', lineHeight: 1.3 },
  '& .lumen-article-title a': {
    display: 'block', width: 'fit-content', maxWidth: '100%',
    color: 'inherit', textDecorationThickness: '0.06em', textUnderlineOffset: '0.15em',
  },
  // Below the selectable body, above the isolated card background.
  '& .lumen-article-illustrated .lumen-article-title a::after': {
    content: '""', position: 'absolute', inset: 0, zIndex: -1,
  },
  '& .lumen-article-card:focus-within, & .lumen-article-card:hover': { borderColor: 'primary.main' },
  '& .lumen-article-title a:focus-visible': { outline: '3px solid currentColor', outlineOffset: '3px' },
  '& .lumen-article-featured': { fontWeight: 700, marginInlineEnd: '0.75rem' },
  '& .lumen-article-date': { color: 'text.secondary', fontSize: '0.9rem' },
  '& .lumen-article-description': { m: '1rem 0 0', lineHeight: 1.6 },
  '& .lumen-article-authors, & .lumen-article-tags': {
    listStyle: 'none', display: 'flex', flexWrap: 'wrap', gap: '0.5rem 1rem', m: '1rem 0 0', p: 0, fontSize: '0.9rem',
    '& li': { m: 0, minWidth: 0 },
  },
  '& .lumen-article-tags li': { px: 1, py: 0.25, bgcolor: 'action.hover', borderRadius: 1 },
  '@container (min-width: 42rem)': {
    '& [data-featured="true"]': {
      alignContent: 'center', alignItems: 'center',
      '& .lumen-article-title': { fontSize: 'clamp(1.5rem, 4cqi, 2.25rem)' },
      '&.lumen-article-illustrated': { gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)' },
    },
  },
};

function Metadata({ values, label, kind }: { values?: readonly string[]; label: string; kind: 'authors' | 'tags' }) {
  if (!values?.length) return null;
  return <ul className={'lumen-article-' + kind} role="list" aria-label={label}>
    {values.map((value, index) => <li key={index}><bdi>{value}</bdi></li>)}
  </ul>;
}

/** Static, link-first list. The host selects the published items visible to this audience. */
export function ArticleFeed({ items, featured, locale, labels, className }: ArticleFeedProps): React.JSX.Element | null {
  const language = useLumenLocale(locale);
  if (!items.length) return null;
  const text = { ...(messages[new Intl.Locale(language).language] ?? messages.en), ...labels };
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'long', timeZone: 'UTC' });
  const anchors = new Set<string>();
  return <Box component="ol" className={clsx('lumen-article-feed', className)} aria-label={text.feed}
    lang={language} role="list" sx={feedStyles}
    style={{ '--feed-count': Math.max(1, items.length - (featured ? 1 : 0)) } as React.CSSProperties}>
    {orderArticles(items).map((item, index) => {
      const lead = featured === 'latest' && index === 0;
      if (!item.title.trim()) throw new TypeError('Article title must not be empty');
      if (item.id !== undefined) {
        if (!item.id || /\s/.test(item.id) || anchors.has(item.id)) throw new Error('Invalid or duplicate article id: ' + item.id);
        anchors.add(item.id);
      }
      return <li key={item.href} style={lead ? { gridColumn: '1 / -1' } : undefined}>
        <article className={clsx('lumen-article-card', item.cover && 'lumen-article-illustrated')}
          data-featured={lead || undefined} aria-labelledby={item.id}>
          {item.cover && <ArticleCover {...item.cover} loading={item.cover.loading ?? (lead ? 'eager' : 'lazy')} />}
          <div className="lumen-article-body">
            {lead && <span className="lumen-article-featured">{text.featured}</span>}
            <time className="lumen-article-date" dateTime={item.publishedAt}>{date.format(Date.parse(item.publishedAt))}</time>
            <h2 className="lumen-article-title" id={item.id}><a href={item.href}>{item.title}</a></h2>
            <Metadata values={item.authors} label={text.authors} kind="authors" />
            {item.description && <p className="lumen-article-description">{item.description}</p>}
            <Metadata values={item.tags} label={text.tags} kind="tags" />
          </div>
        </article>
      </li>;
    })}
  </Box>;
}
