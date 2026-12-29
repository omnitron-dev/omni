# @omnitron-dev/lumen-ui

React components for Lumen documentation: navigation, document blocks, search and interactive islands that share the host's Prism context. Use the Lumen CLI for a complete site, or embed this package in an existing React application.

## Capabilities

- A shared document shell and selective island activation.
- Document tabs preserve labelled sections in static HTML. The shell adds Prism tabs with keyboard selection, fragment navigation and optional same-page synchronization through `syncKey`. When the controls activate, a panel that already contains keyboard focus takes priority over the URL fragment. The shell waits for a held press to finish before collapsing sections that could move its target.
- Navigation, mathematical blocks, code examples and reference cards.
- Pagefind and Netron search adapters. Search uses the shared Prism dialog for its portal, keyboard focus, Escape handling and focus restoration. Its viewport-bounded frame stays stable while queries change; results scroll independently through Prism's scrollbar. Arrow keys move between the query and results. Pending results are inert, and superseded responses cannot replace the current query.
- Navbar menus, selectors, search fields and playground controls use Prism/MUI components and the host theme. Keep host CSS focused on layout and prose rather than overriding control states.
- Recorded playground output uses an expanded Prism disclosure, so the static result remains readable before hydration.
- Mermaid diagrams and host-controlled API or Netron playgrounds.

Mermaid diagrams use the width of the SVG viewBox and center in the available space. Wide diagrams keep at least 75% of their natural size. Use Tab and the arrow keys to pan, or choose **Fit diagram** for an overview and **Readable size** to return. A change in the label font updates the layout. The diagram controls follow the shell locale. Standalone components inherit the page language. Pass `locale` or partial `messages` to `MermaidDiagram` to override these defaults.

## Quick start

```sh
pnpm add @omnitron-dev/lumen-ui react react-dom
```

```tsx
import { useState } from 'react';
import { Button } from '@omnitron-dev/prism/ui';
import { LumenShell, PortalIslandHost } from '@omnitron-dev/lumen-ui/runtime';

function Counter({ initial = 0 }: { initial?: number }) {
  const [count, setCount] = useState(initial);
  return <Button onClick={() => setCount(value => value + 1)}>{count}</Button>;
}

export function Documentation() {
  return (
    <LumenShell theme="dark" locale="en" currentPath="/guide" islands={{ Counter }}>
      <PortalIslandHost
        islandId="guide-counter"
        component="Counter"
        hydrate="visible"
        props={{ initial: 3 }}
      >
        <span>Counter starts at 3.</span>
      </PortalIslandHost>
    </LumenShell>
  );
}
```

React and React DOM 19 are required. The Lumen builder supplies default layout styles; embedding applications own their styles. `LumenShell` supplies Prism by default. Set `disablePrismProvider` when the host already owns that provider.

Browser applications can install `@omnitron-dev/lumen-ui` and its React peers directly. The UI uses Lumen AST for island properties, code highlighting, diagrams and playground execution. Its semantic search tab accepts a host-supplied RPC client. The knowledge base and its native SurrealDB driver belong to the server integration. Install `@omnitron-dev/lumen` in the project that builds the static site.

## Re-selecting the current page

For a static header outside the React root, mark each link at render time.
Use `page` for the document itself, `location` for a section that contains
it and `undefined` for other links. Include the locale and base path in
the URL. The same helper works on a brand link to the home page.

```tsx
import { Button } from '@omnitron-dev/prism/ui'
import { staticPageLinkProps } from '@omnitron-dev/lumen-ui/layout'

<Button component="a" {...staticPageLinkProps(href, current, {
  trailingSlash: 'ignore',
  fallback: 'label',
})}>{label}</Button>
```

