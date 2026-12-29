import React, { useState, useEffect, useMemo, useRef, useId } from 'react';
import { useOverlayFocusReturn } from '@omnitron-dev/prism/core';
import { Alert, Box, Dialog, DialogContent, IconButton, List, ListItem, ListItemButton, ListItemText, Stack, Tab, Tabs, TextField, Typography } from '@omnitron-dev/prism/ui';
import { CloseIcon } from '@omnitron-dev/prism/icons';
import { Scrollbar } from '@omnitron-dev/prism/components';
import { useLumenLocale } from '../hydration/context.js';
import { getLumenSearchMessages, type LumenSearchMessages } from './messages.js';
import { PagefindAdapter } from './pagefind-adapter.js';
import { NetronAdapter, type NetronSearchClient } from './netron-adapter.js';

export interface LumenSearchTarget {
  /** Locale of the published body, which may differ from the title's language. */
  contentLocale?: string;
  /** Explicit availability in the requested locale, independent of URL conventions. */
  translationMissing?: boolean;
  /** Raw element ID, without the leading #. Validated against the published page. */
  anchor?: string;
  /** IDs in the published, audience-specific page. Also validates existing fragments. */
  anchors?: ReadonlySet<string>;
}

export interface LumenSearchSelection {
  contentLocale?: string;
  url: string;
  title: string;
  translationMissing?: boolean;
  sectionMissing?: boolean;
}

export interface LumenSearchDialogProps {
  /** Controlled open state */
  open?: boolean;
  /** Callback invoked to close the dialog */
  onClose?: () => void;
  /** Visible fallback when the original focus has gone away or is outside the viewport. */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  /** UI language. Defaults to the surrounding Lumen shell or the page language. */
  locale?: string;
  messages?: Partial<LumenSearchMessages>;
  /** Override the indexed language, or disable filtering for an external Pagefind bundle. */
  pagefindLanguage?: string | false;
  /** Initial query text */
  initialQuery?: string;
  /** Active search tab ('local' | 'semantic') */
  defaultTab?: 'local' | 'semantic';
  /** Path to Pagefind WASM bundle (default: '/pagefind/pagefind.js') */
  pagefindUrl?: string;
  /** Queried LumenService client; enables the semantic search tab when present. */
  rpcClient?: NetronSearchClient;
  /** Maximum number of search results to return */
  maxResults?: number;
  /** Delay for new queries in milliseconds. Local repeats are immediate. */
  debounceMs?: number;
  /** Read the current publication manifest for either search source. */
  describeResult?: (result: { id: string; url: string; title: string }, locale: string) => LumenSearchTarget | undefined;
  /** Callback when result is selected */
  onSelectResult?: (result: LumenSearchSelection) => void;
  className?: string;
}

const ENTITY_MAP: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#x27;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

function decodeSafeEntities(text: string): string {
  if (!text || !text.includes('&')) return text;
  return text.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39|#x27);/gi, (match) => {
    const lower = match.toLowerCase();
    return ENTITY_MAP[lower] ?? match;
  });
}

/**
 * Strictly validates search result URLs, allowing only http:, https:, mailto:,
 * or safe relative URLs (/, ./, ../, #, ?). Replaces javascript:, vbscript:, data:,
 * protocol-relative //, and unknown schemes with '#'.
 */
export function sanitizeSearchResultUrl(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return '#';
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return '#';
  }

  // Reject any URL containing control characters (e.g. java\tscript:, null bytes, newlines)
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return '#';
    }
  }

  // Reject protocol-relative URLs (//evil.example)
  if (trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '#';
  }

  // Allow safe relative URL forms
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('?')
  ) {
    return trimmed;
  }

  // Normalize whitespace to detect obfuscated schemes
  const collapsed = trimmed.replace(/\s+/g, '');
  const colonIdx = collapsed.indexOf(':');
  if (colonIdx !== -1) {
    const scheme = collapsed.slice(0, colonIdx + 1).toLowerCase();
    if (scheme === 'http:' || scheme === 'https:' || scheme === 'mailto:') {
      return trimmed;
    }
    return '#';
  }

  return '#';
}

