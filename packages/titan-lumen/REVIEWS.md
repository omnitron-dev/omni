# Review a proposed edit

An editor can propose inserting, deleting or replacing a passage without
changing the document. Accepting applies a single ordinary range edit.
The document history records the reviewer who accepted it. The suggestion
keeps the original author and the revision created by the decision.

## Enable reviews

Run the [authoring migrations](README.md#authorization-and-editing) through
the application's migration workflow. Append `lumenSuggestionMigration`
(`lumen_005_suggestions`) after `lumenDiscussionMigration`. Both PostgreSQL
and file-backed SQLite support this migration. It preserves previous edits,
hashes and discussion anchors. Downgrade refuses to discard submissions.

Use the existing authenticated Netron `Lumen` service. Both calls require
`lumen.documents.write` and permission to read the entire current document.
The server obtains identities from the invocation. By default a collaborator
with these rights may propose and decide on individual edits. When the host
enables [editorial workflow](WORKFLOW.md), authors and reviewers can suggest
edits. Authors can accept or reject them while the draft is editable.
Approval of the whole revision requires an independent reviewer.
Access to the original source, the proposed text and reviewed revisions is
rechecked on reads and retries. An unavailable historical or proposed context
returns 404 without page data. Losing current access ends the editing session.

## Suggest and review

Start from the saved Markdown. Keep its line endings. Select half-open
UTF-16 offsets `[from, to)` without splitting a surrogate pair or CRLF.
The request contains the exact selected `quote` and the replacement `patch`.

| Desired change | Selection | Replacement |
| --- | --- | --- |
| Insert | `from === to` and `quote: ''` | Text to insert |
| Replace | Nonempty exact quote | Different text |
| Delete | Nonempty exact quote | `patch: ''` |

Each string may contain at most 4,096 UTF-16 units. The configured UTF-8
patch and document byte limits still apply. An identical replacement has no
effect and is rejected. The first proposal on a disk document records the
unchanged original as revision zero.

```ts
const source = await lumen.getEditableDocument(docId);
if (!source) throw Error('Missing source');

const request = {
  action: 'propose' as const, docId, operationId: crypto.randomUUID(),
  baseRevision: source.revision, baseHash: source.hash,
  from, to, quote: source.content.slice(from, to), patch: replacement,
};
const submitted = await lumen.writeLiveSuggestion(request);
if (!submitted.success) throw Error('Reload the source and review the selection');
```

Review the page against that same saved head. Ask for `open`, `accepted`,
`rejected` or `detached`, or omit `status` for all. The newest submission is
first. If `more` is true, use the last item's ID as the exclusive `beforeId`
on the next call. The default limit is 20, the maximum is 50 and the byte
budget for checking old snapshots can shorten a page.

```ts
const page = await lumen.listLiveSuggestions({ docId, status: 'open', limit: 20 });
const item = page.suggestions.find(entry => entry.id === reviewedId);
if (!item) throw Error('Review this proposal again');

const decision = {
  action: 'accept' as const, docId, id: item.id, operationId: crypto.randomUUID(),
  baseRevision: page.headRevision, baseHash: page.headHash,
};
const result = await lumen.writeLiveSuggestion(decision);
if (!result.success) throw Error('The proposal or document changed during review');
```

Use `action: 'reject'` to dismiss an open or detached proposal. Rejection
does not edit the document. Every successful command returns
`{ success: true, id, status, revision, hash }`. On a conflict the response
is `{ success: false, conflict: true }`. Refresh the proposal and the text
before making a new decision.

## Keep the editor synchronized

- After `subscribeLiveEdits` is acknowledged, load the page. Listen for
  `lumen:live-edit` tasks scoped to that `subscriptionId`. A `suggestions`
  notice invalidates the page. It contains no quote, patch or identity.
  The existing [live-edit bus](README.md) carries notices between hosts.
  Reload on reconnect and whenever a notice arrives during a read.
- On `changed`, apply the authorized `readLiveEdits` cursor and refresh the
  page. Accepting sends both kinds of notices after commit. Never apply a
  patch locally a second time from its acknowledgement.
- Render offsets only for an open suggestion whose `anchorRevision` equals
  the page's `headRevision` and whose page hash matches the saved source.
  Independent range edits move the offsets. Inserting at a quote's left edge
  shifts the quote. Inserting at its right edge leaves it in place.
  Editing inside it, inserting at the same proposed gap, restoring an older
  version or losing the exact range history detaches it. No text search
  chooses among repeated passages.
- A detached or decided item has null offsets. Its `anchorRevision` refers to
  the original proposal. To revise a detached item, reject it and propose a
  new selection. Times are Unix milliseconds. `acceptedRevision` is available
  only for an accepted item.
- Keep the exact request until an acknowledgement arrives. Use a fresh
  operation ID for each new request, also across `saveLiveEdit` and
  `restoreLiveRevision`. After a lost response, retry the identical request
  with its original base revision and hash. The original result survives
  later edits and process restarts. No repeated revision or notice is created.

## Verify locally

Run `pnpm --dir packages/titan-lumen exec vitest run --maxWorkers 1 --no-cache tests/suggestions.spec.ts`.
The suite exercises Netron authorization, precise quotes, duplicate delivery,
races and failure of the last receipt write after the text was staged.
The PostgreSQL authoring suite also races four independent reviewers.