The default fallback keeps the native `href`. With `fallback: 'label'`,
the current page alone starts as a disabled link without an `href` or a
Tab stop. Choose that option for an ordinary same-origin page link when
no-script readers should stay on the page. Leave downloads and alternate
targets as native links. `LumenShell` attaches a listener directly to each
marked anchor before restoring its link and keyboard behavior. For static
HTML inserted independently, call `enhanceCurrentPageLinks(container)`
and run the returned cleanup when removing the content.

For React components, attach the handler to the actual link. On mobile,
let the drawer close and return focus to the opener after a repeat.

```tsx
import { preventCurrentPageNavigation } from '@omnitron-dev/lumen-ui/layout'

<a href={href} aria-current={current} onClick={event => {
  if (preventCurrentPageNavigation(event, { trailingSlash: 'ignore' })) closeDrawer()
}}>{label}</a>
```

The helper checks the live origin and path, including the document base.
Its default is exact path matching. Use `ignore` only when the site treats a
single final slash as an alias. Selecting a plain page link preserves the
reader's query, fragment, scroll and history. Explicit queries, fragments,
new tabs, modified clicks and other destinations keep browser behavior.
`LumenNavbar` applies this to active items and to a logo with `active: true`.
Its menus close after normal selection even when navigation is cancelled.

## Current section navigation

`DocSectionNav` from `/layout` renders native anchor links on the server. Mount it as an island to track the current section of an existing document:

```tsx
<PortalIslandHost islandId="page-toc" component="DocSectionNav" hydrate="load" props={{ headings }}>
  <DocSectionNav headings={headings} />
</PortalIslandHost>
```

Each heading has `{ id, title, level }` and must refer to a real document anchor. The default Lumen client registers this component; custom clients add `DocSectionNav` to their existing `LumenShell` island registry. Lumen delegates rendering and section tracking to Prism: the theme supplies readable text, a hierarchy rail, an aligned current-section marker and keyboard focus. No host CSS is required for these states. Set `ariaLabel` to translate the navigation landmark; `className` is available for host layout.

`DocPagination` from `/layout` renders native previous and next links with the document titles and directional Prism icons. Pass each available neighbour as `{ href, label }`. Set `labels={{ navigation, previous, next }}` to translate the landmark and directions. The links work before hydration and follow the document's reading direction.

The shared Prism scrollspy tracks the last section start above the reading line, including long sections and the final short section at the bottom. CSS `scroll-padding-top` on the scrolling element and `scroll-margin-top` on headings account for fixed headers; an explicit `offset` overrides the reading-line padding. Native links retain keyboard behavior and browser history, with no forced smooth scrolling. An explicit anchor destination near the bottom remains selected until the reader scrolls. Supplying `activeId` instead makes the indicator controlled by the host; `null` clears it. An empty heading list omits the navigation landmark. Prism also exposes `title` (`null` omits the visible heading) and uses `{ id, text, level }` for its heading input.

For an embedded React reader, connect the existing main landmark to its outline.
Give `.reader .lumen-doc-main` a bounded height and `overflow-y: auto`.

```tsx
import * as React from 'react';
import { DocLayout, DocSectionNav, type DocSectionHeading } from '@omnitron-dev/lumen-ui/layout';

function Reader({ headings, children }: { headings: DocSectionHeading[]; children: React.ReactNode }) {
  const [article, setArticle] = React.useState<HTMLElement | null>(null);
  return (
    <DocLayout className="reader" mainRef={setArticle}
      sectionNav={<DocSectionNav headings={headings} root={article} />}>
      {children}
    </DocLayout>
  );
}
```

The callback ref binds the existing server markup when React mounts.
Keep the DOM element in the client component and omit it from serialized island props.
Prism's `DocLayout` exposes the same `mainRef` for use with `ScrollSpyProvider root={article}`.
Without a root, section tracking follows the viewport.

In a scrollable `DocLayout` outline, a section change brings a clipped link back into view.
The article, URL and focus stay in place. Readers can scroll the outline independently
between section changes and use the keyboard to explore other links. Custom layouts can
put `overflow-y: auto` on the navigation element or mark its scroll container with
`data-prism-section-rail`. The component never uses the document as the outline's scroll container.

