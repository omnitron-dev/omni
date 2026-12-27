# A private inbox across the corpus

The inbox collects [explicit mentions and replies](NOTIFICATIONS.md) across
all documents available to the signed-in author. It can also show submissions,
approvals, requests for changes, withdrawals and publications. An editor
does not have to be open.

## Enable delivery

Run the application’s [authoring migrations](README.md) in order through
`lumenWorkflowMigration` (007), followed by `lumenInboxMigration` (008).
Coordinate the upgrade across writers. Older writers do not populate the
cross-document index. Run the migration in the host migration transaction
before accepting new writes.

Migration 008 indexes existing discussion notifications in creation order
using the document path and local ID to break ties. They retain the original
message and read state. The migration creates no historical workflow notices.
Downgrade refuses to discard workflow deliveries. Each new delivery is part
of the original action transaction. Retrying an acknowledged operation adds
nothing.

For workflow alerts, configure `liveEdit.workflow.resolveRecipients` alongside
the author, reviewer and publisher roles. Look up at most the supplied limit
of eligible collaborators in the host directory. Use both the corpus and
document keys. Keep the directory on the server.

```ts
const workflow = {
  authorRoles: ['editor'],
  reviewerRoles: ['reviewer'],
  publisherRoles: ['publisher'],
  async resolveRecipients({ corpusId, docId, action, author, limit }) {
    return directory.reviewParticipants({ corpusId, docId, action, exclude: author, limit });
  },
} satisfies LiveWorkflowOptions;
```

Here `directory.reviewParticipants` is the host’s directory adapter. Return
`{ userId, roles }` for each candidate, using the same identities as Netron.
Assign non-recycled account IDs. The server excludes the sender and
duplicates, and requires access to the underlying document. Leaving out this
resolver disables delivery of workflow decisions.

## Read a page

Call these methods on the authenticated Lumen proxy. The server obtains
the recipient from Netron. It checks `lumen.documents.write`, workflow
participation when enabled, every section of the current document and the
historical revisions involved in the action. It checks them again before
changing read state.

```ts
const page = await lumen.listLiveInbox({ unreadOnly: true, limit: 20 });
for (const item of page.items) {
  if (item.kind === 'workflow') {
    renderDecision(item.docId, item.action, item.version, item.revision);
  } else {
    renderComment(item.docId, item.threadId, item.version, item.body);
  }
}
if (page.next) {
  showOlder(() => lumen.listLiveInbox({ unreadOnly: true, limit: 20, before: page.next }));
}
```

The rendering callbacks are application hooks. Render bodies as plain text.
Open the selected document using `docId`. A discussion version of 1 points
to the root. For a specific reply use `getLiveDiscussion` with
`afterId: item.version - 1` and verify the returned reply ID. Workflow entries
carry the event version and document revision. Fetch authorized event details
through `listLiveWorkflow` when opening one. Notes stay out of the inbox.

Read newest first. `limit` defaults to 20 and accepts 1 through 50. The server
budgets distinct document snapshots before loading Markdown. A page can be
short or empty after access checks. Follow the opaque `next` cursor until
absent, without estimating a total from IDs or page sizes. Keep the same
filter while paging. Discard cached pages on a change of identity or access.

## Acknowledge only reviewed deliveries

```ts
const { success } = await lumen.markLiveInboxRead({ id: selected.id });
```

This is idempotent. Missing and inaccessible entries both return
`{ success: false }`. In the document view the same comment still uses its
document-local numeric ID. A read in one view is immediately reflected in
the other because both use the same underlying record.

For **Mark all read**, capture the boundary from the newest visible page
when the user chooses the action. Carry it unchanged through every batch.

```ts
async function markThrough(boundary: string) {
  let before: string | undefined;
  let updated = 0;
  do {
    const result = await lumen.markLiveInboxReadThrough({ boundary, before });
    updated += result.updated;
    before = result.next;
  } while (before);
  return updated;
}
```

The boundary is inclusive and the continuation is exclusive. A transactional
recipient sequence orders commits across documents, independently of clocks.
Later arrivals remain unread. Each batch only touches entries visible to the
caller at the time of that batch. Retry a failed call with the same boundary
and continuation. The count is the number changed in that call, so refresh
after a lost response.

## Connect without polling

Use one authenticated Netron WebSocket per principal. Register a task handler
before calling `subscribeLiveInbox({ subscriptionId })` with a fresh UUID.
Match the task `lumen:live-inbox` and the same subscription ID. After the
acknowledgement read the first page, even after a reconnect.

- `notifications` requests a fresh page. Coalesce bursts and refresh again
  if a notice arrives while the read is pending.
- `denied` ends the session. Clear all private views and discard late reads.
- `closed` or a transport gap requires a new connection and admission.
  Clear stale content while reconnecting.

Each task carries only the subscription ID and type. A viewed document
change can trigger a refresh to remove newly restricted content. Use
`revokeLiveEdits` after revoking an account or document grant, including
for idle connections. Call `unsubscribeLiveInbox({ subscriptionId })` on
teardown. Multiple instances must share the same database, corpus ID and
private Titan Events bridge. Delivery is an invalidation and can coalesce.
The database remains authoritative through outages.