/**
 * Parses a search result snippet into safe React child nodes without raw HTML injection.
 * - Strips <script>...</script> and <style>...</style> blocks completely.
 * - Converts <mark>...</mark> segments into React <mark> elements.
 * - Strips all other tags down to plain escaped text nodes.
 */
export function parseSearchSnippet(snippet: string): React.ReactNode[] {
  if (!snippet || typeof snippet !== 'string') {
    return [];
  }

  const nodes: React.ReactNode[] = [];
  let plainBuffer = '';
  let markBuffer = '';
  let inMark = false;
  let ignoredTag: 'script' | 'style' | null = null;
  let markKey = 0;
  let index = 0;

  const flushPlain = () => {
    if (plainBuffer.length > 0) {
      nodes.push(decodeSafeEntities(plainBuffer));
      plainBuffer = '';
    }
  };

  const flushMark = () => {
    if (markBuffer.length > 0) {
      nodes.push(React.createElement('mark', { key: `mark-${markKey}` }, decodeSafeEntities(markBuffer)));
      markKey += 1;
      markBuffer = '';
    }
  };

  while (index < snippet.length) {
    const lt = snippet.indexOf('<', index);
    if (lt === -1) {
      if (ignoredTag === null) {
        const tail = snippet.slice(index);
        if (inMark) {
          markBuffer += tail;
        } else {
          plainBuffer += tail;
        }
      }
      break;
    }

    if (lt > index && ignoredTag === null) {
      const chunk = snippet.slice(index, lt);
      if (inMark) {
        markBuffer += chunk;
      } else {
        plainBuffer += chunk;
      }
    }

    const gt = snippet.indexOf('>', lt + 1);
    if (gt === -1) {
      // Unclosed tag at end of snippet: drop trailing fragment safely
      break;
    }

    const rawTag = snippet.slice(lt + 1, gt).trim();
    index = gt + 1;

    if (!rawTag || rawTag.startsWith('!')) {
      continue;
    }

    const isClosing = rawTag.startsWith('/');
    const tagBody = isClosing ? rawTag.slice(1).trim() : rawTag;
    const isSelfClosing = !isClosing && rawTag.endsWith('/');

    let nameEnd = 0;
    while (nameEnd < tagBody.length) {
      const ch = tagBody.charCodeAt(nameEnd);
      const isAlphaNum = (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 45;
      if (!isAlphaNum) break;
      nameEnd += 1;
    }
    const tagName = tagBody.slice(0, nameEnd).toLowerCase();

    if (ignoredTag !== null) {
      if (isClosing && tagName === ignoredTag) {
        ignoredTag = null;
      }
      continue;
    }

    if (!isClosing && (tagName === 'script' || tagName === 'style')) {
      if (!isSelfClosing) {
        ignoredTag = tagName;
      }
      continue;
    }

    if (tagName === 'mark') {
      if (!isClosing && !isSelfClosing) {
        if (!inMark) {
          flushPlain();
          inMark = true;
        }
      } else if (isClosing && inMark) {
        flushMark();
        inMark = false;
      }
    }
  }

  if (inMark) {
    flushMark();
  }
  flushPlain();

  return nodes;
}

/** A stale fragment must not take the user to a different section with a similar title. */
export function resolveSearchSelection(
  result: { title: string; url: string }, target?: LumenSearchTarget,
): LumenSearchSelection {
  const url = sanitizeSearchResultUrl(result.url);
  const selection: LumenSearchSelection = { title: result.title, url };
  if (!target) return selection;
  if (typeof target.contentLocale === 'string' && target.contentLocale) {
    try {
      selection.contentLocale = new Intl.Locale(target.contentLocale).baseName;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  if (target.translationMissing !== undefined) selection.translationMissing = target.translationMissing;
  const hash = url.indexOf('#');
  if (target.anchor === undefined && (hash < 0 || !target.anchors)) return selection;
  const page = hash < 0 ? url : url.slice(0, hash);
  if (url !== '#' && !/^mailto:/i.test(url)) {
    try {
      const id = target.anchor ?? decodeURIComponent(url.slice(hash + 1));
      if (id && target.anchors?.has(id)) {
        return { ...selection, url: page + '#' + encodeURIComponent(id), sectionMissing: false };
      }
    } catch (error) {
      // A malformed escape or an unpaired surrogate invalidates just this link.
      if (!(error instanceof URIError)) throw error;
    }
  }
  return { ...selection, url: page || '#', sectionMissing: true };
}

export function LumenSearchDialogContent({
  onClose,
  initialQuery = '',
  defaultTab = 'local',
  pagefindUrl = '/pagefind/pagefind.js',
  locale,
  messages,
  pagefindLanguage,
  rpcClient,
  maxResults = 10,
  debounceMs = 100,
  describeResult,
  onSelectResult,
}: Omit<LumenSearchDialogProps, 'open' | 'className' | 'returnFocusRef'>): React.JSX.Element {
  const language = useLumenLocale(locale);
  const text = useMemo(() => getLumenSearchMessages(language, messages), [language, messages]);
  const describeLanguage = Boolean(describeResult);
  const languageNames = useMemo(() => describeLanguage && typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames([language], { type: 'language' }) : undefined, [language, describeLanguage]);
  const indexLanguage = pagefindLanguage ?? language;
  const [query, setQuery] = useState(initialQuery);
  const [activeTab, setActiveTab] = useState<'local' | 'semantic'>(rpcClient ? defaultTab : 'local');
  const [composing, setComposing] = useState(false);
  if (!Number.isInteger(debounceMs) || debounceMs < 0 || debounceMs > 2_147_483_647)
    throw new RangeError('debounceMs must be a non-negative timer interval');

  const tabsId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  const pagefindAdapter = useMemo(() => new PagefindAdapter(pagefindUrl, indexLanguage), [pagefindUrl, indexLanguage]);
  const netronAdapter = useMemo(() => rpcClient ? new NetronAdapter(rpcClient) : null, [rpcClient]);

  useEffect(() => { if (!rpcClient) setActiveTab('local'); }, [rpcClient]);

  type Hit = { id: string; title: string; url: string; snippet: string };
  // A dialog owns its cache. No queries survive closing it or changing the index,
  // and private service responses never enter the local cache.
  const local = useMemo(() => ({
    adapter: pagefindAdapter, language, limit: maxResults, cache: new Map<string, Hit[]>(),
  }), [pagefindAdapter, language, maxResults]);
  const term = composing ? '' : query.trim().slice(0, 256);
  const request = useMemo(() => ({
    term, tab: activeTab, local, netronAdapter,
  }), [term, activeTab, local, netronAdapter]);
  const [answer, setAnswer] = useState<{ request: typeof request; hits: Hit[]; failed?: boolean }>();
  const cached = activeTab === 'local' ? local.cache.get(term) : undefined;
  const current = answer?.request === request ? answer : undefined;
  const results = cached ?? current?.hits ?? [];
  const searchError = current?.failed ? activeTab : null;
  const isLoading = Boolean(term && !cached && !current);

  useEffect(() => {
    if (resultsRef.current) resultsRef.current.scrollTop = 0;
    if (!request.term || request.tab === 'local' && request.local.cache.has(request.term)) return undefined;
    let cancelled = false;
    // Overlap only the shared index initialization with the debounce. The
    // term stays local until the timer fires, including during composition.
    const { adapter, limit } = request.local;
    const starting = request.tab === 'local' && !adapter.isReady &&
      Number.isInteger(limit) && limit > 0 && limit <= 100 ? adapter.init() : undefined;
    const run = async () => {
      try {
        let hits: Hit[];
        if (request.tab === 'local') {
          if (starting) {
            const ready = await starting;
            if (cancelled) return;
            if (!ready) throw new Error('Local index initialization failed');
          }
          const entries = await adapter.search(request.term, limit);
          if (cancelled) return;
          hits = entries.map(r => ({ id: r.id, title: r.title, url: r.url, snippet: r.excerpt }));
          if (request.local.cache.size >= 12) request.local.cache.delete(request.local.cache.keys().next().value!);
          request.local.cache.set(request.term, hits);
        } else {
          if (!request.netronAdapter) return;
          const entries = await request.netronAdapter.search(request.term, request.local.limit);
          if (cancelled) return;
          hits = entries.map(r => ({ id: r.id, title: r.title, url: r.path, snippet: r.snippet }));
        }
        setAnswer({ request, hits });
      } catch {
        if (!cancelled) setAnswer({ request, hits: [], failed: true });
      }
    };
    const timer = setTimeout(run, debounceMs);
    return () => {
      cancelled = true;
      request.local.adapter.cancelPending();
      clearTimeout(timer);
    };
  }, [request, debounceMs]);

  const moveResultFocus = (event: React.KeyboardEvent, index: number) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || isLoading) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const links = resultsRef.current?.querySelectorAll<HTMLAnchorElement>('.lumen-search-result-link');
    if (!links?.length) return;
    event.preventDefault();
    const next = index < 0
      ? (event.key === 'ArrowDown' ? 0 : links.length - 1)
      : index + (event.key === 'ArrowDown' ? 1 : -1);
    if (next < 0 || next >= links.length) inputRef.current?.focus();
    else links[next]?.focus();
  };
  const status = isLoading ? text.loading : searchError ? text.unavailable
    : !term ? text.prompt : text.resultCount(results.length);

  return (
    <Box lang={language} className="lumen-search-content" sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexShrink: 0 }}>
        <TextField type="search" fullWidth autoFocus label={text.query} placeholder={text.placeholder}
          value={query} inputRef={inputRef} slotProps={{ htmlInput: { maxLength: 256, 'aria-controls': `${tabsId}-results` } }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={event => moveResultFocus(event, -1)}
          onChange={event => setQuery(event.target.value)} />
        {onClose && <IconButton type="button" aria-label={text.close} onClick={onClose}><CloseIcon /></IconButton>}
      </Stack>
      {rpcClient && <Tabs value={activeTab} onChange={(_, tab: 'local' | 'semantic') => setActiveTab(tab)}
        aria-label={text.source} sx={{ mt: 1, flexShrink: 0 }}>
        <Tab value="local" label={text.local} id={`${tabsId}-local`} aria-controls={`${tabsId}-results`} />
        <Tab value="semantic" label={text.semantic} id={`${tabsId}-semantic`} aria-controls={`${tabsId}-results`} />
      </Tabs>}
      <Typography role="status" aria-live="polite" aria-atomic="true" variant="caption" color="text.secondary"
        sx={{ py: 1.5, flexShrink: 0 }}>
        {status}
      </Typography>
      <Scrollbar ref={resultsRef} id={`${tabsId}-results`} role={rpcClient ? 'tabpanel' : 'region'}
        aria-label={rpcClient ? undefined : text.matches} aria-busy={isLoading}
        aria-labelledby={rpcClient ? `${tabsId}-${activeTab}` : undefined}
        sx={{ flex: 1, minHeight: 0, overscrollBehavior: 'contain', scrollbarGutter: 'stable', overflowWrap: 'anywhere' }}>
        {!isLoading && searchError && <Alert severity="error">{searchError === 'local' ? text.localError : text.semanticError}</Alert>}
        {!isLoading && !searchError && term && results.length === 0 && (
          <Typography color="text.secondary" sx={{ py: 3 }}>{text.noResults(Array.from(query).slice(0, 64).join(''))}</Typography>
        )}
        {!term && <Typography color="text.secondary" variant="body2" sx={{ py: 3 }}>
          {text.hint}
        </Typography>}
        {/* Preserve the list while busy, without exposing links from a previous query. */}
        {(isLoading || results.length > 0) && <List disablePadding aria-label={text.results} inert={isLoading || undefined}
          sx={{ '& mark': {
            bgcolor: 'action.selected', color: 'text.primary', borderRadius: '2px', px: '1px',
            '@media (forced-colors: active)': { bgcolor: 'Highlight', color: 'HighlightText' },
          } }}>
          {results.map((result, index) => {
            const selection = resolveSearchSelection(result, describeResult?.({
              id: result.id, title: result.title, url: result.url,
            }, language));
            const notices = [
              selection.translationMissing && text.translationMissing,
              selection.translationMissing && selection.contentLocale &&
                (languageNames?.of(selection.contentLocale) ?? selection.contentLocale),
              selection.sectionMissing && text.sectionMissing,
            ].filter(Boolean).join(' · ');
            const snippetNodes = result.snippet ? parseSearchSnippet(result.snippet) : [];
            return <ListItem key={result.id} disablePadding className="lumen-search-result-item">
              <ListItemButton component="a" href={selection.url} hrefLang={selection.contentLocale} className="lumen-search-result-link"
                onKeyDown={event => moveResultFocus(event, index)} sx={{ borderRadius: 1, alignItems: 'flex-start' }}
                onClick={() => {
                  onSelectResult?.(selection);
                  onClose?.();
                }}>
                <ListItemText primary={notices ? <>{result.title}
                  <Typography component="span" variant="caption" color="text.secondary" sx={{ display: 'block' }}>{notices}</Typography>
                </> : result.title} secondary={snippetNodes.length ? snippetNodes : undefined}
                  slotProps={{ secondary: { lang: selection.contentLocale,
                    sx: { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 3, overflow: 'hidden' } } }} />
              </ListItemButton>
            </ListItem>;
          })}
        </List>}
      </Scrollbar>
      <Typography variant="caption" color="text.secondary" sx={{ pt: 1.5, flexShrink: 0, borderTop: 1, borderColor: 'divider' }}>
        ↑ ↓ {text.navigate} · Enter {text.open}{onClose ? ` · Esc ${text.dismiss}` : ''}
      </Typography>
    </Box>
  );
}

