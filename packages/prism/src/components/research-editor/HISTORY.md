# Revision history and conflict review

## Inspect a saved revision

Open **History** in `CollaborativeResearchEditor`. The list shows the author,
time, version number and the source of each restoration. The initial document
has no attributed edit. Use **Older revisions** and **Newer revisions** to
move through the log. The editor fetches history on demand through Netron.
Only the selected revision and an optional comparison are retained in the
dialog alongside the open document.

1. Select a revision to compare it with the current saved text. **Preview**
   renders the selected revision using the host's source profile. Long
   articles use the paged reader.
2. Choose **Compare other revisions with this one** and select a second
   version, even on another page. The earlier text appears first.
   **Compare with current** clears the pinned revision.
3. Choose **Restore this revision** and confirm the revision numbers.
   The selected text becomes a new revision with the restoring author and
   a reference to its source. All intervening revisions remain available.
   Restoring replaces the entire source, so annotations in that range
   require review.

Finish pending edits before restoring. If another writer commits, choose
**Reload latest revisions** and review the new head. An uncertain response
triggers a cursor read using the same operation ID. No write is repeated
automatically. Check the newest saved revision if the result is still
unknown.

The comparison groups changes around unchanged lines. It can show a single
paged replacement for repeated passages or large inputs. These display
ranges never establish quote identity. Only verified contiguous operations
can move an existing quote.

## Resolve simultaneous changes

Disjoint edits normally merge during synchronization. When edits overlap,
the editor compares both versions against their last common source. Each
disputed region has a saved variant and a local variant. Expand **Original**
to inspect the source before either change. Use the arrows to revisit
earlier decisions.

- **Keep mine** retains the local region. **Keep saved** keeps the other
  author's text at that location.
- **Keep both** places the saved region first and appends the local one
  verbatim. Check whitespace, punctuation and formula delimiters.
- Review the full result below. Independent changes on either side are
  included. A single overlap initially shows your local variant. For
  several overlaps choose a variant for each or edit the result manually.
- **Save merged text** submits the reviewed result against the exact saved
  revision. **Use saved version** asks before discarding the entire local draft,
  including independent local changes.

With [offline drafts](DRAFTS.md) enabled, a partially resolved review
survives a reload. **Review latest changes** must confirm the server
version before sending. If the saved version moved during review, check
the previous result manually or start the decisions again. A revoked
session removes all review and history views.

If there is no verified common source, the log was reset or either side
exceeds the 4,096-range review budget, use the full two-way review.
The result must respect the current document and single-patch limits.
A rejected edit leaves the review open for correction.

## Host integration

Apply `lumenAuthoringMigration`, `lumenCollaborationMigration` and
`lumenRevisionHistoryMigration` in order through the host's migration
runner. See [Titan Lumen](../../../../titan-lumen/README.md) for permissions
and the three history RPCs. All reads and writes use the authenticated
user. The server checks access to the head and historical content and
validates both hashes before restoration.

```ts
import type { ResearchCollaboration } from '@omnitron-dev/prism/components/research-editor';

export async function previousRevision(session: ResearchCollaboration) {
  const reviewed = session.getSnapshot();
  if (!session.hasHistory || !reviewed.revision || reviewed.pending) return;
  const target = await session.getRevision(reviewed.revision - 1);
  if (!target) return;
  // Show target.content and both revision numbers before calling confirm.
  return { target, confirm: () => session.restoreRevision(target, reviewed) };
}
```

`session.listRevisions(beforeRevision?, limit?)` returns metadata in
descending order. Pass the last revision number as the exclusive cursor
while `more` is true. A short page can have more results. The server
bounds the amount of text it reads to authorize a page. A custom transport
must supply all three methods of `ResearchHistoryTransport` for the history
button to appear. The default Netron transport supplies them.

Use `labels` on the collaborative editor to localize the history and review
controls, including date and size formatting. Use `comparisonLabels` for
comparison navigation. The host still owns authentication, the lifetime
of each editing session and revocation on logout.
