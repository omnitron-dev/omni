# Reading long scientific articles

A research article is a paged view of one immutable Markdown edition.
Project the source for the current audience **before** building the index.
The index keeps this string in memory. Changing access or replacing the
edition requires discarding the index, cancelling any pending build and
clearing the mounted reader.

```tsx
import {
  createResearchArticleAsync,
  ResearchArticle,
  type ResearchArticleIndex,
} from '@omnitron-dev/prism/components/research';

export async function loadEdition(markdown: string, signal: AbortSignal) {
  return createResearchArticleAsync(markdown, {
    documentId: 'analysis',
    sourceProfile: 'docusaurus',
    signal,
  });
}

export function Reader({ article }: { article: ResearchArticleIndex }) {
  return <ResearchArticle article={article} initialAnchor="#gaps" />;
}
```

Use a unique document ID for each mounted reader. It must start with an
ASCII letter, followed by up to 100 letters, digits, underscores or hyphens.
The asynchronous indexer yields between windows and observes `signal`.
Ignore the result of any superseded request. For synchronous server rendering,
use `createResearchArticle(markdown, options)`.

## Positions and navigation

- `headings` reports each heading's ID, title, level, page, line and source range.
  The document namespace and suffixes for duplicate IDs cover the whole article.
- `pageForAnchor('#gaps')` and `pageForAnchor('analysis-gaps')` identify the same
  heading in the example. An exact namespaced ID takes precedence. Unresolved
  anchors return `undefined`.
- `pageForOffset(offset)` accepts absolute UTF-16 offsets including the caret
  immediately after the last character. Pages start at zero. Lines start at
  one. Source ranges are half-open and retain original line endings and BOM.
- `readPage(number)` parses just that page into `ResearchDocumentData`.
  The mounted reader supports `ResearchDocumentHandle` and the ordinary
  exact-selection adapter. To revisit a quote, first mount its page using
  `pageForOffset(range.from)`, then ask the handle to focus the range.
- Pass `page` and `onPageChange(page, headingId?)` to drive navigation from a
  router. The host owns browser history. Opening a heading moves keyboard
  focus to that heading. Escape returns to the section index. The reader's
  `labels` prop accepts localized controls and a page-count formatter.

## Work and limits

The first pass locates page boundaries and collects Markdown link definitions.
The second resolves headings in document order, including forward references.
Both use the Markdown grammar in bounded windows. Only the current page
is mounted. The index retains page ranges, headings and a bounded reference
list. There is no whole-document syntax tree or retained AST cache.

`pageSize` is a preferred size in UTF-16 units, default 16,384. A page may
grow to keep a complete block together. GFM tables can continue at parsed
row boundaries. The original two-line header repeats on continuation
pages and header selections point to its original position. Code, TeX,
lists and directive containers stay intact.

`researchArticleLimits` declares limits on source, page and heading counts,
heading text and references. Each parser invocation, including definitions
and repeated table headers, is subject to `researchLimits`. An indivisible
block that cannot fit, ambiguous cross-page definitions or an exhausted
limit cause an explicit error. Report the error to the reader and preserve
the original source. The single-document parser continues to enforce
its original size limit.