export function LumenSearchDialog({
  open = false,
  onClose,
  returnFocusRef,
  initialQuery = '',
  defaultTab = 'local',
  pagefindUrl = '/pagefind/pagefind.js',
  locale,
  messages,
  pagefindLanguage,
  rpcClient,
  maxResults = 10,
  debounceMs = 100,
  describeResult,
  onSelectResult,
  className,
}: LumenSearchDialogProps): React.JSX.Element | null {
  const language = useLumenLocale(locale);
  useOverlayFocusReturn(open, { fallbackFocusRef: returnFocusRef });
  if (!open) return null;

  return <Dialog open disableRestoreFocus onClose={onClose} maxWidth="sm" fullWidth className={className}
    slotProps={{
      container: { sx: { alignItems: 'flex-start' } },
      paper: {
        'aria-label': messages?.dialog ?? getLumenSearchMessages(language).dialog,
        sx: {
          m: 2, mt: 'clamp(16px, 8dvh, 64px)', width: 'calc(100% - 32px)',
          height: '38rem', maxHeight: 'calc(100dvh - clamp(16px, 8dvh, 64px) - 16px)',
          overflow: 'hidden',
        },
      },
    }}>
    <DialogContent sx={{ p: { xs: 2, sm: 3 }, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
      <LumenSearchDialogContent onClose={onClose} initialQuery={initialQuery} defaultTab={defaultTab}
        locale={language} messages={messages} debounceMs={debounceMs} pagefindLanguage={pagefindLanguage}
        pagefindUrl={pagefindUrl} rpcClient={rpcClient} maxResults={maxResults} describeResult={describeResult}
        onSelectResult={onSelectResult} />
    </DialogContent>
  </Dialog>;
}
