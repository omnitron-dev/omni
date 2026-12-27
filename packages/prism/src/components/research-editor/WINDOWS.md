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
asynchronously and mounts a single page. Open the section list to jump
directly to a heading. Its position determines focus even if the title is
repeated. Previous and next page controls move focus to the page. Press
Escape with the page region focused to return to the section list.

The **Page source** command inside TipTap edits the current fragment.
**Edit source** in the outer toolbar opens the whole document at the
selected section or page. **Preview** opens the corresponding reader
page. The reader can repaginate after an edit. The transition uses a
source offset, so the page number may change.

## Source integrity

- The session holds the entire original Markdown and one ordered queue of
  changes. Offsets are half-open UTF-16 ranges, including any BOM and CRLF.
  The local editor verifies its fragment against the full source and shifts
  accepted operations by the fragment start.
- Each visual edit must preserve the Markdown boundaries with neighboring
  blocks. For example, an unclosed code fence that consumes the next
  chapter is rejected. The editor also checks reference syntax using the
  article's definitions. Use full source to change bindings or edit across
  a page boundary.
- A disjoint change in an earlier page shifts later offsets without
  replacing the active TipTap instance. If a remote change crosses a
  boundary or invalidates a local assumption, the editor rebuilds the
  index from the session. Moving to a different page or rebuilding starts
  a new visual undo history. Pending operations remain in the session.
- A complete table uses the ordinary editor. A table spanning pages
  uses a paginated grid of Markdown cells. The displayed header always
  comes from the original table and is read-only. Changing a cell
  preserves neighboring separators and rows. Escape a literal pipe in
  Markdown. Use full source to change columns, headers or a row boundary.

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
