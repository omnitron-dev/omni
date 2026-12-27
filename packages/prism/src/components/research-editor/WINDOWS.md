# Editing a long research article

Pass one authorized document session to `CollaborativeResearchEditor`.
Use the same session when switching between visual editing, Markdown
source and preview. A session belongs to one document and one author.

```tsx
import {
  CollaborativeResearchEditor,
  type ResearchCollaboration,
} from '@omnitron-dev/prism/components/research-editor';
import '@omnitron-dev/prism/components/research/styles.css';
import '@omnitron-dev/prism/components/research-editor/styles.css';

export function Paper({ session }: { session: ResearchCollaboration }) {
  return (
    <CollaborativeResearchEditor
      session={session}
      initialMode="visual"
      sourceProfile="docusaurus"
      articleLabels={{ contents: 'Sections', previous: 'Previous page', next: 'Next page' }}
      labels={{ pageSource: 'Page Markdown' }}
    />
  );
}
```

## Navigation

Above 262,144 UTF-16 units, the editor indexes Markdown root blocks
asynchronously and initially mounts one page. Open the section list to jump
directly to a heading. Its position determines focus even if the title is
repeated. Previous and next page controls move focus to the page. Press
Escape with the page region focused to return to the section list.

The **Page source** command inside TipTap edits the current fragment.
**Edit source** in the outer toolbar opens the whole document at the
selected section or page. **Preview** opens the corresponding reader
page. The reader can repaginate after an edit. The transition uses a
source offset, so the page number may change.

## Editing across pages

Choose **Include next page** below the text or **Include previous page**
above it. Both page ranges now share one TipTap editor. Select across the
former break, type or format text and undo the change in that same editor.
The page indicator shows the range being edited. Expanding the view sends
no edit and preserves the current undo history.

At a text boundary, the horizontal arrow keys enter the adjacent page.
Hold Shift to extend a selection. Delete at the end of a paragraph or
Backspace at its start joins two adjacent plain paragraphs. Other block
types stay separate. Composition input and nested editing controls keep
their own keyboard behavior.

Use **Return to single pages** to index the latest text again. This starts
a fresh visual history. An expanded range, its outer context and the
required definitions must still fit the parser budgets. Expansion fails
without changing the article if it would reinterpret an existing block.
Continued tables use [table controls](TABLES.md) spanning the entire table.

## Source integrity

- The session holds the entire original Markdown and one ordered queue of
  changes. Offsets are half-open UTF-16 ranges, including any BOM and CRLF.
  The local editor verifies its fragment against the full source and shifts
  accepted operations by the fragment start.
- Each visual edit must preserve the Markdown boundaries with neighboring
  blocks. For example, an unclosed code fence that consumes the next
  chapter is rejected. The editor also checks reference syntax using the
  article's definitions. Include a neighboring page to change a shared
  boundary. Use full source to change reference bindings.
- A disjoint change in an earlier page shifts later offsets without
  replacing the active TipTap instance. If a remote change crosses a
  boundary or invalidates a local assumption, the editor rebuilds the
  index from the session. Moving to a different page or rebuilding starts
  a new visual undo history. Pending operations remain in the session.
- A continued table has one shared header. A structural change, including
  inserting a column on every page, is validated as one reversible edit.
  A failed check leaves all rows untouched.

## Limits and recovery

The [article index](../research/ARTICLES.md) is bounded. It keeps the
source and metadata for pages, headings and reference definitions. A
visual edit also needs room to parse the adjacent boundary blocks and
reference context within the ordinary parser limits. If a page or its
context cannot fit, use full source. A continued table wider than 128
columns also requires full source. Server budgets apply independently
in UTF-8 bytes. Opening a chapter does not grant access to any additional
text or raise editing limits.

For reload recovery, enable [local drafts](DRAFTS.md) only where the
device and document policy permit it. Revoke the session on logout,
principal change or loss of access.