## Copying code

`LumenShell` adds a compact copy button to highlighted Markdown, tab panels and
home page examples created by `renderCodeBlockHtml`. It also handles plain
`pre > code` inside `.lumen-doc`. For a custom block outside the document, use
`<pre data-lumen-copy><code>…</code></pre>`. Use `data-lumen-copy="false"` on
the static block or its container to opt out. Inline code stays unchanged.

`CodeBlock` enables copying by default. Set `copyable={false}` to omit the
action. Pass `locale` or override its `labels.copy`, `labels.copied` and
`labels.copyFailed` messages. Component examples and the expanded Mermaid
source use the same control. Keyboard users can press Enter or Space.

The button uses the Clipboard API in a secure context. It copies the displayed
source with indentation and line endings preserved, excluding annotations,
line numbers and popups. Success and failure are announced in place. If
JavaScript is disabled or access is denied, the text remains selectable.

## Live component examples

`ComponentExample` from `@omnitron-dev/lumen-ui/blocks` displays a trusted component and the source used to build it. With Vite, import that module normally for its preview and with `?raw` for its source.

```tsx
import { ComponentExample } from '@omnitron-dev/lumen-ui/blocks';
import Counter from './counter';
import source from './counter.tsx?raw';

<ComponentExample title="Counter" code={source} resettable>
  <Counter />
</ComponentExample>
```

Both the preview and source render on the server. The native source disclosure works with a keyboard and with JavaScript disabled. After hydration, `resettable` restores only the preview while keeping the source open. The frame keeps preview, source disclosure and source actions separate. Code has its own bounded scroll area; the copy icon remains inside the code frame without covering text or moving when its state changes. Controls support keyboard focus and announce copy results. Set `language` for a non-TSX module and translate the controls through `labels.source`, `labels.reset`, `labels.copy`, `labels.copied`, `labels.copyFailed` and `labels.highlightUnavailable`.

Opening the source before activation preserves its state and summary focus when the live island replaces its static content. Set distinct `disclosureKey` values for multiple example frames in one island. Custom native disclosures can use `data-lumen-disclosure` on `details`; the runtime transfers only `open` and the focused direct `summary` between unique matching keys in the same island. Missing, ambiguous or nested-island keys do not match, and focus stays elsewhere if the reader has moved away. Inputs and arbitrary DOM state are not copied.

A client-side preview render error stays inside the preview through Prism's shared error boundary. The source remains available, and Reset remounts the preview and clears its error state.

`CodeBlock` progressively adds dual-theme syntax colors through the same tokenizer used by Markdown. It loads only the requested language grammar; the TypeScript compiler and Twoslash do not enter the browser bundle. Literal source, newlines and annotation comments remain unchanged for selection and copying. Unknown languages stay plain text. A failed grammar download shows a visible status while preserving the complete source. Server HTML and JavaScript-disabled pages retain readable, escaped source.

Component source and built Markdown fences share `--lumen-code-font-size`, which defaults to `0.875rem`. Set that token on a common ancestor to change their code size together.

## Keeping interactions intact during activation

Use the same unique `data-lumen-focus` value on the server control and its interactive counterpart. Put `data-lumen-scroll` on each matching scroll container to transfer both offsets. A focusable table container can carry both keys. Keys are local to one island and each attribute has its own namespace. `DocSectionNav` uses the heading ID for its native links.

The shell lets native pointer and keyboard activation finish before replacing the preview. If the focused control has no unambiguous, focusable counterpart, its preview remains usable until focus leaves. The shell does not simulate clicks or copy input values. Keep already interactive content outside an island when the client does not need to replace it.

## Runtime boundaries

Islands mount through portals into static hosts, preserving the shell's context. They do not create independent React roots or hydrate arbitrary third-party HTML. Use one manager per document, unique island IDs and host-owned component registrations. Activation supports `load`, `visible`, `interaction` and `idle`. The server content stays visible while a lazy component waits. Its live portal replaces that content in the same React commit; a suspended island does not block its neighbours. Ordinary counter, chart and menu updates do not trigger a full document scan.

Props use the shared Lumen AST JSON codec. Invalid metadata reports an error instead of mounting with empty props; unknown components retain their static fallback. Documents cannot register application code or grant network permissions. Live API and Netron playgrounds require explicit host capabilities and server authorization. Mermaid uses strict configuration and sanitized SVG images.

A component that throws while rendering shows an alert at its own island with its registered name and the error message. Other islands retain their state. Correcting the failed island's props or replacing its registered component retries that island.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Lumen](../lumen/README.md)

The `/runtime`, `/layout`, `/blocks` and `/search` entries expose their corresponding components without requiring a root import.

## License

[MIT](../../LICENSE).

## Localized search

Pass `describeResult(result, locale)` to the search dialog to attach
publication data to both Pagefind and semantic results. Use stable element
IDs and the set of anchors actually published for the reader. The dialog
rechecks cached hits against the current description. For example, a
publication with an English source and no Russian translation can provide
the following description for its search result.

```tsx
const anchors = new Set(['installation', 'requirements']);
<LumenSearchDialog
  describeResult={({ url }, locale) => url.split('#')[0] === '/guide/'
    ? { anchor: 'installation', anchors, contentLocale: 'en', translationMissing: locale === 'ru' }
    : undefined}
/>
```

Supply the raw ID without a hash, or omit `anchor` and provide `anchors` to
check an existing fragment. An absent or malformed section links to the page
with an explicit warning. The selection callback gets the same URL and
`sectionMissing` flag. `translationMissing` comes from the description and
is independent of the URL. Provide the chapter's `contentLocale` even if
the search title is translated. The result names the available language
when a translation is missing and marks the link and snippet with that
language. Use the exported `resolveSearchSelection` for
the same behavior in custom result lists. The dialog performs no extra fetch.

While a new request is pending the list is inert and contains no links from earlier queries. Exact title and H1 matches come first. Uppercase abbreviations in titles and H1s also match, including `Domain Name System (DNS)`, `ＤＮＳ（名前解決）` and `DNS — Domain Name System`. A page matching both its title and H1 appears once.

Pagefind can match a short indexed word at the beginning of a much longer query. For a single Latin or Cyrillic word of six or more characters (including digits), Lumen checks the first half of the word, rounded down, against the title and marked excerpt. If the excerpt has no marks, the hit is retained. This heuristic can hide heavily inflected forms. Filtering never fetches extra fragments to fill the list.

```tsx
import { LumenSearchDialog } from '@omnitron-dev/lumen-ui/search'

<LumenSearchDialog
  open={open}
  onClose={() => setOpen(false)}
  locale={language}
  pagefindUrl="/manual/pagefind/pagefind.js"
  maxResults={14}
  debounceMs={90}
/>
```

Closing the dialog restores focus without scrolling the document. Pass `returnFocusRef` pointing at a visible search button to give keyboard users a fallback when the element that opened search has been removed or scrolled out of view. A visible original control retains priority.

The dialog and `LumenSearchDialogContent` use the surrounding Lumen locale or the HTML language when `locale` is omitted. English, Russian, Ukrainian, German, Spanish, French, Japanese and Chinese include translated labels, navigation, errors and counts. Pass `messages` as a partial `LumenSearchMessages` object to customize text. The `resultCount(number)` and `noResults(query)` callbacks return plain text.

Rebuild the site's index for language filtering and exact title matches. Match the page language to the indexed language. `pagefindLanguage` overrides the filter. Use `false` for an external index with no language facet. The first nonempty local input starts loading Pagefind while the debounce timer runs. During IME composition the dialog waits for confirmed input before loading anything. After the delay (100 ms by default), it searches and loads the current language's title file. Each request reads at most `maxResults` fragments. The dialog discards its 12-entry result cache on close or index change and keeps Netron results out of that cache.

Rebuild the static site and deploy the generated Pagefind module and worker together. Both retry a failed index, filter or fragment download once for transient network errors and HTTP 408, 429, 500, 502, 503 or 504. Results sharing one fragment file share one retry. A server delay over one second or a second failure ends the search with a localized error. Users can retry in the same dialog. Failed searches stay out of the result cache.

For a phrase of two or more words made of letters, combining marks and digits separated by whitespace, Lumen checks for a continuous whole-word match in the loaded text. It ignores case and differences in whitespace, preserving accents. A single matching URL moves first. Multiple matching URLs retain Pagefind order. Inflected alternatives remain eligible, including when Pagefind returns them for a quoted phrase. Punctuation inside the phrase, partial quoting, exact title hits and a one-result limit keep the native body ranking.

When candidates exceed the limit, an unquoted phrase gets one extra metadata lookup only if a run of consecutive positions beyond the window spans at least as many words as the query. For an overflowing quoted phrase, Lumen uses ordinary relevance to select among the phrase hits. Both paths compare IDs in the same language before fetching any fragments, keep up to two leading hits while leaving one place for selection, and load only results of the original query.

For unquoted queries containing Chinese, Japanese or Korean text, Lumen uses consecutive matching word positions to select candidates before fetching any fragments. The initial selection reserves up to two places for leading Pagefind results. When enough documents have runs as long as the query to fill the window, one additional phrase lookup in the same language prioritizes matching IDs from the original results. This step reads no fragments. Only a continuous match in the actual text moves a result ahead of partial matches. Each group retains Pagefind order. For mixed scripts, long Latin or Cyrillic words need prefix evidence in the title or body when the full phrase is absent. The adapter cannot recover a document missing from the original Pagefind response.

If a single quoted CJK phrase gets no hits, the adapter requests candidates without quotes in the same language. It keeps only continuous matches in the first `maxResults` fragments, ignoring Pagefind's zero-width word separators. Real spaces and punctuation must match. Candidates beyond that window remain unexamined.

## Article feeds

`ArticleFeed`, `ArticleCover` and `orderArticles` are available from `@omnitron-dev/lumen-ui/blocks`.
Select published documents for the current audience and locale in the host layout. Use the same selection
in the Lumen `documentIndex` option for Markdown exports.

```tsx
import { ArticleFeed } from '@omnitron-dev/lumen-ui/blocks';

<ArticleFeed locale="en" featured="latest" items={[
  {
    id: 'field-notes', href: '/journal/field-notes/', title: 'Field notes',
    publishedAt: '2026-02-18', authors: ['Ira Lee'], tags: ['Fieldwork'],
    description: 'The first results from the river survey.',
    cover: { src: '/river.jpg', alt: 'Sampling sites on the east bank', width: 1600, height: 900 },
  },
]} />
```

Dates accept `YYYY-MM-DD` or an ISO timestamp with an explicit `Z` or `±HH:MM` and up to three
fractional second digits. The feed formats dates in UTC. `orderArticles` returns a new array ordered
by descending instant and then by ascending href in UTF-16 code unit order. Invalid dates, duplicate
links and duplicate heading IDs fail at render time. Use relative or HTTP(S) links and image sources.

Each title is the card's only link. An optional `id` anchors its `h2`. Image dimensions reserve
space while files load. Supply the actual dimensions and `alt=""` for decoration. The latest cover
loads eagerly when featured. Other images load lazily unless `cover.loading` overrides the choice.
The page language supplies defaults for `labels.feed`, `labels.featured`, `labels.authors` and
`labels.tags` in English, German, Spanish, French, Japanese, Russian, Ukrainian and Chinese.
The feed works in static HTML without hydration.
